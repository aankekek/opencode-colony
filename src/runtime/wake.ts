import type { ColonyBoardDB } from "../storage/db.js";
import {
  checkPendingWakePosts,
  filterKnownMentions,
  parseMentionsFromText,
  resolveWakeTargets,
} from "../core/mentions.js";
import { hasFreshVerifierPass, isVerifierAuthor } from "./monitor.js";
import { parseVerifierVerdict } from "../core/verdict.js";
import type { ColonyChangedEvent } from "../bridge/rpc.js";
import type { BoardPostRow, MemberRow } from "../types.js";

const MAX_AUTO_VERIFIER_SPAWNS = 3;

export interface WaiterEntry {
  resolve: (res: { posts: BoardPostRow[]; aborted?: boolean; handoff?: string }) => void;
  sinceSeq: number;
  mentionsOnly: boolean;
}

export interface WakeControllerDeps {
  db: ColonyBoardDB;
  getAutoSpawnVerifier: () => boolean;
  waiters: Map<string, WaiterEntry>;
  promptSession: (args: { sessionID: string; text: string; delivery?: "queue" }) => Promise<unknown>;
  emitColonyChanged: (event: ColonyChangedEvent) => void;
  spawnVerifier: (args: { colonyId: string; caller: MemberRow; name: string; brief: string }) => Promise<unknown>;
}

export interface VerifyRequestOptions {
  incremental?: boolean;
  doneWorkers?: MemberRow[];
  openWorkers?: MemberRow[];
}

export interface WakeController {
  wakeMember: (member: MemberRow, triggerPost: BoardPostRow) => Promise<void>;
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
  ) => Promise<BoardPostRow>;
  getLastWakeSeq: (memberId: string) => number;
  recordWakeSeq: (memberId: string, seq: number) => void;
  clearMemberWakeSeq: (memberId: string) => void;
  clearCoordinatorWakeSeq: () => void;
  clearState: () => void;
}

export function createWakeController(deps: WakeControllerDeps): WakeController {
  const { db, waiters, emitColonyChanged } = deps;
  const lastCoordinatorWakeSeq = new Map<string, number>();
  const lastWakeSeq = new Map<string, number>();
  const autoVerifierSpawnAttempts = new Map<string, number>();
  const lastVerificationRequest = new Map<string, { seq: number; incremental: boolean }>();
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
    verificationRequestsInFlight.clear();
  }

  async function wakeMember(member: MemberRow, triggerPost: BoardPostRow): Promise<void> {
    const colony = db.getColony(member.colony_id);
    if (!colony || colony.status !== "running") return;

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
          waiter.resolve({ posts: matched });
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

    db.setMemberState(fresh.id, "working");
    emitColonyChanged({ colonyId: fresh.colony_id, reason: "member_state", handle: fresh.name });
    try {
      await deps.promptSession({
        sessionID: fresh.session_id,
        text: promptText,
        delivery: "queue",
      });
      recordWakeSeq(fresh.id, lastSeq);
      db.advanceReadCursor(fresh.id, lastSeq);
    } catch (err) {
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
    const colony = db.getColony(fresh.colony_id);
    if (!colony || colony.status !== "running") return false;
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
    if (liveVerifiers.length === 0) {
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
        });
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

    const anyWorkingVerifier = liveVerifiers.some(
      (m) => db.getMemberById(m.id)?.state === "working" || m.state === "working",
    );
    if (anyWorkingVerifier) return "in_progress";
    const waitingVerifier = liveVerifiers.find((m) => {
      const fresh = db.getMemberById(m.id) ?? m;
      return fresh.state === "waiting";
    });
    if (!waitingVerifier) return "unavailable";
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

  async function maybeWakeIdleCoordinator(colonyId: string, triggerPost?: BoardPostRow): Promise<void> {
    const colony = db.getColony(colonyId);
    if (!colony || colony.status !== "running") return;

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

    const findLatestDoneWorkerPost = (): BoardPostRow | undefined => {
      if (doneWorkers.length === 0) return undefined;
      const doneNames = new Set(doneWorkers.map((w) => w.name));
      if (triggerPost && doneNames.has(triggerPost.author_name)) return triggerPost;
      const { posts } = db.getLatestPostsWindow(colonyId, 200);
      for (let i = posts.length - 1; i >= 0; i--) {
        if (doneNames.has(posts[i].author_name)) return posts[i];
      }
      return undefined;
    };

    if (
      deps.getAutoSpawnVerifier() &&
      allWorkDone &&
      !anyWorking &&
      !isVerifierReport &&
      !isMonitorPost &&
      !hasFreshPass
    ) {
      const verifyTargetPost =
        findLatestDoneWorkerPost() ??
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
      const donePost = findLatestDoneWorkerPost();
      if (donePost) {
        await ensureVerifierForCompletedWork(colonyId, coord, donePost, {
          incremental: true,
          doneWorkers,
          openWorkers,
        });
      }
    }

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
    lastCoordinatorWakeSeq.set(colonyId, wakeTargetSeq);
    db.setMemberState(coord.id, "working");
    emitColonyChanged({ colonyId, reason: "member_state", handle: coord.name });

    const completeReady = hasFreshPass && allWorkDone && !anyWorking;

    const handoffText = completeReady
      ? `All colony members finished (latest #${latestPost.colony_seq} from @${latestPost.author_name}). Read board updates since #${prevReadSeq} with read_board, post [done] <summary> (no @), call colony{action:"complete"} BEFORE writing your final user reply so the workspace releases immediately, and then present the final summary to the user.`
      : allWorkDone && !anyWorking && !hasFreshPass && !isVerifierReport
        ? `Colony handoff ready on board (latest #${latestPost.colony_seq} from @${latestPost.author_name}). Verification is NOT done: no verifier PASS yet. Call read_board(since: ${prevReadSeq}) to review, spawn or repair a verifier (@verifier) to independently verify worker output, and do NOT call colony{action:"complete"} until a verifier posts PASS.`
        : allWorkersDone && openPlanUnits > 0 && !anyWorking
          ? `Batch finished (latest #${latestPost.colony_seq} from @${latestPost.author_name}), with ${openPlanUnits} plan unit(s) still open. Call read_board(since: ${prevReadSeq}) to review and assign the remaining open units.`
          : `Colony handoff ready on board (latest #${latestPost.colony_seq} from @${latestPost.author_name}). Call read_board(since: ${prevReadSeq}) to review and coordinate next steps or complete the colony.`;

    if (coordWaiter) {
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

    try {
      await deps.promptSession({
        sessionID: coord.session_id,
        text: handoffText,
        delivery: "queue",
      });
      db.advanceReadCursor(coord.id, wakeTargetSeq);
    } catch (err) {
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
        await wakeMember(target, post);
      } catch {
        // Wake error recorded on member if needed
      }
    }

    return post;
  }

  return {
    wakeMember,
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
