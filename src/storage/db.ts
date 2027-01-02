import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  BoardPostRow,
  ChannelRow,
  FileLockRow,
  MemberRole,
  MemberRow,
  MemberState,
  ModelSelection,
  ColonyInitState,
  ColonyRow,
  ColonyStatus,
  ColonyTaskRow,
  TrackStatus,
  WakeMode,
  WorkspaceMode,
} from "../types.js";
import {
  globsPotentiallyOverlap,
  normalizeChannelName,
  normalizeHandle,
  validateAndNormalizeGlob,
  validateChannelName,
} from "../core/security.js";
import { initializeColonySchema } from "./schema.js";
import {
  formatBoardJsonlLine,
  openSqliteDatabase,
  type SqliteDb,
  type SqliteStmt,
  writeFileAtomic,
} from "./sqlite.js";

export { openSqliteDatabase, type SqliteDb, type SqliteStmt };

/**
 * Durable initialization readiness gate. Authorization requires the explicit
 * durable `ready` state; pending/failed/unknown/missing values all fail closed.
 * Legacy databases without the column migrate it with DEFAULT 'ready'.
 */
export function isColonyReady(colony: { init_state?: string | null } | undefined | null): boolean {
  return colony?.init_state === "ready";
}

/**
 * Dispatch-consumer entry point for the authoritative readiness predicate.
 * Always delegates to ColonyBoardDB.getColonyDispatchReadiness when present;
 * the legacy fallback exists only for partial DB stubs in unit tests.
 */
export function isColonyDispatchReadyFor(
  db: { getColonyDispatchReadiness?: (colonyId: string) => ColonyDispatchReadiness } | ColonyBoardDB,
  colonyId: string,
  legacyColony?: { status?: string | null; init_state?: string | null } | null,
): boolean {
  const candidate = db as { getColonyDispatchReadiness?: (id: string) => ColonyDispatchReadiness };
  if (typeof candidate.getColonyDispatchReadiness === "function") {
    return candidate.getColonyDispatchReadiness(colonyId).ready;
  }
  return !!legacyColony && legacyColony.status === "running" && isColonyReady(legacyColony);
}

/**
 * Typed workspace/session conflict raised by `createColonyWithCoordinator`
 * when the workspace already has an active colony (or the session already
 * belongs to one). Only this error may trigger the /colony orphan-reclaim
 * path; DB/readiness/timeout failures must never be interpreted as a conflict.
 */
const PENDING_DIRTY_MARK_RETRY_BASE_MS = 25;
const PENDING_DIRTY_MARK_RETRY_MAX_MS = 250;

/** Process liveness probe used before handing a speculative lease back. */
function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export class WorkspaceConflictError extends Error {
  readonly code = "COLONY_WORKSPACE_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceConflictError";
  }
}

export function isWorkspaceConflictError(err: unknown): err is WorkspaceConflictError {
  if (err instanceof WorkspaceConflictError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "COLONY_WORKSPACE_CONFLICT"
  );
}

export interface SessionLifecycleLeaseRestore {
  epoch: number;
  lease_token: string;
  lease_pid: number | null;
  lease_instance: string | null;
  lease_operation: string | null;
  lease_colony_id: string | null;
}

export interface SessionLifecycleLease {
  sessionId: string;
  token: string;
  epoch: number;
  restore?: SessionLifecycleLeaseRestore;
}

export interface SessionLifecycleStateRow {
  session_id: string;
  epoch: number;
  next_epoch: number;
  lease_token: string | null;
  lease_pid: number | null;
  lease_instance: string | null;
  lease_operation: string | null;
  lease_colony_id: string | null;
  lease_expires_at: number;
  desired_colony_id: string | null;
  desired_permissions_json: string | null;
  desired_model_json: string | null;
  desired_version: number;
  host_state_dirty: number;
  dirty_version: number;
  updated_at: number;
}

export interface SessionLifecycleDesired {
  colonyId: string | null;
  permissions: unknown[] | null;
  model: ModelSelection | null;
}

export interface ActiveMemberReadinessRow {
  member: MemberRow;
  colonyId: string;
  colonyStatus: ColonyStatus;
  initState: ColonyInitState;
  /** Raw durable colonies.init_state mapped to the fail-closed whitelist. */
  rawInitState: ColonyInitState;
  /** True while a session's host permissions/model are not confirmed. */
  hostStateDirty: boolean;
  ownerPid: number | null;
  ownerInstance: string | null;
}

export type ColonyDispatchReadinessReason =
  | "ok"
  | "missing"
  | "not_running"
  | "init_pending"
  | "init_failed"
  | "no_live_coordinator"
  | "host_dirty";

export interface ColonyDispatchReadiness {
  ready: boolean;
  colonyId: string;
  colony?: ColonyRow;
  /** Effective readiness state (dirty host state maps to pending). */
  initState: ColonyInitState;
  /** Raw durable colonies.init_state (whitelisted, fail-closed). */
  rawInitState: ColonyInitState;
  hostStateDirty: boolean;
  reason: ColonyDispatchReadinessReason;
}

/**
 * How long a lock owned by a killed member must survive before a claim may
 * reclaim it. `kill` flips the member's state to `killed` *before* its in-flight
 * tool calls finish; releasing the locks that early would let another member
 * claim the same globs while the killed member's shell/write is still running.
 * The kill path releases locks itself once the tools quiesce, so this grace
 * period only matters for the never-quiesces safety net.
 */
export const KILL_LOCK_GRACE_MS = 60_000;

export interface PendingProvisionRow {
  id: number;
  colony_id: string;
  member_name: string;
  workspace_mode: WorkspaceMode;
  workspace_dir: string;
  workspace_branch: string | null;
  session_id: string | null;
  created_at: number;
}

export class ColonyBoardDB {
  // Per-instance fallback fail-closed registry for sessions whose dirty marker
  // could not be persisted (e.g. SQLITE_BUSY on the dirty write). Readiness
  // consumers and lazy/startup recovery consult this so a failed dirty write
  // can never silently report a session ready; a retry timer persists the
  // marker as soon as the database is writable again.
  private pendingSessionLifecycleDirty = new Set<string>();
  private pendingSessionLifecycleDirtyRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingSessionLifecycleDirtyAttempts = new Map<string, number>();
  // Monotonic per-session generation of in-process pending dirty obligations.
  // Never reset on clear (only cleared on close) so a generation captured by a
  // reconcile pass can never coincide with a later obligation after reuse.
  private pendingSessionLifecycleDirtyGenerations = new Map<string, number>();

  constructor(
    private db: SqliteDb,
    private dataDir: string,
  ) {
    initializeColonySchema(this.db);
  }

  close() {
    for (const timer of this.pendingSessionLifecycleDirtyRetries.values()) {
      clearTimeout(timer);
    }
    this.pendingSessionLifecycleDirtyRetries.clear();
    this.pendingSessionLifecycleDirtyAttempts.clear();
    this.pendingSessionLifecycleDirty.clear();
    this.pendingSessionLifecycleDirtyGenerations.clear();
    this.db.close();
  }

  isSessionLifecycleDirtyPending(sessionId: string): boolean {
    return this.pendingSessionLifecycleDirty.has(sessionId);
  }

  getSessionLifecycleDirtyPendingGeneration(sessionId: string): number {
    return this.pendingSessionLifecycleDirtyGenerations.get(sessionId) ?? 0;
  }

  /**
   * Retry persisting pending dirty markers. Called from readiness/startup read
   * paths so a pending fail-closed obligation is retried even after the
   * background backoff has grown, and a durable marker is written as soon as
   * SQLite accepts writes. Failures keep the in-process pending registry
   * fail-closed; the background timer keeps retrying with bounded rate.
   */
  flushPendingSessionLifecycleDirtyMarks(): void {
    if (this.pendingSessionLifecycleDirty.size === 0) return;
    for (const sessionId of Array.from(this.pendingSessionLifecycleDirty)) {
      const generation = this.getSessionLifecycleDirtyPendingGeneration(sessionId);
      try {
        this.markSessionLifecycleDirty(sessionId);
        this.clearPendingSessionLifecycleDirty(sessionId, generation);
      } catch {
        // Still blocked (SQLITE_BUSY etc.): keep pending fail-closed.
      }
    }
  }

  getColonyDir(colonyId: string): string {
    const dir = join(this.dataDir, "colonies", colonyId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  withImmediateTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rbErr) {
        console.warn("[opencode-colony] SQLite ROLLBACK failed:", rbErr);
      }
      throw err;
    }
  }

  createColonyWithCoordinator(args: {
    title: string;
    objective: string;
    coordinatorSessionId: string;
    workspaceDir: string;
    model?: ModelSelection;
    /** Per-plugin-setup identity. Enables detecting same-process reloads. */
    ownerInstance?: string;
  }): { colony: ColonyRow; coordinator: MemberRow } {
    // Keep the pid-only pass here: orphaned colonies in this process are handled by
    // the caller's reclaim path, which knows about live coordinator/worker rows.
    this.reconcileStaleColoniesOnStartup();
    const result = this.withImmediateTransaction(() => {
      const existingActive = this.getActiveMemberBySession(args.coordinatorSessionId);
      if (existingActive) {
        throw new WorkspaceConflictError(
          `Session already belongs to active colony '${existingActive.colony_id}' as ${existingActive.name}. Complete it first.`,
        );
      }
      const workspaceActive = this.getActiveColonies();
      if (workspaceActive.length > 0) {
        throw new WorkspaceConflictError(
          `Workspace already has an active colony '${workspaceActive[0].id}' (${workspaceActive[0].title}). Complete it first with colony{action:"complete"} in its coordinator session or via the Colony Board Complete button.`,
        );
      }

      const colonyId = `sw_${randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const pid = process.pid;
      // Colony row creation alone never implies readiness: it is inserted as
      // `pending` and only becomes `ready` after the mandatory coordinator
      // permissions are installed (markColonyInitializationReady).
      this.db
        .prepare(
          `INSERT INTO colonies (id, title, objective, status, owner_pid, owner_instance, init_state, created_at, updated_at, last_monitor_nudge_seq, monitor_nudge_count)
           VALUES (?, ?, ?, 'running', ?, ?, 'pending', ?, ?, 0, 0)`,
        )
        .run(colonyId, args.title, args.objective, pid, args.ownerInstance ?? null, now, now);

      this.db
        .prepare(
          `INSERT INTO channels (colony_id, name, topic, created_by, archived, created_at)
           VALUES (?, 'main', 'Primary colony channel', 'coordinator', 0, ?)`,
        )
        .run(colonyId, now);

      const coordId = `mb_${randomUUID().slice(0, 8)}`;
      this.db
        .prepare(
          `INSERT INTO members (
             id, colony_id, name, generation, session_id, role, added_by, group_prefix,
             model_provider, model_id, model_variant, workspace_mode, workspace_dir, workspace_branch,
             brief, state, wake_mode, wait_since, last_read_seq, last_post_seq, last_post_time,
             steps, activity, activity_kind, last_error, paused_quota, track_status, last_active_at
           ) VALUES (?, ?, 'coordinator', 1, ?, 'coordinator', 'user', NULL, ?, ?, ?, 'inherit', ?, NULL, ?, 'working', 'mentions', 0, 0, 0, NULL, 0, NULL, NULL, NULL, 0, 'open', ?)`,
        )
        .run(
          coordId,
          colonyId,
          args.coordinatorSessionId,
          args.model?.providerID ?? null,
          args.model?.id ?? null,
          args.model?.variant ?? null,
          args.workspaceDir,
          args.objective,
          now,
        );

      return {
        colony: this.getColony(colonyId)!,
        coordinator: this.getMemberById(coordId)!,
      };
    });

    this.syncMembersJson(result.colony.id);
    return result;
  }

  /**
   * Identity-fenced rollback for a coordinator initialization that failed
   * after creating its colony row (e.g. model switch / permission update
   * timed out). Marks the colony interrupted and kills its members only if
   * this exact freshly created colony is still running, still not ready
   * (pending or previously failed), with its original coordinator row still
   * live. A ready colony is never rolled back; a colony already
   * completed/interrupted, or any successor colony, is never touched.
   */
  rollbackIncompleteColonyInitialization(colonyId: string, coordinatorMemberId: string): boolean {
    const changed = this.withImmediateTransaction(() => {
      const info = this.db
        .prepare(
          `UPDATE colonies
              SET status = 'interrupted',
                  init_state = 'failed',
                  init_error = COALESCE(init_error, 'initialization rolled back'),
                  updated_at = ?
           WHERE id = ? AND status = 'running'
             AND init_state IN ('pending', 'failed')
             AND EXISTS (
               SELECT 1 FROM members
               WHERE id = ? AND colony_id = colonies.id AND role = 'coordinator' AND state != 'killed'
             )`,
        )
        .run(Date.now(), colonyId, coordinatorMemberId);
      if (info.changes === 0) return false;
      this.db
        .prepare(
          `UPDATE members SET state = 'killed', last_active_at = ?
           WHERE colony_id = ? AND state != 'killed'`,
        )
        .run(Date.now(), colonyId);
      this.db.prepare(`DELETE FROM file_locks WHERE colony_id = ?`).run(colonyId);
      this.db
        .prepare(
          `UPDATE colony_tasks SET status = 'open', assignee_member_id = NULL, assignee_name = NULL, updated_at = ?
           WHERE colony_id = ? AND status = 'assigned'`,
        )
        .run(Date.now(), colonyId);
      return true;
    });
    if (changed) this.syncMembersJson(colonyId);
    return changed;
  }

  private isPidAlive(pid: number | null | undefined): boolean {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      return err.code === "EPERM"; // EPERM means process exists but we lack permission to signal
    }
  }

  /**
   * Mark colonies abandoned by a previous plugin instance as interrupted.
   *
   * Ownership is identified by `owner_instance` when available. A bare pid is not
   * enough: the same process can reload the plugin (same pid, new instance) and two
   * different processes can share a pid over time (pid reuse). For legacy rows that
   * predate `owner_instance` (NULL) we fall back to pid liveness, and additionally
   * treat `owner_pid === process.pid` as stale because the previous plugin instance
   * in this process is necessarily gone. Residual limitation for legacy NULL rows:
   * another *live* process that reused a dead owner's pid is indistinguishable.
   */
  reconcileStaleColoniesOnStartup(currentInstance?: string): ColonyRow[] {
    type OwnedColonyRow = ColonyRow & { owner_instance?: string | null };
    const active = this.getActiveColonies() as OwnedColonyRow[];
    const stale: ColonyRow[] = [];
    const currentPid = process.pid;

    for (const colony of active) {
      if (currentInstance !== undefined) {
        if (colony.owner_instance) {
          // Live colony owned by this exact plugin instance; a different instance id
          // (including a same-process reload) is always stale.
          if (colony.owner_instance === currentInstance) continue;
          // A different instance in ANOTHER live process still owns this colony.
          // Only a same-process reload (same pid, new instance id) is safe to
          // reclaim; killing members here would interrupt a healthy colony in a
          // second OpenCode window sharing this database.
          if (colony.owner_pid !== currentPid && colony.owner_pid && this.isPidAlive(colony.owner_pid)) {
            continue;
          }
        } else {
          // Legacy row without an instance id. A matching pid means the old plugin
          // instance in this process is gone (reload/duplicate load) -> stale.
          // Otherwise keep the historical pid-liveness heuristic.
          const ownedByThisProcess = colony.owner_pid === currentPid;
          const aliveForeignPid = !!colony.owner_pid && this.isPidAlive(colony.owner_pid);
          if (!ownedByThisProcess && aliveForeignPid) continue;
        }
      } else if (
        // S2: backwards-compatible pid-only behavior when no instance id is supplied.
        colony.owner_pid &&
        (colony.owner_pid === currentPid || this.isPidAlive(colony.owner_pid))
      ) {
        continue;
      }

      // Decide and perform the transition atomically so two processes starting together
      // cannot both claim the same stale colony.
      const transitioned = this.withImmediateTransaction(() => {
        const current = this.getColony(colony.id);
        if (!current || (current.status !== "running" && current.status !== "completing")) {
          return false;
        }
        const now = Date.now();
        // Expire this stale colony's session_lifecycle desired snapshots
        // (identity-fenced by desired_colony_id and by not touching any session
        // that is an active member of a different live colony) BEFORE startup
        // dirty reconciliation runs. A coordinator session whose desired state
        // was expired is marked dirty so its host permissions are cleared only
        // after a verified reconciliation pass.
        this.expireSessionLifecycleDesiredForColonyInTx(colony.id, { markCoordinatorDirty: true });
        // RT-H1: Mark members 'killed' so partial index idx_active_member_session no longer blocks reuse
        this.db
          .prepare(
            `UPDATE members SET state = 'killed', activity = NULL, last_active_at = ?
             WHERE colony_id = ? AND state != 'killed'`,
          )
          .run(now, colony.id);
        this.db.prepare(`DELETE FROM file_locks WHERE colony_id = ?`).run(colony.id);
        this.db
          .prepare(
            `UPDATE colony_tasks SET status = 'open', assignee_member_id = NULL, assignee_name = NULL, updated_at = ?
             WHERE colony_id = ? AND status = 'assigned'`,
          )
          .run(now, colony.id);
        // A pending initialization whose owner is gone can never finish: mark
        // it durably failed alongside the interrupted colony so it is never
        // left stuck as pending for future consumers.
        this.db
          .prepare(
            `UPDATE colonies
                SET status = 'interrupted',
                    init_state = CASE WHEN init_state = 'pending' THEN 'failed' ELSE init_state END,
                    init_error = CASE WHEN init_state = 'pending' THEN COALESCE(init_error, 'startup reconciliation') ELSE init_error END,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(now, colony.id);
        return true;
      });
      if (!transitioned) continue;

      // addPost opens its own transaction; keep it outside the one above and tolerate
      // failures so one colony cannot abort reconciliation of the rest.
      try {
        this.addPost({
          colonyId: colony.id,
          authorName: "monitor",
          channel: "main",
          mentions: [],
          channelMentions: [],
          isAll: false,
          body: `Recovered on plugin startup after restart/crash: marked colony '${colony.id}' interrupted and released all locks.`,
        });
      } catch (err) {
        console.warn(`[opencode-colony] Failed to post recovery notice for stale colony '${colony.id}':`, err);
      }
      try {
        this.syncMembersJson(colony.id);
      } catch (err) {
        console.warn(`[opencode-colony] Failed to sync members.json for stale colony '${colony.id}':`, err);
      }
      stale.push(colony);
    }
    // Finalize any pending initialization left on an already-terminal colony
    // (e.g. crash between a rollback status update and the init-state update).
    try {
      this.db
        .prepare(
          `UPDATE colonies
              SET init_state = 'failed',
                  init_error = COALESCE(init_error, 'startup reconciliation'),
                  updated_at = ?
            WHERE init_state = 'pending' AND status NOT IN ('running', 'completing')`,
        )
        .run(Date.now());
    } catch (err) {
      console.warn("[opencode-colony] Failed to finalize stale pending initializations:", err);
    }
    // Expire desired snapshots still pointing at terminal/failed colonies left
    // over from earlier crashes so dirty reconciliation never chases an
    // ineligible colony forever. Identity-fenced against live successor
    // membership.
    try {
      this.db
        .prepare(
          `UPDATE session_lifecycle
              SET desired_colony_id = NULL,
                  desired_permissions_json = '[]',
                  desired_model_json = NULL,
                  desired_version = desired_version + 1,
                  updated_at = ?
            WHERE desired_colony_id IS NOT NULL
              AND desired_colony_id IN (
                SELECT id FROM colonies WHERE status != 'running' OR init_state = 'failed'
              )
              AND NOT EXISTS (
                SELECT 1 FROM members m
                JOIN colonies c ON c.id = m.colony_id
                WHERE m.session_id = session_lifecycle.session_id
                  AND m.colony_id != session_lifecycle.desired_colony_id
                  AND m.state NOT IN ('killed', 'stopped')
                  AND c.status IN ('running', 'completing')
              )`,
        )
        .run(Date.now());
    } catch (err) {
      console.warn("[opencode-colony] Failed to expire stale session lifecycle desired state:", err);
    }
    return stale;
  }

  private expireSessionLifecycleDesiredForColonyInTx(
    colonyId: string,
    opts?: { markCoordinatorDirty?: boolean },
  ): number {
    const now = Date.now();
    if (opts?.markCoordinatorDirty) {
      this.db
        .prepare(
          `UPDATE session_lifecycle
              SET host_state_dirty = 1, dirty_version = dirty_version + 1, updated_at = ?
            WHERE desired_colony_id = ?
              AND session_id IN (
                SELECT session_id FROM members WHERE colony_id = ? AND role = 'coordinator' AND session_id IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM members m
                JOIN colonies c ON c.id = m.colony_id
                WHERE m.session_id = session_lifecycle.session_id
                  AND m.colony_id != ?
                  AND m.state NOT IN ('killed', 'stopped')
                  AND c.status IN ('running', 'completing')
              )`,
        )
        .run(now, colonyId, colonyId, colonyId);
    }
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle
            SET desired_colony_id = NULL,
                desired_permissions_json = '[]',
                desired_model_json = NULL,
                desired_version = desired_version + 1,
                updated_at = ?
          WHERE desired_colony_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM members m
              JOIN colonies c ON c.id = m.colony_id
              WHERE m.session_id = session_lifecycle.session_id
                AND m.colony_id != ?
                AND m.state NOT IN ('killed', 'stopped')
                AND c.status IN ('running', 'completing')
            )`,
      )
      .run(now, colonyId, colonyId);
    return info.changes;
  }

  /**
   * Expire all session_lifecycle desired snapshots pointing at a colony (used
   * by orphan reclaim). Identity-fenced against sessions that have since
   * become active members of another live colony.
   */
  expireSessionLifecycleDesiredForColony(
    colonyId: string,
    opts?: { markCoordinatorDirty?: boolean },
  ): number {
    return this.withImmediateTransaction(() =>
      this.expireSessionLifecycleDesiredForColonyInTx(colonyId, opts),
    );
  }

  /**
   * Durable readiness transition: pending -> ready only while the colony is
   * still running and its exact coordinator member is still live. Returns
   * false when the colony was completed, rolled back, or already failed, so
   * callers cannot announce/dispatch an initialization that lost the race.
   */
  markColonyInitializationReady(
    colonyId: string,
    coordinatorMemberId: string,
    lifecycleLease?: { sessionId: string; token: string; epoch: number },
  ): boolean {
    if (lifecycleLease) {
      // Fenced against cross-process supersession: the ready transition only
      // commits while this exact session lease/epoch is still current and the
      // desired host state was recorded for this colony.
      const info = this.db
        .prepare(
          `UPDATE colonies
              SET init_state = 'ready', init_error = NULL, updated_at = ?
            WHERE id = ? AND status = 'running' AND init_state = 'pending'
              AND EXISTS (
                SELECT 1 FROM members
                WHERE id = ? AND colony_id = colonies.id AND role = 'coordinator' AND state != 'killed'
              )
              AND EXISTS (
                SELECT 1 FROM session_lifecycle
                WHERE session_id = ? AND lease_token = ? AND epoch >= ?
                  AND desired_colony_id = ? AND desired_permissions_json IS NOT NULL
              )`,
        )
        .run(
          Date.now(),
          colonyId,
          coordinatorMemberId,
          lifecycleLease.sessionId,
          lifecycleLease.token,
          lifecycleLease.epoch,
          colonyId,
        );
      return info.changes > 0;
    }
    const info = this.db
      .prepare(
        `UPDATE colonies
            SET init_state = 'ready', init_error = NULL, updated_at = ?
          WHERE id = ? AND status = 'running' AND init_state = 'pending'
            AND EXISTS (
              SELECT 1 FROM members
              WHERE id = ? AND colony_id = colonies.id AND role = 'coordinator' AND state != 'killed'
            )`,
      )
      .run(Date.now(), colonyId, coordinatorMemberId);
    return info.changes > 0;
  }

  /**
   * Persist a failed initialization durably so any live process sharing this
   * database fails closed on coordinator reuse. Never overwrites a ready state.
   */
  markColonyInitializationFailed(
    colonyId: string,
    coordinatorMemberId: string | undefined,
    error?: string,
  ): boolean {
    const info = coordinatorMemberId
      ? this.db
          .prepare(
            `UPDATE colonies
                SET init_state = 'failed', init_error = ?, updated_at = ?
              WHERE id = ? AND init_state != 'ready'
                AND EXISTS (
                  SELECT 1 FROM members
                  WHERE id = ? AND colony_id = colonies.id AND role = 'coordinator'
                )`,
          )
          .run(error ?? null, Date.now(), colonyId, coordinatorMemberId)
      : this.db
          .prepare(
            `UPDATE colonies
                SET init_state = 'failed', init_error = ?, updated_at = ?
              WHERE id = ? AND init_state != 'ready'`,
          )
          .run(error ?? null, Date.now(), colonyId);
    return info.changes > 0;
  }

  getColony(colonyId: string): ColonyRow | undefined {
    return this.db.prepare(`SELECT * FROM colonies WHERE id = ?`).get(colonyId) as ColonyRow | undefined;
  }

  getActiveColonies(): ColonyRow[] {
    return this.db
      .prepare(`SELECT * FROM colonies WHERE status IN ('running', 'completing') ORDER BY created_at DESC, rowid DESC`)
      .all() as unknown as ColonyRow[];
  }

  listColonies(limit = 50): Array<{
    id: string;
    title: string;
    status: ColonyStatus;
    created_at: number;
    updated_at: number;
    member_count: number;
    post_count: number;
  }> {
    return this.db
      .prepare(
        `SELECT
           s.id,
           s.title,
           s.status,
           s.created_at,
           s.updated_at,
           (SELECT COUNT(*) FROM members m WHERE m.colony_id = s.id) AS member_count,
           (SELECT COUNT(*) FROM board_posts p WHERE p.colony_id = s.id) AS post_count
         FROM colonies s
         ORDER BY s.updated_at DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as Array<{
        id: string;
        title: string;
        status: ColonyStatus;
        created_at: number;
        updated_at: number;
        member_count: number;
        post_count: number;
      }>;
  }

  setColonyTitle(colonyId: string, title: string) {
    this.db.prepare(`UPDATE colonies SET title = ?, updated_at = ? WHERE id = ?`).run(title, Date.now(), colonyId);
    this.syncMembersJson(colonyId);
  }

  setColonyStatus(colonyId: string, status: ColonyStatus): boolean {
    // The `completing` transition is conditional on a non-terminal current
    // status so a retry cannot reopen a colony another actor has already
    // completed. Returns whether the row was actually updated.
    const info =
      status === "completing"
        ? this.db
            .prepare(
              `UPDATE colonies SET status = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'completing')`,
            )
            .run(status, Date.now(), colonyId)
        : this.db.prepare(`UPDATE colonies SET status = ?, updated_at = ? WHERE id = ?`).run(status, Date.now(), colonyId);
    this.syncMembersJson(colonyId);
    return info.changes > 0;
  }

  updateMonitorNudge(colonyId: string, seq: number, count: number) {
    this.db
      .prepare(`UPDATE colonies SET last_monitor_nudge_seq = ?, monitor_nudge_count = ?, updated_at = ? WHERE id = ?`)
      .run(seq, count, Date.now(), colonyId);
  }

  // -------------------------------------------------------------------------
  // Channels
  // -------------------------------------------------------------------------

  createChannel(colonyId: string, name: string, topic: string, createdBy: string): ChannelRow {
    const clean = validateChannelName(name);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO channels (colony_id, name, topic, created_by, archived, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .run(colonyId, clean, topic, createdBy, now);
    return this.getChannel(colonyId, clean)!;
  }

  getChannel(colonyId: string, name: string): ChannelRow | undefined {
    const lookup = name.trim().replace(/^#+/, "").toLowerCase();
    if (!lookup) return undefined;
    return this.db
      .prepare(`SELECT * FROM channels WHERE colony_id = ? AND name = ?`)
      .get(colonyId, lookup) as ChannelRow | undefined;
  }

  listChannels(colonyId: string): Array<ChannelRow & { subscriber_count: number }> {
    return this.db
      .prepare(
        `SELECT c.*, COUNT(cm.member_id) AS subscriber_count
         FROM channels c
         LEFT JOIN channel_members cm ON cm.colony_id = c.colony_id AND cm.channel_name = c.name
         WHERE c.colony_id = ?
         GROUP BY c.colony_id, c.name
         ORDER BY c.created_at ASC`,
      )
      .all(colonyId) as unknown as Array<ChannelRow & { subscriber_count: number }>;
  }

  archiveChannel(colonyId: string, name: string) {
    const clean = normalizeChannelName(name);
    if (clean === "main") throw new Error(`Cannot archive 'main' channel.`);
    this.db.prepare(`UPDATE channels SET archived = 1 WHERE colony_id = ? AND name = ?`).run(colonyId, clean);
  }

  subscribeMemberToChannel(colonyId: string, channelName: string, memberId: string) {
    const clean = normalizeChannelName(channelName);
    const ch = this.getChannel(colonyId, clean);
    if (!ch) throw new Error(`Channel "#${clean}" does not exist.`);
    if (ch.archived) throw new Error(`Cannot subscribe to archived channel "#${clean}".`);
    this.db
      .prepare(`INSERT OR IGNORE INTO channel_members (colony_id, channel_name, member_id) VALUES (?, ?, ?)`)
      .run(colonyId, clean, memberId);
  }

  unsubscribeMemberFromChannel(colonyId: string, channelName: string, memberId: string) {
    const clean = normalizeChannelName(channelName);
    if (clean === "main") throw new Error(`Cannot unsubscribe from 'main'.`);
    this.db
      .prepare(`DELETE FROM channel_members WHERE colony_id = ? AND channel_name = ? AND member_id = ?`)
      .run(colonyId, clean, memberId);
  }

  getMemberChannels(colonyId: string, memberId: string): string[] {
    const rows = this.db
      .prepare(`SELECT channel_name FROM channel_members WHERE colony_id = ? AND member_id = ? ORDER BY channel_name ASC`)
      .all(colonyId, memberId) as Array<{ channel_name: string }>;
    const unique = new Set<string>(["main", ...rows.map((r) => r.channel_name)]);
    return Array.from(unique);
  }

  getChannelSubscriberIds(colonyId: string, channelName: string): string[] {
    const rows = this.db
      .prepare(`SELECT member_id FROM channel_members WHERE colony_id = ? AND channel_name = ?`)
      .all(colonyId, normalizeChannelName(channelName)) as Array<{ member_id: string }>;
    return rows.map((r) => r.member_id);
  }

  // -------------------------------------------------------------------------
  // Members
  // -------------------------------------------------------------------------

  insertMember(args: {
    colonyId: string;
    name: string;
    sessionId: string;
    role: MemberRole;
    addedBy: string;
    groupPrefix?: string | null;
    model?: ModelSelection;
    workspaceMode: WorkspaceMode;
    workspaceDir: string;
    workspaceBranch?: string | null;
    brief: string;
    state?: MemberState;
    lastReadSeq?: number;
    channels?: string[];
  }): MemberRow {
    const member = this.withImmediateTransaction(() => {
      // Bug #4: a spawn whose session.create() was in flight while the colony
      // completed must not resurrect a working member (and lock) into a
      // completed colony. The status check lives inside the same IMMEDIATE
      // transaction as the INSERT so it cannot race setColonyStatus().
      const colony = this.getColony(args.colonyId);
      if (!colony || colony.status !== "running") {
        throw new Error(
          `Cannot add member "@${args.name}" to colony "${args.colonyId}": colony is no longer running (status: ${colony?.status ?? "missing"}).`,
        );
      }
      const id = `mb_${randomUUID().slice(0, 8)}`;
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO members (
             id, colony_id, name, generation, session_id, role, added_by, group_prefix,
             model_provider, model_id, model_variant, workspace_mode, workspace_dir, workspace_branch,
             brief, state, wake_mode, wait_since, last_read_seq, last_post_seq, last_post_time,
             steps, activity, activity_kind, last_error, paused_quota, track_status, last_active_at
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mentions', 0, ?, 0, NULL, 0, NULL, NULL, NULL, 0, ?, ?)`,
        )
        .run(
          id,
          args.colonyId,
          args.name,
          args.sessionId,
          args.role,
          args.addedBy,
          args.groupPrefix ?? null,
          args.model?.providerID ?? null,
          args.model?.id ?? null,
          args.model?.variant ?? null,
          args.workspaceMode,
          args.workspaceDir,
          args.workspaceBranch ?? null,
          args.brief,
          args.state ?? "waiting",
          args.lastReadSeq ?? 0,
          args.role === "verifier" || args.role === "monitor" || args.role === "narrator" ? "done" : "open",
          now,
        );

      for (const ch of args.channels ?? []) {
        const clean = normalizeChannelName(ch);
        if (clean !== "main") {
          this.subscribeMemberToChannel(args.colonyId, clean, id);
        }
      }
      return this.getMemberById(id)!;
    });

    this.syncMembersJson(args.colonyId);
    return member;
  }

  getMemberById(memberId: string): MemberRow | undefined {
    return this.db.prepare(`SELECT * FROM members WHERE id = ?`).get(memberId) as MemberRow | undefined;
  }

  getMemberByName(colonyId: string, name: string): MemberRow | undefined {
    return this.db
      .prepare(`SELECT * FROM members WHERE colony_id = ? AND name = ?`)
      .get(colonyId, normalizeHandle(name)) as MemberRow | undefined;
  }

  getActiveMemberBySession(sessionId: string): MemberRow | undefined {
    return this.db
      .prepare(
        `SELECT m.* FROM members m
         JOIN colonies s ON s.id = m.colony_id
         WHERE m.session_id = ?
           AND s.status IN ('running', 'completing')
           AND m.state != 'killed'
         ORDER BY m.rowid DESC LIMIT 1`,
      )
      .get(sessionId) as MemberRow | undefined;
  }

  private normalizeDurableInitState(raw: unknown): ColonyInitState {
    // Explicit whitelist: only durable 'ready' authorizes. Unknown/missing
    // values fail closed as 'failed' (and are never treated as ready).
    if (raw === "ready") return "ready";
    if (raw === "pending") return "pending";
    return "failed";
  }

  /**
   * THE authoritative dispatch-readiness predicate for a colony. A colony may
   * receive any prompt/nudge/dispatch only when ALL hold:
   *   - it exists and its status is 'running';
   *   - its durable init_state is exactly 'ready';
   *   - a live (non-killed/stopped) coordinator membership exists;
   *   - no live member session has unconfirmed host state (host_state_dirty).
   * Every dispatch consumer (ensureCoordinator, tool gate, commands, monitor,
   * wake, quota resume, spawn) routes through this one method. DB errors
   * propagate so callers fail closed.
   */
  getColonyDispatchReadiness(colonyId: string): ColonyDispatchReadiness {
    // Retry any pending dirty write before reading so the durable marker is
    // persisted as soon as writes are possible; the pending registry keeps
    // this read fail-closed even if the retry still fails.
    this.flushPendingSessionLifecycleDirtyMarks();
    const colony = this.getColony(colonyId);
    if (!colony) {
      return {
        ready: false,
        colonyId,
        initState: "failed",
        rawInitState: "failed",
        hostStateDirty: false,
        reason: "missing",
      };
    }
    const rawInitState = this.normalizeDurableInitState(colony.init_state);
    const members = this.listMembers(colonyId, true);
    const liveCoordinator = members.find(
      (m) => m.role === "coordinator" && m.state !== "killed" && m.state !== "stopped",
    );
    let hostStateDirty = false;
    for (const member of members) {
      if (member.state === "killed" || member.state === "stopped") continue;
      if (!member.session_id) continue;
      if (this.pendingSessionLifecycleDirty.has(member.session_id)) {
        hostStateDirty = true;
        break;
      }
      const lifecycle = this.getSessionLifecycleState(member.session_id);
      if (lifecycle?.host_state_dirty) {
        hostStateDirty = true;
        break;
      }
    }
    let reason: ColonyDispatchReadinessReason = "ok";
    let initState: ColonyInitState = rawInitState;
    if (colony.status !== "running") {
      reason = "not_running";
    } else if (rawInitState !== "ready") {
      reason = rawInitState === "pending" ? "init_pending" : "init_failed";
      initState = rawInitState === "pending" ? "pending" : "failed";
    } else if (!liveCoordinator) {
      reason = "no_live_coordinator";
    } else if (hostStateDirty) {
      // While a stale cross-process mutation/reconcile is unconfirmed, the
      // live host permissions/model are not verified; fail closed as pending.
      reason = "host_dirty";
      initState = "pending";
    }
    return {
      ready: reason === "ok",
      colonyId,
      colony,
      initState,
      rawInitState,
      hostStateDirty,
      reason,
    };
  }

  isColonyDispatchReady(colonyId: string): boolean {
    return this.getColonyDispatchReadiness(colonyId).ready;
  }

  /**
   * Single authoritative authorization/readiness resolution for a session:
   * active membership plus the colony dispatch-readiness predicate. Any DB
   * error from either read propagates (fail closed) — callers cannot catch it
   * and fall through to a second independent lookup that might succeed.
   */
  getActiveMemberReadinessBySession(sessionId: string): ActiveMemberReadinessRow | undefined {
    const member = this.getActiveMemberBySession(sessionId);
    if (!member) return undefined;
    const colony = this.getColony(member.colony_id);
    if (!colony) {
      throw new Error(
        `[COLONY] Active colony '${member.colony_id}' could not be loaded for readiness check.`,
      );
    }
    const readiness = this.getColonyDispatchReadiness(member.colony_id);
    return {
      member,
      colonyId: member.colony_id,
      colonyStatus: colony.status,
      initState: readiness.initState,
      rawInitState: readiness.rawInitState,
      hostStateDirty: readiness.hostStateDirty,
      ownerPid: colony.owner_pid ?? null,
      ownerInstance: (colony as ColonyRow & { owner_instance?: string | null }).owner_instance ?? null,
    };
  }

  getSessionLifecycleState(sessionId: string): SessionLifecycleStateRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM session_lifecycle WHERE session_id = ?`)
      .get(sessionId) as SessionLifecycleStateRow | undefined;
    if (row && this.pendingSessionLifecycleDirty.has(sessionId) && !row.host_state_dirty) {
      return { ...row, host_state_dirty: 1 };
    }
    return row;
  }

  private ensureSessionLifecycleRow(sessionId: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_lifecycle
           (session_id, epoch, lease_expires_at, desired_version, host_state_dirty, updated_at)
         VALUES (?, 0, 0, 0, 0, ?)`,
      )
      .run(sessionId, Date.now());
  }

  /**
   * Cross-process per-session lifecycle lease. A live holder keeps exclusive
   * ownership until it releases or its lease expires; takeover increments the
   * monotonic fencing epoch, invalidating the previous holder's late writes.
   */
  tryAcquireSessionLifecycleLease(args: {
    sessionId: string;
    token: string;
    operation: string;
    colonyId?: string | null;
    pid: number;
    instanceId: string;
    ttlMs: number;
    now?: number;
    /**
     * Explicit lifecycle operations (a new /colony or exit cleanup) may take
     * over a still-live lease after their bounded grace wait so a wedged
     * holder cannot block user intent forever. Reconciliation must never set
     * this: it always waits for a live heartbeat-renewed holder.
     */
    allowLiveTakeover?: boolean;
  }): SessionLifecycleLease | null {
    return this.withImmediateTransaction(() => {
      const now = args.now ?? Date.now();
      this.ensureSessionLifecycleRow(args.sessionId);
      const row = this.getSessionLifecycleState(args.sessionId);
      if (!row) return null;
      // A live lease (kept fresh by its holder's heartbeat while awaiting
      // host calls) is NEVER stolen, even by explicit lifecycle operations:
      // callers wait for the holder to release/expire (bounded, retryable) so
      // healthy slow operations cannot be superseded mid-flight. `allowLiveTakeover`
      // is retained for API compatibility only; only an expired lease can be
      // taken over (incrementing the monotonic fencing epoch).
      if (row.lease_token && row.lease_token !== args.token && Number(row.lease_expires_at) > now) {
        return null;
      }
      const restore: SessionLifecycleLeaseRestore | undefined =
        row.lease_token && row.lease_token !== args.token
          ? {
              epoch: Number(row.epoch),
              lease_token: row.lease_token,
              lease_pid: row.lease_pid,
              lease_instance: row.lease_instance,
              lease_operation: row.lease_operation,
              lease_colony_id: row.lease_colony_id,
            }
          : undefined;
      // Allocate strictly above the persistent high-water mark. The high-water
      // counter never decreases across speculative hand-backs or restarts, so
      // an epoch can never be reissued after a takeover.
      const highWater = Math.max(Number(row.epoch), Number(row.next_epoch ?? 0));
      const epoch = highWater + 1;
      const info = this.db
        .prepare(
          `UPDATE session_lifecycle
              SET epoch = ?, next_epoch = ?, lease_token = ?, lease_pid = ?, lease_instance = ?,
                  lease_operation = ?, lease_colony_id = ?, lease_expires_at = ?, updated_at = ?
            WHERE session_id = ?`,
        )
        .run(
          epoch,
          epoch,
          args.token,
          args.pid,
          args.instanceId,
          args.operation,
          args.colonyId ?? null,
          now + Math.max(1, args.ttlMs),
          now,
          args.sessionId,
        );
      if (info.changes === 0) return null;
      return { sessionId: args.sessionId, token: args.token, epoch, restore };
    });
  }

  refreshSessionLifecycleLease(sessionId: string, token: string, epoch: number, ttlMs: number): boolean {
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle SET lease_expires_at = ?, updated_at = ?
          WHERE session_id = ? AND lease_token = ? AND epoch >= ?`,
      )
      .run(now + Math.max(1, ttlMs), now, sessionId, token, epoch);
    return info.changes > 0;
  }

  releaseSessionLifecycleLease(
    sessionId: string,
    token: string,
    opts?: { epoch?: number; restore?: SessionLifecycleLeaseRestore; ttlMs?: number },
  ): boolean {
    if (opts?.restore && opts.epoch !== undefined) {
      return this.withImmediateTransaction(() => {
        const now = Date.now();
        const row = this.getSessionLifecycleState(sessionId);
        if (!row || row.lease_token !== token || Number(row.epoch) !== opts.epoch) return false;
        const restore = opts.restore!;
        // The high-water epoch is NEVER lowered: a speculative hand-back writes
        // the previous holder's token back at the CURRENT high-water epoch so
        // the next takeover allocates strictly above every epoch ever issued.
        // The restored holder learns the current epoch through its next lease
        // read/renew (epoch-qualified checks accept the restored token and the
        // coordinator syncs its in-memory epoch).
        const highWater = Math.max(Number(row.epoch), Number(row.next_epoch ?? 0));
        if (!isProcessAlive(restore.lease_pid)) {
          // The previous holder is confirmed dead: never re-arm a fresh TTL for
          // a dead owner. Leave the high-water epoch in place and clear the
          // token so the next caller acquires cleanly.
          const cleared = this.db
            .prepare(
              `UPDATE session_lifecycle
                  SET epoch = ?, next_epoch = ?, lease_token = NULL, lease_pid = NULL,
                      lease_instance = NULL, lease_operation = NULL, lease_colony_id = NULL,
                      lease_expires_at = 0, updated_at = ?
                WHERE session_id = ? AND lease_token = ? AND epoch = ?`,
            )
            .run(highWater, highWater, now, sessionId, token, opts.epoch);
          return cleared.changes > 0;
        }
        const info = this.db
          .prepare(
            `UPDATE session_lifecycle
                SET epoch = ?, next_epoch = ?, lease_token = ?, lease_pid = ?, lease_instance = ?,
                    lease_operation = ?, lease_colony_id = ?, lease_expires_at = ?, updated_at = ?
              WHERE session_id = ? AND lease_token = ? AND epoch = ?`,
          )
          .run(
            highWater,
            highWater,
            restore.lease_token,
            restore.lease_pid,
            restore.lease_instance,
            restore.lease_operation,
            restore.lease_colony_id,
            now + Math.max(1, opts.ttlMs ?? 1),
            now,
            sessionId,
            token,
            opts.epoch,
          );
        return info.changes > 0;
      });
    }
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle
            SET lease_token = NULL, lease_pid = NULL, lease_instance = NULL,
                lease_operation = NULL, lease_colony_id = NULL, lease_expires_at = 0, updated_at = ?
          WHERE session_id = ? AND lease_token = ?`,
      )
      .run(Date.now(), sessionId, token);
    return info.changes > 0;
  }

  /**
   * Current high-water epoch held by `token`, or null when the token no longer
   * owns the lease. Holders use this to learn an epoch advanced by a
   * speculative hand-back (the row's high-water is never lowered).
   */
  getSessionLifecycleLeaseCurrentEpoch(sessionId: string, token: string): number | null {
    const row = this.db
      .prepare(`SELECT lease_token, epoch FROM session_lifecycle WHERE session_id = ?`)
      .get(sessionId) as { lease_token: string | null; epoch: number } | undefined;
    if (!row || row.lease_token !== token) return null;
    return Number(row.epoch);
  }

  isSessionLifecycleLeaseCurrent(sessionId: string, token: string, epoch: number): boolean {
    const row = this.db
      .prepare(`SELECT lease_token, epoch FROM session_lifecycle WHERE session_id = ?`)
      .get(sessionId) as { lease_token: string | null; epoch: number } | undefined;
    // Token identity is the ownership fence; a restored holder may still carry
    // the pre-restore epoch in memory and becomes current again (learning the
    // higher high-water epoch on its next sync/read).
    return !!row && row.lease_token === token && Number(row.epoch) >= epoch;
  }

  setSessionLifecycleDesired(sessionId: string, lease: SessionLifecycleLease, desired: SessionLifecycleDesired): boolean {
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle
            SET desired_colony_id = ?, desired_permissions_json = ?, desired_model_json = ?,
                desired_version = desired_version + 1, updated_at = ?
          WHERE session_id = ? AND lease_token = ? AND epoch >= ?`,
      )
      .run(
        desired.colonyId ?? null,
        desired.permissions === null ? null : JSON.stringify(desired.permissions),
        desired.model === null ? null : JSON.stringify(desired.model),
        now,
        sessionId,
        lease.token,
        lease.epoch,
      );
    return info.changes > 0;
  }

  clearSessionLifecycleDesiredIfColony(
    sessionId: string,
    lease: SessionLifecycleLease,
    colonyId: string,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle
            SET desired_colony_id = NULL, desired_permissions_json = '[]', desired_model_json = NULL,
                desired_version = desired_version + 1, updated_at = ?
          WHERE session_id = ? AND lease_token = ? AND epoch >= ? AND desired_colony_id = ?`,
      )
      .run(Date.now(), sessionId, lease.token, lease.epoch, colonyId);
    return info.changes > 0;
  }

  /**
   * Expire a desired snapshot that points at an ineligible/failed colony while
   * the caller holds the current fenced lease and expected desired_version.
   * Reconcile then applies the exited target (permissions []).
   */
  expireSessionLifecycleDesiredIfColony(
    sessionId: string,
    lease: SessionLifecycleLease,
    colonyId: string,
    expectedVersion: number,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle
            SET desired_colony_id = NULL, desired_permissions_json = '[]', desired_model_json = NULL,
                desired_version = desired_version + 1, updated_at = ?
          WHERE session_id = ? AND lease_token = ? AND epoch >= ?
            AND desired_colony_id = ? AND desired_version = ?`,
      )
      .run(Date.now(), sessionId, lease.token, lease.epoch, colonyId, expectedVersion);
    return info.changes > 0;
  }

  /**
   * Atomically persist a live member model change together with the session's
   * durable desired host state under the same fenced lease, so a later
   * reconciliation can never revert a legitimate model change to an older
   * snapshot and a crash cannot leave member row and desired state divergent.
   */
  applyMemberModelWithDesired(
    sessionId: string,
    lease: SessionLifecycleLease,
    desired: SessionLifecycleDesired,
    memberId: string,
    model: ModelSelection,
  ): { applied: boolean; reason?: "missing_member" | "lease_lost" } {
    const now = Date.now();
    const ROLLBACK_MISSING_MEMBER = Symbol("applyMemberModelWithDesired.missingMember");
    let reason: "missing_member" | "lease_lost" = "lease_lost";
    let colonyId: string | null = null;
    let changed: boolean;
    try {
      changed = this.withImmediateTransaction(() => {
        // The existence read and both writes share the same IMMEDIATE
        // transaction. A member deleted concurrently by another connection
        // before BEGIN can therefore never leave the desired snapshot advanced
        // while the member row update silently affects zero rows.
        const member = this.getMemberById(memberId);
        if (!member) {
          reason = "missing_member";
          return false;
        }
        const info = this.db
          .prepare(
            `UPDATE session_lifecycle
                SET desired_colony_id = ?, desired_permissions_json = ?, desired_model_json = ?,
                    desired_version = desired_version + 1, updated_at = ?
              WHERE session_id = ? AND lease_token = ? AND epoch >= ?`,
          )
          .run(
            desired.colonyId ?? null,
            desired.permissions === null ? null : JSON.stringify(desired.permissions),
            desired.model === null ? null : JSON.stringify(desired.model),
            now,
            sessionId,
            lease.token,
            lease.epoch,
          );
        if (info.changes === 0) {
          reason = "lease_lost";
          return false;
        }
        const memberUpdate = this.db
          .prepare(
            `UPDATE members
             SET model_provider = ?, model_id = ?, model_variant = ?, paused_quota = 0, last_error = NULL, last_active_at = ?
             WHERE id = ?`,
          )
          .run(model.providerID, model.id, model.variant ?? null, now, memberId);
        if (memberUpdate.changes === 0) {
          // Member vanished between the in-transaction read and UPDATE: roll
          // the desired update back so the write is all-or-nothing.
          reason = "missing_member";
          throw ROLLBACK_MISSING_MEMBER;
        }
        colonyId = member.colony_id;
        return true;
      });
    } catch (err) {
      if (err === ROLLBACK_MISSING_MEMBER) return { applied: false, reason: "missing_member" };
      throw err;
    }
    if (changed) {
      this.syncMembersJson(colonyId!);
      return { applied: true };
    }
    return { applied: false, reason };
  }

  listSessionLifecycleDirtySessions(): string[] {
    // Startup/lazy recovery entry point: retry pending writes first so a
    // marker delayed by transient SQLITE_BUSY becomes durable before listing.
    this.flushPendingSessionLifecycleDirtyMarks();
    const persisted = (
      this.db
        .prepare(`SELECT session_id FROM session_lifecycle WHERE host_state_dirty = 1 ORDER BY updated_at ASC`)
        .all() as Array<{ session_id: string }>
    ).map((r) => r.session_id);
    const merged = new Set<string>(persisted);
    for (const pending of this.pendingSessionLifecycleDirty) merged.add(pending);
    return Array.from(merged);
  }

  markSessionLifecycleDirty(sessionId: string): void {
    this.withImmediateTransaction(() => {
      this.ensureSessionLifecycleRow(sessionId);
      this.db
        .prepare(
          `UPDATE session_lifecycle
              SET host_state_dirty = 1, dirty_version = dirty_version + 1, updated_at = ?
            WHERE session_id = ?`,
        )
        .run(Date.now(), sessionId);
    });
  }

  /**
   * Durable dirty marker that never loses the fail-closed signal: if the DB
   * write fails, the session stays marked dirty in-process (readiness and
   * startup/lazy recovery consult the pending registry) and retries continue
   * with bounded-rate exponential backoff for as long as the obligation is
   * outstanding (readiness/startup reads also retry immediately). A fresh
   * dirty obligation for the same session resets backoff and attempts the
   * durable write immediately again.
   */
  markSessionLifecycleDirtyOrRetry(sessionId: string): boolean {
    const alreadyPending = this.pendingSessionLifecycleDirty.has(sessionId);
    const generation = this.getSessionLifecycleDirtyPendingGeneration(sessionId) + 1;
    this.pendingSessionLifecycleDirtyGenerations.set(sessionId, generation);
    this.pendingSessionLifecycleDirty.add(sessionId);
    // New obligation: reset attempts/backoff and cancel a pending delayed retry
    // so this mark is attempted immediately.
    this.pendingSessionLifecycleDirtyAttempts.delete(sessionId);
    const existingTimer = this.pendingSessionLifecycleDirtyRetries.get(sessionId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.pendingSessionLifecycleDirtyRetries.delete(sessionId);
    }
    try {
      this.markSessionLifecycleDirty(sessionId);
      this.clearPendingSessionLifecycleDirty(sessionId, generation);
      return true;
    } catch (err) {
      if (!alreadyPending) {
        console.warn("[opencode-colony] Failed to persist dirty host-state marker; retaining fail-closed recovery trigger:", err);
      }
      this.schedulePendingDirtyMarkRetry(sessionId);
      return false;
    }
  }

  private schedulePendingDirtyMarkRetry(sessionId: string): void {
    if (this.pendingSessionLifecycleDirtyRetries.has(sessionId)) return;
    const attempts = (this.pendingSessionLifecycleDirtyAttempts.get(sessionId) ?? 0) + 1;
    this.pendingSessionLifecycleDirtyAttempts.set(sessionId, attempts);
    // Exponential backoff capped at MAX; never abandon while pending.
    const exponent = Math.min(attempts - 1, 10);
    const delayMs = Math.min(PENDING_DIRTY_MARK_RETRY_BASE_MS * 2 ** exponent, PENDING_DIRTY_MARK_RETRY_MAX_MS);
    const timer = setTimeout(() => {
      this.pendingSessionLifecycleDirtyRetries.delete(sessionId);
      if (!this.pendingSessionLifecycleDirty.has(sessionId)) {
        this.pendingSessionLifecycleDirtyAttempts.delete(sessionId);
        return;
      }
      const generation = this.getSessionLifecycleDirtyPendingGeneration(sessionId);
      try {
        this.markSessionLifecycleDirty(sessionId);
        this.clearPendingSessionLifecycleDirty(sessionId, generation);
      } catch {
        this.schedulePendingDirtyMarkRetry(sessionId);
      }
    }, delayMs);
    timer.unref?.();
    this.pendingSessionLifecycleDirtyRetries.set(sessionId, timer);
  }

  /**
   * Clear the in-process pending dirty obligation. When `expectedGeneration`
   * is supplied the clear is generation-fenced: an obligation registered
   * after that generation was captured is never wiped.
   */
  clearPendingSessionLifecycleDirty(sessionId: string, expectedGeneration?: number): boolean {
    if (
      expectedGeneration !== undefined &&
      this.getSessionLifecycleDirtyPendingGeneration(sessionId) !== expectedGeneration
    ) {
      return false;
    }
    this.pendingSessionLifecycleDirty.delete(sessionId);
    this.pendingSessionLifecycleDirtyAttempts.delete(sessionId);
    const timer = this.pendingSessionLifecycleDirtyRetries.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.pendingSessionLifecycleDirtyRetries.delete(sessionId);
    }
    return true;
  }

  clearSessionLifecycleDirtyIfVersion(
    sessionId: string,
    desiredVersion: number,
    token: string,
    epoch: number,
    expectedDirtyVersion: number,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE session_lifecycle SET host_state_dirty = 0, updated_at = ?
          WHERE session_id = ? AND desired_version = ? AND dirty_version = ?
            AND lease_token = ? AND epoch >= ?`,
      )
      .run(Date.now(), sessionId, desiredVersion, expectedDirtyVersion, token, epoch);
    return info.changes > 0;
  }

  getMemberForActiveColonyPolicy(sessionId: string): MemberRow | undefined {
    return this.db
      .prepare(
        `SELECT m.* FROM members m
         JOIN colonies s ON s.id = m.colony_id
         WHERE m.session_id = ? AND s.status IN ('running', 'completing')
         ORDER BY m.rowid DESC LIMIT 1`,
      )
      .get(sessionId) as MemberRow | undefined;
  }

  getLatestMemberBySession(sessionId: string): MemberRow | undefined {
    return this.db
      .prepare(`SELECT * FROM members WHERE session_id = ? ORDER BY rowid DESC LIMIT 1`)
      .get(sessionId) as MemberRow | undefined;
  }

  listMembers(colonyId: string, includeKilled = true): MemberRow[] {
    if (includeKilled) {
      return this.db
        .prepare(`SELECT * FROM members WHERE colony_id = ? ORDER BY rowid ASC`)
        .all(colonyId) as unknown as MemberRow[];
    }
    return this.db
      .prepare(`SELECT * FROM members WHERE colony_id = ? AND state != 'killed' ORDER BY rowid ASC`)
      .all(colonyId) as unknown as MemberRow[];
  }

  setMemberState(
    memberId: string,
    state: MemberState,
    opts?: { activity?: string | null; activityKind?: string | null; error?: string | null; pausedQuota?: boolean },
  ): boolean {
    const member = this.getMemberById(memberId);
    if (!member) return false;
    if (member.state === "killed" && state !== "killed") return false;
    // `undefined` preserves the stored value; explicit `null` clears it.
    // Clearing `activity` also clears `activity_kind` unless the caller
    // passed an explicit kind — a kind without its activity is stale.
    const activity = opts?.activity === undefined ? member.activity : opts.activity;
    const activityKind =
      opts?.activityKind !== undefined
        ? opts.activityKind
        : opts?.activity === null
          ? null
          : member.activity_kind;
    const lastError = opts?.error === undefined ? member.last_error : opts.error;
    const pausedQuota = opts?.pausedQuota === undefined ? member.paused_quota : opts.pausedQuota ? 1 : 0;
    if (
      member.state === state &&
      member.activity === activity &&
      member.activity_kind === activityKind &&
      member.last_error === lastError &&
      member.paused_quota === pausedQuota
    ) {
      return false;
    }
    const now = Date.now();
    // Non-kill transitions are conditional on the persisted state still
    // being non-killed: a kill committed by another process between the
    // read above and this update must never be overwritten back to a live
    // state (stale-writer resurrection).
    const info =
      state === "killed"
        ? this.db
            .prepare(
              `UPDATE members
               SET state = ?,
                   activity = ?,
                   activity_kind = ?,
                   last_error = ?,
                   paused_quota = ?,
                   last_active_at = ?
               WHERE id = ?`,
            )
            .run(state, activity, activityKind, lastError, pausedQuota, now, memberId)
        : this.db
            .prepare(
              `UPDATE members
               SET state = ?,
                   activity = ?,
                   activity_kind = ?,
                   last_error = ?,
                   paused_quota = ?,
                   last_active_at = ?
               WHERE id = ? AND state != 'killed'`,
            )
            .run(state, activity, activityKind, lastError, pausedQuota, now, memberId);
    this.syncMembersJson(member.colony_id);
    if (state === "killed" && info.changes > 0) {
      // Invariant: a killed member can no longer work its plan units, so
      // return its still-assigned units to the open pool (done units stay
      // done). Raw-SQL kill paths release inside their own transactions;
      // this covers setMemberState-driven kills (kill actions, completion
      // sweeps, orphan reclaim). Idempotent with explicit releases.
      this.releaseTasksForMember(memberId);
    }
    return info.changes > 0;
  }

  /**
   * Atomically transition a member to `killed` and release its locks and
   * assigned plan units, succeeding only for the first caller. Rollback paths use this to
   * acquire cleanup ownership: whoever's conditional update wins owns lock
   * release/workspace cleanup, so a concurrent killMember/completion
   * (whose deferred cleanup may be deliberately waiting on
   * quiescence/grace) is never overridden — across processes as well as
   * in-process awaits, with no gap between acquiring ownership and
   * releasing the locks.
   */
  tryKillAndReleaseLocks(memberId: string, opts?: { requireRunningColony?: boolean }): boolean {
    const member = this.getMemberById(memberId);
    if (!member) return false;
    const changed = this.withImmediateTransaction(() => {
      // Launched rollbacks pass requireRunningColony: once completion has
      // begun (colony completing/completed), teardown owns the member and
      // its workspace/locks even if it has not killed the row yet.
      const info = this.db
        .prepare(
          `UPDATE members SET state = 'killed', last_active_at = ? WHERE id = ? AND state != 'killed'` +
            (opts?.requireRunningColony
              ? ` AND EXISTS (SELECT 1 FROM colonies WHERE colonies.id = members.colony_id AND colonies.status = 'running')`
              : ``),
        )
        .run(Date.now(), memberId);
      if (info.changes > 0) {
        this.db.prepare(`DELETE FROM file_locks WHERE owner_member_id = ?`).run(memberId);
        this.db
          .prepare(
            `UPDATE colony_tasks SET status = 'open', assignee_member_id = NULL, assignee_name = NULL, updated_at = ?
             WHERE assignee_member_id = ? AND status = 'assigned'`,
          )
          .run(Date.now(), memberId);
      }
      return info.changes > 0;
    });
    if (changed) this.syncMembersJson(member.colony_id);
    return changed;
  }

  setMemberModel(memberId: string, model: ModelSelection) {
    const member = this.getMemberById(memberId);
    if (!member) return;
    this.db
      .prepare(
        `UPDATE members
         SET model_provider = ?, model_id = ?, model_variant = ?, paused_quota = 0, last_error = NULL, last_active_at = ?
         WHERE id = ?`,
      )
      .run(model.providerID, model.id, model.variant ?? null, Date.now(), memberId);
    this.syncMembersJson(member.colony_id);
  }

  setMemberWait(memberId: string, wakeMode: WakeMode, waitSince: number) {
    this.db
      .prepare(`UPDATE members SET wake_mode = ?, wait_since = ?, state = 'waiting', activity = NULL, activity_kind = NULL, last_active_at = ? WHERE id = ? AND state != 'killed'`)
      .run(wakeMode, waitSince, Date.now(), memberId);
    const member = this.getMemberById(memberId);
    if (member) this.syncMembersJson(member.colony_id);
  }

  incrementMemberSteps(memberId: string, activity?: string, activityKind?: string) {
    this.db
      .prepare(
        `UPDATE members SET steps = steps + 1, activity = COALESCE(?, activity), activity_kind = COALESCE(?, activity_kind), last_active_at = ? WHERE id = ?`,
      )
      .run(activity ?? null, activityKind ?? null, Date.now(), memberId);
    if (activity) {
      const member = this.getMemberById(memberId);
      if (member) this.syncMembersJson(member.colony_id);
    }
  }

  setTrackStatus(memberId: string, status: TrackStatus) {
    this.db
      .prepare(`UPDATE members SET track_status = ?, last_active_at = ? WHERE id = ?`)
      .run(status, Date.now(), memberId);
    const member = this.getMemberById(memberId);
    if (member) this.syncMembersJson(member.colony_id);
  }

  advanceReadCursor(memberId: string, seq: number) {
    this.db
      .prepare(`UPDATE members SET last_read_seq = MAX(last_read_seq, ?) WHERE id = ?`)
      .run(seq, memberId);
    const member = this.getMemberById(memberId);
    if (member) this.syncMembersJson(member.colony_id);
  }

  // -------------------------------------------------------------------------
  // Board Posts
  // -------------------------------------------------------------------------

  addPost(args: {
    colonyId: string;
    authorName: string;
    channel: string;
    mentions: string[];
    channelMentions: string[];
    isAll: boolean;
    body: string;
  }): BoardPostRow {
    let mirrorFailed = false;
    try {
      const post = this.withImmediateTransaction(() => {
        const row = this.db
          .prepare(`SELECT COALESCE(MAX(colony_seq), 0) AS max_seq FROM board_posts WHERE colony_id = ?`)
          .get(args.colonyId) as { max_seq: number };
        const colonySeq = row.max_seq + 1;
        const now = Date.now();
        const info = this.db
          .prepare(
            `INSERT INTO board_posts (colony_id, colony_seq, channel, author_name, mentions_json, channel_mentions_json, is_all, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            args.colonyId,
            colonySeq,
            args.channel,
            args.authorName,
            JSON.stringify(args.mentions),
            JSON.stringify(args.channelMentions),
            args.isAll ? 1 : 0,
            args.body,
            now,
          );

        this.db
          .prepare(`UPDATE members SET last_post_seq = ?, last_post_time = ? WHERE colony_id = ? AND name = ?`)
          .run(colonySeq, now, args.colonyId, args.authorName);

        const inserted = this.db
          .prepare(`SELECT * FROM board_posts WHERE seq = ?`)
          .get(Number(info.lastInsertRowid)) as BoardPostRow;

        // Append the file mirror inside the same transaction that inserted the
        // row. The old order — COMMIT, then append — left board.jsonl a line
        // short whenever the append failed, and nothing re-read that file until
        // the next startup rebuild, so the divergence was silent.
        //
        // A mirror failure still must not cost the caller its post: SQLite
        // holds the truth, so record the miss and rewrite the file from the
        // committed rows below.
        try {
          this.appendBoardJsonl(inserted);
        } catch (err) {
          mirrorFailed = true;
          console.warn("[opencode-colony] Failed to append board.jsonl; repairing the mirror:", err);
        }
        return inserted;
      });

      if (mirrorFailed) this.repairBoardJsonl(post.colony_id);
      return post;
    } catch (err) {
      // The append may have landed before a failed COMMIT. Converge the mirror
      // so board.jsonl never keeps a post the transaction rolled back.
      this.repairBoardJsonl(args.colonyId);
      throw err;
    }
  }

  getPostsPage(
    colonyId: string,
    sinceSeq = 0,
    limit = 30,
    channelsFilter?: string[] | "*",
  ): { posts: BoardPostRow[]; hasMore: boolean } {
    let rows: BoardPostRow[];
    if (!channelsFilter || channelsFilter === "*") {
      rows = this.db
        .prepare(`SELECT * FROM board_posts WHERE colony_id = ? AND colony_seq > ? ORDER BY colony_seq ASC LIMIT ?`)
        .all(colonyId, sinceSeq, limit + 1) as unknown as BoardPostRow[];
    } else {
      const placeholders = channelsFilter.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT * FROM board_posts WHERE colony_id = ? AND colony_seq > ? AND channel IN (${placeholders}) ORDER BY colony_seq ASC LIMIT ?`,
        )
        .all(colonyId, sinceSeq, ...channelsFilter, limit + 1) as unknown as BoardPostRow[];
    }
    const hasMore = rows.length > limit;
    return { posts: hasMore ? rows.slice(0, limit) : rows, hasMore };
  }

  getLatestPostsWindow(
    colonyId: string,
    limit = 500,
    channelsFilter?: string[] | "*",
  ): { posts: BoardPostRow[]; hasMore: boolean } {
    let rows: BoardPostRow[];
    if (!channelsFilter || channelsFilter === "*") {
      rows = this.db
        .prepare(`SELECT * FROM board_posts WHERE colony_id = ? ORDER BY colony_seq DESC LIMIT ?`)
        .all(colonyId, limit + 1) as unknown as BoardPostRow[];
    } else {
      const placeholders = channelsFilter.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT * FROM board_posts WHERE colony_id = ? AND channel IN (${placeholders}) ORDER BY colony_seq DESC LIMIT ?`,
        )
        .all(colonyId, ...channelsFilter, limit + 1) as unknown as BoardPostRow[];
    }
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    sliced.reverse();
    return { posts: sliced, hasMore };
  }

  /**
   * Fetch specific posts by per-colony sequence number, ordered oldest-first,
   * optionally restricted to the given channel allowlist.
   */
  getPostsByColonySeqs(
    colonyId: string,
    seqs: number[],
    channelsFilter?: string[] | "*",
  ): BoardPostRow[] {
    const uniqueSeqs = Array.from(
      new Set(seqs.filter((s) => typeof s === "number" && Number.isInteger(s) && s > 0)),
    );
    if (uniqueSeqs.length === 0) return [];
    if (Array.isArray(channelsFilter) && channelsFilter.length === 0) return [];

    const seqPlaceholders = uniqueSeqs.map(() => "?").join(", ");
    if (!channelsFilter || channelsFilter === "*") {
      return this.db
        .prepare(
          `SELECT * FROM board_posts WHERE colony_id = ? AND colony_seq IN (${seqPlaceholders}) ORDER BY colony_seq ASC`,
        )
        .all(colonyId, ...uniqueSeqs) as unknown as BoardPostRow[];
    }
    const chPlaceholders = channelsFilter.map(() => "?").join(", ");
    return this.db
      .prepare(
        `SELECT * FROM board_posts WHERE colony_id = ? AND colony_seq IN (${seqPlaceholders}) AND channel IN (${chPlaceholders}) ORDER BY colony_seq ASC`,
      )
      .all(colonyId, ...uniqueSeqs, ...channelsFilter) as unknown as BoardPostRow[];
  }

  /**
   * The page of posts immediately older than `beforeSeq`, returned oldest-first.
   * Backwards paging for callers that must examine the whole board (for example
   * verifier-pass freshness) without loading every post at once.
   */
  getPostsBefore(
    colonyId: string,
    beforeSeq: number,
    limit = 200,
    channelsFilter?: string[] | "*",
  ): { posts: BoardPostRow[]; hasMore: boolean } {
    if (Array.isArray(channelsFilter) && channelsFilter.length === 0) {
      return { posts: [], hasMore: false };
    }
    let rows: BoardPostRow[];
    if (!channelsFilter || channelsFilter === "*") {
      rows = this.db
        .prepare(`SELECT * FROM board_posts WHERE colony_id = ? AND colony_seq < ? ORDER BY colony_seq DESC LIMIT ?`)
        .all(colonyId, beforeSeq, limit + 1) as unknown as BoardPostRow[];
    } else {
      const chPlaceholders = channelsFilter.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT * FROM board_posts WHERE colony_id = ? AND colony_seq < ? AND channel IN (${chPlaceholders}) ORDER BY colony_seq DESC LIMIT ?`,
        )
        .all(colonyId, beforeSeq, ...channelsFilter, limit + 1) as unknown as BoardPostRow[];
    }
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    sliced.reverse();
    return { posts: sliced, hasMore };
  }

  getLatestPost(colonyId: string): BoardPostRow | undefined {
    return this.db
      .prepare(`SELECT * FROM board_posts WHERE colony_id = ? ORDER BY colony_seq DESC LIMIT 1`)
      .get(colonyId) as BoardPostRow | undefined;
  }

  countUnreadForMember(
    colonyId: string,
    memberId: string,
    memberName: string,
    lastReadSeq: number,
    subscribedChannels?: string[],
  ): number {
    const channels = subscribedChannels ?? this.getMemberChannels(colonyId, memberId);
    if (channels.length === 0) return 0;
    const chPlaceholders = channels.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM board_posts
         WHERE colony_id = ?
           AND colony_seq > ?
           AND author_name != ?
           AND channel IN (${chPlaceholders})`,
      )
      .get(colonyId, lastReadSeq, memberName, ...channels) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  // -------------------------------------------------------------------------
  // File Locks
  // -------------------------------------------------------------------------

  listLocks(colonyId: string): FileLockRow[] {
    return this.db
      .prepare(`SELECT * FROM file_locks WHERE colony_id = ? ORDER BY id ASC`)
      .all(colonyId) as unknown as FileLockRow[];
  }

  releaseLocksForMember(memberId: string) {
    this.db.prepare(`DELETE FROM file_locks WHERE owner_member_id = ?`).run(memberId);
  }

  releaseAllLocksForColony(colonyId: string) {
    this.db.prepare(`DELETE FROM file_locks WHERE colony_id = ?`).run(colonyId);
  }

  /**
   * Terminal admission barrier for colony completion: in one IMMEDIATE
   * transaction, mark the colony completed, release all its locks, and
   * capture the full member list. Members inserted by another connection
   * before this transaction are captured for host cleanup; inserts after
   * it are rejected by the insertMember `running` check. Host-side cleanup
   * of captured members happens after the transaction commits.
   */
  finalizeColony(colonyId: string, coordinatorMemberId?: string): MemberRow[] {
    const members = this.withImmediateTransaction(() => {
      this.db.prepare(`UPDATE colonies SET status = 'completed', updated_at = ? WHERE id = ?`).run(Date.now(), colonyId);
      // Coordinator termination commits atomically with the barrier: if
      // this transaction fails, the coordinator stays live and authorized
      // to retry completion.
      if (coordinatorMemberId) {
        this.db
          .prepare(`UPDATE members SET state = 'killed', last_active_at = ? WHERE id = ? AND state != 'killed'`)
          .run(Date.now(), coordinatorMemberId);
      }
      // Atomically kill every remaining live member in the barrier
      // transaction: a teardown kill that failed earlier (e.g. writer
      // contention) must not leave a working row in a completed colony.
      // Host interrupts/workspace cleanup for these members run after
      // commit in the caller's finally block.
      this.db
        .prepare(`UPDATE members SET state = 'killed', last_active_at = ? WHERE colony_id = ? AND state != 'killed'`)
        .run(Date.now(), colonyId);
      // Atomically return every still-assigned unit to the open pool: the
      // assignees are now killed, and per-member release in the completion
      // sweeps cannot cover members captured only by this barrier.
      this.db
        .prepare(
          `UPDATE colony_tasks SET status = 'open', assignee_member_id = NULL, assignee_name = NULL, updated_at = ?
           WHERE colony_id = ? AND status = 'assigned'`,
        )
        .run(Date.now(), colonyId);
      this.db.prepare(`DELETE FROM file_locks WHERE colony_id = ?`).run(colonyId);
      return this.listMembers(colonyId, true);
    });
    this.syncMembersJson(colonyId);
    return members;
  }

  claimLocksAtomic(
    colonyId: string,
    ownerMemberId: string,
    ownerName: string,
    rawGlobs: string[],
    nowMs?: number,
  ): { claimed: string[]; conflicts: Array<{ requested: string; existing: string; owner: string }> } {
    const owner = normalizeHandle(ownerName);
    const normalized = Array.from(new Set(rawGlobs.map(validateAndNormalizeGlob)));

    return this.withImmediateTransaction(() => {
      // Bug #4: never claim locks for a completed/completing colony or a
      // killed/missing owner. Completion releases all locks, so a spawn that
      // resumes after teardown must fail here instead of re-claiming.
      const colony = this.getColony(colonyId);
      if (!colony || colony.status !== "running") {
        throw new Error(
          `Cannot claim locks in colony "${colonyId}": colony is no longer running (status: ${colony?.status ?? "missing"}).`,
        );
      }
      const ownerMember = this.getMemberById(ownerMemberId);
      if (!ownerMember || ownerMember.colony_id !== colonyId || ownerMember.state === "killed") {
        throw new Error(
          `Cannot claim locks for member "@${owner}" in colony "${colonyId}": owner is no longer a live member of the colony.`,
        );
      }
      const conflicts: Array<{ requested: string; existing: string; owner: string }> = [];
      const existing = this.listLocks(colonyId);
      // RT-H4: clean up only truly orphaned locks. Member rows are retained
      // after a kill, so `state='killed'` is NOT a signal that the owner is
      // gone: its in-flight tools may still be writing. Reclaim a lock only
      // when the owner row no longer exists at all, or when the owner is not
      // live (e.g. killed) and the lock has outlived KILL_LOCK_GRACE_MS (the
      // deferred-cleanup safety net case). A live owner keeps its lock however
      // long it has held it.
      const allMembers = this.listMembers(colonyId, true);
      const memberById = new Map(allMembers.map((m) => [m.id, m]));
      const liveIds = new Set(this.listMembers(colonyId, false).map((m) => m.id));
      const now = Date.now();
      const expiryNow = nowMs ?? now;
      for (const lock of existing) {
        const live = liveIds.has(lock.owner_member_id);
        const owner = memberById.get(lock.owner_member_id);
        const orphaned = !owner;
        const graceAnchor = owner ? Math.max(lock.claimed_at, owner.last_active_at) : lock.claimed_at;
        const expired = !live && expiryNow - graceAnchor >= KILL_LOCK_GRACE_MS;
        if (orphaned || expired) {
          this.db.prepare(`DELETE FROM file_locks WHERE id = ?`).run(lock.id);
        }
      }

      // Re-fetch remaining active locks from live owners
      const activeLocks = this.listLocks(colonyId);

      for (const req of normalized) {
        for (const lock of activeLocks) {
          if (lock.owner_member_id === ownerMemberId) continue;
          if (globsPotentiallyOverlap(req, lock.glob_pattern)) {
            conflicts.push({
              requested: req,
              existing: lock.glob_pattern,
              owner: lock.owner_name,
            });
          }
        }
      }

      if (conflicts.length > 0) {
        return { claimed: [], conflicts };
      }

      const stmt = this.db.prepare(
        `INSERT INTO file_locks (colony_id, glob_pattern, owner_name, owner_member_id, claimed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(colony_id, glob_pattern) DO UPDATE SET
           owner_name = excluded.owner_name,
           owner_member_id = excluded.owner_member_id,
           claimed_at = excluded.claimed_at`,
      );
      const claimed: string[] = [];
      for (const req of normalized) {
        const info = stmt.run(colonyId, req, owner, ownerMemberId, now);
        if (info.changes > 0) {
          claimed.push(req);
        }
      }
      return { claimed, conflicts: [] };
    });
  }

  // -------------------------------------------------------------------------
  // Antigravity File Mirrors (members.json & board.jsonl)
  // -------------------------------------------------------------------------

  syncMembersJson(colonyId: string) {
    try {
      const payload = this.serializeMembersJson(colonyId);
      if (payload === null) return;
      writeFileAtomic(join(this.getColonyDir(colonyId), "members.json"), payload);
    } catch (err) {
      console.warn("[opencode-colony] Failed to sync members.json:", err);
    }
  }

  /**
   * Serialize the members.json mirror for a colony, or null when the colony does
   * not exist. Kept separate so syncMembersJson and rebuildMirrors share exactly
   * the same JSON shape.
   */
  private serializeMembersJson(colonyId: string): string | null {
    const colony = this.getColony(colonyId);
    if (!colony) return null;
    const members = this.listMembers(colonyId, true);
    const record: Record<string, unknown> = {};
    for (const m of members) {
      record[m.name] = {
        conversation_id: m.session_id,
        role: m.role,
        model: m.model_provider && m.model_id ? `${m.model_provider}/${m.model_id}${m.model_variant ? `#${m.model_variant}` : ""}` : null,
        workspace: m.workspace_mode,
        workspace_dir: m.workspace_dir,
        channels: this.getMemberChannels(colonyId, m.id),
        wake_mode: m.wake_mode,
        wait_since: m.wait_since,
        last_read_seq: m.last_read_seq,
        killed: m.state === "killed",
      };
    }
    return JSON.stringify({ title: colony.title, status: colony.status, members: record }, null, 2);
  }

  /**
   * Rewrite both JSON mirrors (members.json and board.jsonl) for every colony in
   * the database from authoritative SQLite rows. Repair path for mirrors that
   * were truncated by a crash or lost a board line. Never throws.
   */
  rebuildMirrors(): void {
    let colonies: ColonyRow[];
    try {
      colonies = this.db
        .prepare(`SELECT * FROM colonies ORDER BY created_at ASC, rowid ASC`)
        .all() as unknown as ColonyRow[];
    } catch (err) {
      console.warn("[opencode-colony] Failed to load colonies for mirror rebuild:", err);
      return;
    }

    for (const colony of colonies) {
      try {
        const payload = this.serializeMembersJson(colony.id);
        if (payload !== null) {
          writeFileAtomic(join(this.getColonyDir(colony.id), "members.json"), payload);
        }
      } catch (err) {
        console.warn(`[opencode-colony] Failed to rebuild members.json for ${colony.id}:`, err);
      }

      this.repairBoardJsonl(colony.id);
    }
  }

  // -------------------------------------------------------------------------
  // Pending workspace provisions (crash journal)
  // -------------------------------------------------------------------------

  insertPendingProvision(args: {
    colonyId: string;
    memberName: string;
    workspaceMode: WorkspaceMode;
    workspaceDir: string;
    workspaceBranch?: string | null;
  }): number {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO pending_provisions (
           colony_id, member_name, workspace_mode, workspace_dir, workspace_branch, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.colonyId,
        args.memberName,
        args.workspaceMode,
        args.workspaceDir,
        args.workspaceBranch ?? null,
        now,
      );
    return Number(res.lastInsertRowid);
  }

  setPendingProvisionSession(id: number, sessionId: string): void {
    this.db.prepare(`UPDATE pending_provisions SET session_id = ? WHERE id = ?`).run(sessionId, id);
  }

  deletePendingProvision(id: number): void {
    this.db.prepare(`DELETE FROM pending_provisions WHERE id = ?`).run(id);
  }

  listPendingProvisions(): PendingProvisionRow[] {
    return this.db
      .prepare(`SELECT * FROM pending_provisions ORDER BY id ASC`)
      .all() as unknown as PendingProvisionRow[];
  }

  // -------------------------------------------------------------------------
  // Colony unit plan
  // -------------------------------------------------------------------------

  createPlan(colonyId: string, labels: string[]): ColonyTaskRow[] {
    const cleaned = labels.map((label) => String(label).trim()).filter((label) => label.length > 0);
    if (cleaned.length === 0) throw new Error("At least one unit is required.");
    if (cleaned.length > 50) throw new Error("A plan may contain at most 50 units.");

    return this.withImmediateTransaction(() => {
      const progress = this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM colony_tasks WHERE colony_id = ? AND status != 'open'`,
        )
        .get(colonyId) as { c: number };
      if (Number(progress.c) > 0) {
        throw new Error("A plan is already in progress for this colony.");
      }
      this.db.prepare(`DELETE FROM colony_tasks WHERE colony_id = ? AND status = 'open'`).run(colonyId);

      const now = Date.now();
      const insert = this.db.prepare(
        `INSERT INTO colony_tasks (colony_id, seq, label, status, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, ?)`,
      );
      for (let i = 0; i < cleaned.length; i++) {
        insert.run(colonyId, i + 1, cleaned[i], now, now);
      }
      return this.listTasks(colonyId);
    });
  }

  listTasks(colonyId: string): ColonyTaskRow[] {
    return this.db
      .prepare(`SELECT * FROM colony_tasks WHERE colony_id = ? ORDER BY seq ASC`)
      .all(colonyId) as unknown as ColonyTaskRow[];
  }

  getTaskCounts(colonyId: string): { total: number; open: number; assigned: number; done: number } {
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS c FROM colony_tasks WHERE colony_id = ? GROUP BY status`)
      .all(colonyId) as unknown as Array<{ status: string; c: number }>;
    const counts = { total: 0, open: 0, assigned: 0, done: 0 };
    for (const row of rows) {
      const n = Number(row.c);
      counts.total += n;
      if (row.status === "open" || row.status === "assigned" || row.status === "done") {
        counts[row.status] += n;
      }
    }
    return counts;
  }

  assignTasks(
    colonyId: string,
    memberId: string,
    memberName: string,
    taskIds: number[],
  ): ColonyTaskRow[] {
    const ids = Array.from(new Set(taskIds.map((id) => Number(id))));
    if (ids.length === 0) throw new Error("At least one task id is required.");

    return this.withImmediateTransaction(() => {
      // Bug #4 follow-up: never assign tasks into a torn-down colony or to
      // a finished/killed assignee. Assignment happens inside
      // spawnSingleMember before the opening prompt, but completion/kill can
      // still interleave with the spawn's awaits (and other callers assign
      // outside any spawn).
      const colony = this.getColony(colonyId);
      if (!colony || colony.status !== "running") {
        throw new Error(
          `Cannot assign tasks in colony "${colonyId}": colony is no longer running (status: ${colony?.status ?? "missing"}).`,
        );
      }
      const assignee = this.getMemberById(memberId);
      if (!assignee || assignee.colony_id !== colonyId || assignee.state === "killed") {
        throw new Error(
          `Cannot assign tasks to member "@${memberName}" in colony "${colonyId}": member is no longer a live member of the colony.`,
        );
      }
      if (assignee.track_status === "done") {
        throw new Error(
          `Cannot assign tasks to member "@${memberName}" in colony "${colonyId}": member has already finished its track.`,
        );
      }
      const now = Date.now();
      const update = this.db.prepare(
        `UPDATE colony_tasks
           SET status = 'assigned', assignee_member_id = ?, assignee_name = ?, updated_at = ?
         WHERE colony_id = ? AND id = ? AND status = 'open'`,
      );
      for (const id of ids) {
        const row = this.db
          .prepare(`SELECT * FROM colony_tasks WHERE id = ?`)
          .get(id) as ColonyTaskRow | undefined;
        if (!row) throw new Error(`Task ${id} does not exist.`);
        if (row.colony_id !== colonyId) throw new Error(`Task ${id} does not belong to this colony.`);
        if (row.status !== "open") throw new Error(`Task ${id} is already ${row.status}.`);
        update.run(memberId, memberName, now, colonyId, id);
      }
      return ids
        .map((id) => this.db.prepare(`SELECT * FROM colony_tasks WHERE id = ?`).get(id) as ColonyTaskRow)
        .sort((a, b) => a.seq - b.seq);
    });
  }

  completeTasksForMember(memberId: string, excludeTaskIds: number[] = []): number {
    const excluded = Array.from(
      new Set(excludeTaskIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)),
    );
    const now = Date.now();
    if (excluded.length === 0) {
      const res = this.db
        .prepare(
          `UPDATE colony_tasks SET status = 'done', updated_at = ?
           WHERE assignee_member_id = ? AND status != 'done'`,
        )
        .run(now, memberId);
      return Number(res.changes);
    }
    const placeholders = excluded.map(() => "?").join(", ");
    const res = this.db
      .prepare(
        `UPDATE colony_tasks SET status = 'done', updated_at = ?
         WHERE assignee_member_id = ? AND status != 'done' AND id NOT IN (${placeholders})`,
      )
      .run(now, memberId, ...excluded);
    return Number(res.changes);
  }

  completeTasksByIds(taskIds: number[]): number {
    const ids = Array.from(
      new Set(taskIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)),
    );
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(", ");
    const res = this.db
      .prepare(
        `UPDATE colony_tasks SET status = 'done', updated_at = ?
         WHERE status != 'done' AND id IN (${placeholders})`,
      )
      .run(Date.now(), ...ids);
    return Number(res.changes);
  }

  releaseTasksForMember(memberId: string): number {
    const res = this.db
      .prepare(
        `UPDATE colony_tasks
            SET status = 'open', assignee_member_id = NULL, assignee_name = NULL, updated_at = ?
          WHERE assignee_member_id = ? AND status = 'assigned'`,
      )
      .run(Date.now(), memberId);
    return Number(res.changes);
  }

  /**
   * Append one post to the board.jsonl mirror.
   *
   * Throws on failure (unlike the rest of the mirror paths) so the caller knows
   * the file is behind the DB and can converge it. Called from inside
   * `addPost`'s transaction.
   */
  private appendBoardJsonl(post: BoardPostRow) {
    appendFileSync(join(this.getColonyDir(post.colony_id), "board.jsonl"), formatBoardJsonlLine(post) + "\n", "utf8");
  }

  /**
   * Rewrite one colony's board.jsonl from authoritative SQLite rows.
   *
   * Repair path for a mirror that fell behind (a torn append, a crash during
   * the previous run, or a failed append in `addPost`). Never throws: a repair
   * that cannot run just leaves the divergence for the next startup rebuild.
   */
  private repairBoardJsonl(colonyId: string): void {
    try {
      const rows = this.db
        .prepare(`SELECT * FROM board_posts WHERE colony_id = ? ORDER BY seq ASC`)
        .all(colonyId) as unknown as BoardPostRow[];
      const body = rows.map((row) => formatBoardJsonlLine(row) + "\n").join("");
      writeFileAtomic(join(this.getColonyDir(colonyId), "board.jsonl"), body);
    } catch (err) {
      console.warn(
        `[opencode-colony] Failed to repair board.jsonl for ${colonyId}; it will converge on the next startup rebuild:`,
        err,
      );
    }
  }
}
