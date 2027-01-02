import { isColonyDispatchReadyFor, type ColonyBoardDB } from "../storage/db.js";
import {
  checkPendingWakePosts,
  filterKnownMentions,
  parseMentionsFromText,
  resolveWakeTargets,
} from "../core/mentions.js";
import { hasFreshVerifierPass, isVerifierAuthor } from "./monitor.js";
import { isDoneHandoffText, parseVerifierVerdict } from "../core/verdict.js";
import type { ColonyChangedEvent } from "../bridge/rpc.js";
import type { BoardPostRow, MemberRow } from "../types.js";

const MAX_AUTO_VERIFIER_SPAWNS = 3;

/**
 * Channels an auto-spawned verifier is subscribed to (Bug #7, bugs.md).
 * `read_board` filters by the caller's subscribed channels, so a handoff
 * posted on any other channel cannot be cited to that verifier: the
 * visibility check in `ensureVerifierForCompletedWork` must use this same
 * list for the not-yet-spawned case. `plugin.ts` passes it (or the
 * explicit channels it receives) to `spawnSingleMember`.
 */
export const AUTO_VERIFIER_CHANNELS: readonly string[] = Object.freeze(["main"]);

export interface WaiterEntry {
  resolve: (res: { posts: BoardPostRow[]; aborted?: boolean; handoff?: string }) => void;
  sinceSeq: number;
  mentionsOnly: boolean;
}

export interface WakeControllerDeps {
  db: ColonyBoardDB;
  getAutoSpawnVerifier: () => boolean;
  waiters: Map<string, WaiterEntry>;
  promptSession: (
    args: { sessionID: string; text: string; delivery?: "queue" },
    colonyId: string,
  ) => Promise<unknown>;
  emitColonyChanged: (event: ColonyChangedEvent) => void;
  isRuntimeActive?: () => boolean;
  /**
   * Lazy colony-wide recovery for dirty member sessions (bounded, fenced per
   * session). Invoked before a wake dispatch fails closed on a dirty colony so
   * a dirty worker session can be reconciled and the wake can proceed.
   */
  reconcileDirtyMembers?: (colonyId: string) => Promise<void>;
  spawnVerifier: (args: {
    colonyId: string;
    caller: MemberRow;
    name: string;
    brief: string;
    channels?: string[];
  }) => Promise<unknown>;
}

export interface VerifyRequestOptions {
  incremental?: boolean;
  doneWorkers?: MemberRow[];
  openWorkers?: MemberRow[];
}

export interface WakeController {
  wakeMember: (member: MemberRow, triggerPost: BoardPostRow, opts?: { isDoneHandoff?: boolean }) => Promise<void>;
  recheckVerifierAfterSubscribe: (colonyId: string) => Promise<void>;
  blockedNoticeForPosts: (colonyId: string, posts: BoardPostRow[]) => string | undefined;
  maybeWakePendingMember: (memberId: string) => Promise<boolean>;
  ensureVerifierForCompletedWork: (
    colonyId: string,
    coord: MemberRow,
    latestPost: BoardPostRow,
    opts?: VerifyRequestOptions,
  ) => Promise<"spawned" | "requested" | "in_progress" | "unavailable">;
  maybeWakeIdleCoordinator: (colonyId: string, triggerPost?: BoardPostRow) => Promise<void>;
  postToBoard: (
    colonyId: string,
    authorName: string,
    channel: string,
    text: string,
    excludeMemberIds?: Set<string>,
    opts?: { isDoneHandoff?: boolean },
  ) => Promise<BoardPostRow>;
  getLastWakeSeq: (memberId: string) => number;
  recordWakeSeq: (memberId: string, seq: number) => void;
  clearMemberWakeSeq: (memberId: string) => void;
  clearCoordinatorWakeSeq: () => void;
  clearState: () => void;
}

export function createWakeController(deps: WakeControllerDeps): WakeController {
  const { db, waiters, emitColonyChanged } = deps;
  // Single dispatch-readiness predicate (delegates to the authoritative DB
  // method; legacy fallback only for partial unit-test stubs). Durable ready +
  // live coordinator + no dirty/unconfirmed host state + running status.
  const isColonyDispatchReady = (colonyId: string): boolean => {
    const candidate = db as unknown as { getColonyDispatchReadiness?: (id: string) => { ready: boolean } };
    if (typeof candidate.getColonyDispatchReadiness === "function") {
      return candidate.getColonyDispatchReadiness(colonyId).ready;
    }
    const legacy = typeof db.getColony === "function" ? db.getColony(colonyId) : null;
    return isColonyDispatchReadyFor(db, colonyId, legacy);
  };
  const isRuntimeActive = (): boolean => {
    try {
      return deps.isRuntimeActive ? deps.isRuntimeActive() : true;
    } catch {
      return false;
    }
  };
  const ensureDispatchReady = async (colonyId: string): Promise<boolean> => {
    try {
      if (isColonyDispatchReady(colonyId)) return true;
    } catch {
      return false;
    }
    if (!deps.reconcileDirtyMembers) return false;
    try {
      await deps.reconcileDirtyMembers(colonyId);
    } catch {
      // Fail closed below.
    }
    try {
      return isColonyDispatchReady(colonyId);
    } catch {
      return false;
    }
  };
  // Guards post-await continuations of dispatch consumers: a dispatch can be
  // evicted by completion's bounded drain and settle/reject much later, after
  // the colony is terminal or the member is killed (or the runtime closed).
  const isMemberLiveForDispatch = (memberId: string, colonyId: string): boolean => {
    if (!isRuntimeActive()) return false;
    try {
      const colony = db.getColony(colonyId);
      if (!colony || colony.status !== "running") return false;
      const fresh = db.getMemberById(memberId);
      return !!fresh && fresh.state !== "killed" && fresh.state !== "stopped";
    } catch {
      return false;
    }
  };
  const lastCoordinatorWakeSeq = new Map<string, number>();
  const lastWakeSeq = new Map<string, number>();
  const autoVerifierSpawnAttempts = new Map<string, number>();
  const lastVerificationRequest = new Map<string, { seq: number; incremental: boolean }>();
  // Bug #7: handoffs blocked by the visibility gate, keyed by colony.
  // maybeWakeIdleCoordinator surfaces the channel-specific remedy in its
  // wake text (final branch immediately; incremental blocks stay queued
  // here until the next eligible coordinator wake) instead of letting
  // plain "unavailable" collapse into generic spawn/repair advice.
  const blockedVerifierHandoffs = new Map<string, { seq: number; channel: string; authorName: string }>();

  // Channel visibility is fail-closed and exact-match, mirroring read_board:
  // "main" is always readable; other channels require a subscription.
  function canReadChannel(colonyId: string, memberId: string, channel: string): boolean {
    return (
      channel === "main" ||
      (typeof db.getMemberChannels === "function" && db.getMemberChannels(colonyId, memberId).includes(channel))
    );
  }

  function blockedHandoffText(seq: number, channel: string, authorName: string): string {
    return `Auto-verifier cannot read handoff #${seq} on channel #${channel} (from @${authorName}): no verifier is subscribed to #${channel}, so verification was NOT requested and is NOT done. Subscribe a verifier to #${channel} via colony{action:"channel", op:"subscribe", channel:"${channel}", name:"verifier"}, spawn one with channels:["${channel}"], or have @${authorName} repost the handoff on #main. Do NOT call colony{action:"complete"} until a verifier posts PASS.`;
  }

  function clearBlockedIfMatches(colonyId: string, seq: number, authorName: string, incremental: boolean): void {
    const blocked = blockedVerifierHandoffs.get(colonyId);
    if (!blocked) return;
    // Same handoff verified, or a newer visible handoff supersedes it: the
    // same author reposted visibly, or a final verification covers all work.
    // A distinct author's earlier incremental block is preserved.
    if (blocked.seq === seq || (seq > blocked.seq && (blocked.authorName === authorName || !incremental))) {
      blockedVerifierHandoffs.delete(colonyId);
    }
  }

  // For a coordinator parked in colony_wait, postToBoard resolves its waiter
  // (in wakeMember) BEFORE maybeWakeIdleCoordinator gets to run the gate, so
  // the remedy must be attached here or it never reaches the coordinator.
  function blockedNoticeForPosts(
    colonyId: string,
    posts: BoardPostRow[],
    opts?: { doneSeqs?: ReadonlySet<number> },
  ): string | undefined {
    try {
      if (!deps.getAutoSpawnVerifier()) return undefined;
      if (typeof db.listMembers !== "function") return undefined;
      const members = db.listMembers(colonyId, false);
      if (hasFreshVerifierPass(db, colonyId, members)) return undefined;
      // Resolve author identity including killed members (mirrors
      // hasFreshVerifierPass): a killed custom-named verifier's FAIL must
      // still supersede, not just its PASS.
      const byName = new Map<string, MemberRow>();
      for (const m of db.listMembers(colonyId, true)) byName.set(m.name, m);
      for (const m of members) byName.set(m.name, m);
      const blockedSeq = blockedVerifierHandoffs.get(colonyId)?.seq;
      const verifiers = members.filter((m) => m.role === "verifier");
      const anyVerifierCanRead = (channel: string) =>
        AUTO_VERIFIER_CHANNELS.includes(channel) ||
        verifiers.some((m) => canReadChannel(colonyId, m.id, channel));
      const supersededAuthors = new Set<string>();
      for (let i = posts.length - 1; i >= 0; i--) {
        const post = posts[i];
        const author = byName.get(post.author_name);
        // A newer verifier verdict supersedes any older blocked handoff.
        if (isVerifierAuthor(post.author_name, author) && parseVerifierVerdict(post.body) !== undefined) {
          return undefined;
        }
        // Implicit done: a post the gate itself recorded as blocked counts
        // even without literal [done] text (e.g. mark_done-only handoffs
        // reaching colony_wait's immediate-return path, which has no flag).
        const isDone =
          isDoneHandoffText(post.body) ||
          (opts?.doneSeqs?.has(post.colony_seq) ?? false) ||
          post.colony_seq === blockedSeq;
        if (!isDone || author?.role !== "worker") continue;
        if (anyVerifierCanRead(post.channel)) {
          supersededAuthors.add(post.author_name);
          continue;
        }
        if (supersededAuthors.has(post.author_name)) continue;
        return blockedHandoffText(post.colony_seq, post.channel, post.author_name);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  // Per-colony in-flight marker so overlapping callers cannot both post [verify]
  // for the same latest post while the first request is still being delivered.
  const verificationRequestsInFlight = new Set<string>();

  function getLastWakeSeq(memberId: string): number {
    return lastWakeSeq.get(memberId) ?? 0;
  }

  function recordWakeSeq(memberId: string, seq: number): void {
    lastWakeSeq.set(memberId, Math.max(lastWakeSeq.get(memberId) ?? 0, seq));
  }

  function clearMemberWakeSeq(memberId: string): void {
    lastWakeSeq.delete(memberId);
  }

  function clearCoordinatorWakeSeq(): void {
    lastCoordinatorWakeSeq.clear();
  }

  function clearState(): void {
    lastCoordinatorWakeSeq.clear();
    lastWakeSeq.clear();
    autoVerifierSpawnAttempts.clear();
    lastVerificationRequest.clear();
    blockedVerifierHandoffs.clear();
    verificationRequestsInFlight.clear();
  }

  async function wakeMember(
    member: MemberRow,
    triggerPost: BoardPostRow,
    opts?: { isDoneHandoff?: boolean },
  ): Promise<void> {
    if (!(await ensureDispatchReady(member.colony_id))) return;

    // If member is parked on colony_wait in-process, resolve its waiter directly
    const waiter = waiters.get(member.id);
    if (waiter) {
      const matched = checkPendingWakePosts(db, member, waiter.sinceSeq, waiter.mentionsOnly);
      if (matched.length > 0) {
        const maxMatchedSeq = matched[matched.length - 1].colony_seq;
        // Resolving must be unconditional: a fallible DB/emit call below must never
        // leave the promise parked after the entry is removed from the map.
        try {
          db.setMemberState(member.id, "working");
          recordWakeSeq(member.id, maxMatchedSeq);
          if (!waiter.mentionsOnly) {
            db.advanceReadCursor(member.id, maxMatchedSeq);
          }
          emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
        } catch (err) {
          // Best-effort bookkeeping: the wake still delivers the matched posts.
          console.warn(
            `[opencode-colony] wake bookkeeping failed for @${member.name}:`,
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          waiters.delete(member.id);
          const handoff =
            member.role === "coordinator"
              ? blockedNoticeForPosts(
                  member.colony_id,
                  matched,
                  opts?.isDoneHandoff ? { doneSeqs: new Set([triggerPost.colony_seq]) } : undefined,
                )
              : undefined;
          waiter.resolve({ posts: matched, ...(handoff ? { handoff } : {}) });
        }
        return;
      }
      // If the waiter did not match the trigger post (e.g. unsubscribed channel or not mentioned),
      // do not fall through to session.prompt to avoid double-waking a parked member.
      console.warn(
        `[opencode-colony] colony ${member.colony_id}: #${triggerPost.colony_seq} by @${triggerPost.author_name} targeted parked member @${member.name} (wake=${waiter.mentionsOnly ? "mentions" : "any"}, wait_since=${waiter.sinceSeq}, last_read=${member.last_read_seq}) but matched 0 posts`,
      );
      return;
    }

    // Never inject [COLONY BOARD WAKE-UP] prompts into the user's coordinator chat.
    // When @coordinator is parked in colony_wait, the waiter branch above wakes it silently.
    if (member.role === "coordinator") {
      return;
    }

    const fresh = db.getMemberById(member.id);
    const effectiveWakeSeq = Math.max(fresh?.last_read_seq ?? 0, getLastWakeSeq(member.id));
    if (!fresh || fresh.state === "killed" || fresh.state === "working" || effectiveWakeSeq >= triggerPost.colony_seq) {
      return;
    }
    if (!isColonyDispatchReady(fresh.colony_id)) return;

    // Medium 7: channel-isolated fallback feed (no cross-channel leaks)
    const isGlobal = fresh.role === "monitor" || fresh.role === "narrator";
    const memberChannels = isGlobal ? "*" : db.getMemberChannels(fresh.colony_id, fresh.id);
    const { posts } = db.getPostsPage(fresh.colony_id, effectiveWakeSeq, 25, memberChannels);
    if (posts.length === 0) return;
    const lastSeq = posts[posts.length - 1].colony_seq;

    const feed = posts
      .map((p) => `[#${p.colony_seq} #${p.channel}] @${p.author_name}:\n${p.body}`)
      .join("\n\n");

    const promptText = [
      `[COLONY BOARD WAKE-UP for @${fresh.name} — Colony ${fresh.colony_id}]`,
      `New board traffic:`,
      feed,
      ``,
      `Act on your assignment and report via \`post_message\`.`,
    ].join("\n");

    // Final durable readiness/liveness check BEFORE mutating member state or
    // advancing wake bookkeeping: a dirty flip between the initial check and
    // here must leave the member's previous state and wake seq untouched.
    let dispatchReady = false;
    try {
      dispatchReady = isColonyDispatchReady(fresh.colony_id);
    } catch {
      dispatchReady = false;
    }
    const dispatchMember = db.getMemberById(fresh.id);
    if (
      !dispatchReady ||
      !dispatchMember ||
      dispatchMember.state === "killed" ||
      dispatchMember.state === "stopped"
    ) {
      return;
    }
    db.setMemberState(fresh.id, "working");
    emitColonyChanged({ colonyId: fresh.colony_id, reason: "member_state", handle: fresh.name });
    try {
      await deps.promptSession(
        {
          sessionID: fresh.session_id,
          text: promptText,
          delivery: "queue",
        },
        fresh.colony_id,
      );
      if (!isMemberLiveForDispatch(fresh.id, fresh.colony_id)) return;
      recordWakeSeq(fresh.id, lastSeq);
      db.advanceReadCursor(fresh.id, lastSeq);
    } catch (err) {
      // Late rejection after eviction/teardown is a no-op: never revive or
      // emit stale state for a terminal colony or killed member.
      if (!isMemberLiveForDispatch(fresh.id, fresh.colony_id)) return;
      // Reset state to waiting on prompt failure so member is not stuck in working and can re-deliver
      db.setMemberState(fresh.id, "waiting", {
        error: err instanceof Error ? err.message : String(err),
      });
      emitColonyChanged({ colonyId: fresh.colony_id, reason: "member_state", handle: fresh.name });
      throw err;
    }
  }

  async function maybeWakePendingMember(memberId: string): Promise<boolean> {
    const fresh = db.getMemberById(memberId);
    if (!fresh || fresh.role === "coordinator" || fresh.state !== "waiting" || fresh.paused_quota === 1 || waiters.has(fresh.id)) {
      return false;
    }
    if (!(await ensureDispatchReady(fresh.colony_id))) return false;
    const effectiveWakeSeq = Math.max(fresh.last_read_seq, getLastWakeSeq(fresh.id));
    const pending = checkPendingWakePosts(db, fresh, effectiveWakeSeq, fresh.wake_mode !== "any");
    if (pending.length === 0) return false;
    await wakeMember(fresh, pending[pending.length - 1]);
    return true;
  }

  async function ensureVerifierForCompletedWork(
    colonyId: string,
    coord: MemberRow,
    latestPost: BoardPostRow,
    opts?: VerifyRequestOptions,
  ): Promise<"spawned" | "requested" | "in_progress" | "unavailable"> {
    if (!isColonyDispatchReady(colonyId)) {
      return "unavailable";
    }
    if (verificationRequestsInFlight.has(colonyId)) return "in_progress";
    verificationRequestsInFlight.add(colonyId);
    try {
    const incremental = Boolean(opts?.incremental);
    const doneWorkers = opts?.doneWorkers ?? [];
    const doneNames =
      doneWorkers.map((w) => w.name).join(", ") || latestPost.author_name;
    const isolatedWorkspaces = doneWorkers
      .filter((w) => w.workspace_mode === "share" || w.workspace_mode === "branch")
      .map((w) => `@${w.name} (${w.workspace_mode}: ${w.workspace_dir}${w.workspace_branch ? `, branch ${w.workspace_branch}` : ""})`);
    const workspaceHint =
      isolatedWorkspaces.length > 0
        ? ` Isolated worker workspaces to inspect directly: ${isolatedWorkspaces.join("; ")}.`
        : "";
    const openNames = (opts?.openWorkers ?? []).map((w) => w.name).join(", ");
    const liveVerifiers = db.listMembers(colonyId, false).filter((m) => m.role === "verifier");
    // Bug #7: never cite a handoff the verifier cannot read. `read_board`
    // filters by subscribed channels (getMemberChannels always includes
    // "main"), so a non-main handoff is visible only to verifiers actually
    // subscribed to its channel. Blocked requests return "unavailable"
    // before burning a spawn attempt or recording lastVerificationRequest.
    // Blocked handoffs are recorded in blockedVerifierHandoffs so the
    // coordinator wake in maybeWakeIdleCoordinator can ask for a
    // channel-subscribed verifier or a visible-channel handoff.
    const canVerifierReadHandoff = (memberId: string): boolean =>
      canReadChannel(colonyId, memberId, latestPost.channel);
    const markHandoffBlocked = () =>
      blockedVerifierHandoffs.set(colonyId, {
        seq: latestPost.colony_seq,
        channel: latestPost.channel,
        authorName: latestPost.author_name,
      });
    if (liveVerifiers.length === 0) {
      if (!AUTO_VERIFIER_CHANNELS.includes(latestPost.channel)) {
        markHandoffBlocked();
        return "unavailable";
      }
      const attempts = autoVerifierSpawnAttempts.get(colonyId) ?? 0;
      if (attempts >= MAX_AUTO_VERIFIER_SPAWNS) return "unavailable";
      autoVerifierSpawnAttempts.set(colonyId, attempts + 1);
      try {
        let verifierName = "verifier";
        if (db.getMemberByName(colonyId, verifierName)) {
          let n = 2;
          while (db.getMemberByName(colonyId, `verifier-${n}`)) n++;
          verifierName = `verifier-${n}`;
        }
        const brief = incremental
          ? [
              `You are the colony verifier. Completed worker track(s) ready for incremental verification: ${doneNames} (latest #${latestPost.colony_seq} from ${latestPost.author_name}); still in progress: ${openNames}.${workspaceHint}`,
              `Note in your report that you were spawned post-write (after worker [done] #${latestPost.colony_seq}). Start verifying the completed track(s) NOW — do not wait for remaining workers. Read the board with read_board, compare directly against worker handoff #${latestPost.colony_seq} plus git diff/timestamps, and run concrete checks.`,
              `Include a concise \`| Check | Result |\` Markdown table. Start with FAIL naming the owning @worker with exact file:line if you find issues, or lead with VERIFIED/OK (without leading PASS/FAIL) for an incremental summary to @${coord.name} (reserve final PASS until all worker tracks are complete).`,
              `Read-only: do not edit workspace files.`,
            ].join(" ")
          : [
              `You are the colony verifier. All worker tracks are complete (latest #${latestPost.colony_seq} from ${latestPost.author_name}).${workspaceHint}`,
              `Note in your report that you were spawned post-write (after worker [done] #${latestPost.colony_seq}). Verify completed worker output against the colony objective: read board with read_board, independently verify each finished track, compare directly against worker handoff #${latestPost.colony_seq} plus git diff/timestamps, and run concrete checks (tests/builds/file review).`,
              `Include a concise \`| Check | Result |\` Markdown table with leading PASS to @${coord.name} if all checks pass, or leading FAIL with exact file:line issues naming the responsible @worker.`,
              `Read-only: do not edit workspace files.`,
            ].join(" ");
        await deps.spawnVerifier({
          colonyId,
          caller: coord,
          name: verifierName,
          brief,
          channels: [...AUTO_VERIFIER_CHANNELS],
        });
        clearBlockedIfMatches(colonyId, latestPost.colony_seq, latestPost.author_name, incremental);
        lastVerificationRequest.set(colonyId, { seq: latestPost.colony_seq, incremental });
        return "spawned";
      } catch (err) {
        // Restore the previous attempt count so a failed spawn does not burn an attempt.
        if (attempts <= 0) autoVerifierSpawnAttempts.delete(colonyId);
        else autoVerifierSpawnAttempts.set(colonyId, attempts);
        console.warn("[opencode-colony] auto-spawn verifier failed:", err instanceof Error ? err.message : String(err));
        return "unavailable";
      }
    }

    // Bug #7 (existing verifier): only verifiers that can read the handoff
    // channel count. A working verifier that cannot see it must not defer
    // the request ("in_progress"), and a waiting verifier that cannot see
    // it must not be sent a [verify] citing its seq.
    const anyWorkingVerifier = liveVerifiers.some((m) => {
      const fresh = db.getMemberById(m.id) ?? m;
      return (fresh.state === "working" || m.state === "working") && canVerifierReadHandoff(m.id);
    });
    if (anyWorkingVerifier) return "in_progress";
    const waitingVerifier = liveVerifiers.find((m) => {
      const fresh = db.getMemberById(m.id) ?? m;
      return fresh.state === "waiting" && fresh.paused_quota !== 1 && canVerifierReadHandoff(m.id);
    });
    if (!waitingVerifier) {
      // Visibility-blocked only when NO live verifier can read the channel;
      // other unavailable reasons (none waiting, all paused) keep plain semantics.
      if (
        latestPost.channel !== "main" &&
        !liveVerifiers.some((m) => canVerifierReadHandoff(m.id))
      ) {
        markHandoffBlocked();
      }
      return "unavailable";
    }
    const fresh = db.getMemberById(waitingVerifier.id) ?? waitingVerifier;
    if (fresh.paused_quota === 1 || fresh.state === "stopped" || fresh.state === "killed") return "unavailable";
    const prevReq = lastVerificationRequest.get(colonyId);
    if (prevReq && prevReq.seq === latestPost.colony_seq && (incremental || !prevReq.incremental)) {
      return "in_progress";
    }
    if (incremental && hasIncrementalVerifierPostAfter(colonyId, latestPost.colony_seq, liveVerifiers)) {
      return "in_progress";
    }
    const verifyMsg = incremental
        ? `@${fresh.name} [verify] Incremental verification ready: ${latestPost.author_name} finished (#${latestPost.colony_seq}; completed: ${doneNames}; still open: ${openNames}).${workspaceHint} Verify the completed track(s) now with read_board, compare against your [baseline] (if captured) and worker handoff #${latestPost.colony_seq} plus git diff/timestamps, and run concrete checks — do not wait for remaining workers. Include a concise \`| Check | Result |\` table; start with FAIL to the owning @worker if issues are found, or VERIFIED/OK to @${coord.name} (reserve final PASS until all tracks are complete).`
        : `@${fresh.name} [verify] All worker tracks are complete (latest #${latestPost.colony_seq}).${workspaceHint} Independently verify completed worker output against the colony objective: read board with read_board, compare against your [baseline] (if captured) and worker handoff #${latestPost.colony_seq} plus git diff/timestamps, and run concrete checks. Include a concise \`| Check | Result |\` table with leading PASS to @${coord.name} or FAIL with exact file:line issues naming the responsible @worker.`;
    await postToBoard(
      colonyId,
      coord.name,
      "main",
      verifyMsg,
      new Set([coord.id]),
    );
    clearBlockedIfMatches(colonyId, latestPost.colony_seq, latestPost.author_name, incremental);
    lastVerificationRequest.set(colonyId, { seq: latestPost.colony_seq, incremental });
    return "requested";
    } catch (err) {
      console.warn("[opencode-colony] verification request failed:", err instanceof Error ? err.message : String(err));
      return "unavailable";
    } finally {
      verificationRequestsInFlight.delete(colonyId);
    }
  }

  function isBaselineVerifierPost(body: string): boolean {
    return /^\s*(?:@[a-zA-Z0-9._-]+\s+)*\[baseline\]/i.test(body);
  }

  function hasIncrementalVerifierPostAfter(colonyId: string, sinceSeq: number, liveVerifiers: MemberRow[]): boolean {
    if (typeof db.getPostsPage !== "function") return false;
    try {
      const byName = new Map<string, MemberRow>();
      if (typeof db.listMembers === "function") {
        for (const m of db.listMembers(colonyId, true)) byName.set(m.name, m);
      }
      for (const m of liveVerifiers) byName.set(m.name, m);

      let satisfied = false;
      let cursor = sinceSeq;
      while (true) {
        const page = db.getPostsPage(colonyId, cursor, 100, "*");
        if (!page || page.posts.length === 0) break;
        for (const post of page.posts) {
          const author = byName.get(post.author_name);
          if (!isVerifierAuthor(post.author_name, author)) continue;
          if (isBaselineVerifierPost(post.body)) continue;
          satisfied = parseVerifierVerdict(post.body) !== "FAIL";
        }
        const lastInPage = page.posts[page.posts.length - 1];
        if (!page.hasMore || lastInPage.colony_seq <= cursor) break;
        cursor = lastInPage.colony_seq;
      }
      return satisfied;
    } catch {
      return false;
    }
  }

  function findLatestDoneWorkerPost(
    colonyId: string,
    doneWorkers: MemberRow[],
    triggerPost?: BoardPostRow,
  ): BoardPostRow | undefined {
    if (doneWorkers.length === 0) return undefined;
    const doneNames = new Set(doneWorkers.map((w) => w.name));
    if (triggerPost && doneNames.has(triggerPost.author_name)) return triggerPost;
    const { posts } = db.getLatestPostsWindow(colonyId, 200);
    for (let i = posts.length - 1; i >= 0; i--) {
      if (doneNames.has(posts[i].author_name)) return posts[i];
    }
    return undefined;
  }

  // Bug #7 remedy path (channel subscribe of a verifier): re-run only the
  // verification gate for the latest done handoff. Unlike
  // maybeWakeIdleCoordinator this never prompts the coordinator (the caller
  // is already acting on the subscribe result) and is not suppressed merely
  // because the historical latest board post happens to be a monitor post.
  async function recheckVerifierAfterSubscribe(colonyId: string): Promise<void> {
    if (!isColonyDispatchReady(colonyId)) return;
    if (!deps.getAutoSpawnVerifier()) return;
    const members = db.listMembers(colonyId, false);
    const coord = members.find((m) => m.role === "coordinator");
    if (!coord) return;
    if (hasFreshVerifierPass(db, colonyId, members)) return;
    const nonCoord = members.filter(
      (m) => m.role !== "coordinator" && m.role !== "monitor" && m.role !== "narrator",
    );
    const workers = nonCoord.filter((m) => m.role === "worker");
    const doneWorkers = workers.filter((w) => w.track_status === "done");
    const openWorkers = workers.filter((w) => w.track_status === "open");
    if (doneWorkers.length === 0) return;
    const openPlanUnits = typeof db.getTaskCounts === "function" ? db.getTaskCounts(colonyId).open : 0;
    const allWorkDone = workers.length > 0 && workers.every((w) => w.track_status === "done") && openPlanUnits === 0;
    const incremental = !allWorkDone;
    if (incremental) {
      if (openWorkers.length === 0) return;
    } else if (nonCoord.some((m) => m.state === "working")) {
      return;
    }
    const donePost = findLatestDoneWorkerPost(colonyId, doneWorkers);
    if (!donePost) return;
    // A verifier verdict newer than this handoff (e.g. from a manually
    // requested verification ensure never recorded) already covers it;
    // subscribing must not re-request a duplicate [verify].
    if (typeof db.getLatestPostsWindow === "function") {
      try {
        const byName = new Map<string, MemberRow>();
        for (const m of db.listMembers(colonyId, true)) byName.set(m.name, m);
        for (const m of members) byName.set(m.name, m);
        const { posts } = db.getLatestPostsWindow(colonyId, 200);
        const verdictAfter = posts.some(
          (p) =>
            p.colony_seq > donePost.colony_seq &&
            isVerifierAuthor(p.author_name, byName.get(p.author_name)) &&
            parseVerifierVerdict(p.body) !== undefined,
        );
        if (verdictAfter) return;
      } catch {
        // Window unavailable: fall through to ensure's own dedupe guards.
      }
    }
    await ensureVerifierForCompletedWork(colonyId, coord, donePost, {
      incremental,
      doneWorkers,
      openWorkers: incremental ? openWorkers : [],
    });
  }

  async function maybeWakeIdleCoordinator(colonyId: string, triggerPost?: BoardPostRow): Promise<void> {
    if (!(await ensureDispatchReady(colonyId))) return;

    const members = db.listMembers(colonyId, false);
    const coord = members.find((m) => m.role === "coordinator");
    if (!coord) return;

    const latestPost = triggerPost ?? db.getLatestPost(colonyId);

    const nonCoord = members.filter(
      (m) => m.role !== "coordinator" && m.role !== "monitor" && m.role !== "narrator",
    );
    const anyWorking = nonCoord.some((m) => m.state === "working");
    const workers = nonCoord.filter((m) => m.role === "worker");
    const doneWorkers = workers.filter((w) => w.track_status === "done");
    const openWorkers = workers.filter((w) => w.track_status === "open");
    const allWorkersDone = workers.length > 0 && workers.every((w) => w.track_status === "done");
    const openPlanUnits = db.getTaskCounts(colonyId).open;
    const allWorkDone = allWorkersDone && openPlanUnits === 0;
    const latestAuthorMember = latestPost ? db.getMemberByName(colonyId, latestPost.author_name) : undefined;
    const isVerifierAuthorFlag = latestPost ? isVerifierAuthor(latestPost.author_name, latestAuthorMember) : false;
    const isVerifierReport = Boolean(
      latestPost && isVerifierAuthorFlag && parseVerifierVerdict(latestPost.body) !== undefined,
    );
    const isMonitorPost = latestPost?.author_name === "monitor";
    const hasFreshPass = hasFreshVerifierPass(db, colonyId, members);
    if (hasFreshPass) {
      // A PASS closes the verification cycle: allow a later work cycle to auto-verify again.
      autoVerifierSpawnAttempts.delete(colonyId);
    }

    if (
      deps.getAutoSpawnVerifier() &&
      allWorkDone &&
      !anyWorking &&
      !isVerifierReport &&
      !isMonitorPost &&
      !hasFreshPass
    ) {
      const verifyTargetPost =
        findLatestDoneWorkerPost(colonyId, doneWorkers, triggerPost) ??
        (latestPost && latestPost.author_name !== coord.name ? latestPost : undefined) ??
        latestPost;
      if (verifyTargetPost) {
        const outcome = await ensureVerifierForCompletedWork(colonyId, coord, verifyTargetPost, {
          incremental: false,
          doneWorkers,
          openWorkers: [],
        });
        if (outcome === "spawned" || outcome === "requested" || outcome === "in_progress") return;
      }
    } else if (
      deps.getAutoSpawnVerifier() &&
      !allWorkDone &&
      doneWorkers.length > 0 &&
      openWorkers.length > 0 &&
      !isVerifierReport &&
      !isMonitorPost &&
      !hasFreshPass
    ) {
      const donePost = findLatestDoneWorkerPost(colonyId, doneWorkers, triggerPost);
      if (donePost) {
        // Bug #7: a visibility-blocked incremental outcome is recorded in
        // blockedVerifierHandoffs and surfaced at the next eligible
        // coordinator wake below (or the final verification attempt).
        await ensureVerifierForCompletedWork(colonyId, coord, donePost, {
          incremental: true,
          doneWorkers,
          openWorkers,
        });
      }
    }

    // ensureVerifierForCompletedWork above may await a verifier spawn or a
    // board post; completion can run during that await. Never continue into
    // a coordinator wake (state change + handoff prompt) for a colony that
    // is no longer running.
    if (!isColonyDispatchReady(colonyId)) return;

    if (!latestPost) return;

    const coordWaiter = waiters.get(coord.id);
    if ((!coordWaiter && coord.state !== "waiting") || coord.paused_quota === 1) {
      return;
    }

    const prevCoordinatorWakeSeq = lastCoordinatorWakeSeq.get(colonyId) ?? 0;
    const effectiveSinceSeq = Math.max(coord.last_read_seq, prevCoordinatorWakeSeq);
    if (effectiveSinceSeq >= latestPost.colony_seq) {
      return;
    }

    const isCoordinatorExplicitHandoffPost = (post: BoardPostRow): boolean => {
      if (post.author_name === coord.name) return false;
      let postMentions: string[] = [];
      try {
        postMentions = JSON.parse(post.mentions_json || "[]") as string[];
      } catch {
        postMentions = [];
      }
      if (!postMentions.includes(coord.name)) return false;
      return (
        /\[done\]|\[blocked\]|\[question\]/i.test(post.body) ||
        parseVerifierVerdict(post.body) !== undefined
      );
    };

    const isLatestByCoord = latestPost.author_name === coord.name;
    let parsedMentions: string[] = [];
    try {
      parsedMentions = JSON.parse(latestPost.mentions_json || "[]") as string[];
    } catch {
      parsedMentions = [];
    }
    const mentionsCoord = parsedMentions.includes(coord.name);
    const isExplicitHandoff = isCoordinatorExplicitHandoffPost(latestPost);

    const isMonitorCoordinatorStall =
      !isLatestByCoord && isMonitorPost && (mentionsCoord || latestPost.is_all === 1);

    // Keep mid-flight suppression while any non-coord member is still working.
    // Once !anyWorking, also scan unread posts since effectiveSinceSeq so an earlier
    // [done]/[blocked]/[question]/verdict handoff to @coordinator is not masked by a
    // later sibling post that did not mention @coordinator.
    let hasUnreadExplicitHandoff = isExplicitHandoff;
    let highestScannedSeq = latestPost.colony_seq;
    if (!anyWorking && !hasUnreadExplicitHandoff) {
      try {
        let cursor = effectiveSinceSeq;
        while (true) {
          const page = db.getPostsPage(colonyId, cursor, 100, "*");
          if (page.posts.length === 0) break;
          const lastInPage = page.posts[page.posts.length - 1];
          highestScannedSeq = Math.max(highestScannedSeq, lastInPage.colony_seq);
          if (page.posts.some((p) => isCoordinatorExplicitHandoffPost(p))) {
            hasUnreadExplicitHandoff = true;
            break;
          }
          if (!page.hasMore || lastInPage.colony_seq >= latestPost.colony_seq) break;
          cursor = lastInPage.colony_seq;
        }
      } catch (err) {
        console.warn(
          "[opencode-colony] maybeWakeIdleCoordinator unread handoff scan failed:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    const shouldWake =
      (!isLatestByCoord && !isMonitorPost && !anyWorking && (allWorkersDone || isVerifierReport)) ||
      isMonitorCoordinatorStall ||
      (!anyWorking && hasUnreadExplicitHandoff);
    if (!shouldWake) return;

    const wakeTargetSeq = Math.max(latestPost.colony_seq, highestScannedSeq);
    const prevReadSeq = coord.last_read_seq;

    const completeReady = hasFreshPass && allWorkDone && !anyWorking;
    let blockedHandoff = blockedVerifierHandoffs.get(colonyId);
    if (blockedHandoff) {
      // Revalidate before display: branches that skip ensure (verifier
      // reports, monitor posts) must not surface a remedy that manual
      // fixes (subscribe/spawn + verdict) have already made false. Re-query
      // members: the snapshot above predates the awaited ensure pass, which
      // may have spawned a verifier that can now read the channel.
      const freshMembers = typeof db.listMembers === "function" ? db.listMembers(colonyId, false) : members;
      const anyVerifierCanReadBlocked = freshMembers.some(
        (m) => m.role === "verifier" && canReadChannel(colonyId, m.id, blockedHandoff!.channel),
      );
      if (hasFreshPass || isVerifierReport || anyVerifierCanReadBlocked) {
        blockedVerifierHandoffs.delete(colonyId);
        blockedHandoff = undefined;
      }
    }

    const handoffText = completeReady
      ? `All colony members finished (latest #${latestPost.colony_seq} from @${latestPost.author_name}). Read board updates since #${prevReadSeq} with read_board, post [done] <summary> (no @), call colony{action:"complete"} BEFORE writing your final user reply so the workspace releases immediately, and then present the final summary to the user.`
      : blockedHandoff
        ? blockedHandoffText(blockedHandoff.seq, blockedHandoff.channel, blockedHandoff.authorName) +
          (blockedHandoff.seq !== latestPost.colony_seq
            ? ` Also call read_board(since: ${prevReadSeq}) to review board updates through #${latestPost.colony_seq}.`
            : "")
        : allWorkDone && !anyWorking && !hasFreshPass && !isVerifierReport
        ? `Colony handoff ready on board (latest #${latestPost.colony_seq} from @${latestPost.author_name}). Verification is NOT done: no verifier PASS yet. Call read_board(since: ${prevReadSeq}) to review, spawn or repair a verifier (@verifier) to independently verify worker output, and do NOT call colony{action:"complete"} until a verifier posts PASS.`
        : allWorkersDone && openPlanUnits > 0 && !anyWorking
          ? `Batch finished (latest #${latestPost.colony_seq} from @${latestPost.author_name}), with ${openPlanUnits} plan unit(s) still open. Call read_board(since: ${prevReadSeq}) to review and assign the remaining open units.`
          : `Colony handoff ready on board (latest #${latestPost.colony_seq} from @${latestPost.author_name}). Call read_board(since: ${prevReadSeq}) to review and coordinate next steps or complete the colony.`;
    // Consumed once: a still-blocked handoff is re-recorded by the next
    // ensureVerifierForCompletedWork attempt before any later wake text.
    if (blockedHandoff) blockedVerifierHandoffs.delete(colonyId);

    // Final durable readiness/liveness check BEFORE mutating coordinator state
    // (working / wake seq / read cursor): a dirty flip after the earlier check
    // must leave state and wake seq untouched.
    let finalReady = false;
    try {
      finalReady = isColonyDispatchReady(colonyId);
    } catch {
      finalReady = false;
    }
    const finalCoord = db.getMemberById(coord.id);
    const finalCoordLive =
      !!finalCoord && finalCoord.state !== "killed" && finalCoord.state !== "stopped";

    if (coordWaiter) {
      // Resolve unconditionally even when not ready (aborted) so the waiter is
      // never orphaned, but never mutate state/wake seq when not ready.
      if (!finalReady || !finalCoordLive) {
        waiters.delete(coord.id);
        coordWaiter.resolve({ posts: [], aborted: true });
        return;
      }
      lastCoordinatorWakeSeq.set(colonyId, wakeTargetSeq);
      db.setMemberState(coord.id, "working");
      emitColonyChanged({ colonyId, reason: "member_state", handle: coord.name });
      let posts: BoardPostRow[] = [latestPost];
      // Resolving must be unconditional: if the read cursor or posts query throws,
      // still hand off with the best payload available instead of orphaning the wait.
      try {
        const unread = db
          .getPostsPage(colonyId, coordWaiter.sinceSeq, 50, "*")
          .posts.filter((p) => p.author_name !== coord.name);
        if (unread.length > 0) posts = unread;
        recordWakeSeq(coord.id, wakeTargetSeq);
        db.advanceReadCursor(coord.id, wakeTargetSeq);
      } catch (err) {
        // Best-effort bookkeeping: the handoff still reaches the coordinator.
        console.warn(
          `[opencode-colony] coordinator wake bookkeeping failed for @${coord.name}:`,
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        waiters.delete(coord.id);
        coordWaiter.resolve({ posts, handoff: handoffText });
      }
      return;
    }

    if (!finalReady || !finalCoordLive) {
      return;
    }
    lastCoordinatorWakeSeq.set(colonyId, wakeTargetSeq);
    db.setMemberState(coord.id, "working");
    emitColonyChanged({ colonyId, reason: "member_state", handle: coord.name });

    try {
      await deps.promptSession(
        {
          sessionID: coord.session_id,
          text: handoffText,
          delivery: "queue",
        },
        colonyId,
      );
      if (!isMemberLiveForDispatch(coord.id, colonyId)) return;
      db.advanceReadCursor(coord.id, wakeTargetSeq);
    } catch (err) {
      // Late rejection after eviction/teardown must not emit stale state or
      // mutate a terminal colony's coordinator.
      if (!isMemberLiveForDispatch(coord.id, colonyId)) return;
      lastCoordinatorWakeSeq.set(colonyId, prevCoordinatorWakeSeq);
      db.setMemberState(coord.id, "waiting", {
        error: err instanceof Error ? err.message : String(err),
      });
      emitColonyChanged({ colonyId, reason: "member_state", handle: coord.name });
    }
  }

  async function postToBoard(
    colonyId: string,
    authorName: string,
    channel: string,
    text: string,
    excludeMemberIds?: Set<string>,
    opts?: { isDoneHandoff?: boolean },
  ): Promise<BoardPostRow> {
    const ch = db.getChannel(colonyId, channel);
    if (!ch) throw new Error(`Unknown channel "#${channel}".`);
    if (ch.archived) throw new Error(`Channel "#${channel}" is archived.`);
    const canonicalChannel = ch.name;

    // Medium 6: Channel isolation check on postToBoard
    const author = db.getMemberByName(colonyId, authorName);
    if (author) {
      const isGlobal = author.role === "coordinator" || author.role === "monitor" || author.role === "narrator";
      if (!isGlobal && canonicalChannel !== "main") {
        const authorChannels = db.getMemberChannels(colonyId, author.id);
        if (!authorChannels.includes(canonicalChannel)) {
          throw new Error(`Member @${authorName} is not subscribed to channel "#${channel}".`);
        }
      }
    }

    const parsed = parseMentionsFromText(text);
    const colonyMembers =
      typeof db.listMembers === "function" ? db.listMembers(colonyId, true) : [];
    const resolvedMentions =
      colonyMembers.length > 0
        ? filterKnownMentions(parsed.memberMentions, colonyMembers)
        : parsed.memberMentions;
    const post = db.addPost({
      colonyId,
      authorName,
      channel: canonicalChannel,
      mentions: resolvedMentions,
      channelMentions: parsed.channelMentions,
      isAll: parsed.isAll,
      body: text,
    });
    emitColonyChanged({
      colonyId,
      reason: "board_post",
      seq: post.colony_seq,
      handle: authorName,
    });

    const targets = resolveWakeTargets(db, colonyId, authorName, canonicalChannel, parsed);
    const isMonitorAuthor = authorName === "monitor";
    for (const target of targets) {
      if (excludeMemberIds?.has(target.id)) continue;
      // RT-M5: Monitor nudges bypass paused_quota so stall breaks can proceed
      if (target.paused_quota === 1 && !isMonitorAuthor) continue;
      try {
        await wakeMember(target, post, opts);
      } catch {
        // Wake error recorded on member if needed
      }
    }

    return post;
  }

  return {
    wakeMember,
    recheckVerifierAfterSubscribe,
    blockedNoticeForPosts,
    maybeWakePendingMember,
    ensureVerifierForCompletedWork,
    maybeWakeIdleCoordinator,
    postToBoard,
    getLastWakeSeq,
    recordWakeSeq,
    clearMemberWakeSeq,
    clearCoordinatorWakeSeq,
    clearState,
  };
}
