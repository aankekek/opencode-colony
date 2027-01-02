import type { Plugin } from "@opencode/plugin";
import { randomBytes } from "node:crypto";
import { KILL_LOCK_GRACE_MS, type ColonyBoardDB } from "../storage/db.js";
import { formatModelSpec, isModelSpecInCatalog, listAvailableModels, resolveAndValidateModel } from "../core/models.js";
import { resolveRecommendedRoleModels } from "../core/recommended-models.js";
import { normalizeHandle } from "../core/security.js";
import { parseVerifierVerdict } from "../core/verdict.js";
import { resolvePlanTasks } from "../core/verification-tasks.js";
import { hasFreshVerifierPass, isVerifierAuthor } from "../runtime/monitor.js";
import type { ColonyChangedEvent, UninstallCategoryId, UninstallResult, UninstallSelection } from "./rpc.js";
import type { MemberRole, ModelSelection, PendingKillCleanupEntry } from "../types.js";
import { buildUninstallPlan, executeUninstallPlan } from "./uninstall.js";
import { cleanupMemberWorkspace } from "../workspace/workspace.js";
import {
  createStandaloneSessionLifecycleContext,
  isSessionLifecycleSupersededError,
  isSessionLifecycleTimeoutError,
  markSessionLifecycleFault,
  SessionLifecycleSupersededError,
  type SessionHostCall,
  type SessionLifecycleContext,
} from "../runtime/session-lifecycle.js";

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

const UNINSTALL_CONFIRMATION_TTL_MS = 5 * 60_000;

function withColonyId(boardUrl: string, colonyId: string): string {
  if (!boardUrl || !colonyId) return boardUrl;
  try {
    const parsed = new URL(boardUrl);
    parsed.searchParams.set("colonyId", colonyId);
    return parsed.toString();
  } catch {
    return boardUrl;
  }
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export interface RpcHandlerDeps {
  ctx: PluginContext;
  db: ColonyBoardDB;
  isDbClosed: () => boolean;
  getBoardUrl: () => string;
  getBoardToken: () => string;
  canonicalWorkspaceRoot: string;
  dataDir?: string;
  roleModels: Partial<Record<MemberRole, string>>;
  persistRoleModels: () => void;
  getAutoSpawnVerifier: () => boolean;
  setAutoSpawnVerifier: (enabled: boolean) => void;
  getAutoAllowShell?: () => boolean;
  setAutoAllowShell?: (enabled: boolean) => Promise<boolean> | boolean;
  getAutoSpawnMonitor?: () => boolean;
  setAutoSpawnMonitor?: (enabled: boolean) => Promise<boolean> | boolean;
  emitColonyChanged: (event: ColonyChangedEvent) => void;
  resolveWaiterAborted: (memberId: string) => void;
  cancelQuotaAutoResume?: (memberId: string, resetAttempts?: boolean) => void;
  maybeWakeIdleCoordinator?: (colonyId: string) => Promise<void>;
  waitForQuiesce: (sessionId: string, timeoutMs?: number) => Promise<boolean>;
  pendingKillCleanup: Map<string, PendingKillCleanupEntry>;
  drainInflightPromptDispatches?: (colonyId: string) => Promise<void>;
  withSessionLifecycleLock?: <T>(
    sessionId: string,
    fn: (lifecycle: SessionLifecycleContext) => Promise<T>,
    opts?: { allowLiveTakeover?: boolean },
  ) => Promise<T>;
  reconcileSessionHostState?: (sessionId: string) => Promise<void>;
  hostCall?: SessionHostCall;
  switchMemberModelInPlace: (
    colonyId: string,
    memberName: string,
    modelSpec?: string,
    variantArg?: string,
    opts?: { interruptAndRerunIfWorking?: boolean },
  ) => Promise<{
    name: string;
    model: string;
    preserved_history: boolean;
    rerun: boolean;
  }>;
  beforeUninstallRuntimeDataDelete: () => Promise<void>;
  restoreCoordinatorSessionModel?: (
    sessionId: string,
    colonyId?: string,
    lifecycle?: SessionLifecycleContext,
  ) => Promise<void>;
  markSessionColonyExited?: (sessionId: string, colonyId: string) => void;
  isSessionColonyExited?: (sessionId: string, colonyId: string) => boolean;
}

export function createRpcHandlers(deps: RpcHandlerDeps): Record<string, (args?: Record<string, unknown>) => Promise<unknown>> {
  const { ctx, db } = deps;
  const getAutoAllowShell = deps.getAutoAllowShell ?? (() => false);
  const setAutoAllowShell = deps.setAutoAllowShell ?? (() => false);
  const getAutoSpawnMonitor = deps.getAutoSpawnMonitor ?? (() => false);
  const setAutoSpawnMonitor = deps.setAutoSpawnMonitor ?? (() => false);
  let uninstallConfirmation:
    | {
        nonce: string;
        expiresAt: number;
        previewItems: Record<string, { kind: string; contentHash?: string }>;
      }
    | undefined;

  // Colony identity fence for session-level exit side effects: the session
  // may have exited colony A and re-entered a newer colony B before a delayed
  // exit/finalization for A reaches its session cleanup. Only apply session
  // mutations (permissions, model restore, exit marker, session_exited event)
  // while the session's membership still belongs to this colony.
  const sessionOwnsColony = (sessionId: string, colonyId: string): boolean => {
    const active = db.getActiveMemberBySession(sessionId);
    if (active) return active.colony_id === colonyId;
    const latest = db.getLatestMemberBySession(sessionId);
    return !latest || latest.colony_id === colonyId;
  };
  const hostCall: SessionHostCall =
    deps.hostCall ?? ((_operation, call) => call(new AbortController().signal));
  // A rejected/timed-out permissions-clear mutation leaves desired=[] while
  // the host may still carry coordinator permissions. Mark the session dirty
  // (fail closed) so restart/lazy recovery re-applies the verified clear.
  const markDirtyOnPermissionsClearFailure = (sessionId: string, err: unknown) => {
    if (isSessionLifecycleSupersededError(err)) return;
    try {
      db.markSessionLifecycleDirtyOrRetry(sessionId);
    } catch {
      // Pending registry still fails closed.
    }
  };
  const withSessionLock = <T>(
    sessionId: string,
    fn: (lifecycle: SessionLifecycleContext) => Promise<T>,
    opts?: { allowLiveTakeover?: boolean },
  ): Promise<T> =>
    deps.withSessionLifecycleLock
      ? deps.withSessionLifecycleLock(sessionId, fn, opts)
      : fn(createStandaloneSessionLifecycleContext(sessionId, hostCall));

  const uninstallRejected = (error: string): UninstallResult => ({
    ok: false,
    removed: [],
    edited: [],
    skipped: [],
    errors: [error],
    verification: [],
    nextSteps: [],
  });

  return {
    getBoardInfo: async () => {
      if (deps.isDbClosed()) {
        return { url: "", token: "", colonyId: "", title: "Colony Board", status: "idle", activeCount: 0 };
      }
      const active = db.getActiveColonies()[0];
      const members = active ? db.listMembers(active.id, false) : [];
      return {
        url: withColonyId(deps.getBoardUrl(), active?.id ?? ""),
        token: deps.getBoardToken(),
        colonyId: active?.id ?? "",
        title: active?.title ?? "Colony Board",
        status: active?.status ?? "idle",
        activeCount: members.length,
      };
    },
    getColonySnapshot: async (args?: Record<string, unknown>) => {
      if (deps.isDbClosed()) {
        return {
          colony: null,
          boardUrl: "",
          head: 0,
          stalled: false,
          verifierStatus: null,
          autoAllowShell: getAutoAllowShell(),
          autoSpawnMonitor: getAutoSpawnMonitor(),
          members: [],
          board_posts: [],
          file_locks: [],
        };
      }
      const colonyIdArg = typeof args?.colonyId === "string" ? args.colonyId : undefined;
      const sessionIdArg = typeof args?.sessionId === "string" ? args.sessionId : undefined;
      let colony = colonyIdArg ? db.getColony(colonyIdArg) : undefined;
      if (!colony && sessionIdArg) {
        const member = db.getActiveMemberBySession(sessionIdArg) ?? db.getLatestMemberBySession(sessionIdArg);
        if (member) {
          const candidate = db.getColony(member.colony_id);
          if (
            candidate &&
            (candidate.status === "running" ||
              candidate.status === "completing" ||
              !deps.isSessionColonyExited?.(sessionIdArg, candidate.id))
          ) {
            colony = candidate;
          }
        }
      }
      // With no explicit colonyId, resolve only through sessionId. Never fall back
      // to arbitrary historical colonies in the workspace DB, or a completed colony
      // from a previous session would resurrect the GUI.
      if (!colony) {
        return {
          colony: null,
          boardUrl: deps.getBoardUrl(),
          head: 0,
          stalled: false,
          verifierStatus: null,
          autoAllowShell: getAutoAllowShell(),
          autoSpawnMonitor: getAutoSpawnMonitor(),
          members: [],
          board_posts: [],
          file_locks: [],
        };
      }
      const rawLocks = db.listLocks(colony.id);
      const globsByMember = new Map<string, string[]>();
      for (const l of rawLocks) {
        const arr = globsByMember.get(l.owner_member_id) ?? [];
        arr.push(l.glob_pattern);
        globsByMember.set(l.owner_member_id, arr);
      }
      const rawMembers = db.listMembers(colony.id, true);
      const members = rawMembers.map((m) => ({
        id: m.id,
        handle: m.name,
        name: m.name,
        generation: m.generation,
        role: m.role,
        model: m.model_provider && m.model_id ? `${m.model_provider}/${m.model_id}` : "",
        variant: m.model_variant ?? null,
        state: m.state,
        paused_quota: Boolean(m.paused_quota),
        track_status: m.track_status,
        session_id: m.session_id ?? null,
        owned_globs: globsByMember.get(m.id) ?? [],
        workspace_mode: m.workspace_mode,
        last_active_at: m.last_active_at ?? null,
        activity: m.activity ?? null,
      }));
      const board_posts = db.getLatestPostsWindow(colony.id, 500, "*").posts.map((p) => ({
        seq: p.colony_seq,
        channel: p.channel,
        author: p.author_name,
        mentions: safeParseStringArray(p.mentions_json),
        channel_mentions: safeParseStringArray(p.channel_mentions_json),
        is_all: Boolean(p.is_all),
        body: p.body,
        created_at: p.created_at,
      }));
      let verifierStatus: "PASS" | "FAIL" | null = null;
      if (hasFreshVerifierPass(db, colony.id, rawMembers)) {
        verifierStatus = "PASS";
      } else {
        const memberByName = new Map(rawMembers.map((m) => [m.name, m]));
        for (let i = board_posts.length - 1; i >= 0; i--) {
          const post = board_posts[i];
          if (isVerifierAuthor(post.author, memberByName.get(post.author))) {
            const verdict = parseVerifierVerdict(post.body);
            if (verdict === "FAIL") {
              verifierStatus = "FAIL";
              break;
            }
            if (verdict === "PASS") {
              break;
            }
          }
        }
      }
      const tasks = resolvePlanTasks(db.listTasks(colony.id), rawMembers, colony.status, verifierStatus === "PASS");
      const latest = db.getLatestPost(colony.id);
      const head = latest?.colony_seq ?? 0;
      const stalled =
        colony.status === "running" &&
        colony.monitor_nudge_count > 0 &&
        head <= colony.last_monitor_nudge_seq;
      const file_locks = rawLocks.map((l) => ({
        id: l.id,
        glob_pattern: l.glob_pattern,
        owner_handle: l.owner_name,
        owner_member_id: l.owner_member_id,
        claimed_at: l.claimed_at,
      }));
      return {
        colony: {
          id: colony.id,
          title: colony.title,
          objective: colony.objective ?? null,
          status: colony.status,
          created_at: colony.created_at,
          updated_at: colony.updated_at,
        },
        boardUrl: withColonyId(deps.getBoardUrl(), colony.id),
        head,
        stalled,
        verifierStatus,
        taskProgress: { done: tasks.filter((t) => t.status === "done").length, total: tasks.length },
        autoAllowShell: getAutoAllowShell(),
        autoSpawnMonitor: getAutoSpawnMonitor(),
        members,
        board_posts,
        file_locks,
      };
    },
    listColonies: async (args?: Record<string, unknown>) => {
      if (deps.isDbClosed()) return { colonies: [] };
      const limit = typeof args?.limit === "number" ? args.limit : 50;
      return { colonies: db.listColonies(limit) };
    },
    completeColony: async (args?: Record<string, unknown>) => {
      if (deps.isDbClosed()) return { ok: false, error: "Colony database is closed." };
      const colonyId = typeof args?.colonyId === "string" ? args.colonyId : "";
      const summary = typeof args?.summary === "string" ? args.summary : undefined;
      const callerSessionId = typeof args?.callerSessionId === "string" ? args.callerSessionId.trim() : "";
      if (!callerSessionId) return { ok: false, error: "callerSessionId is required." };
      const exitSession = Boolean(args?.exitSession);
      const sessionId = typeof args?.sessionId === "string" ? args.sessionId : callerSessionId;
      if (sessionId !== callerSessionId) {
        return { ok: false, error: "sessionId must match callerSessionId." };
      }

      let colony = colonyId ? db.getColony(colonyId) : undefined;
      // Session-membership resolution is only for empty-ID exit requests
      // (e.g. /colony stop). An explicitly-targeted colony ID that no longer
      // exists must never resolve to whichever colony the session currently
      // belongs to.
      if (!colony && !colonyId && exitSession && sessionId) {
        const member = db.getActiveMemberBySession(sessionId) ?? db.getLatestMemberBySession(sessionId);
        if (member) {
          colony = db.getColony(member.colony_id);
        }
      }
      if (!colony) {
        if (!colonyId && exitSession && sessionId) {
          let exited: boolean;
          try {
            exited = await withSessionLock(sessionId, async (lifecycle) => {
              // Serialized with coordinator initialization: a replacement
              // colony may have claimed this session before we get the lock.
              if (db.getActiveMemberBySession(sessionId)) return false;
              if (!lifecycle.setDesired({ colonyId: null, permissions: [], model: null })) {
                throw new SessionLifecycleSupersededError(sessionId, "session exit cleanup");
              }
              // Host update, model restore, and any reconciliation/DB failures
              // must propagate as failures (only a true superseded outcome is
              // converted to a benign result below).
              try {
                await lifecycle.mutate("session.update", (signal) =>
                  ctx.session.update({ sessionID: sessionId, permissions: [] }, { signal }),
                );
              } catch (clearErr) {
                markDirtyOnPermissionsClearFailure(sessionId, clearErr);
                throw clearErr;
              }
              const latestForRestore = db.getLatestMemberBySession(sessionId);
              await deps.restoreCoordinatorSessionModel?.(sessionId, latestForRestore?.colony_id, lifecycle);
              if (db.getSessionLifecycleState(sessionId)?.host_state_dirty) {
                await lifecycle.reconcile();
              }
              lifecycle.assertCurrent("session exit event");
              // Exit marker only after every host/desired step succeeded.
              deps.markSessionColonyExited?.(sessionId, "*");
              deps.emitColonyChanged({ colonyId: "", reason: "session_exited", handle: sessionId, summary });
              return true;
            });
          } catch (err) {
            if (isSessionLifecycleTimeoutError(err)) {
              return { ok: false, error: err.message };
            }
            if (isSessionLifecycleSupersededError(err)) {
              // A replacement lifecycle operation superseded this cleanup;
              // its state was reconciled and must not be reported as an error.
              return { ok: true, status: "exited" };
            }
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          if (!exited) {
            return { ok: false, error: "A colony is active in this session; complete it instead." };
          }
          return { ok: true, status: "exited" };
        }
        return { ok: false, error: `Colony '${colonyId}' not found.` };
      }
      const coordMember = db.listMembers(colony.id, true).find((m) => m.role === "coordinator");
      const coordSessionId = coordMember?.session_id ?? sessionId;

      // Immediate exit is only for genuinely terminal colonies. A
      // `completing` colony is still active and must go through authorized
      // completion/barrier retry below, not a false-success exit.
      if (exitSession && (colony.status === "completed" || colony.status === "interrupted")) {
        if (!coordMember || coordMember.session_id !== callerSessionId) {
          return { ok: false, error: "Only @coordinator may complete the colony." };
        }
        // Delayed exit for an already-terminal colony A arriving after the
        // session re-entered a new colony B: A is already ended, so report
        // that without stripping B's permissions/model or emitting an exit
        // event that belongs to the old colony. The whole cleanup runs under
        // the session lifecycle lock (including host awaits) and re-checks
        // ownership inside it, so it can neither interleave with B's
        // initialization nor act on a stale ownership decision.
        if (!sessionOwnsColony(sessionId, colony.id)) {
          return { ok: true, colony_id: colony.id, status: colony.status };
        }
        try {
          await withSessionLock(sessionId, async (lifecycle) => {
            if (!sessionOwnsColony(sessionId, colony.id)) return;
            if (!lifecycle.setDesired({ colonyId: null, permissions: [], model: null })) {
              throw new SessionLifecycleSupersededError(sessionId, "session exit cleanup");
            }
            if (coordSessionId) {
              try {
                await lifecycle.mutate("session.update", (signal) =>
                  ctx.session.update({ sessionID: coordSessionId, permissions: [] }, { signal }),
                );
              } catch (clearErr) {
                markDirtyOnPermissionsClearFailure(coordSessionId, clearErr);
                throw clearErr;
              }
              await deps.restoreCoordinatorSessionModel?.(coordSessionId, colony.id, lifecycle);
              if (db.getSessionLifecycleState(coordSessionId)?.host_state_dirty) {
                await lifecycle.reconcile();
              }
            }
            lifecycle.assertCurrent("session exit event");
            // Exit marker only after every host/desired step succeeded.
            if (sessionId) {
              deps.markSessionColonyExited?.(sessionId, colony.id);
            }
            deps.emitColonyChanged({
              colonyId: colony.id,
              reason: "session_exited",
              handle: sessionId ?? coordSessionId,
              summary,
            });
          });
        } catch (err) {
          if (isSessionLifecycleTimeoutError(err)) {
            return { ok: false, error: err.message, colony_id: colony.id, status: colony.status };
          }
          if (isSessionLifecycleSupersededError(err)) {
            // Terminal colony A's delayed exit was superseded by a newer
            // lifecycle operation; successor state was reconciled.
            return { ok: true, colony_id: colony.id, status: colony.status };
          }
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            colony_id: colony.id,
            status: colony.status,
          };
        }
        return { ok: true, colony_id: colony.id, status: colony.status };
      }

      const caller = db.getActiveMemberBySession(callerSessionId);
      if (!caller || caller.colony_id !== colony.id || caller.role !== "coordinator") {
        return { ok: false, error: "Only @coordinator may complete the colony." };
      }

      // Completion contract: teardown is best-effort per step and always attempts
      // the terminal state. The colony is marked `completing`, every member is torn
      // down independently (one DB error must not skip the rest), and the
      // finalization (release locks, mark `completed`, emit changed) runs in a
      // `finally` with each step individually guarded. On any failure the result is
      // `{ok:false, partial:true}` while the colony still ends `completed` and its
      // locks are released, so `getActiveColonies()` never stays blocked.
      const failures: string[] = [];
      const recordFailure = (step: string, err: unknown) => {
        failures.push(`${step}: ${err instanceof Error ? err.message : String(err)}`);
      };
      const handledMemberIds = new Set<string>();
      const killFailedMemberIds = new Set<string>();
      let terminalEstablished = false;
      // Bug #4: the member snapshot below is only safe once the colony is
      // observably `completing` (inserts are rejected from that point). If
      // the transition cannot be established (e.g. sustained SQLite writer
      // contention), teardown still proceeds (recorded as partial), but a
      // reconcile sweep before finalization must kill any member inserted
      // after the snapshot while the colony still reported `running`.
      let completingEstablished = false;
      for (let attempt = 0; attempt < 2 && !completingEstablished; attempt++) {
        try {
          completingEstablished = db.setColonyStatus(colony.id, "completing");
          if (!completingEstablished) break;
        } catch (err) {
          if (attempt === 1) {
            recordFailure("setColonyStatus(completing)", err);
          } else {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
      }
      if (!completingEstablished) {
        let current: ReturnType<ColonyBoardDB["getColony"]>;
        try {
          current = db.getColony(colony.id);
        } catch (err) {
          recordFailure("getColonyAfterCompletingFailure", err);
        }
        // Another actor may already have completed the colony during the
        // retry delay; fall through to normal teardown/finalization so
        // exitSession handling in the finally block still runs.
        if (current?.status === "completed" || current?.status === "completing") {
          completingEstablished = true;
        }
      }
      try {
        await deps.drainInflightPromptDispatches?.(colony.id);
      } catch (err) {
        recordFailure("drainInflightPromptDispatches", err);
      }
      try {
        let allMembers: ReturnType<ColonyBoardDB["listMembers"]> = [];
        try {
          // Include already-killed members: a kill whose cleanup was deferred
          // (pendingKillCleanup) left their workspace in place, and
          // listMembers(..., false) would skip reclaiming it here.
          allMembers = db.listMembers(colony.id, true);
          allMembers.forEach((m) => handledMemberIds.add(m.id));
        } catch (err) {
          recordFailure("listMembers", err);
        }
        // Cancel deferred kill cleanups for this colony first, so no timer
        // can fire after completion and re-run lock release / workspace
        // cleanup against a completed colony.
        for (const m of allMembers) {
          const entry = deps.pendingKillCleanup?.get(m.id);
          if (entry) {
            if (entry.timer) clearTimeout(entry.timer);
            deps.pendingKillCleanup.delete(m.id);
          }
        }
        const cleanupWorkspace = (m: (typeof allMembers)[number]) => {
          try {
            // cleanupMemberWorkspace catches its own errors and reports them
            // as { ok: false, error } instead of throwing, so the return
            // value must be checked or failures vanish silently.
            const res = cleanupMemberWorkspace({
              mode: m.workspace_mode,
              dir: m.workspace_dir,
              dataDir: deps.dataDir,
              colonyId: m.colony_id,
              memberName: m.name,
              branch: m.workspace_branch,
              repoRoot: deps.canonicalWorkspaceRoot,
            });
            if (res && !res.ok) {
              recordFailure(
                `cleanupMemberWorkspace(${m.name})`,
                new Error(res.error ?? "workspace cleanup failed"),
              );
            }
          } catch (err) {
            recordFailure(`cleanupMemberWorkspace(${m.name})`, err);
          }
        };
        for (const m of allMembers.filter((m) => m.state !== "killed")) {
          try {
            deps.resolveWaiterAborted(m.id);
          } catch (err) {
            recordFailure(`resolveWaiterAborted(${m.name})`, err);
          }
          try {
            await ctx.session.interrupt({ sessionID: m.session_id });
          } catch {
            // Ignore
          }
          // Coordinator DB termination is deferred to the finalizeColony
          // barrier transaction: if the barrier cannot be established, the
          // coordinator stays live and authorized to retry completion.
          if (m.role !== "coordinator") {
            try {
              db.setMemberState(m.id, "killed");
            } catch (err) {
              killFailedMemberIds.add(m.id);
              recordFailure(`setMemberState(${m.name})`, err);
            }
          }
          cleanupWorkspace(m);
        }
        // Reclaim workspaces of members killed earlier whose cleanup was
        // deferred. cleanupMemberWorkspace is idempotent (missing dir =>
        // ok, inherit => no-op), so already-cleaned members are harmless.
        // The coordinator is inherit-mode, so skipping it here loses nothing.
        for (const m of allMembers.filter((m) => m.state === "killed" && m.role !== "coordinator")) {
          cleanupWorkspace(m);
        }
        // Reconcile (unestablished-`completing` case only): repeatedly
        // re-establish the transition (contention may have cleared) and
        // tear down members inserted after the snapshot — queued adds can
        // resume during a sweep's interrupt awaits — until a sweep finds
        // none. Then the finally block releases locks and marks the colony
        // completed with no intervening await in this process.
        if (!completingEstablished) {
          const handledIds = handledMemberIds;
          for (let sweep = 0; sweep < 10; sweep++) {
            if (!completingEstablished) {
              try {
                completingEstablished = db.setColonyStatus(colony.id, "completing");
              } catch {
                // Contention may persist; sweep anyway.
              }
              if (!completingEstablished) {
                try {
                  const s = db.getColony(colony.id)?.status;
                  completingEstablished = s === "completing" || s === "completed";
                } catch {
                  // Ignore; sweep anyway.
                }
              }
            }
            let lateMembers: ReturnType<ColonyBoardDB["listMembers"]>;
            try {
              lateMembers = db.listMembers(colony.id, true).filter((m) => !handledIds.has(m.id));
            } catch (err) {
              recordFailure("reconcileLateMembers", err);
              break;
            }
            if (lateMembers.length === 0) break;
            for (const m of lateMembers) {
              handledIds.add(m.id);
              const entry = deps.pendingKillCleanup?.get(m.id);
              if (entry) {
                if (entry.timer) clearTimeout(entry.timer);
                deps.pendingKillCleanup.delete(m.id);
              }
              if (m.state === "killed") {
                cleanupWorkspace(m);
                continue;
              }
              try {
                deps.resolveWaiterAborted(m.id);
              } catch (err) {
                recordFailure(`resolveWaiterAborted(${m.name})`, err);
              }
              try {
                await ctx.session.interrupt({ sessionID: m.session_id });
              } catch {
                // Ignore
              }
              try {
                db.setMemberState(m.id, "killed");
              } catch (err) {
                killFailedMemberIds.add(m.id);
                recordFailure(`setMemberState(${m.name})`, err);
              }
              cleanupWorkspace(m);
            }
            if (sweep === 9) {
              recordFailure("reconcileLateMembers", new Error("late members still appearing after 10 sweeps"));
            }
          }
        }
      } catch (err) {
        recordFailure("teardown", err);
      } finally {
        // Terminal admission barrier: completed + lock release + member
        // capture in one transaction, so a member inserted from another
        // connection after the reconcile sweeps is still captured here
        // (and inserts after the barrier are rejected). Host cleanup for
        // captured-but-unhandled members runs after the barrier commits.
        let finalMembers: ReturnType<ColonyBoardDB["listMembers"]> = [];
        for (let attempt = 0; attempt < 3 && !terminalEstablished; attempt++) {
          try {
            finalMembers = db.finalizeColony(colony.id, coordMember?.id);
            terminalEstablished = true;
          } catch (err) {
            if (attempt === 2) {
              recordFailure("finalizeColony", err);
            } else {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
        }
        // If the barrier could not be established, locks/status are left
        // untouched (no blind fallback between separate statements) and
        // the actual terminal status is reported below.
        for (const m of finalMembers) {
          // Process captured members not handled above, plus handled
          // members whose teardown kill failed (barrier killed their rows
          // atomically, but host interrupt/workspace cleanup is still due).
          if (handledMemberIds.has(m.id) && !killFailedMemberIds.has(m.id)) continue;
          handledMemberIds.add(m.id);
          try {
            deps.resolveWaiterAborted(m.id);
          } catch (err) {
            recordFailure(`resolveWaiterAborted(${m.name})`, err);
          }
          try {
            await ctx.session.interrupt({ sessionID: m.session_id });
          } catch {
            // Ignore
          }
          if (m.state !== "killed") {
            try {
              db.setMemberState(m.id, "killed");
            } catch (err) {
              recordFailure(`setMemberState(${m.name})`, err);
            }
          }
          try {
            const res = cleanupMemberWorkspace({
              mode: m.workspace_mode,
              dir: m.workspace_dir,
              dataDir: deps.dataDir,
              colonyId: m.colony_id,
              memberName: m.name,
              branch: m.workspace_branch,
              repoRoot: deps.canonicalWorkspaceRoot,
            });
            if (res && !res.ok) {
              recordFailure(
                `cleanupMemberWorkspace(${m.name})`,
                new Error(res.error ?? "workspace cleanup failed"),
              );
            }
          } catch (err) {
            recordFailure(`cleanupMemberWorkspace(${m.name})`, err);
          }
        }
        // Session-level exit cleanup is serialized with coordinator
        // initialization and ownership is re-checked inside the lock:
        // teardown awaits host cleanup, so the session could have moved on
        // to a newer colony by the time this runs. Never overwrite a
        // replacement colony's permissions/model or emit an exit event for it.
        if (terminalEstablished) {
          try {
            await withSessionLock(coordSessionId, async (lifecycle) => {
              const ownsSession = sessionOwnsColony(coordSessionId, colony.id);
              try {
                deps.emitColonyChanged({ colonyId: colony.id, reason: "colony_completed", summary });
              } catch (err) {
                recordFailure("emitColonyChanged", err);
              }
              if (ownsSession) {
                if (!lifecycle.setDesired({ colonyId: null, permissions: [], model: null })) {
                  throw new SessionLifecycleSupersededError(coordSessionId, "session completion cleanup");
                }
                // Reconciliation/DB/host failures propagate to the outer
                // cleanup catch which records a partial-failure result.
                try {
                  await lifecycle.mutate("session.update", (signal) =>
                    ctx.session.update({ sessionID: coordSessionId, permissions: [] }, { signal }),
                  );
                } catch (clearErr) {
                  markDirtyOnPermissionsClearFailure(coordSessionId, clearErr);
                  throw clearErr;
                }
                await deps.restoreCoordinatorSessionModel?.(coordSessionId, colony.id, lifecycle);
                if (db.getSessionLifecycleState(coordSessionId)?.host_state_dirty) {
                  await lifecycle.reconcile();
                }
                if (exitSession && sessionId) {
                  // Supersession/DB fence BEFORE the exit marker: a lifecycle
                  // fault here must never leave the session marked exited.
                  lifecycle.assertCurrent("session exit event");
                  deps.markSessionColonyExited?.(sessionId, colony.id);
                  try {
                    deps.emitColonyChanged({
                      colonyId: colony.id,
                      reason: "session_exited",
                      handle: sessionId ?? coordSessionId,
                      summary,
                    });
                  } catch (err) {
                    recordFailure("emitColonyChanged", err);
                  }
                }
              }
            });
            if (exitSession && sessionId && sessionId !== coordSessionId) {
              await withSessionLock(sessionId, async () => {
                if (!sessionOwnsColony(sessionId, colony.id)) return;
                deps.markSessionColonyExited?.(sessionId, colony.id);
                deps.emitColonyChanged({
                  colonyId: colony.id,
                  reason: "session_exited",
                  handle: sessionId,
                  summary,
                });
              });
            }
          } catch (err) {
            if (!isSessionLifecycleSupersededError(err)) {
              recordFailure("sessionExitCleanup", err);
            }
          }
        }
      }

      if (failures.length > 0) {
        let terminalStatus: string = "completing";
        if (terminalEstablished) {
          terminalStatus = "completed";
        } else {
          try {
            terminalStatus = db.getColony(colony.id)?.status ?? "completing";
          } catch {
            // Keep the default above; partial failure is already recorded.
          }
        }
        return {
          ok: false,
          error: failures.join("; "),
          colony_id: colony.id,
          status: terminalStatus,
          partial: true,
        };
      }
      return { ok: true, colony_id: colony.id, status: "completed" };
    },
    killMember: async (args?: Record<string, unknown>) => {
      if (deps.isDbClosed()) return { ok: false, error: "Colony database is closed." };
      const colonyId = typeof args?.colonyId === "string" ? args.colonyId : "";
      const rawHandle = typeof args?.handle === "string" ? args.handle : "";
      let handle: string;
      try {
        handle = normalizeHandle(rawHandle);
      } catch {
        handle = rawHandle.trim().toLowerCase();
      }
      const reason = typeof args?.reason === "string" ? args.reason : undefined;
      const callerSessionId = typeof args?.callerSessionId === "string" ? args.callerSessionId.trim() : "";
      if (!callerSessionId) return { ok: false, error: "callerSessionId is required." };
      const colony = db.getColony(colonyId);
      if (!colony) {
        return { ok: false, error: `Colony '${colonyId}' not found.` };
      }
      const target = db
        .listMembers(colony.id, false)
        .find((m) => m.name === handle);
      if (!target) {
        return { ok: false, error: `Active member '${rawHandle}' not found in colony '${colonyId}'.` };
      }
      if (target.role === "coordinator") {
        return { ok: false, error: "Cannot kill @coordinator." };
      }
      const caller = db.getActiveMemberBySession(callerSessionId);
      if (
        !caller ||
        caller.colony_id !== colony.id ||
        (caller.role !== "coordinator" && target.added_by !== caller.name)
      ) {
        return { ok: false, error: `Only @coordinator or the member that added @${target.name} may kill it.` };
      }
      deps.cancelQuotaAutoResume?.(target.id, true);
      db.setMemberState(target.id, "killed");
      try {
        db.releaseTasksForMember(target.id);
      } catch (err) {
        console.warn("[opencode-colony] Failed to release plan units for killed member:", err);
      }
      deps.resolveWaiterAborted(target.id);
      try {
        await ctx.session.interrupt({ sessionID: target.session_id });
      } catch {
        // Already idle
      }
      const releaseLocks = () => {
        db.releaseLocksForMember(target.id);
      };
      const cleanupWorkspace = () => {
        cleanupMemberWorkspace({
          mode: target.workspace_mode,
          dir: target.workspace_dir,
          dataDir: deps.dataDir,
          colonyId: target.colony_id,
          memberName: target.name,
          branch: target.workspace_branch,
          repoRoot: deps.canonicalWorkspaceRoot,
        });
      };
      const quiesced = await deps.waitForQuiesce(target.session_id, 400);
      if (quiesced) {
        releaseLocks();
        cleanupWorkspace();
      } else {
        const entry: PendingKillCleanupEntry = {
          memberId: target.id,
          sessionId: target.session_id,
          releaseLocks,
          cleanupWorkspace,
        };
        // Safety net: if the session never quiesces (e.g. the runtime never
        // emits tool.success/failed) release the locks after the shared kill
        // grace period. The workspace is intentionally left in place: a tool
        // may still be running in it.
        entry.timer = setTimeout(() => {
          if (deps.pendingKillCleanup.get(target.id) !== entry) return;
          deps.pendingKillCleanup.delete(target.id);
          try {
            releaseLocks();
          } catch {
            // Best-effort deferred cleanup
          }
        }, KILL_LOCK_GRACE_MS);
        entry.timer.unref?.();
        deps.pendingKillCleanup.set(target.id, entry);
      }
      deps.emitColonyChanged({ colonyId: colony.id, reason: "member_killed", handle: target.name, summary: reason });
      if (target.role === "worker") {
        try {
          await deps.maybeWakeIdleCoordinator?.(colony.id);
        } catch (err) {
          console.warn("[opencode-colony] maybeWakeIdleCoordinator failed after RPC killMember:", err);
        }
      }
      return { ok: true };
    },
    getRoleConfig: async (args?: Record<string, unknown>) => {
      if (deps.isDbClosed()) {
        return {
          colonyId: null,
          colonyTitle: null,
          colonyStatus: "idle",
          autoSpawnVerifier: deps.getAutoSpawnVerifier(),
          autoAllowShell: getAutoAllowShell(),
          autoSpawnMonitor: getAutoSpawnMonitor(),
          roleModels: {
            coordinator: deps.roleModels.coordinator ?? "",
            worker: deps.roleModels.worker ?? "",
            verifier: deps.roleModels.verifier ?? "",
            monitor: deps.roleModels.monitor ?? "",
            narrator: deps.roleModels.narrator ?? "",
          },
          configuredRoleModels: { ...deps.roleModels },
          recommendedRoleModels: {},
          models: [],
        };
      }
      const colonyIdArg = typeof args?.colonyId === "string" ? args.colonyId : undefined;
      const sessionIdArg = typeof args?.sessionId === "string" ? args.sessionId : undefined;
      let colony = colonyIdArg ? db.getColony(colonyIdArg) : undefined;
      if (!colony && sessionIdArg) {
        const member = db.getActiveMemberBySession(sessionIdArg) ?? db.getLatestMemberBySession(sessionIdArg);
        if (member) {
          const candidate = db.getColony(member.colony_id);
          if (
            candidate &&
            (candidate.status === "running" ||
              candidate.status === "completing" ||
              !deps.isSessionColonyExited?.(sessionIdArg, candidate.id))
          ) {
            colony = candidate;
          }
        }
      }
      if (!colony && !sessionIdArg && !colonyIdArg) {
        colony = db.getActiveColonies()[0];
      }
      if (!colony && !sessionIdArg && !colonyIdArg) {
        const latestSummary = db.listColonies(1)[0];
        if (latestSummary) colony = db.getColony(latestSummary.id);
      }

      const catalog = await listAvailableModels(ctx, { all: false });
      const defaultSpec = catalog.defaultModel
        ? `${catalog.defaultModel.providerID}/${catalog.defaultModel.modelID}`
        : catalog.models[0]
          ? `${catalog.models[0].providerID}/${catalog.models[0].id}`
          : "";
      const liveMembers = colony ? db.listMembers(colony.id, false) : [];
      // Per-role recommended specs (Setup Wizard targets), resolved from the
      // same catalog the GUI sees. When no pattern matches a non-empty catalog,
      // fall back to `defaultSpec` (the host's default model) so every resolved
      // recommendation is guaranteed to exist in the live catalog.
      const defaultFallback = defaultSpec
        ? {
            coordinator: defaultSpec,
            worker: defaultSpec,
            verifier: defaultSpec,
            monitor: defaultSpec,
          }
        : undefined;
      const recommendedRoleModels = resolveRecommendedRoleModels(catalog.models, defaultFallback);
      const configuredRoleModels: Partial<Record<MemberRole, string>> = {};
      for (const role of ["coordinator", "worker", "verifier", "monitor", "narrator"] as const) {
        const configured = deps.roleModels[role];
        if (configured && (catalog.models.length === 0 || isModelSpecInCatalog(configured, catalog.models))) {
          configuredRoleModels[role] = configured;
        }
      }
      const pickRoleModel = (role: "coordinator" | "worker" | "verifier" | "monitor" | "narrator") => {
        const member = liveMembers.find((m) => m.role === role);
        if (member?.model_provider && member?.model_id) {
          return formatModelSpec({
            providerID: member.model_provider,
            id: member.model_id,
            ...(member.model_variant ? { variant: member.model_variant } : {}),
          });
        }
        const configured = configuredRoleModels[role];
        if (configured) {
          return configured;
        }
        if (role !== "narrator") {
          const recommended = recommendedRoleModels[role];
          if (recommended) {
            return recommended;
          }
        }
        return defaultSpec;
      };

      return {
        colonyId: colony?.id ?? null,
        colonyTitle: colony?.title ?? null,
        colonyStatus: colony?.status ?? "idle",
        autoSpawnVerifier: deps.getAutoSpawnVerifier(),
        autoAllowShell: getAutoAllowShell(),
        autoSpawnMonitor: getAutoSpawnMonitor(),
        roleModels: {
          coordinator: pickRoleModel("coordinator"),
          worker: pickRoleModel("worker"),
          verifier: pickRoleModel("verifier"),
          monitor: pickRoleModel("monitor"),
          narrator: pickRoleModel("narrator"),
        },
        configuredRoleModels,
        recommendedRoleModels,
        models: catalog.models.map((m) => ({
          providerID: m.providerID,
          id: m.id,
          ...(m.name ? { name: m.name } : {}),
          variants: m.variants,
        })),
      };
    },
    setRoleModel: async (args?: Record<string, unknown>) => {
      const roleArg = typeof args?.role === "string" ? args.role.trim().toLowerCase() : "";
      const modelArg = typeof args?.model === "string" ? args.model.trim() : "";
      const colonyIdArg = typeof args?.colonyId === "string" ? args.colonyId : undefined;
      const sessionIdArg = typeof args?.sessionId === "string" ? args.sessionId : undefined;

      if (deps.isDbClosed()) {
        return {
          ok: false,
          role: roleArg,
          model: modelArg,
          switchedMembers: [],
          rerunMembers: [],
          error: "Colony database is closed.",
        };
      }

      if (!["coordinator", "worker", "verifier", "monitor", "narrator"].includes(roleArg)) {
        return {
          ok: false,
          role: roleArg,
          model: modelArg,
          switchedMembers: [],
          rerunMembers: [],
          error: `Unsupported role "${roleArg}".`,
        };
      }

      let resolved: ModelSelection | undefined;
      try {
        resolved = await resolveAndValidateModel(ctx, modelArg, undefined, undefined);
      } catch (err) {
        return {
          ok: false,
          role: roleArg,
          model: modelArg,
          switchedMembers: [],
          rerunMembers: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!resolved) {
        return {
          ok: false,
          role: roleArg,
          model: modelArg,
          switchedMembers: [],
          rerunMembers: [],
          error: "Model must be specified.",
        };
      }

      const spec = formatModelSpec(resolved);
      deps.roleModels[roleArg as MemberRole] = spec;
      deps.persistRoleModels();

      let colony = colonyIdArg ? db.getColony(colonyIdArg) : undefined;
      if (!colony && sessionIdArg) {
        const member = db.getActiveMemberBySession(sessionIdArg);
        if (member) colony = db.getColony(member.colony_id);
      }
      if (!colony && !sessionIdArg && !colonyIdArg) {
        colony = db.getActiveColonies()[0];
      }

      const switchedMembers: string[] = [];
      const rerunMembers: string[] = [];
      const switchErrors: string[] = [];
      let liveRoleMemberCount = 0;
      if (colony) {
        const liveRoleMembers = db
          .listMembers(colony.id, false)
          .filter((m) => m.role === roleArg);
        liveRoleMemberCount = liveRoleMembers.length;
        for (const m of liveRoleMembers) {
          const memberSpec =
            m.model_provider && m.model_id
              ? formatModelSpec({
                  providerID: m.model_provider,
                  id: m.model_id,
                  ...(m.model_variant ? { variant: m.model_variant } : {}),
                })
              : "";
          if (memberSpec === spec && m.paused_quota !== 1) {
            continue;
          }
          try {
            const res = await deps.switchMemberModelInPlace(colony.id, m.name, spec, undefined, {
              interruptAndRerunIfWorking: true,
            });
            switchedMembers.push(m.name);
            if (res.rerun) {
              rerunMembers.push(m.name);
            }
          } catch (err) {
            switchErrors.push(`@${m.name}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // Pre-colony fallback: switch the focused session itself only when no
      // live coordinator exists (so an already-on-spec or failed coordinator
      // switch above cannot leak onto the focused session) and the focused
      // session is not a non-coordinator member session. Checking the latest
      // member row in addition to the active one also covers killed members
      // and members of a completed colony, while a fresh (never-a-member)
      // session — and a coordinator session — still switch as before.
      const sessionMember = sessionIdArg
        ? (db.getActiveMemberBySession(sessionIdArg) ?? db.getLatestMemberBySession(sessionIdArg))
        : undefined;
      const shouldSwitchFocusedSession =
        roleArg === "coordinator" &&
        liveRoleMemberCount === 0 &&
        switchedMembers.length === 0 &&
        Boolean(sessionIdArg) &&
        (!sessionMember || sessionMember.role === "coordinator");
      if (shouldSwitchFocusedSession && sessionIdArg) {
        // Fenced host model switch: serialized with coordinator init/cleanup
        // via the session lifecycle lock/lease (waits for live holders instead
        // of superseding them). Re-validates inside the lock that no live
        // coordinator membership appeared meanwhile.
        let pendingFocusedModelCompensation:
          | { sessionId: string; desiredError?: unknown }
          | undefined;
        try {
          await withSessionLock(
            sessionIdArg,
            async (lifecycle) => {
              const activeNow = db.getActiveMemberBySession(sessionIdArg);
              // Historical membership is used ONLY for the non-coordinator
              // role guard. A completed/interrupted colony's killed
              // coordinator must not trigger the active-colony readiness gate
              // (there is no active colony to be ready).
              const latestOrActive = activeNow ?? db.getLatestMemberBySession(sessionIdArg);
              if (latestOrActive && latestOrActive.role !== "coordinator") return;
              if (activeNow) {
                // Readiness gate for a coordinator still attached to an active
                // colony: never switch models on a pending/failed/not-running
                // colony.
                const readiness = db.getColonyDispatchReadiness(activeNow.colony_id);
                if (
                  !readiness.ready &&
                  !(readiness.rawInitState === "ready" && readiness.reason === "host_dirty")
                ) {
                  throw new Error(
                    `[COLONY] Colony '${activeNow.colony_id}' is not ready (${readiness.reason}); refusing model switch.`,
                  );
                }
              }
              const liveCoordinatorExists = db
                .getActiveColonies()
                .some((c) => db.listMembers(c.id, false).some((m) => m.role === "coordinator"));
              if (liveCoordinatorExists) return;
              await lifecycle.mutate("session.switchModel", (signal) =>
                ctx.session.switchModel(
                  {
                    sessionID: sessionIdArg,
                    model: {
                      providerID: resolved.providerID,
                      id: resolved.id,
                      ...(resolved.variant ? { variant: resolved.variant } : {}),
                    },
                  },
                  { signal },
                ),
              );
              // Persist the user's chosen focused (pre-colony) model in the
              // durable desired snapshot under the same fenced lease so later
              // reconciliation preserves it. Existing desired permissions/
              // colony membership are preserved; an absent/uninitialized
              // snapshot defaults to the exited target (permissions []).
              const desiredNow = lifecycle.getDesired();
              const desiredPermissions =
                desiredNow && desiredNow.permissions !== null ? desiredNow.permissions : [];
              let desiredSet = false;
              let desiredError: unknown;
              try {
                desiredSet = lifecycle.setDesired({
                  colonyId: desiredNow?.colonyId ?? null,
                  permissions: desiredPermissions,
                  model: {
                    providerID: resolved.providerID,
                    id: resolved.id,
                    ...(resolved.variant ? { variant: resolved.variant } : {}),
                  },
                });
              } catch (err) {
                desiredError = err;
                desiredSet = false;
              }
              if (!desiredSet) {
                // The host model already switched but the durable desired
                // snapshot did not commit (lease lost / DB fault). Fail closed
                // now and compensate under a fresh lease AFTER releasing this
                // lock; never surface a benign superseded/ok outcome before the
                // host is reconciled to the current desired state.
                try {
                  db.markSessionLifecycleDirtyOrRetry(sessionIdArg);
                } catch {
                  // Pending registry still fails closed.
                }
                pendingFocusedModelCompensation = { sessionId: sessionIdArg, desiredError };
                return;
              }
            },
            { allowLiveTakeover: false },
          );
          if (pendingFocusedModelCompensation) {
            if (!deps.reconcileSessionHostState) {
              throw pendingFocusedModelCompensation.desiredError !== undefined
                ? pendingFocusedModelCompensation.desiredError
                : markSessionLifecycleFault(
                    new Error(
                      `[COLONY] Focused model switch for session '${sessionIdArg}' could not be compensated: host-state reconciliation is unavailable.`,
                    ),
                  );
            }
            try {
              await deps.reconcileSessionHostState(pendingFocusedModelCompensation.sessionId);
            } catch (compensationErr) {
              // Compensation failure stays fail-closed (dirty remains) and
              // surfaces as a fault, never a benign superseded/ok outcome.
              throw markSessionLifecycleFault(compensationErr);
            }
            if (pendingFocusedModelCompensation.desiredError !== undefined) {
              throw pendingFocusedModelCompensation.desiredError;
            }
            throw new SessionLifecycleSupersededError(sessionIdArg, "focused model switch desired update");
          }
        } catch (err) {
          // Only a true superseded-after-reconcile outcome is benign here;
          // timeouts, reconciliation/DB faults and host failures surface.
          if (!isSessionLifecycleSupersededError(err)) {
            switchErrors.push(`focused session: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      deps.emitColonyChanged({
        colonyId: colony?.id ?? "",
        reason: "role_model_changed",
        handle: roleArg,
        summary: spec,
      });

      if (switchErrors.length > 0) {
        return {
          ok: false,
          role: roleArg,
          model: spec,
          switchedMembers,
          rerunMembers,
          error: switchErrors.join("; "),
        };
      }

      return {
        ok: true,
        role: roleArg,
        model: spec,
        switchedMembers,
        rerunMembers,
      };
    },
    setAutoSpawnVerifier: async (args?: Record<string, unknown>) => {
      if (typeof args?.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      deps.setAutoSpawnVerifier(args.enabled);
      deps.emitColonyChanged({
        colonyId: "",
        reason: "settings_changed",
        handle: "autoSpawnVerifier",
        summary: String(args.enabled),
      });
      return {
        ok: true,
        autoSpawnVerifier: deps.getAutoSpawnVerifier(),
      };
    },
    setAutoAllowShell: async (args?: Record<string, unknown>) => {
      if (typeof args?.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      try {
        const next = await setAutoAllowShell(args.enabled);
        return {
          ok: true,
          autoAllowShell: typeof next === "boolean" ? next : getAutoAllowShell(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          autoAllowShell: getAutoAllowShell(),
        };
      }
    },
    setAutoSpawnMonitor: async (args?: Record<string, unknown>) => {
      if (typeof args?.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      const next = await setAutoSpawnMonitor(args.enabled);
      return {
        ok: true,
        autoSpawnMonitor: typeof next === "boolean" ? next : getAutoSpawnMonitor(),
      };
    },
    previewUninstall: async () => {
      const boardUrl = deps.getBoardUrl();
      const nonce = randomBytes(18).toString("hex");
      const plan = buildUninstallPlan({
        workspaceRoot: deps.canonicalWorkspaceRoot,
        boardUrl: boardUrl || undefined,
      });
      // Keep preview-time registration paths/kinds and content fingerprints
      // server-side with the nonce so execution (which rebuilds the plan)
      // can still detect post-preview changes that parsed-settings
      // classification cannot see, and can refuse to delete paths that were
      // not previewed for deletion.
      const previewItems: Record<string, { kind: string; contentHash?: string }> = {};
      for (const cat of plan.categories) {
        if (cat.id !== "pluginRegistration") continue;
        for (const item of cat.items) {
          previewItems[item.path] = { kind: item.kind, contentHash: item.contentHash };
        }
      }
      uninstallConfirmation = {
        nonce,
        expiresAt: Date.now() + UNINSTALL_CONFIRMATION_TTL_MS,
        previewItems,
      };
      return {
        ...plan,
        confirmationNonce: nonce,
      };
    },
    executeUninstall: async (args?: Record<string, unknown>) => {
      const nonce = typeof args?.confirmationNonce === "string" ? args.confirmationNonce.trim() : "";
      if (!nonce || !uninstallConfirmation || uninstallConfirmation.nonce !== nonce) {
        return uninstallRejected("A valid confirmationNonce from previewUninstall is required.");
      }
      if (Date.now() >= uninstallConfirmation.expiresAt) {
        uninstallConfirmation = undefined;
        return uninstallRejected("The uninstall confirmation has expired. Preview the uninstall again.");
      }
      // Single-use: consume before any destructive work.
      const previewItems = uninstallConfirmation.previewItems;
      uninstallConfirmation = undefined;

      const rawCategories =
        args?.categories && typeof args.categories === "object" && !Array.isArray(args.categories)
          ? args.categories as Record<string, unknown>
          : {};
      const categoryIds: UninstallCategoryId[] = [
        "pluginRegistration",
        "gitWorktreesAndBranches",
        "runtimeData",
        "buildArtifacts",
        "tempFiles",
      ];
      const categories: Partial<UninstallSelection> = {};
      for (const id of categoryIds) {
        if (typeof rawCategories[id] === "boolean") categories[id] = rawCategories[id] as boolean;
      }
      const prevBoardUrl = deps.getBoardUrl() || undefined;
      const plan = buildUninstallPlan({
        workspaceRoot: deps.canonicalWorkspaceRoot,
        boardUrl: prevBoardUrl,
      });
      // Carry preview kinds/fingerprints into the rebuilt plan (server-side
      // only; the client cannot forge them). A path previewed as an edit, or
      // not previewed at all, must not be deleted on the strength of the
      // rebuilt plan alone — downgrade it to an edit so the file (and any
      // post-preview metadata) survives for a fresh preview.
      for (const cat of plan.categories) {
        if (cat.id !== "pluginRegistration") continue;
        for (const item of cat.items) {
          const previewItem = previewItems[item.path];
          if (!previewItem || previewItem.kind !== "delete-file") {
            if (item.kind === "delete-file") item.kind = "edit-config";
            delete item.contentHash;
          } else if (previewItem.contentHash) {
            item.contentHash = previewItem.contentHash;
          }
        }
      }
      return await executeUninstallPlan(plan, categories, {
        env: {
          workspaceRoot: deps.canonicalWorkspaceRoot,
          boardUrl: prevBoardUrl,
        },
        beforeRuntimeDataDelete: deps.beforeUninstallRuntimeDataDelete,
      });
    },
  };
}
