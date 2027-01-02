import { isColonyDispatchReadyFor, type ColonyBoardDB } from "../storage/db.js";
import type { BoardPostRow, MemberRow } from "../types.js";
import { parseVerifierVerdict } from "../core/verdict.js";

export interface MonitorConfig {
  stallTimeoutMs: number;
  monitorIntervalMs: number;
  /** Worker cap used by the coverage nudge. Defaults to 10 when omitted. */
  maxWorkers?: number;
}

export function isVerifierAuthor(authorName: string, member?: MemberRow): boolean {
  if (member) return member.role === "verifier";
  // Legacy board rows may predate the member record. Only then fall back to
  // the reserved verifier naming pattern.
  return authorName === "verifier" || /^verifier(-\d+)?$/i.test(authorName);
}

export function isPassAcknowledgementPost(body: string): boolean {
  return (
    /\bPASS\b[\s\S]{0,40}acknowledg|acknowledg[\s\S]{0,40}\bPASS\b|no further action|no action open/i.test(body) &&
    !/\[fixed\]|\bfixed\b|\bpatched\b|\bupdated\b|\bimplemented\b/i.test(body)
  );
}

export function hasFreshVerifierPass(db: ColonyBoardDB, colonyId: string, members?: MemberRow[]): boolean {
  const byName = new Map<string, MemberRow>();
  // Resolve roles across ALL members including killed ones (rowid ASC, so the
  // latest row for a name wins): a killed custom-named verifier's PASS must
  // still count even though callers pass only live members.
  if (typeof db.listMembers === "function") {
    for (const m of db.listMembers(colonyId, true)) byName.set(m.name, m);
  }
  // Explicitly passed members (live list or test stubs) take precedence.
  if (members) {
    for (const m of members) byName.set(m.name, m);
  }

  // Walk the board newest-first in pages until one post decides the question.
  // A single bounded window used to make an older PASS invisible behind a
  // talkative coordinator tail, so the monitor nudged for verification that
  // had already happened.
  const PAGE = 200;
  let posts = db.getLatestPostsWindow(colonyId, PAGE).posts;

  while (true) {
    for (let i = posts.length - 1; i >= 0; i--) {
      const post = posts[i];
      const member = byName.get(post.author_name);
      if (isVerifierAuthor(post.author_name, member)) {
        const verdict = parseVerifierVerdict(post.body);
        if (verdict === "FAIL") return false;
        if (verdict === "PASS") return true;
        continue;
      }
      // Bug #6: skip only genuine system posts; a member owns the handle in
      // legacy rows, and byName includes killed members.
      if (post.author_name === "system" && !member) continue;
      if (post.author_name === "monitor" || post.author_name === "narrator") continue;
      if (member?.role === "monitor" || member?.role === "narrator") continue;
      if (member?.role === "coordinator" || post.author_name === "coordinator") continue;
      if (isPassAcknowledgementPost(post.body)) continue;
      return false;
    }

    if (posts.length < PAGE) return false;
    const older = db.getPostsBefore(colonyId, posts[0].colony_seq, PAGE);
    if (older.posts.length === 0) return false;
    posts = older.posts;
  }
}

export function buildVerificationIncompleteNudge(colonyId: string, verifier?: MemberRow): string {
  if (verifier) {
    return `@coordinator [stall] Colony '${colonyId}' is idle with all tracks done, but verification is incomplete: @${verifier.name} exists (state: ${verifier.state}) and has not posted PASS. Repair or await the verifier, and do not mark the colony complete until it posts PASS.`;
  }
  return `@coordinator [stall] Colony '${colonyId}' is idle with all tracks done, but verification is incomplete: no live verifier exists. Spawn a verifier to independently verify the finished work, and do not mark the colony complete until it posts PASS.`;
}

function safeParseMentions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Board-truth check for an unanswered @mention: returns the newest waiting/stopped
 * non-coordinator member whose latest @mention post has seq > its last_post_seq.
 * Judges from board posts rather than wait_since (which moves past failed turns).
 */
export function findUnansweredMentionTarget(
  members: MemberRow[],
  posts: BoardPostRow[],
  opts?: { now?: number; stallTimeoutMs?: number },
): { member: MemberRow; mentionPost: BoardPostRow } | undefined {
  const latestPostSeqByAuthor = new Map<string, number>();
  for (const p of posts) {
    if (p.author_name === "monitor" || p.author_name === "narrator") continue;
    latestPostSeqByAuthor.set(p.author_name, Math.max(latestPostSeqByAuthor.get(p.author_name) ?? 0, p.colony_seq));
  }

  const now = opts?.now ?? Date.now();
  const hasLiteralVerifier = members.some((m) => m.name === "verifier");
  const candidates = members.filter(
    (m) =>
      m.role !== "coordinator" &&
      m.role !== "monitor" &&
      m.role !== "narrator" &&
      (m.state === "waiting" ||
        m.state === "stopped" ||
        (m.state === "working" &&
          typeof opts?.stallTimeoutMs === "number" &&
          now - m.last_active_at >= opts.stallTimeoutMs)),
  );
  if (candidates.length === 0) return undefined;

  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i];
    if (p.author_name === "monitor" || p.author_name === "narrator") continue;
    const mentions = safeParseMentions(p.mentions_json);
    if (mentions.length === 0) continue;

    for (const m of candidates) {
      if (p.author_name === m.name) continue;
      const isMentioned =
        mentions.includes(m.name) ||
        (m.group_prefix !== null && mentions.includes(m.group_prefix)) ||
        (!hasLiteralVerifier && m.role === "verifier" && mentions.includes("verifier"));
      if (!isMentioned) continue;
      const memberLastPostSeq = Math.max(m.last_post_seq ?? 0, latestPostSeqByAuthor.get(m.name) ?? 0);
      if (p.colony_seq > memberLastPostSeq) {
        return { member: m, mentionPost: p };
      }
    }
  }
  return undefined;
}

/**
 * Inspects active (non-archived) non-main channels for a post whose waiting or
 * stopped subscribers have not yet read it.
 */
export function findChannelStall(
  db: ColonyBoardDB,
  colonyId: string,
  members: MemberRow[],
  posts: BoardPostRow[],
): { channel: string; post: BoardPostRow; waitingSubscribers: string[] } | undefined {
  if (typeof db.listChannels !== "function" || typeof db.getMemberChannels !== "function") {
    return undefined;
  }

  const activeChannels = db
    .listChannels(colonyId)
    .filter((ch) => !ch.archived && ch.name !== "main");
  if (activeChannels.length === 0) return undefined;

  const candidateMembers = members.filter(
    (m) =>
      m.role !== "coordinator" &&
      m.role !== "monitor" &&
      m.role !== "narrator" &&
      (m.state === "waiting" || m.state === "stopped"),
  );
  if (candidateMembers.length === 0) return undefined;

  const memberChannels = new Map<string, string[]>();
  const getChannels = (memberId: string): string[] => {
    let list = memberChannels.get(memberId);
    if (!list) {
      list = db.getMemberChannels(colonyId, memberId);
      memberChannels.set(memberId, list);
    }
    return list;
  };

  let best: { channel: string; post: BoardPostRow; waitingSubscribers: string[] } | undefined;

  for (const ch of activeChannels) {
    let latestChannelPost: BoardPostRow | undefined;
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i];
      if (p.channel !== ch.name) continue;
      if (p.author_name === "monitor" || p.author_name === "narrator") continue;
      if (!latestChannelPost || p.colony_seq > latestChannelPost.colony_seq) {
        latestChannelPost = p;
      }
    }
    if (!latestChannelPost) continue;

    const waitingSubscribers: string[] = [];
    for (const m of candidateMembers) {
      if (m.name === latestChannelPost.author_name) continue;
      if (m.last_read_seq >= latestChannelPost.colony_seq) continue;
      if (!getChannels(m.id).includes(ch.name)) continue;
      waitingSubscribers.push(m.name);
    }

    if (waitingSubscribers.length > 0 && (!best || latestChannelPost.colony_seq > best.post.colony_seq)) {
      best = {
        channel: ch.name,
        post: latestChannelPost,
        waitingSubscribers,
      };
    }
  }

  return best;
}

export function startStallMonitor(
  db: ColonyBoardDB,
  config: MonitorConfig,
  onPost: (colonyId: string, authorName: string, channel: string, text: string) => Promise<BoardPostRow>,
): () => void {
  const inFlightColonies = new Set<string>();
  // Tracks posts that have been issued but not yet settled by the real post,
  // independently of the race timeout. Prevents a later tick from starting a
  // second nudge while a slow post is still pending.
  const pendingPosts = new Set<string>();
  // Last coverage nudge per colony: the board seq it was based on and how many
  // plan units were still unassigned then. Bounded by the active colonies.
  const lastCoverage = new Map<string, { seq: number; open: number }>();
  // Tracks the last unanswered @mention we directly re-pinged per colony so the
  // next stalled tick escalates to @coordinator instead of re-pinging forever.
  const pingedUnanswered = new Map<string, { memberName: string; mentionSeq: number }>();
  const postTimeoutMs = Math.max(100, Math.min(config.monitorIntervalMs, 15_000));
  const maxWorkers = config.maxWorkers ?? 10;

  const timer = setInterval(async () => {
    try {
      const now = Date.now();
      const activeColonyIds = new Set<string>();
      for (const colony of db.getActiveColonies()) {
        // Authoritative dispatch-readiness gate: pending/failed/fenced
        // initialization, missing live coordinator, or unconfirmed host state
        // (host_state_dirty) must never be nudged or trigger coordinator wakes.
        if (!isColonyDispatchReadyFor(db, colony.id, colony)) {
          lastCoverage.delete(colony.id);
          pingedUnanswered.delete(colony.id);
          continue;
        }
        activeColonyIds.add(colony.id);
        if (colony.status !== "running") {
          lastCoverage.delete(colony.id);
          pingedUnanswered.delete(colony.id);
          continue;
        }
        if (colony.owner_pid && colony.owner_pid !== process.pid) continue;
        if (inFlightColonies.has(colony.id) || pendingPosts.has(colony.id)) continue;

        inFlightColonies.add(colony.id);
        try {
          const members = db.listMembers(colony.id, false);
          if (members.length === 0) continue;

          // If any member is actively working, check if it's stuck beyond stallTimeoutMs
          const workingMembers = members.filter((m) => m.state === "working");
          if (workingMembers.length > 0) {
            const stuck = workingMembers.some((m) => now - m.last_active_at >= config.stallTimeoutMs);
            if (!stuck) continue;
          }

          const latestPost = db.getLatestPost(colony.id);
          const latestSeq = latestPost?.colony_seq ?? 0;

          // Stop alerting after 3 unanswered alerts without board movement
          if (latestSeq <= colony.last_monitor_nudge_seq && colony.monitor_nudge_count >= 3) {
            continue;
          }

          const lastActivity = Math.max(
            latestPost?.created_at ?? colony.created_at,
            ...members.map((m) => m.last_active_at),
          );
          if (now - lastActivity < config.stallTimeoutMs) continue;

          const counts = db.getTaskCounts(colony.id);
          const activeWorkers = members.filter((m) => m.role === "worker" && m.track_status === "open").length;
          const anyWorking = members.some((m) => m.state === "working");
          // Board movement means someone other than the monitor/narrator posted;
          // nudge posts of our own must not look like fresh activity.
          let movementSeq = 0;
          const windowPosts = db.getLatestPostsWindow(colony.id, 200).posts;
          for (let i = windowPosts.length - 1; i >= 0; i--) {
            const p = windowPosts[i];
            if (p.author_name === "monitor" || p.author_name === "narrator") continue;
            movementSeq = p.colony_seq;
            break;
          }
          const prevCoverage = lastCoverage.get(colony.id);
          const coverageDue =
            colony.status === "running" &&
            counts.open >= 3 &&
            !anyWorking &&
            (prevCoverage === undefined ||
              movementSeq > prevCoverage.seq ||
              counts.open > prevCoverage.open);

          const coordinator = members.find((m) => m.role === "coordinator");
          const openWorkers = members.filter((m) => m.role === "worker" && m.track_status === "open");
          const verifier = members.find((m) => m.role === "verifier");
          const hasPass = hasFreshVerifierPass(db, colony.id, members);
          const unanswered = !coverageDue
            ? findUnansweredMentionTarget(members, windowPosts, { now, stallTimeoutMs: config.stallTimeoutMs })
            : undefined;
          const actionableUnanswered =
            unanswered && (unanswered.member.track_status === "open" || (unanswered.member.role === "verifier" && !hasPass))
              ? unanswered
              : undefined;
          const channelStall = !anyWorking ? findChannelStall(db, colony.id, members, windowPosts) : undefined;

          let nudgeMessage: string;
          if (coverageDue) {
            lastCoverage.set(colony.id, { seq: movementSeq, open: counts.open });
            if (activeWorkers >= maxWorkers) {
              nudgeMessage = `@coordinator [coverage] ${counts.open} unit(s) unassigned and the worker cap ${maxWorkers} is reached. Finish current tracks so units free, or group the remaining units into fewer workers.`;
            } else if (counts.assigned > 0 || counts.done > 0) {
              nudgeMessage = `@coordinator [coverage] ${counts.open} unit(s) unassigned, ${activeWorkers} worker(s) live (cap ${maxWorkers}). Spawn one worker per unit, group units via add{task_ids:[...]}, or shard with add{tasks}.`;
            } else {
              nudgeMessage = `@coordinator [coverage] ${counts.open} unit(s) unassigned, ${activeWorkers} worker(s) live (cap ${maxWorkers}). Spawn one worker per unit, group by area, or shard with add{tasks}. Use colony{action:"plan"} to adjust the plan.`;
            }
          } else if (
            coordinator &&
            !anyWorking &&
            latestPost &&
            latestPost.author_name !== "monitor" &&
            latestPost.author_name !== coordinator.name &&
            latestPost.colony_seq > coordinator.last_read_seq
          ) {
            const latestMentions = safeParseMentions(latestPost.mentions_json);
            const resultToNobody = latestMentions.length === 0 && latestPost.is_all === 0;
            nudgeMessage = resultToNobody
              ? `@coordinator [stall] #${latestPost.colony_seq} (from @${latestPost.author_name}) posted a result without @mentioning anyone and is unread; all members are waiting.`
              : `@coordinator [stall] #${latestPost.colony_seq} (from @${latestPost.author_name}) is unread; all members are waiting.`;
          } else if (actionableUnanswered) {
            const prevPing = pingedUnanswered.get(colony.id);
            const alreadyPinged =
              prevPing?.memberName === actionableUnanswered.member.name &&
              prevPing?.mentionSeq === actionableUnanswered.mentionPost.colony_seq;
            if (actionableUnanswered.member.paused_quota === 1 || alreadyPinged) {
              nudgeMessage = `@coordinator [stall] @${actionableUnanswered.member.name} has not answered #${actionableUnanswered.mentionPost.colony_seq}${alreadyPinged ? " even after a direct re-ping" : ""}${actionableUnanswered.member.paused_quota ? " (paused_quota)" : ""}. It may be stuck or out of quota — switch its model or reassign the work.`;
            } else {
              pingedUnanswered.set(colony.id, {
                memberName: actionableUnanswered.member.name,
                mentionSeq: actionableUnanswered.mentionPost.colony_seq,
              });
              nudgeMessage = `@${actionableUnanswered.member.name} [stall] #${actionableUnanswered.mentionPost.colony_seq} is waiting on your reply (last_post_seq=${actionableUnanswered.member.last_post_seq}). Please respond or post [blocked] to the coordinator.`;
            }
          } else if (channelStall) {
            nudgeMessage = `@coordinator [stall] Channel #${channelStall.channel} stalled: #${channelStall.post.colony_seq} (from @${channelStall.post.author_name}) is unread by waiting subscriber(s) (${channelStall.waitingSubscribers.map((n) => "@" + n).join(", ")}).`;
          } else if (openWorkers.length > 0) {
            const summary = openWorkers
              .map((w: MemberRow) => `@${w.name} (${w.paused_quota ? "paused_quota" : w.state})`)
              .join(", ");
            nudgeMessage = `@coordinator [stall] All members idle >${Math.round(config.stallTimeoutMs / 1000)}s with open tracks: ${summary}.`;
          } else if (verifier && verifier.state === "waiting" && !hasPass) {
            nudgeMessage = `@${verifier.name} [stall] All worker tracks are done; please verify pending work or post PASS to the coordinator.`;
          } else if (!hasPass) {
            nudgeMessage = buildVerificationIncompleteNudge(colony.id, verifier);
          } else {
            nudgeMessage = `@coordinator [stall] Colony '${colony.id}' is idle with all tracks done; call colony{action:"complete"} when ready.`;
          }

          // Final durable readiness check immediately before posting/waking:
          // a colony that became pending/failed/fenced (possibly via another
          // process) must never be nudged or dispatched to.
          const freshColony =
            typeof db.getColony === "function" ? db.getColony(colony.id) : colony;
          if (!freshColony || !isColonyDispatchReadyFor(db, colony.id, freshColony)) {
            lastCoverage.delete(colony.id);
            pingedUnanswered.delete(colony.id);
            continue;
          }

          const nextCount = latestSeq <= colony.last_monitor_nudge_seq ? colony.monitor_nudge_count + 1 : 1;
          db.updateMonitorNudge(colony.id, latestSeq, nextCount);
          // Bookkeeping must follow the REAL post, not whichever side wins the
          // race below. The underlying promise stays pending after a timeout and
          // still commits its post, so it owns the seq update and the pending flag.
          pendingPosts.add(colony.id);
          const postPromise = onPost(colony.id, "monitor", "main", nudgeMessage)
            .then((post) => {
              db.updateMonitorNudge(colony.id, post.colony_seq, nextCount);
              return post;
            })
            .finally(() => {
              pendingPosts.delete(colony.id);
            });
          // A late rejection (after the race already timed out) must not surface
          // as an unhandled rejection.
          postPromise.catch(() => {});
          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            postPromise,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => reject(new Error(`Monitor nudge timed out after ${postTimeoutMs}ms`)), postTimeoutMs);
            }),
          ]).finally(() => {
            if (timeoutId) clearTimeout(timeoutId);
          });
        } catch (err) {
          console.error(`[opencode-colony] monitor error for colony ${colony.id}:`, err);
        } finally {
          inFlightColonies.delete(colony.id);
        }
      }
      // Drop coverage and ping state for colonies that are no longer active.
      for (const id of lastCoverage.keys()) {
        if (!activeColonyIds.has(id)) lastCoverage.delete(id);
      }
      for (const id of pingedUnanswered.keys()) {
        if (!activeColonyIds.has(id)) pingedUnanswered.delete(id);
      }
    } catch (err) {
      console.error("[opencode-colony] monitor error:", err);
    }
  }, config.monitorIntervalMs);

  if (typeof timer.unref === "function") {
    timer.unref();
  }

  return () => clearInterval(timer);
}
