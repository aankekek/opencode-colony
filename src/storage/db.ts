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
  constructor(
    private db: SqliteDb,
    private dataDir: string,
  ) {
    initializeColonySchema(this.db);
  }

  close() {
    this.db.close();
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
        throw new Error(
          `Session already belongs to active colony '${existingActive.colony_id}' as ${existingActive.name}. Complete it first.`,
        );
      }
      const workspaceActive = this.getActiveColonies();
      if (workspaceActive.length > 0) {
        throw new Error(
          `Workspace already has an active colony '${workspaceActive[0].id}' (${workspaceActive[0].title}). Complete it first with colony{action:"complete"} in its coordinator session or via the Colony Board Complete button.`,
        );
      }

      const colonyId = `sw_${randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const pid = process.pid;
      this.db
        .prepare(
          `INSERT INTO colonies (id, title, objective, status, owner_pid, owner_instance, created_at, updated_at, last_monitor_nudge_seq, monitor_nudge_count)
           VALUES (?, ?, ?, 'running', ?, ?, ?, ?, 0, 0)`,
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
        this.db.prepare(`UPDATE colonies SET status = 'interrupted', updated_at = ? WHERE id = ?`).run(now, colony.id);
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
    return stale;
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
