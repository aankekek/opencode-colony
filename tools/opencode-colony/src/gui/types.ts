import type { SetupContext } from "@opencode/plugin/gui";
import { Schema } from "effect";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ColonyGuiContext = SetupContext<any>;

export const COLONY_SETTINGS_PAGE_ID = "colony-board";

export const ColonySettingsSchema = Schema.Struct({
  sidebarShow: Schema.Boolean,
  pillbarShow: Schema.Boolean,
  showWhenIdle: Schema.Boolean,
  composerPill: Schema.Boolean,
  bottomStrip: Schema.Boolean,
  withSidePanel: Schema.Boolean,
  toastEnabled: Schema.Boolean,
  onboardingComplete: Schema.Boolean,
});

export type ColonySettings = typeof ColonySettingsSchema.Type;

export const DEFAULT_COLONY_SETTINGS: ColonySettings = {
  sidebarShow: true,
  pillbarShow: true,
  showWhenIdle: true,
  composerPill: true,
  bottomStrip: false,
  withSidePanel: false,
  toastEnabled: true,
  onboardingComplete: false,
};

/**
 * Run `fn` only when an async response still belongs to the latest request.
 *
 * Returns `false` (and never calls `fn`) when `requestSeq` is stale, otherwise
 * calls `fn` and returns `true`. Exceptions from `fn` propagate unchanged: this
 * is a guard, not an error boundary, so the caller's `catch` still sees them.
 */
export function applyIfCurrent(
  requestSeq: number,
  currentSeq: number,
  fn: () => void
): boolean {
  if (requestSeq !== currentSeq) return false;
  fn();
  return true;
}

export interface ColonySummary {
  id: string;
  title: string;
  status: string;
  activeCount?: number;
  waitingCount?: number;
  postCount?: number;
  pausedQuota?: boolean;
  stalled?: boolean;
  updatedAt?: string;
}

export interface ColonyMember {
  handle: string;
  role?: string;
  state: string;
  model?: string;
  variant?: string;
  trackStatus?: string;
  pausedQuota?: boolean;
  paused_quota?: boolean;
  ownedGlobs?: string[];
  sessionId?: string;
  session_id?: string;
  server?: string;
}

export interface ColonyBoardPost {
  id: string | number;
  seq?: number;
  author: string;
  body: string;
  createdAt?: string;
  created_at?: string;
  mentions?: string[];
}

export interface ColonyFileLock {
  glob: string;
  owner: string;
  acquiredAt?: string;
}

export interface ColonyHandoff {
  from: string;
  to: string;
  summary?: string;
  at?: string;
}

export interface ColonySnapshot {
  colonyId: string;
  title: string;
  status: string;
  boardUrl?: string;
  pausedQuota?: boolean;
  paused_quota?: boolean;
  stalled?: boolean;
  verifierStatus?: string;
  members: ColonyMember[];
  posts: ColonyBoardPost[];
  locks: ColonyFileLock[];
  handoffs?: ColonyHandoff[];
}

/**
 * Stable, cheap signature of everything the GUI derives from a snapshot.
 * Used to skip redundant `setSnapshot` writes on each poll so the snapshot
 * object identity stays put and `iframeSrc` never recomputes spuriously.
 */
export function snapshotSignature(snap: ColonySnapshot | null): string {
  if (!snap) return "";
  const lastPostId = snap.posts.length > 0 ? String(snap.posts[snap.posts.length - 1]?.id ?? "") : "";
  const members = snap.members
    .map((m) =>
      [
        m.handle,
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
    snap.stalled ? "1" : "0",
    snap.verifierStatus ?? "",
    String(snap.posts.length),
    lastPostId,
    members,
    locks,
  ].join("\u0000");
}

export function unwrapRpcOutput<T>(res: unknown): T | null {
  if (!res || typeof res !== "object") return null;
  if ("output" in res) {
    return (res as { output: T }).output;
  }
  return res as T;
}

export function normalizeColonyList(raw: unknown): ColonySummary[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { colonies?: unknown }).colonies)
      ? (raw as { colonies: unknown[] }).colonies
      : [];
  return arr.map((item: any) => ({
    id: String(item.id ?? ""),
    title: String(item.title ?? item.id ?? "Colony"),
    status: String(item.status ?? "running"),
    activeCount: typeof item.activeCount === "number" ? item.activeCount : undefined,
    waitingCount: typeof item.waitingCount === "number" ? item.waitingCount : undefined,
    postCount: typeof item.postCount === "number" ? item.postCount : typeof item.post_count === "number" ? item.post_count : undefined,
    updatedAt: item.updatedAt ?? (typeof item.updated_at === "number" ? new Date(item.updated_at).toISOString() : undefined),
  }));
}

export function normalizeColonySnapshot(raw: unknown): ColonySnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;

  // Already normalized shape
  if (typeof r.colonyId === "string" && Array.isArray(r.posts)) {
    return r as ColonySnapshot;
  }

  // Exact src/rpc.ts ColonySnapshot shape: { colony, boardUrl, head, members, board_posts, file_locks }
  const colony = r.colony as Record<string, any> | null | undefined;
  if (!colony || typeof colony !== "object") return null;

  const rawMembers = Array.isArray(r.members) ? r.members : [];
  const rawPosts = Array.isArray(r.board_posts) ? r.board_posts : Array.isArray(r.posts) ? r.posts : [];
  const rawLocks = Array.isArray(r.file_locks) ? r.file_locks : Array.isArray(r.locks) ? r.locks : [];

  const members: ColonyMember[] = rawMembers.map((m: any) => ({
    handle: String(m.handle ?? m.name ?? ""),
    role: typeof m.role === "string" ? m.role : undefined,
    state: String(m.state ?? "waiting"),
    model: typeof m.model === "string" ? m.model : undefined,
    variant: typeof m.variant === "string" ? m.variant : undefined,
    trackStatus: typeof m.track_status === "string" ? m.track_status : m.trackStatus,
    pausedQuota: Boolean(m.paused_quota),
    paused_quota: Boolean(m.paused_quota),
    ownedGlobs: Array.isArray(m.owned_globs) ? m.owned_globs : Array.isArray(m.ownedGlobs) ? m.ownedGlobs : [],
    sessionId: typeof m.session_id === "string" ? m.session_id : m.sessionId,
    session_id: typeof m.session_id === "string" ? m.session_id : m.sessionId,
  }));

  const posts: ColonyBoardPost[] = rawPosts.map((p: any) => ({
    id: p.seq ?? p.id ?? 0,
    seq: typeof p.seq === "number" ? p.seq : undefined,
    author: String(p.author ?? ""),
    body: String(p.body ?? ""),
    createdAt: typeof p.created_at === "number" ? new Date(p.created_at).toISOString() : p.createdAt,
    created_at: typeof p.created_at === "number" ? new Date(p.created_at).toISOString() : p.created_at,
    mentions: Array.isArray(p.mentions) ? p.mentions : [],
  }));

  const locks: ColonyFileLock[] = rawLocks.map((l: any) => ({
    glob: String(l.glob_pattern ?? l.glob ?? ""),
    owner: String(l.owner_handle ?? l.owner ?? ""),
    acquiredAt: typeof l.claimed_at === "number" ? new Date(l.claimed_at).toISOString() : l.acquiredAt,
  }));

  const pausedQuota = rawMembers.some((m: any) => Boolean(m.paused_quota));
  const latestVerifier = [...posts]
    .reverse()
    .find((p) => p.author.replace(/^@/, "").toLowerCase() === "verifier");
  const verifierStatus = latestVerifier
    ? /\bFAIL\b/i.test(latestVerifier.body)
      ? "FAIL"
      : /\bPASS\b/i.test(latestVerifier.body)
        ? "PASS"
        : undefined
    : undefined;

  const handoffs: ColonyHandoff[] = [];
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
    members,
    posts,
    locks,
    handoffs,
  };
}
