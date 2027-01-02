export type MemberRole = "coordinator" | "worker" | "verifier" | "monitor" | "narrator";

/** 1:1 Antigravity external member states */
export type MemberState = "waiting" | "working" | "stopped" | "killed";

export type ColonyStatus = "running" | "completing" | "completed" | "interrupted";
/** Durable coordinator-initialization readiness. Only `ready` may be used/dispatched to. */
export type ColonyInitState = "pending" | "ready" | "failed";
export type WorkspaceMode = "inherit" | "share" | "branch";
export type WakeMode = "mentions" | "any";
export type TrackStatus = "open" | "done";
export type ColonyTaskStatus = "open" | "assigned" | "done";
export type ShellPolicy = "deny" | "ask" | "allow";
export type PermissionEffect = "allow" | "ask" | "deny";

/** Deferred cleanup for a killed member whose session still has tools in flight. Keyed by member id. */
export interface PendingKillCleanupEntry {
  memberId: string;
  sessionId: string;
  releaseLocks: () => void;
  cleanupWorkspace: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ModelSelection {
  providerID: string;
  id: string;
  variant?: string;
}

export interface WorkspaceRuntimePolicy {
  autoAllowShell: boolean;
  autoSpawnMonitor: boolean;
  autoSpawnVerifier?: boolean;
  /** True when autoAllowShell was explicitly persisted in workspace-policy.json or toggled via RPC. */
  autoAllowShellOverride?: boolean;
}

export interface PluginOptions {
  stallTimeoutMs?: number;
  monitorIntervalMs?: number;
  /** Allow coordinator to edit files directly while a colony is active. */
  allowCoordinatorEdits?: boolean;
  /**
   * When true, fail closed and deny edit/shell/external_directory from non-member sessions while a colony is active.
   * Defaults to false (only edits colliding with active worker file_locks are blocked for non-member sessions).
   */
  lockUnregisteredSessions?: boolean;
  /**
   * Total shell policy override used after runtime workspace policy resolution.
   * Fresh workspaces default to Turbo ON (`autoAllowShell: true` in workspace
   * policy), which sets this to true unless a persisted workspace policy turns
   * it off or the caller passes overrideShellAllow: false explicitly.
   */
  overrideShellAllow?: boolean;
  /** Coordinator shell policy ("allow" when overrideShellAllow: true, "ask" otherwise). */
  coordinatorShellPolicy?: ShellPolicy;
  /** "deny" or "ask" recommended unless workers run in isolated Git worktrees. */
  workerShellPolicy?: ShellPolicy;
  /** "ask" lets you approve read-only test commands; "deny" enforces strict read-only. */
  verifierShellPolicy?: ShellPolicy;
  /** Optional manual default "provider/model#variant" per role (coordinator included; applied on colony creation). */
  roleModels?: Partial<Record<MemberRole, string>>;
  /** Start realtime Colony Board HTTP UI (default: true). */
  boardServer?: boolean;
  /** Port for Colony Board HTTP UI on 127.0.0.1 (default: 0 = ephemeral). */
  boardPort?: number;
  /** Optional explicit SQLite path; defaults outside workspace under ~/.opencode-colony/<hash>/board.db. */
  dbPath?: string;
  /** Logs raw ctx.event.subscribe payloads to events.debug.jsonl. */
  debugEvents?: boolean;
  /** Logs permission.evaluate and execute.before payloads to hooks.debug.jsonl. */
  debugHooks?: boolean;
  /** Auto-spawn a verifier when all worker tracks are done and no verification ran (default: true). */
  autoSpawnVerifier?: boolean;
  /** Auto-spawn a stall-watchdog @monitor when a worker is spawned (default: false). */
  autoSpawnMonitor?: boolean;
  /** Maximum live workers per colony; extra units must be grouped (default: 10). */
  maxWorkers?: number;
  /** Maximum members spawned by one `add` call; split into sequential batches (default: 8). */
  maxShardsPerAdd?: number;
  /** Base delay in ms before auto-resuming a quota-paused member (default: 30000). */
  quotaResumeDelayMs?: number;
  /** Bound in ms for host session calls made while holding the per-session lifecycle lock (default: 5000). */
  sessionLifecycleTimeoutMs?: number;
  /** Maximum file/directory entries allowed when copying a non-git workspace in "branch" mode (default: 5000). */
  branchCopyMaxEntries?: number;
  /** Maximum total bytes allowed when copying a non-git workspace in "branch" mode (default: 268435456 = 256 MiB). */
  branchCopyMaxBytes?: number;
}

export interface ColonyRow {
  id: string;
  title: string;
  objective: string;
  status: ColonyStatus;
  owner_pid?: number | null;
  /** Persisted initialization readiness. Missing on legacy rows/stubs means `ready`. */
  init_state?: ColonyInitState;
  init_error?: string | null;
  created_at: number;
  updated_at: number;
  last_monitor_nudge_seq: number;
  monitor_nudge_count: number;
}

export interface ChannelRow {
  colony_id: string;
  name: string;
  topic: string;
  created_by: string;
  archived: number;
  created_at: number;
}

export interface MemberRow {
  id: string;
  colony_id: string;
  name: string;
  generation: number;
  session_id: string;
  role: MemberRole;
  added_by: string;
  group_prefix: string | null;
  model_provider: string | null;
  model_id: string | null;
  model_variant: string | null;
  workspace_mode: WorkspaceMode;
  workspace_dir: string;
  workspace_branch: string | null;
  brief: string;
  state: MemberState;
  wake_mode: WakeMode;
  wait_since: number;
  last_read_seq: number;
  last_post_seq: number;
  last_post_time: number | null;
  steps: number;
  activity: string | null;
  activity_kind: string | null;
  last_error: string | null;
  paused_quota: number;
  track_status: TrackStatus;
  last_active_at: number;
}

export interface BoardPostRow {
  seq: number;
  colony_id: string;
  colony_seq: number;
  channel: string;
  author_name: string;
  mentions_json: string;
  channel_mentions_json: string;
  is_all: number;
  body: string;
  created_at: number;
}

export interface ColonyTaskRow {
  id: number;
  colony_id: string;
  seq: number;
  label: string;
  status: ColonyTaskStatus;
  assignee_member_id: string | null;
  assignee_name: string | null;
  created_at: number;
  updated_at: number;
}

export interface FileLockRow {
  id: number;
  colony_id: string;
  glob_pattern: string;
  owner_name: string;
  owner_member_id: string;
  claimed_at: number;
}

export interface CachedCall {
  tool: string;
  input: unknown;
  sessionID?: string;
  ts: number;
}
