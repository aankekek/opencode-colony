// @ts-check
"use strict";

/**
 * @typedef {object} ColonySettings
 * @property {boolean} sidebarShow
 * @property {boolean} preferSplitPane
 * @property {boolean} pillbarShow
 * @property {boolean} showWhenIdle
 * @property {boolean} composerPill
 * @property {boolean} bottomStrip
 * @property {boolean} withSidePanel
 * @property {boolean} toastEnabled
 * @property {boolean} onboardingComplete
 */

/**
 * @typedef {object} SettingEntry
 * @property {string} id
 * @property {string} title
 * @property {string} description
 * @property {string} keywords
 */

/**
 * @typedef {object} ColonySummary
 * @property {string} id
 * @property {string} title
 * @property {string} status
 * @property {number | undefined} [activeCount]
 * @property {number | undefined} [waitingCount]
 * @property {number | undefined} [postCount]
 * @property {boolean | undefined} [pausedQuota]
 * @property {boolean | undefined} [stalled]
 * @property {string | undefined} [updatedAt]
 */

/**
 * @typedef {object} ColonyMember
 * @property {string} handle
 * @property {string | undefined} [role]
 * @property {string} state
 * @property {string | undefined} [model]
 * @property {string | undefined} [variant]
 * @property {string | undefined} [trackStatus]
 * @property {boolean | undefined} [pausedQuota]
 * @property {boolean | undefined} [paused_quota]
 * @property {string[] | undefined} [ownedGlobs]
 * @property {string | undefined} [sessionId]
 * @property {string | undefined} [session_id]
 * @property {string | undefined} [server]
 */

/**
 * @typedef {object} ColonyBoardPost
 * @property {string | number} id
 * @property {number | undefined} [seq]
 * @property {string} author
 * @property {string} body
 * @property {string | undefined} [createdAt]
 * @property {string | undefined} [created_at]
 * @property {string[] | undefined} [mentions]
 */

/**
 * @typedef {object} ColonyFileLock
 * @property {string} glob
 * @property {string} owner
 * @property {string | undefined} [acquiredAt]
 */

/**
 * @typedef {object} ColonyHandoff
 * @property {string} from
 * @property {string} to
 * @property {string | undefined} [summary]
 * @property {string | undefined} [at]
 */

/**
 * @typedef {object} ColonySnapshot
 * @property {string} colonyId
 * @property {string} title
 * @property {string} status
 * @property {string | undefined} [boardUrl]
 * @property {boolean | undefined} [pausedQuota]
 * @property {boolean | undefined} [paused_quota]
 * @property {boolean | undefined} [stalled]
 * @property {string | undefined} [verifierStatus]
 * @property {{ done: number, total: number }} [taskProgress]
 * @property {boolean | undefined} [autoAllowShell]
 * @property {boolean | undefined} [autoSpawnMonitor]
 * @property {ColonyMember[]} members
 * @property {ColonyBoardPost[]} posts
 * @property {ColonyFileLock[]} locks
 * @property {ColonyHandoff[] | undefined} [handoffs]
 */

/**
 * @typedef {object} ColonyCounts
 * @property {number} active
 * @property {number} waiting
 * @property {number} posts
 * @property {boolean} paused
 * @property {boolean} stalled
 */

/**
 * @typedef {object} DismissGuard
 * @property {() => boolean} isDismissed
 * @property {() => void} dismiss
 * @property {() => void} reset
 * @property {() => number} token
 * @property {(token: number) => boolean} isStale
 */

const COLONY_SETTINGS_PAGE_ID = "colony-board";

/** @type {ColonySettings} */
const DEFAULT_COLONY_SETTINGS = {
  sidebarShow: true,
  preferSplitPane: true,
  pillbarShow: true,
  showWhenIdle: false,
  composerPill: true,
  bottomStrip: false,
  withSidePanel: false,
  toastEnabled: true,
  onboardingComplete: false,
};

/** @type {readonly SettingEntry[]} */
const SETTINGS_ENTRIES = [
  {
    id: COLONY_SETTINGS_PAGE_ID,
    title: "Colony Board",
    description: "Configure Colony Board side tab, pills, bottom strip, and event toasts",
    keywords: "colony board agents coordinator verifier",
  },
  {
    id: "colony-board.sidebarShow",
    title: "Show Colony side tab",
    description: "Display the Colony Board panel in the session side pane",
    keywords: "colony sidebar panel tab",
  },
  {
    id: "colony-board.preferSplitPane",
    title: "Open Colony Board in split pane",
    description: "Open Colony Board alongside the session in a split pane when supported",
    keywords: "colony split pane side panel layout",
  },
  {
    id: "colony-board.pillbarShow",
    title: "Show titlebar status pill",
    description: "Show live active, waiting, and post counts in the window titlebar",
    keywords: "colony titlebar pill status",
  },
  {
    id: "colony-board.showWhenIdle",
    title: "Show titlebar pill when idle",
    description: "Keep a subtle Colony: Idle pill in the titlebar when no colony is active",
    keywords: "colony titlebar idle",
  },
  {
    id: "colony-board.composerPill",
    title: "Show composer pill",
    description: "Show a Buzzing or Dozing pill with activity, verification and alert icons above the composer",
    keywords: "colony composer pill",
  },
  {
    id: "colony-board.bottomStrip",
    title: "Show bottom summary strip",
    description: "Display a compact one-line colony summary bar at the bottom of the window",
    keywords: "colony bottom strip status bar",
  },
  {
    id: "colony-board.withSidePanel",
    title: "Keep bottom strip when side panel is open",
    description: "Show the bottom summary strip even while the Colony side panel is visible",
    keywords: "colony bottom strip side panel",
  },
  {
    id: "colony-board.toastEnabled",
    title: "Event toasts",
    description: "Show toast alerts for quota pauses, @verifier PASS/FAIL, @monitor stall nudges, and colony completion",
    keywords: "colony toast notifications",
  },
  {
    id: "colony-board.autoSpawnVerifier",
    title: "Auto-spawn verifier",
    description: "Automatically spawn or wake @verifier when all worker tracks finish",
    keywords: "colony verifier auto spawn gate verification",
  },
  {
    id: "colony-board.autoSpawnMonitor",
    title: "Auto-spawn monitor",
    description: "Automatically spawn @monitor to watch for stalls and nudge blocked threads",
    keywords: "colony monitor auto spawn stall watchdog",
  },
  {
    id: "colony-board.autoAllowShell",
    title: "Auto-allow colony shell (Turbo)",
    description: "Automatically approve shell commands from colony workers in this workspace (Turbo; default on)",
    keywords: "colony shell turbo auto allow permissions bash",
  },
  {
    id: "colony-board.status",
    title: "Setup Role Models",
    description: "Choose recommended or custom models for Coordinator, Worker, Verifier, and Monitor",
    keywords: "colony models onboarding wizard setup",
  },
  {
    id: "colony-board.uninstall",
    title: "Uninstall Colony Plugin",
    description: "Review removal checklist and completely uninstall Colony Runtime",
    keywords: "colony uninstall remove cleanup reset",
  },
];

/**
 * Return a fresh ColonySettings object merging valid boolean keys from `raw`
 * onto `DEFAULT_COLONY_SETTINGS`.
 *
 * @param {unknown} raw
 * @returns {ColonySettings}
 */
function mergeSettings(raw) {
  /** @type {ColonySettings} */
  const out = { ...DEFAULT_COLONY_SETTINGS };
  if (!raw || typeof raw !== "object") return out;
  const rec = /** @type {Record<string, unknown>} */ (raw);
  /** @type {Array<keyof ColonySettings>} */
  const keys = [
    "sidebarShow",
    "preferSplitPane",
    "pillbarShow",
    "showWhenIdle",
    "composerPill",
    "bottomStrip",
    "withSidePanel",
    "toastEnabled",
    "onboardingComplete",
  ];
  for (const key of keys) {
    if (typeof rec[key] === "boolean") {
      out[key] = rec[key];
    }
  }
  return out;
}

/**
 * Run `fn` only when an async response still belongs to the latest request.
 *
 * Returns `false` (and never calls `fn`) when `requestSeq` is stale, otherwise
 * calls `fn` and returns `true`. Exceptions from `fn` propagate unchanged: this
 * is a guard, not an error boundary, so the caller's `catch` still sees them.
 *
 * @param {number} requestSeq
 * @param {number} currentSeq
 * @param {() => void} fn
 * @returns {boolean}
 */
function applyIfCurrent(requestSeq, currentSeq, fn) {
  if (requestSeq !== currentSeq) return false;
  fn();
  return true;
}

/**
 * Create a mutable dismiss guard for async callbacks inside dialogs/overlays.
 *
 * @returns {DismissGuard}
 */
function createDismissGuard() {
  let dismissed = false;
  let gen = 0;
  return {
    isDismissed() {
      return dismissed;
    },
    dismiss() {
      dismissed = true;
      gen++;
    },
    reset() {
      dismissed = false;
      gen++;
    },
    token() {
      return gen;
    },
    /**
     * @param {number} token
     * @returns {boolean}
     */
    isStale(token) {
      return dismissed || token !== gen;
    },
  };
}

/**
 * Unwrap an RPC response object that may wrap its payload under `{ output }`.
 *
 * @template T
 * @param {unknown} res
 * @returns {T | null}
 */
function unwrapRpcOutput(res) {
  if (!res || typeof res !== "object") return null;
  if ("output" in res) {
    return /** @type {{ output: T }} */ (res).output;
  }
  return /** @type {T} */ (res);
}

/**
 * Unwrap an RPC event envelope to extract the inner event data object.
 *
 * @param {any} event
 * @returns {any}
 */
function unwrapRpcEventData(event) {
  const raw = event && event.data;
  if (
    raw &&
    typeof raw === "object" &&
    typeof raw.reason !== "string" &&
    raw.data &&
    typeof raw.data === "object"
  ) {
    return raw.data;
  }
  return raw;
}

/**
 * Normalize a colony list response (raw array, `{ colonies: [...] }`, or
 * `{ output: { colonies: [...] } }`) into `ColonySummary[]`.
 *
 * @param {unknown} raw
 * @returns {ColonySummary[]}
 */
function normalizeColonyList(raw) {
  const unwrapped = unwrapRpcOutput(raw);
  const arr = Array.isArray(unwrapped)
    ? unwrapped
    : unwrapped &&
        typeof unwrapped === "object" &&
        Array.isArray(/** @type {{ colonies?: unknown }} */ (unwrapped).colonies)
      ? /** @type {{ colonies: unknown[] }} */ (unwrapped).colonies
      : [];
  return arr.map((/** @type {any} */ item) => ({
    id: String(item.id ?? ""),
    title: String(item.title ?? item.id ?? "Colony"),
    status: String(item.status ?? "running"),
    activeCount: typeof item.activeCount === "number" ? item.activeCount : undefined,
    waitingCount: typeof item.waitingCount === "number" ? item.waitingCount : undefined,
    postCount:
      typeof item.postCount === "number"
        ? item.postCount
        : typeof item.post_count === "number"
          ? item.post_count
          : undefined,
    updatedAt:
      item.updatedAt ??
      (typeof item.updated_at === "number" ? new Date(item.updated_at).toISOString() : undefined),
  }));
}

/**
 * Parse a CommonMark opening or closing code fence line (0-3 leading spaces).
 *
 * @param {string} line
 * @returns {{ char: "`" | "~", length: number, info: string } | null}
 */
function parseFenceLine(line) {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const char = /** @type {"`" | "~"} */ (marker[0]);
  const info = m[2];
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length, info };
}

/**
 * Strip CommonMark fenced code blocks (backtick or tilde fences, 3+ chars,
 * 0-3 leading spaces) while leaving inline code spans untouched.
 *
 * @param {string} text
 * @returns {string}
 */
function stripFencedCodeBlocks(text) {
  const lines = text.split("\n");
  const out = [];
  /** @type {{ char: "`" | "~", length: number } | null} */
  let open = null;
  for (const line of lines) {
    const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    const fence = parseFenceLine(cleanLine);
    if (open) {
      if (fence && fence.char === open.char && fence.length >= open.length && fence.info.trim() === "") {
        open = null;
      }
      continue;
    }
    if (fence) {
      open = { char: fence.char, length: fence.length };
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Return true when a post merely acknowledges a verifier PASS without
 * reporting new edits or implementation work.
 *
 * @param {string} body
 * @returns {boolean}
 */
function isPassAcknowledgementPost(body) {
  return (
    /\bPASS\b[\s\S]{0,40}acknowledg|acknowledg[\s\S]{0,40}\bPASS\b|no further action|no action open/i.test(body) &&
    !/\[fixed\]|\bfixed\b|\bpatched\b|\bupdated\b|\bimplemented\b/i.test(body)
  );
}

/**
 * Compute verifier status from board posts and members, matching backend
 * `hasFreshVerifierPass` semantics:
 * - Non-verdict follow-up posts by a verifier do not erase an earlier verdict.
 * - A substantive worker post after a `PASS` invalidates `PASS`.
 *
 * @param {ColonyMember[]} members
 * @param {ColonyBoardPost[]} posts
 * @returns {"PASS" | "FAIL" | undefined}
 */
function deriveVerifierStatus(members, posts) {
  /** @type {Map<string, ColonyMember>} */
  const byName = new Map();
  for (const m of members) {
    byName.set(m.handle.replace(/^@/, "").toLowerCase(), m);
  }

  let sawWorkerPost = false;
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i];
    const author = p.author.replace(/^@/, "").toLowerCase();
    const member = byName.get(author);
    const role = (member?.role || "").toLowerCase();
    const isVerifier = member ? role === "verifier" : /^verifier(-\d+)?$/i.test(author);
    if (isVerifier) {
      const verdict = parseVerifierVerdict(p.body);
      if (verdict === "FAIL") return "FAIL";
      if (verdict === "PASS") return sawWorkerPost ? undefined : "PASS";
      continue;
    }
    if (author === "system" || author === "monitor" || author === "narrator") continue;
    if (role === "monitor" || role === "narrator") continue;
    if (role === "coordinator" || author === "coordinator") continue;
    if (isPassAcknowledgementPost(p.body)) continue;
    sawWorkerPost = true;
  }
  return undefined;
}

/**
 * Parse an explicit verifier verdict (`"PASS"` or `"FAIL"`) from a board post body.
 * Strips fenced code blocks, skips markdown blockquotes and empty lines, rejects
 * withheld/pending/deferred/ambiguous phrasing, and uses last-explicit-verdict-wins.
 *
 * @param {string | undefined} body
 * @returns {"PASS" | "FAIL" | undefined}
 */
function parseVerifierVerdict(body) {
  if (typeof body !== "string" || !body) return undefined;
  const withoutFences = stripFencedCodeBlocks(body);
  const lines = withoutFences.split(/\r?\n/);
  const disqualifierRe =
    /^\s*(?:[-–—:,(\s]*)?(?:withheld|pending|deferred|not\s+yet|or\s+(?:fail|pass))\b/i;
  const labeledRe =
    /(?:^|\b)(?:final\s+)?(?:verdict|status|result)\s*[:=\-–—]\s*(PASS|FAIL)(?=$|[\s:–—.,!;(-])/gi;
  const lineStartRe = /^(PASS|FAIL)(?=$|[\s:–—.,!;(-])/i;

  /** @type {"PASS" | "FAIL" | undefined} */
  let verdict = undefined;

  for (const rawLine of lines) {
    if (/^\s*>/.test(rawLine)) continue;
    const cleaned = rawLine.replace(/\*\*|__|[*_`]/g, "").trim();
    if (!cleaned) continue;

    let head = cleaned.replace(/^#+\s*/, "").replace(/^(?:[-*]|\d+\.)\s+/, "");
    let prev = "";
    while (head !== prev) {
      prev = head;
      head = head
        .replace(/^@[a-z0-9_.-]+\s+/i, "")
        .replace(/^\[(?:done|verify|verifier)\]\s*/i, "")
        .trimStart();
    }

    const startMatch = lineStartRe.exec(head);
    if (startMatch) {
      const rest = head.slice(startMatch[0].length);
      if (!disqualifierRe.test(rest)) {
        verdict = /** @type {"PASS" | "FAIL"} */ (startMatch[1].toUpperCase());
      }
    }

    labeledRe.lastIndex = 0;
    let labelMatch = labeledRe.exec(cleaned);
    while (labelMatch !== null) {
      const rest = cleaned.slice(labelMatch.index + labelMatch[0].length);
      if (!disqualifierRe.test(rest)) {
        verdict = /** @type {"PASS" | "FAIL"} */ (labelMatch[1].toUpperCase());
      }
      labelMatch = labeledRe.exec(cleaned);
    }
  }

  return verdict;
}

/**
 * Normalize an RPC colony snapshot payload into `ColonySnapshot | null`.
 *
 * @param {unknown} raw
 * @returns {ColonySnapshot | null}
 */
function normalizeColonySnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const r = /** @type {Record<string, any>} */ (raw);

  // Already normalized shape
  if (typeof r.colonyId === "string" && Array.isArray(r.posts)) {
    return /** @type {ColonySnapshot} */ (r);
  }

  // Exact src/rpc.ts ColonySnapshot shape: { colony, boardUrl, head, members, board_posts, file_locks }
  const colony = /** @type {Record<string, any> | null | undefined} */ (r.colony);
  if (!colony || typeof colony !== "object") return null;

  const rawMembers = Array.isArray(r.members) ? r.members : [];
  const rawPosts = Array.isArray(r.board_posts)
    ? r.board_posts
    : Array.isArray(r.posts)
      ? r.posts
      : [];
  const rawLocks = Array.isArray(r.file_locks)
    ? r.file_locks
    : Array.isArray(r.locks)
      ? r.locks
      : [];

  /** @type {ColonyMember[]} */
  const members = rawMembers.map((/** @type {any} */ m) => ({
    handle: String(m.handle ?? m.name ?? ""),
    role: typeof m.role === "string" ? m.role : undefined,
    state: String(m.state ?? "waiting"),
    model: typeof m.model === "string" ? m.model : undefined,
    variant: typeof m.variant === "string" ? m.variant : undefined,
    trackStatus: typeof m.track_status === "string" ? m.track_status : m.trackStatus,
    pausedQuota: Boolean(m.paused_quota),
    paused_quota: Boolean(m.paused_quota),
    ownedGlobs: Array.isArray(m.owned_globs)
      ? m.owned_globs
      : Array.isArray(m.ownedGlobs)
        ? m.ownedGlobs
        : [],
    sessionId: typeof m.session_id === "string" ? m.session_id : m.sessionId,
    session_id: typeof m.session_id === "string" ? m.session_id : m.sessionId,
  }));

  /** @type {ColonyBoardPost[]} */
  const posts = rawPosts.map((/** @type {any} */ p) => {
    const createdAt =
      typeof p.created_at === "number" ? new Date(p.created_at).toISOString() : p.createdAt;
    const created_at =
      typeof p.created_at === "number" ? new Date(p.created_at).toISOString() : p.created_at;
    return {
      id: p.seq ?? p.id ?? 0,
      seq: typeof p.seq === "number" ? p.seq : undefined,
      author: String(p.author ?? ""),
      body: String(p.body ?? ""),
      createdAt,
      created_at,
      mentions: Array.isArray(p.mentions) ? p.mentions : [],
    };
  });

  /** @type {ColonyFileLock[]} */
  const locks = rawLocks.map((/** @type {any} */ l) => ({
    glob: String(l.glob_pattern ?? l.glob ?? ""),
    owner: String(l.owner_handle ?? l.owner ?? ""),
    acquiredAt:
      typeof l.claimed_at === "number" ? new Date(l.claimed_at).toISOString() : l.acquiredAt,
  }));

  // Stopping a member cancels quota retries but can leave its old flag set.
  const pausedQuota = members.some((m) => m.state !== "killed" && m.state !== "stopped" && m.pausedQuota);
  const progress = r.taskProgress;
  const taskProgress =
    Number.isSafeInteger(progress?.total) && progress.total > 0 &&
    Number.isSafeInteger(progress.done) && progress.done >= 0 && progress.done <= progress.total
      ? { done: progress.done, total: progress.total }
      : undefined;
  /** @type {string | undefined} */
  let verifierStatus;
  if (Object.prototype.hasOwnProperty.call(r, "verifierStatus") && r.verifierStatus !== undefined) {
    verifierStatus =
      r.verifierStatus === "PASS" || r.verifierStatus === "FAIL" ? r.verifierStatus : undefined;
  } else {
    verifierStatus = deriveVerifierStatus(members, posts);
  }

  /** @type {ColonyHandoff[]} */
  const handoffs = [];
  for (const p of posts) {
    if (p.mentions && p.mentions.length > 0) {
      for (const target of p.mentions) {
        handoffs.push({
          from: p.author,
          to: target.startsWith("@") ? target : `@${target}`,
          summary: p.body.slice(0, 80),
          at: p.createdAt,
        });
      }
    }
  }

  return {
    colonyId: String(colony.id ?? ""),
    title: String(colony.title ?? colony.id ?? "Colony"),
    status: String(colony.status ?? "running"),
    boardUrl: typeof r.boardUrl === "string" ? r.boardUrl : undefined,
    pausedQuota,
    paused_quota: pausedQuota,
    stalled: Boolean(r.stalled),
    verifierStatus,
    taskProgress,
    autoAllowShell: typeof r.autoAllowShell === "boolean" ? r.autoAllowShell : undefined,
    autoSpawnMonitor: typeof r.autoSpawnMonitor === "boolean" ? r.autoSpawnMonitor : undefined,
    members,
    posts,
    locks,
    handoffs,
  };
}

/**
 * Stable, cheap signature of everything the GUI derives from a snapshot.
 * Used to skip redundant snapshot updates on each poll.
 *
 * @param {ColonySnapshot | null} snap
 * @returns {string}
 */
function snapshotSignature(snap) {
  if (!snap) return "";
  const lastPostId =
    snap.posts.length > 0 ? String(snap.posts[snap.posts.length - 1]?.id ?? "") : "";
  const members = snap.members
    .map((m) =>
      [
        m.handle,
        m.role ?? "",
        m.state,
        m.trackStatus ?? "",
        m.model ?? "",
        m.variant ?? "",
        Boolean(m.pausedQuota ?? m.paused_quota) ? "1" : "0",
        [...(m.ownedGlobs ?? [])].sort().join(","),
      ].join(":"),
    )
    .join("|");
  const locks = snap.locks
    .map((l) => `${l.glob}:${l.owner}:${l.acquiredAt ?? ""}`)
    .join("|");
  return [
    snap.colonyId,
    snap.title,
    snap.status,
    snap.boardUrl ?? "",
    (snap.pausedQuota ?? snap.paused_quota) ? "1" : "0",
    snap.stalled ? "1" : "0",
    snap.verifierStatus ?? "",
    snap.taskProgress?.done ?? "",
    snap.taskProgress?.total ?? "",
    snap.autoAllowShell === true ? "1" : snap.autoAllowShell === false ? "0" : "",
    snap.autoSpawnMonitor === true ? "1" : snap.autoSpawnMonitor === false ? "0" : "",
    String(snap.posts.length),
    lastPostId,
    members,
    locks,
  ].join("\u0000");
}

/** @param {string} state */
function isWorkingState(state) {
  return state === "working" || state === "active";
}

/**
 * Compute active/waiting/posts/paused/stalled summary counts from a snapshot.
 *
 * @param {ColonySnapshot | null} snap
 * @returns {ColonyCounts}
 */
function computeCounts(snap) {
  if (!snap) return { active: 0, waiting: 0, posts: 0, paused: false, stalled: false };
  let active = 0;
  let waiting = 0;
  for (const m of snap.members) {
    const s = m.state.toLowerCase();
    if (isWorkingState(s)) active++;
    else if (s === "waiting" || s === "idle") waiting++;
  }
  return {
    active,
    waiting,
    posts: snap.posts.length,
    paused: Boolean(snap.pausedQuota ?? snap.paused_quota),
    stalled: Boolean(snap.stalled),
  };
}

/**
 * Determine whether the colony is currently active/"buzzing".
 *
 * @param {ColonySnapshot | null} snap
 * @param {ColonyCounts} counts
 * @returns {boolean}
 */
function isColonyBuzzing(snap, counts) {
  return Boolean(
    snap &&
      (counts.active > 0 ||
        (snap.status === "running" &&
          snap.members.some((m) => m.state.toLowerCase() === "working"))),
  );
}

/**
 * Keep the visible label stable while the accessible title describes the
 * current work, including details that a higher-priority icon may hide.
 * @param {ColonySnapshot | null} snap
 * @returns {{ label: string, title: string, icon: string, tone?: "accent" | "success" | "danger" | "warning" }}
 */
function deriveComposerPill(snap) {
  const counts = computeCounts(snap);
  const buzzing = isColonyBuzzing(snap, counts);
  const label = buzzing ? "Colony: Buzzing" : "Colony: Dozing";
  const active = (snap?.members ?? []).filter(
    (m) => isWorkingState(m.state.toLowerCase()) && !(m.pausedQuota ?? m.paused_quota),
  );
  const workers = active
    .filter((m) => m.role === "worker" && m.handle)
    .map((m) => m.handle.startsWith("@") ? m.handle : `@${m.handle}`);
  const verifying = active.some((m) => m.role === "verifier");
  const verdict = snap?.verifierStatus?.toUpperCase();
  const progress = snap?.taskProgress;

  const details = [label];
  if (counts.paused) details.push("Paused on quota");
  if (counts.stalled) details.push("Stalled");
  if (workers.length) details.push(workers.join(", "));
  if (progress && progress.total > 0) {
    details.push(`${progress.done} of ${progress.total} ${progress.total === 1 ? "task" : "tasks"} done`);
  }
  if (verifying) details.push("Verifying");
  if (verdict) details.push(`Verifier ${verdict}`);
  details.push("Open Colony Control");
  const base = { label, title: details.join(" · ") };

  if (counts.paused) return { ...base, icon: "colony-paused", tone: "danger" };
  if (verdict === "FAIL") return { ...base, icon: "circle-x", tone: "danger" };
  if (counts.stalled) return { ...base, icon: "warning", tone: "warning" };
  if (verifying) return { ...base, icon: "magnifying-glass", tone: "accent" };
  if (verdict === "PASS") return { ...base, icon: "circle-check", tone: "success" };
  if (buzzing) return { ...base, icon: "colony-buzzing", tone: "accent" };
  return { ...base, icon: "colony-dozing" };
}

/**
 * Strip provider prefix from a model ID and append `#variant` if present.
 *
 * @param {string | undefined} model
 * @param {string | undefined} [variant]
 * @returns {string}
 */
function shortModelLabel(model, variant) {
  if (!model) return "";
  const tail = model.includes("/") ? model.split("/").slice(1).join("/") : model;
  return variant ? `${tail}#${variant}` : tail;
}

/**
 * Format a byte count into B, KB, or MB (empty string for non-positive/missing).
 *
 * @param {number | undefined} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  if (typeof bytes !== "number" || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

module.exports = {
  COLONY_SETTINGS_PAGE_ID,
  DEFAULT_COLONY_SETTINGS,
  SETTINGS_ENTRIES,
  mergeSettings,
  applyIfCurrent,
  createDismissGuard,
  unwrapRpcOutput,
  unwrapRpcEventData,
  normalizeColonyList,
  parseVerifierVerdict,
  normalizeColonySnapshot,
  snapshotSignature,
  computeCounts,
  isColonyBuzzing,
  deriveComposerPill,
  shortModelLabel,
  formatBytes,
};
