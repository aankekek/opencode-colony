import { Plugin } from "@opencode/plugin";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startBoardServer, type BoardServerHandle } from "../board/server.js";
import { COLONY_RPC_DEF, type ColonyChangedEvent, type UninstallSelection } from "../bridge/rpc.js";
import { createRpcHandlers } from "../bridge/rpc-handlers.js";
import { formatModelSpec, listAvailableModels, parseModelSpec, resolveAndValidateModel } from "../core/models.js";
import { buildRolePermissions, resolveEffectivePluginOptions } from "../core/policy.js";
import { buildMemberOpeningPrompt } from "../core/prompts.js";
import { normalizeHandle, validateMemberName } from "../core/security.js";
import { isColonyReady, openSqliteDatabase, ColonyBoardDB } from "../storage/db.js";
import type {
  BoardPostRow,
  CachedCall,
  MemberRole,
  MemberRow,
  ModelSelection,
  PendingKillCleanupEntry,
  PluginOptions,
  WorkspaceMode,
  WorkspaceRuntimePolicy,
} from "../types.js";
import {
  cleanupMemberWorkspace,
  isMemberWorkspace,
  provisionedWorkspacePaths,
  provisionMemberWorkspace,
  recoverPendingProvisions,
  type ProvisionedWorkspace,
} from "../workspace/workspace.js";
import { registerColonyCommands } from "./commands.js";
import { registerPolicyHooks, startEventStreamConsumer } from "./hooks.js";
import { startStallMonitor } from "./monitor.js";
import { registerColonyTools } from "./tools.js";
import {
  createSessionLifecycleCoordinator,
  DEFAULT_SESSION_LIFECYCLE_TIMEOUT_MS,
  isSessionLifecycleFaultError,
  isSessionLifecycleSupersededError,
  isSessionLifecycleTimeoutError,
  SessionLifecycleSupersededError,
  type SessionLifecycleContext,
} from "./session-lifecycle.js";
import { AUTO_VERIFIER_CHANNELS, createWakeController, type WaiterEntry } from "./wake.js";

const IS_WINDOWS = process.platform === "win32";

// Key under which a plugin instance owns a DB path in the process-wide duplicate-load registry.
// Windows paths are case-insensitive, so normalize them the same way the repo hash does.
export function pluginInstanceRegistryKey(dbPath: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolve(dbPath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function toolJson(payload: unknown): { content: string } {
  return { content: JSON.stringify(payload, null, 2) };
}

const DEFAULT_QUOTA_RESUME_DELAY_MS = 30_000;
const MAX_QUOTA_AUTO_RESUMES = 3;

function errorText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return `${raw.name}: ${raw.message}`;
  return JSON.stringify(raw ?? "");
}

function isQuotaOrRateLimitError(raw: unknown): boolean {
  return /(429|quota|rate[\s_-]?limit|insufficient_quota|usage limit|resource_exhausted)/i.test(errorText(raw));
}

export function parseQuotaRetryDelayMs(raw: unknown, fallbackMs = DEFAULT_QUOTA_RESUME_DELAY_MS): number {
  const text = errorText(raw);
  const secMatch = /(?:retry|try again|wait|reset)[^\d]{0,20}(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/i.exec(text);
  if (secMatch) {
    return Math.min(Math.max(Math.round(Number(secMatch[1]) * 1000), 1_000), 300_000);
  }
  const minMatch = /(?:retry|try again|wait|reset)[^\d]{0,20}(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/i.exec(text);
  if (minMatch) {
    return Math.min(Math.max(Math.round(Number(minMatch[1]) * 60_000), 1_000), 300_000);
  }
  return fallbackMs;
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

const activePluginInstances = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("opencode-colony.instances")
] ??= new Map()) as Map<string, () => Promise<void>>;

// Live colony owners in this process, keyed by the real path of the data dir their members' workspaces are provisioned
// under. The host sets the plugin up once per location, and a `share`/`branch` member's session lives in a location of its
// own. That setup must attach to the owner: on its own it would open an empty board for the workspace path (so every board
// tool answers "Session is not an active colony member" and no colony policy applies), or, with `dbPath` set, dispose the
// owner as a duplicate load. Kept on globalThis so it holds even if the host loads this module once per location.
type AttachMemberLocation = (memberCtx: Context) => Promise<() => Promise<void>>;
const colonyOwners = ((globalThis as Record<symbol, unknown>)[Symbol.for("opencode-colony.owners")] ??= new Map()) as Map<
  string,
  AttachMemberLocation
>;

export const colonyRuntimePlugin = Plugin.define({
  id: "local.opencode-colony",

  async setup(ctx: Context) {
    const workspaceRoot = resolve(ctx.location.directory);
    const canonicalWorkspaceRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : workspaceRoot;

    for (const [ownerDataDir, attach] of colonyOwners) {
      if (isMemberWorkspace(ownerDataDir, canonicalWorkspaceRoot)) return attach(ctx);
    }

    const options = (ctx.options ?? {}) as PluginOptions;
    const stallTimeoutMs = options.stallTimeoutMs ?? 180_000;
    const monitorIntervalMs = options.monitorIntervalMs ?? 30_000;
    const maxWorkers =
      typeof options.maxWorkers === "number" &&
      Number.isInteger(options.maxWorkers) &&
      options.maxWorkers > 0
        ? options.maxWorkers
        : 10;
    const debugEvents = options.debugEvents ?? false;
    const debugHooks = options.debugHooks ?? false;

    const repoHash = createHash("sha256")
      .update(IS_WINDOWS ? canonicalWorkspaceRoot.toLowerCase() : canonicalWorkspaceRoot)
      .digest("hex")
      .slice(0, 12);
    const dataDir = options.dbPath
      ? dirname(resolve(options.dbPath))
      : join(homedir(), ".opencode-colony", repoHash);
    const dbPath = options.dbPath ? resolve(options.dbPath) : join(dataDir, "board.db");
    const instanceKey = pluginInstanceRegistryKey(dbPath);
    if (activePluginInstances.has(instanceKey)) {
      const prevCleanup = activePluginInstances.get(instanceKey)!;
      activePluginInstances.delete(instanceKey);
      console.warn(
        `[opencode-colony] Duplicate plugin load detected for ${canonicalWorkspaceRoot}; disposing previous instance.`,
      );
      try {
        await prevCleanup();
      } catch (err) {
        console.warn("[opencode-colony] Error disposing previous instance:", err);
      }
    }
    mkdirSync(dataDir, { recursive: true });
    if (!options.dbPath) {
      try {
        writeFileSync(join(dataDir, "repo-root.txt"), `${canonicalWorkspaceRoot}\n`, "utf8");
      } catch {
        // Non-fatal: used for multi-repo worktree pruning on global uninstall
      }
    }

    const roleModelsPath = options.dbPath
      ? join(dataDir, "role-models.json")
      : join(homedir(), ".opencode-colony", "role-models.json");
    mkdirSync(dirname(roleModelsPath), { recursive: true });

    const VALID_ROLE_KEYS = new Set<MemberRole>(["coordinator", "worker", "verifier", "monitor", "narrator"]);
    const roleModels: Partial<Record<MemberRole, string>> = {};
    try {
      if (existsSync(roleModelsPath)) {
        const parsed = JSON.parse(readFileSync(roleModelsPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (VALID_ROLE_KEYS.has(k as MemberRole) && typeof v === "string" && v.trim()) {
              roleModels[k as MemberRole] = v.trim();
            }
          }
        }
      }
    } catch {
      // Ignore missing or malformed role-models.json
    }
    if (options.roleModels) {
      for (const [k, v] of Object.entries(options.roleModels)) {
        if (VALID_ROLE_KEYS.has(k as MemberRole) && typeof v === "string" && v.trim()) {
          roleModels[k as MemberRole] = v.trim();
        }
      }
    }

    function persistRoleModels() {
      const tmpPath = `${roleModelsPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify(roleModels, null, 2), "utf8");
        renameSync(tmpPath, roleModelsPath);
      } catch (err) {
        console.warn("[opencode-colony] Failed to persist role-models.json:", err);
        try {
          writeFileSync(roleModelsPath, JSON.stringify(roleModels, null, 2), "utf8");
        } catch {
          // Ignore fallback write error
        }
      }
    }

    const workspacePolicyPath = join(dataDir, "workspace-policy.json");
    const workspacePolicy: WorkspaceRuntimePolicy = {
      // Fresh workspaces default to Turbo ON; explicit overrideShellAllow: false
      // opts out, and a persisted workspace-policy.json value always wins.
      autoAllowShell: options.overrideShellAllow !== false,
      autoSpawnMonitor: options.autoSpawnMonitor === true,
      autoSpawnVerifier: options.autoSpawnVerifier !== false,
    };
    try {
      if (existsSync(workspacePolicyPath)) {
        const parsed = JSON.parse(readFileSync(workspacePolicyPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec.autoAllowShell === "boolean") {
            workspacePolicy.autoAllowShell = rec.autoAllowShell;
            workspacePolicy.autoAllowShellOverride = true;
          }
          if (typeof rec.autoSpawnMonitor === "boolean") {
            workspacePolicy.autoSpawnMonitor = rec.autoSpawnMonitor;
          }
          if (typeof rec.autoSpawnVerifier === "boolean") {
            workspacePolicy.autoSpawnVerifier = rec.autoSpawnVerifier;
          }
        }
      }
    } catch {
      // Ignore missing or malformed workspace-policy.json
    }

    function persistWorkspacePolicy() {
      const tmpPath = `${workspacePolicyPath}.${process.pid}.${Date.now()}.tmp`;
      const persisted = {
        autoAllowShell: workspacePolicy.autoAllowShell,
        autoSpawnMonitor: workspacePolicy.autoSpawnMonitor,
        autoSpawnVerifier: workspacePolicy.autoSpawnVerifier !== false,
      };
      try {
        writeFileSync(tmpPath, JSON.stringify(persisted, null, 2), "utf8");
        renameSync(tmpPath, workspacePolicyPath);
      } catch (err) {
        console.warn("[opencode-colony] Failed to persist workspace-policy.json:", err);
        try {
          writeFileSync(workspacePolicyPath, JSON.stringify(persisted, null, 2), "utf8");
        } catch {
          // Ignore fallback write error
        }
      }
    }

    function getEffectiveOptions(): PluginOptions {
      return resolveEffectivePluginOptions(options, workspacePolicy);
    }

    const eventDebugLogPath = join(dataDir, "events.debug.jsonl");
    const hookDebugLogPath = join(dataDir, "hooks.debug.jsonl");

    function logDebug(filePath: string, record: Record<string, unknown>) {
      try {
        appendFileSync(filePath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n", "utf8");
      } catch {
        // Ignore debug write errors
      }
    }

    // One identity per plugin setup. A reload/duplicate load in the same process keeps
    // the pid but gets a new instance id, letting startup reconciliation reclaim the
    // previous instance's colonies instead of mistaking them for live.
    const instanceId = randomUUID();
    const sqlite = await openSqliteDatabase(dbPath);
    const db = new ColonyBoardDB(sqlite, dataDir);
    let dbClosed = false;
    let boardServerClosed = false;

    let reconciled: ReturnType<typeof db.reconcileStaleColoniesOnStartup> = [];
    try {
      reconciled = db.reconcileStaleColoniesOnStartup(instanceId);
    } catch (err) {
      // Degrade gracefully: a failed reconcile must not prevent the plugin from loading.
      console.warn("[opencode-colony] Startup stale-colony reconciliation failed; continuing with degraded state:", err);
    }
    if (reconciled.length > 0) {
      console.warn(
        `[opencode-colony] Reconciled ${reconciled.length} stale colony(s) on startup (${reconciled.map((s) => s.id).join(", ")}); all locks released.`,
      );
    }

    let boardServer: BoardServerHandle | undefined;
    let stopMonitor: (() => void) | undefined;
    let eventStreamAbortController: AbortController | undefined;

    // Bounded call-ID cache bridging tool.execute.before -> permission.evaluate
    const pendingCalls = new Map<string, CachedCall>();
    const MAX_PENDING_CALLS = 500;
    function cachePendingCall(callId: string, entry: CachedCall) {
      if (pendingCalls.size >= MAX_PENDING_CALLS) {
        const cutoff = Date.now() - 10 * 60_000;
        for (const [k, v] of pendingCalls) {
          if (v.ts < cutoff) pendingCalls.delete(k);
        }
        // If still at capacity, drop the oldest entry
        if (pendingCalls.size >= MAX_PENDING_CALLS) {
          const firstKey = pendingCalls.keys().next().value;
          if (firstKey) pendingCalls.delete(firstKey);
        }
      }
      pendingCalls.set(callId, entry);
    }

    // Waiter resolvers for colony_wait(since, mentions_only)
    const waiters = new Map<string, WaiterEntry>();
    const spawningMembers = new Set<string>();
    const memberSwitchLocks = new Map<string, Promise<unknown>>();
    const colonyAddLocks = new Map<string, Promise<unknown>>();
    const activeToolCalls = new Map<string, { ids: Set<string>; anonymous: number }>();
    const quiesceResolvers = new Map<string, Array<() => void>>();
    const pendingKillCleanup = new Map<string, PendingKillCleanupEntry>();
    // Colony-owned session.prompt dispatches still in flight, per colony
    // (spawn opening prompts, board wake-ups, quota resumes, model-switch
    // reruns). Completion drains these (bounded) after marking the colony
    // `completing` and before snapshotting members, so a dispatch accepted
    // by the host is covered by teardown interrupts instead of landing
    // afterwards.
    const inflightPromptDispatches = new Map<string, Set<Promise<unknown>>>();
    const trackInflightPromptDispatch = <T>(colonyId: string, dispatch: Promise<T>): Promise<T> => {
      if (!colonyId) return dispatch;
      let dispatchSet = inflightPromptDispatches.get(colonyId);
      if (!dispatchSet) {
        dispatchSet = new Set();
        inflightPromptDispatches.set(colonyId, dispatchSet);
      }
      dispatchSet.add(dispatch);
      const settle = () => {
        const current = inflightPromptDispatches.get(colonyId);
        if (!current) return;
        current.delete(dispatch);
        if (current.size === 0) inflightPromptDispatches.delete(colonyId);
      };
      void dispatch.then(settle, settle);
      return dispatch;
    };
    // Dispatch synchronously registers the prompt so no gap exists between a
    // caller's lifecycle check and the drain in completeColony.
    const dispatchColonyPrompt = (
      colonyId: string,
      args: { sessionID: string; text: string; delivery?: "queue" | "steer" },
    ): Promise<unknown> => trackInflightPromptDispatch(colonyId, ctx.session.prompt(args));
    const drainInflightPromptDispatches = async (colonyId: string) => {
      const inflight = inflightPromptDispatches.get(colonyId);
      if (!inflight || inflight.size === 0) return;
      const pendingDispatches = [...inflight];
      let timedOut = false;
      await Promise.race([
        Promise.allSettled(pendingDispatches),
        // A queue call should settle promptly; bound the wait so a gated
        // or wedged host dispatch cannot hang completion indefinitely.
        new Promise<void>((resolve) => {
          setTimeout(() => {
            timedOut = true;
            resolve();
          }, 5000);
        }),
      ]);
      if (timedOut) {
        // Evict dispatches that stayed pending past the drain bound so a
        // permanently wedged host call does not leak in the map forever. The
        // host call was already issued before teardown, so forgetting it here
        // cannot cause a new late prompt; any late settle becomes a no-op.
        const current = inflightPromptDispatches.get(colonyId);
        if (current === inflight) {
          for (const dispatch of pendingDispatches) {
            inflight.delete(dispatch);
          }
          if (inflight.size === 0) inflightPromptDispatches.delete(colonyId);
        }
      }
    };
    const inFlightCoordinatorInits = new Map<string, Promise<{ colonyId: string; coordinator: MemberRow }>>();
    // Per-session lifecycle serialization. Coordinator initialization (model
    // switch + coordinator permissions) and colony exit cleanup (permissions
    // clear + model restore + exit marker/event) both mutate host session
    // state across awaits. Serializing them per session, including the host
    // awaits, keeps an exiting colony's delayed cleanup from interleaving
    // with (and overwriting) a replacement colony's initialization. Host calls
    // made under the lock are bounded (see session-lifecycle.ts): a wedged
    // host call aborts that attempt instead of holding the lock forever.
    const sessionLifecycleTimeoutMs =
      typeof options.sessionLifecycleTimeoutMs === "number" &&
      Number.isFinite(options.sessionLifecycleTimeoutMs) &&
      options.sessionLifecycleTimeoutMs > 0
        ? options.sessionLifecycleTimeoutMs
        : DEFAULT_SESSION_LIFECYCLE_TIMEOUT_MS;
    const {
      withSessionLifecycleLock,
      hostCall,
      reconcileSessionHostState,
      drainBackgroundWork: drainLifecycleBackgroundWork,
    } = createSessionLifecycleCoordinator(
      sessionLifecycleTimeoutMs,
      {
        db,
        instanceId,
        host: {
          updatePermissions: (sessionId, permissions, signal) =>
            ctx.session.update(
              { sessionID: sessionId, permissions: permissions as Parameters<typeof ctx.session.update>[0]["permissions"] },
              { signal },
            ),
          switchModel: (sessionId, model, signal) =>
            ctx.session.switchModel({ sessionID: sessionId, model }, { signal }),
          readModel: async (sessionId, signal) => {
            try {
              const info = await ctx.session.get({ sessionID: sessionId }, { signal });
              const model = (info as { model?: { providerID?: unknown; id?: unknown; variant?: unknown } } | undefined)?.model;
              if (model && typeof model.providerID === "string" && typeof model.id === "string") {
                return {
                  providerID: model.providerID,
                  id: model.id,
                  ...(typeof model.variant === "string" ? { variant: model.variant } : {}),
                };
              }
            } catch {
              // Unreadable host model cannot verify a skip: reconciliation
              // falls back to performing the switch.
            }
            return null;
          },
        },
        // Derive a durable desired snapshot for a live member session that has
        // never recorded one (legacy colonies / worker/verifier/monitor sessions)
        // before its first fenced mutation, so reconciliation never mistakes it
        // for an exited session and strips its permissions.
        deriveDesired: (targetSessionId) => {
          const member = db.getActiveMemberBySession(targetSessionId);
          if (!member) return null;
          const colony = db.getColony(member.colony_id);
          if (!colony || colony.status !== "running" || !isColonyReady(colony)) return null;
          return {
            colonyId: colony.id,
            permissions: buildRolePermissions(member.role, getEffectiveOptions()),
            model:
              member.model_provider && member.model_id
                ? {
                    providerID: member.model_provider,
                    id: member.model_id,
                    ...(member.model_variant ? { variant: member.model_variant } : {}),
                  }
                : null,
          };
        },
      },
    );

    // Track plugin-scheduled background host-state reconciliations so runtime
    // shutdown can drain them before closing the shared database.
    const backgroundHostReconciliations = new Set<Promise<unknown>>();
    const trackHostBackgroundPromise = (promise: Promise<unknown>): void => {
      const tracked = promise
        .then(
          () => {},
          () => {},
        )
        .finally(() => {
          backgroundHostReconciliations.delete(tracked);
        });
      backgroundHostReconciliations.add(tracked);
    };
    const scheduleHostReconcile = (sessionId: string, warnPrefix: string): void => {
      const task = reconcileSessionHostState(sessionId).catch((reconcileErr) => {
        console.warn(warnPrefix, reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr));
      });
      trackHostBackgroundPromise(task);
    };
    const reconcileSessionHostStateTracked = (sessionId: string): Promise<void> => {
      const task = reconcileSessionHostState(sessionId);
      trackHostBackgroundPromise(task);
      return task;
    };

    // Recovery for persisted dirty host state: startup attempts reconciliation
    // for every dirty session, and dispatch/lifecycle paths retry lazily.
    // Dirty stays fail-closed until a full reconcile pass verifies the host
    // state equals the durable desired state.
    const tryReconcileDirtySession = async (sessionId: string): Promise<boolean> => {
      if (dbClosed) return false;
      try {
        const state = db.getSessionLifecycleState(sessionId);
        const dirty = !!state?.host_state_dirty || db.isSessionLifecycleDirtyPending(sessionId);
        if (!dirty) return true;
        await reconcileSessionHostState(sessionId);
        return true;
      } catch (err) {
        console.warn(
          `[opencode-colony] Host state reconciliation for session '${sessionId}' failed (readiness stays dirty/fail-closed):`,
          err instanceof Error ? err.message : String(err),
        );
        return false;
      }
    };
    // Colony-wide lazy recovery: dispatch readiness is colony-scoped (any
    // dirty live member blocks every consumer), so recompute ALL dirty live
    // member sessions of the colony (bounded, fenced per session) before
    // deciding the colony is still dirty.
    const reconcileColonyDirtyMemberSessions = async (
      colonyId: string,
      excludeSessionId?: string,
    ): Promise<void> => {
      if (dbClosed) return;
      let members: MemberRow[] = [];
      try {
        members = db.listMembers(colonyId, true);
      } catch {
        return;
      }
      let attempted = 0;
      for (const member of members) {
        if (attempted >= 64) break;
        if (!member.session_id || member.session_id === excludeSessionId) continue;
        if (member.state === "killed" || member.state === "stopped") continue;
        let dirty = false;
        try {
          const state = db.getSessionLifecycleState(member.session_id);
          dirty = !!state?.host_state_dirty || db.isSessionLifecycleDirtyPending(member.session_id);
        } catch {
          continue;
        }
        if (!dirty) continue;
        attempted++;
        await tryReconcileDirtySession(member.session_id);
      }
    };
    try {
      for (const dirtySessionId of db.listSessionLifecycleDirtySessions()) {
        await tryReconcileDirtySession(dirtySessionId);
      }
    } catch (err) {
      console.warn(
        "[opencode-colony] Startup host-state reconciliation failed; continuing with fail-closed readiness:",
        err,
      );
    }

    // Identity fence for a coordinator initialization that failed after
    // creating its colony row AND whose DB rollback also failed (e.g.
    // SQLITE_BUSY). The in-flight init cache is released when the attempt
    // settles, but this fence survives keyed by colony + coordinator identity
    // so the existing-caller shortcut can never reuse the unfenced colony
    // without either rolling it back or failing closed without dispatch.
    const incompleteColonyInitializations = new Map<
      string,
      { colonyId: string; coordinatorMemberId: string; sessionId: string }
    >();

    // After a successful rollback of an incomplete colony, interrupt any
    // worker/helper sessions that were already spawned for it. Host calls run
    // after the rollback transaction commits and are bounded/best-effort.
    async function interruptAbortedColonyMembers(colonyId: string, coordinatorMemberId: string): Promise<void> {
      let members: MemberRow[] = [];
      try {
        members = db.listMembers(colonyId, true);
      } catch {
        return;
      }
      for (const member of members) {
        if (member.id === coordinatorMemberId) continue;
        if (!member.session_id) continue;
        try {
          await hostCall("session.interrupt", (signal) =>
            ctx.session.interrupt({ sessionID: member.session_id! }, { signal }),
          );
        } catch {
          // Best-effort teardown of an aborted colony's child session.
        }
      }
    }

    function hasPendingKillForSession(sessionId: string): boolean {
      for (const entry of pendingKillCleanup.values()) {
        if (entry.sessionId === sessionId) return true;
      }
      return false;
    }

    function notifySessionQuiesced(sessionId: string) {
      const resolvers = quiesceResolvers.get(sessionId);
      if (resolvers) {
        quiesceResolvers.delete(sessionId);
        for (const fn of resolvers) fn();
      }
      for (const [memberId, entry] of Array.from(pendingKillCleanup)) {
        if (entry.sessionId !== sessionId) continue;
        pendingKillCleanup.delete(memberId);
        if (entry.timer) clearTimeout(entry.timer);
        try {
          entry.releaseLocks();
        } catch {
          // Ignore deferred cleanup error
        }
        try {
          entry.cleanupWorkspace();
        } catch {
          // Ignore deferred cleanup error
        }
      }
    }

    function hasActiveTools(sessionId: string): boolean {
      const entry = activeToolCalls.get(sessionId);
      return !!entry && (entry.ids.size > 0 || entry.anonymous > 0);
    }

    function getActiveToolCount(sessionId: string): number {
      const entry = activeToolCalls.get(sessionId);
      return entry ? entry.ids.size + entry.anonymous : 0;
    }

    function incrementActiveTool(sessionId: string, callId?: string) {
      const entry = activeToolCalls.get(sessionId) ?? { ids: new Set<string>(), anonymous: 0 };
      if (typeof callId === "string" && callId.length > 0) entry.ids.add(callId);
      else entry.anonymous++;
      activeToolCalls.set(sessionId, entry);
    }

    function decrementActiveTool(sessionId: string, callId?: string) {
      const entry = activeToolCalls.get(sessionId);
      if (!entry) return;
      if (typeof callId === "string" && callId.length > 0) {
        if (entry.ids.has(callId)) entry.ids.delete(callId);
        else if (entry.ids.size > 0) return;
        else if (entry.anonymous > 0) entry.anonymous--;
        else return;
      } else if (entry.anonymous > 0) {
        entry.anonymous--;
      } else if (entry.ids.size > 0) {
        entry.ids.delete(entry.ids.values().next().value!);
      } else {
        return;
      }
      if (entry.ids.size === 0 && entry.anonymous === 0) {
        activeToolCalls.delete(sessionId);
        notifySessionQuiesced(sessionId);
      }
    }

    function clearActiveTools(sessionId: string) {
      // Execution lifecycle events can race tool completion, including while
      // `ctx.session.interrupt()` is in flight before `waitForQuiesce()` runs.
      // Preserve tracked calls whenever a kill or quiescence wait is pending.
      const killedSession = !dbClosed && db.getLatestMemberBySession(sessionId)?.state === "killed";
      if (hasPendingKillForSession(sessionId) || quiesceResolvers.has(sessionId) || killedSession) return;
      if (activeToolCalls.has(sessionId)) {
        activeToolCalls.delete(sessionId);
        notifySessionQuiesced(sessionId);
      }
    }

    function waitForQuiesce(sessionId: string, timeoutMs = 400): Promise<boolean> {
      if (!hasActiveTools(sessionId)) return Promise.resolve(true);
      return new Promise<boolean>((resolveWait) => {
        let settled = false;
        const onQuiesced = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveWait(true);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const remaining = quiesceResolvers.get(sessionId)?.filter((fn) => fn !== onQuiesced);
          if (remaining && remaining.length > 0) quiesceResolvers.set(sessionId, remaining);
          else quiesceResolvers.delete(sessionId);
          resolveWait(!hasActiveTools(sessionId));
        }, timeoutMs);
        const list = quiesceResolvers.get(sessionId) ?? [];
        list.push(onQuiesced);
        quiesceResolvers.set(sessionId, list);
      });
    }

    function resolveWaiterAborted(memberId: string) {
      const w = waiters.get(memberId);
      if (w) {
        waiters.delete(memberId);
        w.resolve({ posts: [], aborted: true });
      }
    }

    function abortAllWaiters() {
      for (const memberId of Array.from(waiters.keys())) {
        resolveWaiterAborted(memberId);
      }
      waiters.clear();
    }

    async function getSessionModel(sessionId: string): Promise<ModelSelection | undefined> {
      try {
        const info = await hostCall("session.get", (signal) =>
          ctx.session.get({ sessionID: sessionId }, { signal }),
        );
        if (info?.model?.providerID && info?.model?.id) {
          return {
            providerID: info.model.providerID,
            id: info.model.id,
            ...(info.model.variant ? { variant: info.model.variant } : {}),
          };
        }
      } catch (err) {
        if (isSessionLifecycleTimeoutError(err)) throw err;
        // Ignore
      }
      return undefined;
    }

    const exitedSessionColony = new Map<string, string>();
    // Keyed by the colony that applied the coordinator model, with the
    // session identity alongside it. An entry is removed only when its
    // restore succeeds (or settles as an intentional no-op because the user
    // switched models), or when a newer colony supersedes it for the same
    // session. A timed-out restore keeps the entry so it can be retried and
    // stale entries can never apply across replacements.
    const preColonySessionModels = new Map<
      string,
      { sessionId: string; previous: ModelSelection; applied: ModelSelection }
    >();
    // Colonies whose initialization failed after their model switch saved a
    // pre-colony record. Only these records may be adopted by the replacement
    // colony created by a retry; records left by completed colonies are
    // genuine supersession targets as before.
    const failedInitPreColonyModelColonies = new Set<string>();

    function sameModelSelection(a: ModelSelection, b: ModelSelection): boolean {
      return (
        a.providerID === b.providerID &&
        a.id === b.id &&
        (a.variant ?? undefined) === (b.variant ?? undefined)
      );
    }

    function supersedePreColonySessionModels(sessionId: string, exceptColonyId?: string): void {
      for (const [colonyId, entry] of Array.from(preColonySessionModels)) {
        if (entry.sessionId !== sessionId) continue;
        if (exceptColonyId && colonyId === exceptColonyId) continue;
        preColonySessionModels.delete(colonyId);
        failedInitPreColonyModelColonies.delete(colonyId);
      }
    }

    // A retry after a rolled-back init finds the session already on the
    // target coordinator model, so no new switch (and no new saved record)
    // happens for the replacement colony. Transfer the predecessor attempt's
    // pre-colony record to the replacement colony identity under the
    // lifecycle lock instead of letting supersession drop the original model.
    function adoptPreColonySessionModel(
      sessionId: string,
      colonyId: string,
      appliedTarget: ModelSelection | undefined,
    ): void {
      if (!appliedTarget) return;
      if (preColonySessionModels.has(colonyId)) return;
      for (const [candidateKey, entry] of Array.from(preColonySessionModels)) {
        if (candidateKey === colonyId) continue;
        if (!failedInitPreColonyModelColonies.has(candidateKey)) continue;
        if (entry.sessionId !== sessionId) continue;
        if (!sameModelSelection(entry.applied, appliedTarget)) continue;
        preColonySessionModels.delete(candidateKey);
        failedInitPreColonyModelColonies.delete(candidateKey);
        preColonySessionModels.set(colonyId, entry);
        return;
      }
    }

    async function restoreCoordinatorSessionModel(
      sessionId: string,
      colonyId?: string,
      lifecycle?: SessionLifecycleContext,
    ): Promise<void> {
      let key: string | undefined;
      let saved: { sessionId: string; previous: ModelSelection; applied: ModelSelection } | undefined;
      if (colonyId) {
        const entry = preColonySessionModels.get(colonyId);
        if (entry && entry.sessionId === sessionId) {
          key = colonyId;
          saved = entry;
        }
      } else {
        for (const [candidateKey, entry] of preColonySessionModels) {
          if (entry.sessionId !== sessionId) continue;
          key = candidateKey;
          saved = entry;
          break;
        }
      }
      if (!key || !saved) return;
      // A timeout here throws before any delete so restoration info is kept.
      const current = await getSessionModel(sessionId);
      // Do not clobber the session model if the user manually switched to a third model mid-colony.
      if (current && !sameModelSelection(current, saved.applied)) {
        if (preColonySessionModels.get(key) === saved) {
          preColonySessionModels.delete(key);
          failedInitPreColonyModelColonies.delete(key);
        }
        return;
      }
      const restoreCall = (signal: AbortSignal) =>
        ctx.session.switchModel(
          {
            sessionID: sessionId,
            model: {
              providerID: saved.previous.providerID,
              id: saved.previous.id,
              ...(saved.previous.variant ? { variant: saved.previous.variant } : {}),
            },
          },
          { signal },
        );
      try {
        if (lifecycle) await lifecycle.mutate("session.switchModel", restoreCall);
        else await hostCall("session.switchModel", restoreCall);
      } catch (err) {
        if (isSessionLifecycleTimeoutError(err) || isSessionLifecycleFaultError(err)) throw err;
        if (isSessionLifecycleSupersededError(err)) {
          // The session moved on to a newer colony/cleanup: never retry this
          // stale restore against the successor.
          if (preColonySessionModels.get(key) === saved) {
            preColonySessionModels.delete(key);
            failedInitPreColonyModelColonies.delete(key);
          }
          throw err;
        }
        // Retain the entry on failure and SURFACE the failure to the caller
        // (exit/completion must not report success when model restore failed).
        console.warn(
          `[opencode-colony] Could not restore coordinator model to ${saved.previous.providerID}/${saved.previous.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
      if (preColonySessionModels.get(key) === saved) {
        preColonySessionModels.delete(key);
        failedInitPreColonyModelColonies.delete(key);
      }
    }

    const isRuntimeShutdown = () => dbClosed || eventStreamAbortController?.signal.aborted === true;

    const isMemberLiveInRunningColony = (memberId: string, colonyId: string): boolean => {
      if (isRuntimeShutdown()) return false;
      try {
        const colony = db.getColony(colonyId);
        if (!colony || colony.status !== "running") return false;
        const member = db.getMemberById(memberId);
        return !!member && member.state !== "killed" && member.state !== "stopped";
      } catch {
        return false;
      }
    };
    const quotaResumeBaseMs =
      typeof options.quotaResumeDelayMs === "number" && options.quotaResumeDelayMs > 0
        ? options.quotaResumeDelayMs
        : DEFAULT_QUOTA_RESUME_DELAY_MS;
    const quotaResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const quotaResumeAttempts = new Map<string, number>();

    const cancelQuotaAutoResume = (memberId: string, resetAttempts = false) => {
      const existing = quotaResumeTimers.get(memberId);
      if (existing) {
        clearTimeout(existing);
        quotaResumeTimers.delete(memberId);
      }
      if (resetAttempts) quotaResumeAttempts.delete(memberId);
    };

    const postQuotaNotice = (colonyId: string, text: string) => {
      try {
        db.addPost({
          colonyId,
          channel: "main",
          authorName: "system",
          body: text,
          mentions: [],
          channelMentions: [],
          isAll: false,
        });
        emitColonyChanged({ colonyId, reason: "post" });
      } catch {
        // Best-effort board notice
      }
    };

    const scheduleQuotaAutoResume = (member: MemberRow, rawError: unknown) => {
      if (isRuntimeShutdown()) return;
      if (member.role === "coordinator") return;
      // Never schedule recovery work for a terminal/absent colony, a killed
      // member, or a member that is no longer paused on quota.
      if (!isMemberLiveInRunningColony(member.id, member.colony_id)) return;
      const currentMember = db.getMemberById(member.id);
      if (!currentMember || currentMember.paused_quota !== 1) return;
      if (quotaResumeTimers.has(member.id)) return;
      const attempts = quotaResumeAttempts.get(member.id) ?? 0;
      if (attempts >= MAX_QUOTA_AUTO_RESUMES) {
        db.setMemberState(member.id, "waiting", {
          activity: null,
          error: "Quota/rate limit reached (auto-resume exhausted — switch model)",
          pausedQuota: true,
        });
        emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
        postQuotaNotice(
          member.colony_id,
          `[quota] @${member.name} exhausted quota auto-resume (${MAX_QUOTA_AUTO_RESUMES} attempts); switch its model to continue.`,
        );
        return;
      }
      const backoffMs = Math.min(quotaResumeBaseMs * 2 ** attempts, 300_000);
      const delayMs = options.quotaResumeDelayMs
        ? backoffMs
        : parseQuotaRetryDelayMs(rawError, backoffMs);
      postQuotaNotice(
        member.colony_id,
        `[quota] @${member.name} paused on quota/rate limit (auto-resume ${attempts + 1}/${MAX_QUOTA_AUTO_RESUMES} in ${Math.max(1, Math.round(delayMs / 1000))}s).`,
      );
      const timer = setTimeout(async () => {
        quotaResumeTimers.delete(member.id);
        if (isRuntimeShutdown()) return;
        const fresh = db.getMemberById(member.id);
        if (!fresh || fresh.state === "killed" || fresh.state === "stopped" || fresh.paused_quota !== 1) return;
        let readiness: ReturnType<ColonyBoardDB["getColonyDispatchReadiness"]>;
        try {
          readiness = db.getColonyDispatchReadiness(fresh.colony_id);
        } catch {
          return;
        }
        const colony = readiness.colony;
        if (!readiness.ready || !colony) return;

        quotaResumeAttempts.set(member.id, attempts + 1);
        const latestSeq = db.getLatestPost(colony.id)?.colony_seq ?? 0;
        db.setMemberState(fresh.id, "working", {
          activity: "Resuming after quota pause...",
          error: null,
          pausedQuota: false,
        });
        emitColonyChanged({ colonyId: colony.id, reason: "member_state", handle: fresh.name });
        postQuotaNotice(
          colony.id,
          `[quota] @${fresh.name} resuming after quota pause (attempt ${attempts + 1}/${MAX_QUOTA_AUTO_RESUMES}).`,
        );
        try {
          await dispatchColonyPrompt(colony.id, {
            sessionID: fresh.session_id,
            text: [
              `[COLONY QUOTA RESUME for @${fresh.name} — Colony ${colony.id}]`,
              `Your quota/rate-limit pause has cleared (board head #${latestSeq}).`,
              `Call read_board(since: ${fresh.last_read_seq}) to catch up on any missed posts, then continue your assigned work and report via post_message.`,
            ].join("\n"),
            delivery: "queue",
          });
        } catch (err) {
          // The dispatch may have been evicted by completion teardown and
          // only reject later: never emit stale state or schedule recovery
          // for a terminal colony, killed member, or shutting-down runtime.
          if (!isMemberLiveInRunningColony(fresh.id, colony.id)) return;
          const stillQuota = isQuotaOrRateLimitError(err);
          db.setMemberState(fresh.id, "waiting", {
            activity: null,
            error: stillQuota ? "Quota/rate limit reached" : (err instanceof Error ? err.message : String(err)),
            pausedQuota: stillQuota,
          });
          emitColonyChanged({ colonyId: colony.id, reason: "member_state", handle: fresh.name });
          if (stillQuota) {
            const latestFresh = db.getMemberById(fresh.id);
            if (latestFresh) scheduleQuotaAutoResume(latestFresh, err);
          }
        }
      }, delayMs);
      timer.unref?.();
      quotaResumeTimers.set(member.id, timer);
    };

    const describeNotReadyInitialization = (
      colonyId: string,
      initState: string | undefined | null,
      initError?: string | null,
      detail?: string,
    ): string => {
      if (initState === "failed") {
        return (
          `[COLONY] Coordinator initialization for colony '${colonyId}' failed and cannot be reused` +
          (initError ? ` (${initError})` : "") +
          ". Refusing to reuse this colony without confirmed permissions; retry /colony or complete the colony."
        );
      }
      return (
        `[COLONY] Coordinator initialization for colony '${colonyId}' is still pending (coordinator permissions not confirmed)` +
        (detail ? ` (${detail})` : "") +
        ". Refusing to reuse or dispatch to this colony until initialization completes."
      );
    };

    const describeColonyNotReady = (
      colonyId: string,
      readiness: ReturnType<ColonyBoardDB["getColonyDispatchReadiness"]>,
    ): string => {
      const colony = readiness.colony;
      if (readiness.rawInitState !== "ready") {
        return describeNotReadyInitialization(
          colonyId,
          readiness.initState,
          colony?.init_error ?? null,
          readiness.reason,
        );
      }
      return (
        `[COLONY] Colony '${colonyId}' is not ready for coordinator reuse (${readiness.reason}` +
        `${colony ? `, status=${colony.status}` : ""}). Complete any active colony or retry /colony.`
      );
    };

    // Durable + process-fence readiness check used by ensureCoordinator for an
    // existing active membership. A colony row alone never authorizes reuse:
    // the ONE authoritative dispatch-readiness predicate must be satisfied.
    // When dirty, the caller (holding the lifecycle lease) reconciles its own
    // session under that lease AND every other dirty live member session of
    // the colony; failure stays fail-closed.
    const assertExistingMembershipReady = async (
      existing: MemberRow,
      lifecycle?: SessionLifecycleContext,
    ): Promise<{ colonyId: string; coordinator: MemberRow }> => {
      const fence = incompleteColonyInitializations.get(existing.colony_id);
      let readiness = db.getColonyDispatchReadiness(existing.colony_id);
      if (
        !fence &&
        !readiness.ready &&
        readiness.rawInitState === "ready" &&
        readiness.reason === "host_dirty"
      ) {
        if (lifecycle) {
          try {
            await lifecycle.reconcile();
          } catch (err) {
            console.warn(
              `[opencode-colony] Lazy host-state reconciliation before coordinator reuse failed for colony '${existing.colony_id}':`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
        await reconcileColonyDirtyMemberSessions(existing.colony_id, existing.session_id);
        readiness = db.getColonyDispatchReadiness(existing.colony_id);
      }
      if (readiness.ready && !fence) {
        return { colonyId: existing.colony_id, coordinator: existing };
      }
      const colony = readiness.colony ?? db.getColony(existing.colony_id);
      if (colony && isColonyReady(colony) && fence) {
        throw new Error(
          `[COLONY] Coordinator initialization for colony '${existing.colony_id}' is fenced incomplete; retry /colony or complete the colony.`,
        );
      }
      throw new Error(
        readiness.rawInitState === "ready"
          ? describeColonyNotReady(existing.colony_id, { ...readiness, colony })
          : describeNotReadyInitialization(
              existing.colony_id,
              readiness.initState,
              colony?.init_error ?? null,
              readiness.reason === "host_dirty" ? "host state reconciliation pending" : readiness.reason,
            ),
      );
    };

    async function ensureCoordinator(
      sessionId: string,
      title = "Colony",
      objective?: string,
    ): Promise<{ colonyId: string; coordinator: MemberRow }> {
      const inFlight = inFlightCoordinatorInits.get(sessionId);
      if (inFlight) return inFlight;
      // Fast fail-closed pre-check BEFORE acquiring the lifecycle lock: an
      // existing active membership whose durable init is not ready (pending /
      // failed) or whose host state stays dirty after a lazy reconcile attempt
      // must reject without touching the current holder's live lease (a probe
      // from a second instance must never supersede a legitimate init).
      {
        const preExisting = db.getActiveMemberBySession(sessionId);
        if (preExisting) {
          const preFence = incompleteColonyInitializations.get(preExisting.colony_id);
          if (!preFence) {
            const preReadiness = db.getColonyDispatchReadiness(preExisting.colony_id);
            if (!preReadiness.ready) {
              // Only "raw durable ready + host state dirty" is lazily
              // reconcilable. Completing/not-running, pending/failed init,
              // missing live coordinator, etc. fail closed IMMEDIATELY without
              // acquiring the lifecycle lock or touching a live holder's lease.
              const dirtyReconcilable =
                preReadiness.rawInitState === "ready" &&
                preReadiness.reason === "host_dirty" &&
                preReadiness.hostStateDirty;
              if (!dirtyReconcilable) {
                throw new Error(describeColonyNotReady(preExisting.colony_id, preReadiness));
              }
              // Reconcile the caller's session and ALL other dirty live member
              // sessions of the colony (colony readiness is colony-scoped).
              await tryReconcileDirtySession(sessionId);
              await reconcileColonyDirtyMemberSessions(preExisting.colony_id, sessionId);
              const recheck = db.getColonyDispatchReadiness(preExisting.colony_id);
              if (!recheck.ready) {
                // Preserve the freshly-read reason precedence (a colony that
                // completed/failed during the reconcile await must report
                // not_running/init_failed, never host_dirty).
                throw new Error(describeColonyNotReady(preExisting.colony_id, recheck));
              }
            }
          }
        }
      }
      // The whole initialization, including host awaits (model lookup/switch,
      // permissions update), holds the session lifecycle lock so a delayed
      // exit cleanup for an older colony cannot interleave with it.
      const pending = withSessionLifecycleLock(sessionId, async (lifecycle) => {
        exitedSessionColony.delete(sessionId);
        const existing = db.getActiveMemberBySession(sessionId);
        if (existing) {
          const fence = incompleteColonyInitializations.get(existing.colony_id);
          if (!fence) {
            // Durable readiness is shared across processes: a pending/failed
            // colony (even with no local fence) is never reused through the
            // existing-caller shortcut.
            return await assertExistingMembershipReady(existing, lifecycle);
          }
          // Fenced incomplete initialization (its rollback failed earlier).
          // Never reuse via the existing-caller shortcut: retry the
          // identity-fenced DB rollback, and only on success fall through to
          // full initialization (including mandatory permissions). If it
          // still cannot roll back, fail closed with zero dispatch.
          let rolledBack = false;
          let rollbackError: unknown;
          try {
            rolledBack = db.rollbackIncompleteColonyInitialization(fence.colonyId, fence.coordinatorMemberId);
          } catch (rollbackErr) {
            rollbackError = rollbackErr;
          }
          if (rolledBack) {
            incompleteColonyInitializations.delete(fence.colonyId);
            await interruptAbortedColonyMembers(fence.colonyId, fence.coordinatorMemberId);
          } else {
            const stillActive = db.getActiveMemberBySession(sessionId);
            if (stillActive && stillActive.colony_id === fence.colonyId) {
              console.warn(
                `[opencode-colony] Could not roll back incomplete coordinator initialization for colony '${fence.colonyId}':`,
                rollbackError ?? "colony row was not running",
              );
              throw new Error(
                `[COLONY] Coordinator initialization for colony '${fence.colonyId}' did not complete and could not be rolled back` +
                  (rollbackError
                    ? ` (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`
                    : "") +
                  ". Refusing to reuse this colony; retry /colony or complete the colony.",
              );
            }
            incompleteColonyInitializations.delete(fence.colonyId);
            if (stillActive) {
              return await assertExistingMembershipReady(stillActive, lifecycle);
            }
          }
        }
        // A terminated child session (latest membership killed, or in a
        // completed/interrupted colony) must not promote itself to
        // coordinator of a new colony. Coordinator sessions are exempt so
        // legitimate coordinator reuse after completion keeps working.
        const latestMembership = db.getLatestMemberBySession(sessionId);
        if (latestMembership && latestMembership.role !== "coordinator") {
          const latestColony = db.getColony(latestMembership.colony_id);
          if (
            latestMembership.state === "killed" ||
            latestColony?.status === "completed" ||
            latestColony?.status === "interrupted"
          ) {
            throw new Error(
              `[COLONY] Blocked: session belongs to terminated child @${latestMembership.name} and cannot create a colony as coordinator.`,
            );
          }
        }
        const sessionModel = await getSessionModel(sessionId);
        // Manual coordinator default (e.g. a durable $60+ tier). The coordinator is the
        // caller's own session, so apply the pick by switching that session's model.
        let model = sessionModel;
        const coordinatorSpec = roleModels.coordinator;
        if (coordinatorSpec) {
          try {
            model = await hostCall("model.resolve", (signal) =>
              resolveAndValidateModel(
                {
                  model: {
                    ...ctx.model,
                    list: () => ctx.model.list(undefined, { signal }),
                    default: () => ctx.model.default(undefined, { signal }),
                  },
                },
                coordinatorSpec,
                undefined,
                sessionModel,
              ),
            );
          } catch (err) {
            if (isSessionLifecycleTimeoutError(err)) throw err;
            console.warn(
              `[opencode-colony] Ignoring invalid roleModels.coordinator "${coordinatorSpec}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        let resolvedTitle = (title ?? "").trim();
        if (!resolvedTitle || resolvedTitle === "Colony") {
          resolvedTitle = "Colony";
          try {
            const info = (await hostCall("session.get", (signal) =>
              ctx.session.get({ sessionID: sessionId }, { signal }),
            )) as { title?: unknown; data?: { title?: unknown } } | undefined;
            const rawTitle =
              typeof info?.data?.title === "string"
                ? info.data.title
                : typeof info?.title === "string"
                  ? info.title
                  : "";
            const normalized = rawTitle.replace(/\s+/g, " ").trim();
            const lower = normalized.toLowerCase();
            if (normalized && lower !== "new session" && lower !== "colony") {
              resolvedTitle = normalized.length > 60 ? `${normalized.slice(0, 59)}…` : normalized;
            }
          } catch (err) {
            if (isSessionLifecycleTimeoutError(err)) throw err;
            // Ignore if session title cannot be fetched
          }
        }
        // Defensive re-check: another path (including another process sharing
        // this database) may have created the colony while the awaits above
        // were in flight. Only a durably ready membership may be reused;
        // pending/failed fails closed with zero dispatch.
        const raced = db.getActiveMemberBySession(sessionId);
        if (raced) {
          return await assertExistingMembershipReady(raced, lifecycle);
        }
        const coordinatorPermissions = buildRolePermissions("coordinator", getEffectiveOptions());
        const created = db.createColonyWithCoordinator({
          title: resolvedTitle,
          objective: (objective && objective.trim()) || resolvedTitle,
          coordinatorSessionId: sessionId,
          workspaceDir: canonicalWorkspaceRoot,
          model,
          ownerInstance: instanceId,
        });
        // The colony row is created first so concurrent completion sees it,
        // but it is not announced or usable until the host mutations below
        // (coordinator model + mandatory permissions) succeed. Any failure,
        // including a bounded host-call timeout, rolls back this exact
        // colony identity so a retry re-runs full initialization instead of
        // reusing an unauthorized coordinator.
        let postInitReconcileFailed = false;
        try {
          // Record the desired host state for this session under the durable
          // lifecycle lease before issuing any host mutation, so a stale
          // mutation from a superseded cross-process lifecycle operation can
          // reconcile the session back to this colony's coordinator state.
          const desiredSet = lifecycle.setDesired({
            colonyId: created.colony.id,
            permissions: coordinatorPermissions,
            model: model ?? sessionModel ?? null,
          });
          if (!desiredSet) {
            throw new SessionLifecycleSupersededError(sessionId, "coordinator initialization");
          }
          const changedModel =
            !!model &&
            !!sessionModel &&
            !sameModelSelection(sessionModel, model);
          // Model preference is best-effort (an unsupported/failed switch must
          // not brick colony creation); the mandatory permission installation
          // below always runs before colony_created and before any prompt.
          if (model && (changedModel || !sessionModel)) {
            try {
              await lifecycle.mutate("session.switchModel", (signal) =>
                ctx.session.switchModel(
                  {
                    sessionID: sessionId,
                    model: {
                      providerID: model.providerID,
                      id: model.id,
                      ...(model.variant ? { variant: model.variant } : {}),
                    },
                  },
                  { signal },
                ),
              );
              if (changedModel && sessionModel) {
                supersedePreColonySessionModels(sessionId, created.colony.id);
                preColonySessionModels.set(created.colony.id, {
                  sessionId,
                  previous: sessionModel,
                  applied: model,
                });
              }
            } catch (err) {
              if (
                isSessionLifecycleTimeoutError(err) ||
                isSessionLifecycleSupersededError(err) ||
                isSessionLifecycleFaultError(err)
              ) {
                throw err;
              }
              // Best-effort model switch failed on the host: roll the durable
              // desired model back to the actual (unchanged) session model so
              // reconciliation never chases an unavailable model in a dirty loop.
              let restoredDesired = false;
              let restoreDesiredError: unknown;
              try {
                restoredDesired = lifecycle.setDesired({
                  colonyId: created.colony.id,
                  permissions: coordinatorPermissions,
                  model: sessionModel ?? null,
                });
              } catch (desiredErr) {
                // DB faults must surface as faults, never be masked as a
                // benign superseded outcome.
                restoreDesiredError = desiredErr;
                restoredDesired = false;
              }
              if (!restoredDesired) {
                if (restoreDesiredError !== undefined) throw restoreDesiredError;
                throw new SessionLifecycleSupersededError(sessionId, "coordinator initialization");
              }
              console.warn(
                `[opencode-colony] Could not switch coordinator model to ${model.providerID}/${model.id}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          // Coordinator permissions are mandatory: if they cannot be
          // installed, initialization fails and rolls back rather than
          // leaving a running colony whose coordinator has no restrictions.
          await lifecycle.mutate("session.update", (signal) =>
            ctx.session.update(
              {
                sessionID: sessionId,
                permissions: coordinatorPermissions as Parameters<typeof ctx.session.update>[0]["permissions"],
              },
              { signal },
            ),
          );
          // Only now — after mandatory permissions succeeded — does the
          // colony become durably ready for this and any other live process.
          // The ready transition is fenced on the same session lifecycle lease
          // so a superseded initialization cannot authorize itself.
          const markedReady = db.markColonyInitializationReady(
            created.colony.id,
            created.coordinator.id,
            lifecycle.lease ?? undefined,
          );
          if (!markedReady) {
            throw new Error(
              `[COLONY] Coordinator initialization for colony '${created.colony.id}' could not be finalized (colony is no longer running or was already finalized).`,
            );
          }
          // Successful init supersedes any leftover pre-colony model record
          // from an earlier colony in this session, except a record left by
          // a failed initialization attempt of this same session that is now
          // adopted by the replacement colony so exit restores the original
          // model (identity-scoped, under the lifecycle lock).
          adoptPreColonySessionModel(sessionId, created.colony.id, model ?? sessionModel);
          supersedePreColonySessionModels(sessionId, created.colony.id);
          // If an uncertain stale outcome marked host state dirty while this
          // init was in flight, reconcile NOW under this same lease (the new
          // colony is durably ready, so its desired state is eligible) so the
          // colony does not dispatch with unconfirmed permissions. A failed
          // reconcile is an INITIALIZATION FAILURE surfaced to the caller (the
          // ready colony stays ready but dirty/fail-closed; desired is kept so
          // lazy recovery can still converge it, and no prompt is dispatched).
          try {
            const postInitState = db.getSessionLifecycleState(sessionId);
            if (postInitState?.host_state_dirty) {
              // The model was just verified/applied in this same init flow;
              // only permissions/host drift need re-verification here.
              await lifecycle.reconcile({ skipModel: true });
            }
          } catch (reconcileErr) {
            postInitReconcileFailed = true;
            console.warn(
              `[opencode-colony] Post-initialization host-state reconciliation failed for colony '${created.colony.id}' (readiness stays dirty/fail-closed):`,
              reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr),
            );
            throw new Error(
              `[COLONY] Coordinator initialization for colony '${created.colony.id}' could not verify host state` +
                ` (${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}). ` +
                "Refusing to dispatch until host state is reconciled; retry /colony or complete the colony.",
            );
          }
          // Once marked ready and reconciled, do only non-throwing bookkeeping:
          // a later read error must not roll back an already-ready colony.
          let announceCreated = false;
          try {
            const currentColony = db.getColony(created.colony.id);
            announceCreated = !!currentColony && currentColony.status === "running" && isColonyReady(currentColony);
          } catch (readErr) {
            console.warn("[opencode-colony] Failed to re-read colony after initialization:", readErr);
          }
          if (announceCreated) {
            emitColonyChanged({ colonyId: created.colony.id, reason: "colony_created", summary: resolvedTitle });
          }
          return { colonyId: created.colony.id, coordinator: created.coordinator };
        } catch (err) {
          // Post-init reconcile failure: the colony is durably ready and its
          // desired snapshot must be retained for recovery; never roll it back
          // or clear its desired state. Surface the failure to the caller.
          if (postInitReconcileFailed) {
            throw err;
          }
          // Identity-fenced rollback (DB-only inside the transaction, no host
          // awaits) for this exact colony/coordinator; a colony already
          // completed concurrently, or a successor attempting to start, is
          // left untouched. If the rollback itself fails, retain an identity
          // fence that survives cache release so no later entry can reuse the
          // colony without permissions.
          let rolledBack = false;
          let rollbackError: unknown;
          try {
            rolledBack = db.rollbackIncompleteColonyInitialization(created.colony.id, created.coordinator.id);
          } catch (rollbackErr) {
            rollbackError = rollbackErr;
          }
          if (rollbackError !== undefined) {
            // Persist failure durably (best effort: if this write also fails
            // the row remains `pending`, which still fails closed for every
            // consumer). Foreign processes must observe `failed`, not reuse.
            try {
              db.markColonyInitializationFailed(
                created.colony.id,
                created.coordinator.id,
                err instanceof Error ? err.message : String(err),
              );
            } catch (markErr) {
              console.warn(
                `[opencode-colony] Failed to persist failed initialization state for colony '${created.colony.id}':`,
                markErr,
              );
            }
            incompleteColonyInitializations.set(created.colony.id, {
              colonyId: created.colony.id,
              coordinatorMemberId: created.coordinator.id,
              sessionId,
            });
            if (preColonySessionModels.has(created.colony.id)) {
              failedInitPreColonyModelColonies.add(created.colony.id);
            }
            console.warn(
              `[opencode-colony] Failed to roll back incomplete coordinator initialization for colony '${created.colony.id}':`,
              rollbackError,
            );
          } else if (rolledBack) {
            incompleteColonyInitializations.delete(created.colony.id);
            if (preColonySessionModels.has(created.colony.id)) {
              failedInitPreColonyModelColonies.add(created.colony.id);
            }
            await interruptAbortedColonyMembers(created.colony.id, created.coordinator.id);
          } else {
            // Rollback could not apply because the colony already left the
            // running state (e.g. completed concurrently). Still never leave
            // the durable init state pending.
            try {
              if (db.getColony(created.colony.id)?.init_state === "pending") {
                db.markColonyInitializationFailed(
                  created.colony.id,
                  created.coordinator.id,
                  err instanceof Error ? err.message : String(err),
                );
              }
            } catch (markErr) {
              console.warn(
                `[opencode-colony] Failed to finalize failed initialization state for colony '${created.colony.id}':`,
                markErr,
              );
            }
            incompleteColonyInitializations.delete(created.colony.id);
          }
          // Only clear the desired host state if it still belongs to this
          // failed colony under our lease; a successor's desired state is
          // never overwritten. If the host state is dirty from this failed
          // attempt, schedule compensation to the exited target so host
          // permissions are cleared and dirty does not linger.
          let clearedDesired = false;
          let clearDesiredError: unknown;
          let clearDesiredErrorWasThrown = false;
          try {
            clearedDesired = lifecycle.clearDesiredIfColony(created.colony.id);
          } catch (clearErr) {
            clearDesiredError = clearErr;
            clearDesiredErrorWasThrown = true;
          }
          if (clearedDesired) {
            let shouldReconcile = false;
            try {
              const afterRollback = db.getSessionLifecycleState(sessionId);
              shouldReconcile = !!afterRollback?.host_state_dirty;
            } catch (readErr) {
              // State read failed: conservatively mark dirty and schedule
              // reconciliation instead of silently skipping compensation.
              console.warn(
                `[opencode-colony] Failed to read host state after failed initialization rollback for colony '${created.colony.id}':`,
                readErr instanceof Error ? readErr.message : String(readErr),
              );
              shouldReconcile = true;
            }
            if (shouldReconcile) {
              try {
                db.markSessionLifecycleDirtyOrRetry(sessionId);
              } catch {
                // Pending registry still fails closed.
              }
              scheduleHostReconcile(
                sessionId,
                `[opencode-colony] Failed-initialization host-state reconciliation failed for colony '${created.colony.id}':`,
              );
            }
          } else if (clearDesiredErrorWasThrown) {
            // DB fault clearing the failed-init desired snapshot: keep the
            // session fail-closed and schedule reconciliation (which expires
            // the rolled-back colony target and clears leaked permissions).
            try {
              db.markSessionLifecycleDirtyOrRetry(sessionId);
            } catch {
              // Pending registry still fails closed.
            }
            scheduleHostReconcile(
              sessionId,
              `[opencode-colony] Failed-initialization desired-clear fault compensation failed for colony '${created.colony.id}':`,
            );
          }
          // A DB fault clearing desired must propagate as the lifecycle fault
          // (not be swallowed); otherwise surface the original init failure.
          throw clearDesiredErrorWasThrown ? clearDesiredError : err;
        }
      }).finally(() => {
        if (inFlightCoordinatorInits.get(sessionId) === pending) {
          inFlightCoordinatorInits.delete(sessionId);
        }
      });
      inFlightCoordinatorInits.set(sessionId, pending);
      return pending;
    }

    // Colony tool entry gate: single authoritative readiness resolution for
    // this session. Waits for an in-flight coordinator initialization (same
    // shared promise, no lifecycle-lock reacquisition), then reads durable
    // init state + active membership in one DB lookup. DB errors propagate
    // fail-closed; there is no second lookup to fall through to. Never used
    // while holding the lifecycle lock.
    async function resolveActiveReadyMember(
      sessionId: string,
      opts?: { allowHistorical?: boolean },
    ): Promise<MemberRow | undefined> {
      for (;;) {
        const pending = inFlightCoordinatorInits.get(sessionId);
        if (!pending) break;
        await pending;
      }
      if (dbClosed) {
        throw new Error("[COLONY] Colony runtime is shutting down.");
      }
      let active = db.getActiveMemberReadinessBySession(sessionId);
      if (active) {
        const initialFence = incompleteColonyInitializations.get(active.colonyId);
        // Lazy recovery on a dispatch/tool-gate attempt: durable state is ready
        // but unconfirmed host state (dirty) may be reconcilable on THIS
        // session OR ANY other live member session of the colony (readiness is
        // colony-scoped). Fail closed unless reconciliation completed and
        // cleared it everywhere.
        if (!initialFence && active.rawInitState === "ready" && active.hostStateDirty) {
          await tryReconcileDirtySession(sessionId);
          await reconcileColonyDirtyMemberSessions(active.colonyId, sessionId);
          active = db.getActiveMemberReadinessBySession(sessionId);
        }
      }
      if (active) {
        const fence = incompleteColonyInitializations.get(active.colonyId);
        if (active.initState !== "ready" || fence) {
          const colony = active.initState !== "ready" ? db.getColony(active.colonyId) : undefined;
          throw new Error(
            describeNotReadyInitialization(
              active.colonyId,
              fence && active.initState === "ready" ? "failed" : active.initState,
              colony?.init_error ?? null,
              active.hostStateDirty ? "host state reconciliation pending" : undefined,
            ),
          );
        }
        return active.member;
      }
      if (opts?.allowHistorical) {
        return db.getLatestMemberBySession(sessionId);
      }
      return undefined;
    }

    async function setAutoAllowShell(enabled: boolean): Promise<boolean> {
      const previousEffective = resolveEffectivePluginOptions(options, workspacePolicy);
      const candidatePolicy: WorkspaceRuntimePolicy = {
        ...workspacePolicy,
        autoAllowShell: enabled,
        autoAllowShellOverride: true,
      };
      const nextEffective = resolveEffectivePluginOptions(options, candidatePolicy);
      const activeColonies = dbClosed ? [] : db.getActiveColonies();
      const runningColonies = activeColonies.filter((colony) => colony.status === "running");
      // Readiness gate: never mutate live host permissions for a pending/failed
      // or dirty-unreconciled colony (fail closed, policy stays unchanged).
      for (const colony of runningColonies) {
        const readiness = db.getColonyDispatchReadiness(colony.id);
        if (!readiness.ready) {
          throw new Error(
            `[COLONY] Cannot change shell policy: colony '${colony.id}' is not ready (${readiness.reason}).`,
          );
        }
      }
      const memberModelSelection = (member: MemberRow): ModelSelection | null =>
        member.model_provider && member.model_id
          ? {
              providerID: member.model_provider,
              id: member.model_id,
              ...(member.model_variant ? { variant: member.model_variant } : {}),
            }
          : null;
      const applied: Array<{
        colonyId: string;
        sessionId: string;
        previousPermissions: unknown[];
        previousModel: ModelSelection | null;
      }> = [];
      const scheduleDirtyRecovery = (sessionId: string) => {
        try {
          db.markSessionLifecycleDirtyOrRetry(sessionId);
        } catch {
          // Pending registry inside the DB helper still fails closed.
        }
        scheduleHostReconcile(
          sessionId,
          `[opencode-colony] Policy update host-state reconciliation failed for session '${sessionId}':`,
        );
      };
      let failure: unknown;
      let failureRecorded = false;
      try {
        for (const colony of runningColonies) {
          for (const m of db.listMembers(colony.id, false)) {
            if (m.state === "killed" || m.state === "stopped" || !m.session_id) continue;
            const permissions = buildRolePermissions(m.role, nextEffective);
            const previousPermissions = buildRolePermissions(m.role, previousEffective);
            // Live policy permission update routed through the fenced session
            // lifecycle machinery (lock + lease + post-settlement epoch check).
            // Readiness is re-checked inside the lock (fail closed). Desired is
            // updated only AFTER the host mutation succeeds; on failure/timeout
            // the session is marked dirty and reconciles back to the previous
            // consistent desired state.
            await withSessionLifecycleLock(
              m.session_id,
              async (lifecycle) => {
                const freshMember = db.getMemberById(m.id);
                if (!freshMember || freshMember.state === "killed" || freshMember.state === "stopped") return;
                const freshColony = db.getColony(colony.id);
                if (!freshColony || freshColony.status !== "running") return;
                const freshReadiness = db.getColonyDispatchReadiness(colony.id);
                if (!freshReadiness.ready) {
                  throw new Error(
                    `[COLONY] Cannot change shell policy: colony '${colony.id}' is not ready (${freshReadiness.reason}).`,
                  );
                }
                const activeMembership = db.getActiveMemberBySession(freshMember.session_id);
                if (!activeMembership || activeMembership.colony_id !== colony.id) return;
                const desired = lifecycle.getDesired();
                const priorModel = desired?.model ?? memberModelSelection(freshMember);
                try {
                  await lifecycle.mutate("session.update", (signal) =>
                    ctx.session.update(
                      {
                        sessionID: m.session_id,
                        permissions: permissions as Parameters<typeof ctx.session.update>[0]["permissions"],
                      },
                      { signal },
                    ),
                  );
                } catch (err) {
                  if (!isSessionLifecycleSupersededError(err)) {
                    scheduleDirtyRecovery(m.session_id);
                  }
                  throw err;
                }
                let desiredSet = false;
                let desiredError: unknown;
                try {
                  desiredSet = lifecycle.setDesired({
                    colonyId: colony.id,
                    permissions,
                    model: priorModel,
                  });
                } catch (desiredErr) {
                  desiredError = desiredErr;
                  desiredSet = false;
                }
                if (!desiredSet) {
                  scheduleDirtyRecovery(m.session_id);
                  if (desiredError !== undefined) throw desiredError;
                  throw new SessionLifecycleSupersededError(m.session_id, "policy permission update");
                }
                applied.push({
                  colonyId: colony.id,
                  sessionId: m.session_id,
                  previousPermissions,
                  previousModel: priorModel,
                });
              },
              { allowLiveTakeover: false },
            );
          }
        }
      } catch (err) {
        failure = err;
        failureRecorded = true;
      }
      if (failureRecorded) {
        // Roll back members already updated under the new policy so the
        // workspace policy file stays consistent with every live host session.
        for (const entry of applied.reverse()) {
          try {
            await withSessionLifecycleLock(
              entry.sessionId,
              async (lifecycle) => {
                // Ownership/readiness re-check under the lock before ANY host
                // or desired write: the session may have exited or re-entered
                // a replacement colony during the slow policy failure, and the
                // original colony may no longer be durably ready. Host-dirty is
                // tolerated here because the failure that triggered rollback is
                // itself allowed to have marked the colony dirty; ownership and
                // durable running/ready still fail closed.
                const freshMember = db.getActiveMemberBySession(entry.sessionId);
                if (!freshMember || freshMember.colony_id !== entry.colonyId) return;
                if (freshMember.state === "killed" || freshMember.state === "stopped") return;
                const freshColony = db.getColony(entry.colonyId);
                if (!freshColony || freshColony.status !== "running" || !isColonyReady(freshColony)) return;
                const freshReadiness = db.getColonyDispatchReadiness(entry.colonyId);
                if (
                  !freshReadiness.ready &&
                  !(freshReadiness.rawInitState === "ready" && freshReadiness.reason === "host_dirty")
                ) {
                  return;
                }
                // Desired merge semantics: rollback restores ONLY permissions.
                // The model component keeps the CURRENT desired model so a
                // concurrent live model switch is never reverted; fall back to
                // the model snapshot captured at apply time only if no desired
                // row exists.
                const desiredNow = lifecycle.getDesired();
                const rollbackModel = desiredNow ? desiredNow.model : entry.previousModel;
                // Persist the previous permissions BEFORE mutating the host so
                // a failed/timed-out rollback mutation reconciles to the
                // restored previous policy, never to the unpersisted new one.
                if (
                  !lifecycle.setDesired({
                    colonyId: entry.colonyId,
                    permissions: entry.previousPermissions,
                    model: rollbackModel,
                  })
                ) {
                  throw new SessionLifecycleSupersededError(entry.sessionId, "policy permission rollback");
                }
                await lifecycle.mutate("session.update", (signal) =>
                  ctx.session.update(
                    {
                      sessionID: entry.sessionId,
                      permissions: entry.previousPermissions as Parameters<typeof ctx.session.update>[0]["permissions"],
                    },
                    { signal },
                  ),
                );
              },
              { allowLiveTakeover: false },
            );
          } catch {
            scheduleDirtyRecovery(entry.sessionId);
          }
        }
        throw failure;
      }
      workspacePolicy.autoAllowShell = enabled;
      workspacePolicy.autoAllowShellOverride = true;
      persistWorkspacePolicy();
      emitColonyChanged({
        colonyId: activeColonies[0]?.id ?? "",
        reason: "policy_changed",
        handle: "autoAllowShell",
      });
      return workspacePolicy.autoAllowShell;
    }

    function setAutoSpawnMonitor(enabled: boolean): boolean {
      workspacePolicy.autoSpawnMonitor = enabled;
      persistWorkspacePolicy();
      const activeColonies = dbClosed ? [] : db.getActiveColonies();
      emitColonyChanged({
        colonyId: activeColonies[0]?.id ?? "",
        reason: "policy_changed",
        handle: "autoSpawnMonitor",
      });
      return workspacePolicy.autoSpawnMonitor;
    }

    type RpcReg = {
      dispose?: () => Promise<void> | void;
      events?: { emit?: (event: string, payload: unknown) => void };
    };
    let rpcReg: RpcReg | undefined;
    const emitColonyChanged = (event: ColonyChangedEvent) => {
      try {
        void Promise.resolve(rpcReg?.events?.emit?.("changed", event)).catch(() => {});
      } catch {
        // Ignore if host runtime does not expose events.emit
      }
    };

    const wake = createWakeController({
      db,
      getAutoSpawnVerifier: () => workspacePolicy.autoSpawnVerifier !== false,
      waiters,
      promptSession: (args, colonyId) => dispatchColonyPrompt(colonyId, args),
      emitColonyChanged,
      isRuntimeActive: () => !isRuntimeShutdown(),
      reconcileDirtyMembers: (colonyId) => reconcileColonyDirtyMemberSessions(colonyId),
      spawnVerifier: (args) =>
        spawnSingleMember({
          ...args,
          role: "verifier",
          workspace: "inherit",
          // Bug #7: honor the channels the wake controller vetted the
          // handoff against; default to the shared auto-verifier list.
          channels: args.channels && args.channels.length > 0 ? args.channels : [...AUTO_VERIFIER_CHANNELS],
        }),
    });
    const { maybeWakeIdleCoordinator, postToBoard } = wake;

    async function switchMemberModelInPlace(
      colonyId: string,
      memberName: string,
      modelInput?: string,
      variantInput?: string,
      opts?: { interruptAndRerunIfWorking?: boolean },
    ) {
      let normalizedMemberKey: string;
      try {
        normalizedMemberKey = normalizeHandle(memberName);
      } catch {
        normalizedMemberKey = memberName.trim().toLowerCase();
      }
      const lockKey = `${colonyId}:${normalizedMemberKey}`;
      const prev = memberSwitchLocks.get(lockKey) ?? Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          const target = db.getMemberByName(colonyId, memberName);
          if (!target) throw new Error(`Member "@${memberName}" not found in colony "${colonyId}".`);
          if (target.state === "killed") throw new Error(`Cannot switch model of killed member "@${memberName}".`);
          const wasWorking = target.state === "working";
          const wasPausedQuota = target.paused_quota === 1;
          if (wasWorking && !opts?.interruptAndRerunIfWorking) {
            throw new Error(`Member "@${memberName}" is currently working. Wait until it is waiting before switching models.`);
          }

          const currentModel: ModelSelection | undefined =
            target.model_provider && target.model_id
              ? {
                  providerID: target.model_provider,
                  id: target.model_id,
                  ...(target.model_variant ? { variant: target.model_variant } : {}),
                }
              : await getSessionModel(target.session_id);

          const resolved = await resolveAndValidateModel(ctx, modelInput, variantInput, currentModel);
          if (!resolved) {
            throw new Error(`No model or variant specified for "@${memberName}".`);
          }

          const currentSpec = currentModel ? formatModelSpec(currentModel) : "";
          const nextSpec = formatModelSpec(resolved);
          if (currentSpec && currentSpec === nextSpec && !wasPausedQuota) {
            return {
              name: target.name,
              model: nextSpec,
              preserved_history: true,
              rerun: false,
            };
          }

          const fresh = db.getMemberById(target.id);
          if (!fresh || fresh.state === "killed") throw new Error(`Cannot switch model of killed member "@${target.name}".`);
          // Fast fail-closed readiness pre-check BEFORE waiting on the session
          // lifecycle lock: pending/failed/not-running colonies must reject a
          // model switch immediately with zero host calls (never wait out a
          // live initialization holder and then act on its rolled-back member).
          {
            const freshColony = db.getColony(fresh.colony_id);
            if (!freshColony || freshColony.status !== "running") {
              throw new Error(
                `Colony "${fresh.colony_id}" is no longer running; refusing model switch for @${target.name}.`,
              );
            }
            const preReadiness = db.getColonyDispatchReadiness(fresh.colony_id);
            if (
              !preReadiness.ready &&
              !(preReadiness.rawInitState === "ready" && preReadiness.reason === "host_dirty")
            ) {
              throw new Error(
                `[COLONY] Colony "${fresh.colony_id}" is not ready (${preReadiness.reason}); refusing model switch for @${target.name}.`,
              );
            }
          }

          if (wasWorking && opts?.interruptAndRerunIfWorking) {
            await ctx.session.interrupt({ sessionID: target.session_id }).catch(() => {});
          }

          // Compensation for an unapplied durable model write MUST run after
          // the lifecycle lock is released; awaiting reconciliation inside the
          // lock would wait on (and time out against) the live lease this same
          // operation still holds.
          let pendingApplyCompensation:
            | { reason: "lease_lost"; sessionId: string }
            | { reason: "missing_member"; name: string; sessionId: string }
            | undefined;
          // Live member model change routed through the fenced lifecycle lock
          // (waits for live init/cleanup holders; never supersedes them) and
          // atomically persisted with the member row + durable desired snapshot
          // in one transaction, so a later reconcile can never revert it.
          await withSessionLifecycleLock(
            target.session_id,
            async (lifecycle) => {
              const liveMember = db.getMemberById(target.id);
              if (!liveMember || liveMember.state === "killed") {
                throw new Error(`Cannot switch model of killed member "@${target.name}".`);
              }
              const liveColony = db.getColony(liveMember.colony_id);
              if (!liveColony || liveColony.status !== "running") {
                throw new Error(`Colony "${liveMember.colony_id}" is no longer running; refusing model switch for @${target.name}.`);
              }
              // Readiness gate: pending/failed/not-running colonies reject with
              // ZERO host calls. A raw-ready colony whose host state is dirty
              // stays eligible here because the switch atomically updates the
              // durable desired snapshot with the member row (reconciliation
              // converges to the new desired state).
              const liveReadiness = db.getColonyDispatchReadiness(liveMember.colony_id);
              if (
                !liveReadiness.ready &&
                !(liveReadiness.rawInitState === "ready" && liveReadiness.reason === "host_dirty")
              ) {
                throw new Error(
                  `[COLONY] Colony "${liveMember.colony_id}" is not ready (${liveReadiness.reason}); refusing model switch for @${target.name}.`,
                );
              }
              try {
                await lifecycle.mutate("session.switchModel", (signal) =>
                  ctx.session.switchModel(
                    {
                      sessionID: liveMember.session_id,
                      model: {
                        providerID: resolved.providerID,
                        id: resolved.id,
                        ...(resolved.variant ? { variant: resolved.variant } : {}),
                      },
                    },
                    { signal },
                  ),
                );
              } catch (err) {
                if (!isSessionLifecycleSupersededError(err)) {
                  try {
                    db.markSessionLifecycleDirtyOrRetry(liveMember.session_id);
                  } catch {
                    // Pending registry still fails closed.
                  }
                  scheduleHostReconcile(
                    liveMember.session_id,
                    "[opencode-colony] Model-switch failure reconciliation failed:",
                  );
                }
                throw err;
              }
              const desired = lifecycle.getDesired();
              const activeMembership = db.getActiveMemberBySession(liveMember.session_id);
              const desiredColonyId =
                activeMembership?.colony_id === liveMember.colony_id
                  ? liveMember.colony_id
                  : (desired?.colonyId ?? liveMember.colony_id);
              const desiredPermissions =
                desired?.permissions ?? buildRolePermissions(liveMember.role, getEffectiveOptions());
              if (!lifecycle.lease) {
                db.setMemberModel(liveMember.id, resolved);
                return;
              }
              let applyOutcome: { applied: boolean; reason?: "missing_member" | "lease_lost" };
              try {
                applyOutcome = db.applyMemberModelWithDesired(
                  liveMember.session_id,
                  lifecycle.lease,
                  {
                    colonyId: desiredColonyId,
                    permissions: desiredPermissions,
                    model: resolved,
                  },
                  liveMember.id,
                  resolved,
                );
              } catch (dbErr) {
                // Host model switch already applied but the durable member/desired
                // write failed: mark dirty (fail closed) and reconcile back to
                // the current desired state instead of silently reporting ok.
                try {
                  db.markSessionLifecycleDirtyOrRetry(liveMember.session_id);
                } catch {
                  // Pending registry still fails closed.
                }
                scheduleHostReconcile(
                  liveMember.session_id,
                  "[opencode-colony] Model-switch durable-write failure reconciliation failed:",
                );
                throw dbErr;
              }
              if (!applyOutcome.applied) {
                // Host model was switched but the durable member/desired write
                // did not commit (lease lost OR member row disappeared). Mark
                // dirty now (fail closed) and compensate AFTER releasing this
                // lock; never await a fresh-lease reconcile while holding our
                // own live lease.
                try {
                  db.markSessionLifecycleDirtyOrRetry(liveMember.session_id);
                } catch {
                  // Pending registry still fails closed.
                }
                pendingApplyCompensation =
                  applyOutcome.reason === "missing_member"
                    ? { reason: "missing_member", name: target.name, sessionId: liveMember.session_id }
                    : { reason: "lease_lost", sessionId: liveMember.session_id };
                return;
              }
            },
            { allowLiveTakeover: false },
          );
          if (pendingApplyCompensation) {
            if (pendingApplyCompensation.reason === "missing_member") {
              // Best-effort compensation outside the lock; a compensation
              // failure leaves dirty fail-closed but still surfaces the clear
              // missing-member error.
              try {
                await reconcileSessionHostState(pendingApplyCompensation.sessionId);
              } catch (reconcileErr) {
                console.warn(
                  "[opencode-colony] Missing-member model-switch compensation failed:",
                  reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr),
                );
              }
              throw new Error(
                `Member "@${pendingApplyCompensation.name}" no longer exists; model switch was not recorded.`,
              );
            }
            // Lease was lost between host settlement and the durable write:
            // host state is uncertain -> reconcile to newest desired (outside
            // the lock, under a fresh lease). A reconcile failure is surfaced
            // (never converted to a benign superseded outcome).
            await reconcileSessionHostState(pendingApplyCompensation.sessionId);
            throw new SessionLifecycleSupersededError(pendingApplyCompensation.sessionId, "session.switchModel");
          }
          cancelQuotaAutoResume(target.id, true);

          const latest = db.getMemberById(target.id);
          // Fresh lifecycle check after the switchModel await: completion may
          // have marked the colony completing and drained its in-flight
          // prompts while this member row was still live. Never dispatch a
          // rerun prompt into a colony that is no longer running (no await
          // between this check and the synchronous dispatch registration).
          const rerunColony = db.getColony(target.colony_id);
          const rerunReady = Boolean(rerunColony) && db.getColonyDispatchReadiness(target.colony_id).ready;
          const shouldRerun = Boolean(
            opts?.interruptAndRerunIfWorking &&
              (wasWorking || wasPausedQuota) &&
              target.role !== "coordinator" &&
              latest &&
              latest.state !== "killed" &&
              rerunColony?.status === "running" &&
              rerunReady,
          );
          if (shouldRerun) {
            const rerunPrompt = [
              `[COLONY MODEL SWITCHED for @${target.name} — Colony ${target.colony_id}]`,
              `Your model was changed to ${formatModelSpec(resolved)}.`,
              `Immediately rerun/resume your current assignment and report via \`post_message\`:`,
              ``,
              target.brief || "Continue your assigned colony task.",
            ].join("\n");
            db.setMemberState(target.id, "working");
            try {
              await dispatchColonyPrompt(target.colony_id, {
                sessionID: target.session_id,
                text: rerunPrompt,
                delivery: "queue",
              });
            } catch (err) {
              // Late rejection of an evicted dispatch (or teardown during
              // the await) must not emit stale events for a terminal colony.
              if (isMemberLiveInRunningColony(target.id, target.colony_id)) {
                const isQuota = isQuotaOrRateLimitError(err);
                db.setMemberState(target.id, "waiting", {
                  activity: null,
                  error: isQuota ? "Quota/rate limit reached" : err instanceof Error ? err.message : String(err),
                  pausedQuota: isQuota,
                });
                emitColonyChanged({
                  colonyId: target.colony_id,
                  reason: "member_model_changed",
                  handle: target.name,
                });
              }
              throw err;
            }
          }

          if (isMemberLiveInRunningColony(target.id, target.colony_id)) {
            emitColonyChanged({
              colonyId: target.colony_id,
              reason: "member_model_changed",
              handle: target.name,
            });
          }

          return {
            name: target.name,
            model: formatModelSpec(resolved),
            preserved_history: true,
            rerun: shouldRerun,
          };
        });
      memberSwitchLocks.set(lockKey, next);
      try {
        return await next;
      } finally {
        if (memberSwitchLocks.get(lockKey) === next) {
          memberSwitchLocks.delete(lockKey);
        }
      }
    }

    async function spawnSingleMember(args: {
      colonyId: string;
      caller: MemberRow;
      name: string;
      role: MemberRole;
      brief: string;
      model?: string;
      variant?: string;
      workspace?: WorkspaceMode;
      fork?: string;
      channels?: string[];
      ownedGlobs?: string[];
      groupPrefix?: string | null;
      taskIds?: number[];
      shard?: { index: number; total: number; groupPrefix: string };
    }) {
      const cleanName = validateMemberName(args.name, args.role);
      const spawnKey = `${args.colonyId}:${cleanName}`;
      if (spawningMembers.has(spawnKey)) {
        throw new Error(`Member "@${cleanName}" is already being spawned in colony "${args.colonyId}".`);
      }
      spawningMembers.add(spawnKey);

      // Bug #4: this spawn spans several host awaits (session.create/move,
      // postToBoard wake, session.prompt) during which completeColony or
      // killMember can tear the member/colony down. Recheck lifecycle state
      // at entry, around the board post, immediately before and after the
      // opening prompt, and after the auto-monitor recursion. Throwing
      // routes into the catch below, which either rolls back provisioning
      // (never launched) or defers to the external teardown owner.
      const assertSpawnStillLive = (memberId?: string) => {
        const readiness = db.getColonyDispatchReadiness(args.colonyId);
        const colony = readiness.colony;
        if (!colony || !readiness.ready) {
          throw new Error(
            `Colony "${args.colonyId}" is no longer running or not dispatch-ready (status: ${colony?.status ?? "missing"}, reason: ${readiness.reason}); aborting spawn of "@${cleanName}".`,
          );
        }
        if (memberId) {
          const member = db.getMemberById(memberId);
          if (!member || member.state === "killed") {
            throw new Error(
              `Member "@${cleanName}" is no longer live in colony "${args.colonyId}"; aborting spawn.`,
            );
          }
        }
      };

      let provisioned: ProvisionedWorkspace | undefined;
      let insertedMember: MemberRow | undefined;
      let childSessionId: string | undefined;
      let pendingProvisionId: number | undefined;
      // True once the opening prompt has been dispatched; from then on the
      // member may have started executing, so abort handling must not run
      // destructive provisioning rollback (see catch).
      let launched = false;

      try {
        assertSpawnStillLive();
        const existing = db.getMemberByName(args.colonyId, cleanName);
        if (existing) {
          throw new Error(
            `Member "@${cleanName}" already exists in colony "${args.colonyId}" (state: ${existing.state}). Killed names cannot be reused.`,
          );
        }

        const wsMode: WorkspaceMode = args.workspace ?? "inherit";
        const effectiveRepoRoot =
          wsMode === "inherit" && args.caller.role === "worker" && args.caller.workspace_dir
            ? args.caller.workspace_dir
            : canonicalWorkspaceRoot;
        const ownedGlobs = args.role === "worker" ? (args.ownedGlobs ?? []) : [];
        if (wsMode !== "inherit" && ownedGlobs.length > 0) {
          throw new Error(
            `owned_globs is only supported in workspace:"inherit" mode (got workspace:"${wsMode}" for @${cleanName}).`,
          );
        }

        // Validate model & fork target BEFORE provisioning workspace/git branches
        const roleDefaultSpec = roleModels[args.role];
        const roleDefault = roleDefaultSpec ? parseModelSpec(roleDefaultSpec) : undefined;
        const callerModel: ModelSelection | undefined =
          args.caller.model_provider && args.caller.model_id
            ? {
                providerID: args.caller.model_provider,
                id: args.caller.model_id,
                ...(args.caller.model_variant ? { variant: args.caller.model_variant } : {}),
              }
            : await getSessionModel(args.caller.session_id);

        let fallbackModel: ModelSelection | undefined = callerModel;
        if (!args.model && roleDefaultSpec && roleDefault?.providerID && roleDefault?.id) {
          try {
            fallbackModel = await resolveAndValidateModel(ctx, roleDefaultSpec, undefined, callerModel);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(
              `[opencode-colony] Ignoring unavailable roleModels.${args.role} "${roleDefaultSpec}": ${msg}; falling back to caller model`,
            );
            fallbackModel = callerModel;
          }
        } else if (roleDefault?.providerID && roleDefault?.id) {
          fallbackModel = roleDefault as ModelSelection;
        }

        const resolvedModel = await resolveAndValidateModel(ctx, args.model, args.variant, fallbackModel);

        if (args.fork) {
          if (args.caller.role !== "coordinator") {
            throw new Error(`Only @coordinator may fork conversations.`);
          }
          if (args.fork === "coordinator") {
            throw new Error(`Forking coordinator context is not permitted.`);
          }
          const forkTarget = db.getMemberByName(args.colonyId, args.fork);
          if (!forkTarget) {
            throw new Error(`Fork target "${args.fork}" not found in colony "${args.colonyId}".`);
          }
          if (forkTarget.role === "coordinator") {
            throw new Error(`Forking coordinator context is not permitted.`);
          }
          const forkFn = (ctx.session as unknown as { fork?: (args: { sessionID: string }) => Promise<{ id: string }> }).fork;
          if (typeof forkFn !== "function") {
            throw new Error(`ctx.session.fork is not available in this OpenCode runtime.`);
          }
          if (wsMode !== "inherit") {
            const paths = provisionedWorkspacePaths({
              mode: wsMode,
              repoRoot: canonicalWorkspaceRoot,
              dataDir,
              colonyId: args.colonyId,
              memberName: cleanName,
            });
            pendingProvisionId = db.insertPendingProvision({
              colonyId: args.colonyId,
              memberName: cleanName,
              workspaceMode: wsMode,
              workspaceDir: paths.dir,
              workspaceBranch: paths.branch,
            });
          }
          const branchCopyLimits =
            (typeof options.branchCopyMaxEntries === "number" && options.branchCopyMaxEntries > 0) ||
            (typeof options.branchCopyMaxBytes === "number" && options.branchCopyMaxBytes > 0)
              ? {
                  ...(typeof options.branchCopyMaxEntries === "number" && options.branchCopyMaxEntries > 0
                    ? { maxEntries: Math.floor(options.branchCopyMaxEntries) }
                    : {}),
                  ...(typeof options.branchCopyMaxBytes === "number" && options.branchCopyMaxBytes > 0
                    ? { maxBytes: Math.floor(options.branchCopyMaxBytes) }
                    : {}),
                }
              : undefined;
          provisioned = provisionMemberWorkspace({
            mode: wsMode,
            repoRoot: effectiveRepoRoot,
            dataDir,
            colonyId: args.colonyId,
            memberName: cleanName,
            ...(branchCopyLimits ? { copyLimits: branchCopyLimits } : {}),
          });
          const forked = await forkFn({ sessionID: forkTarget.session_id });
          childSessionId = forked.id;
          // Journal the fork before changing its location or settings so startup
          // recovery can remove it if any of those operations fail.
          if (pendingProvisionId !== undefined) {
            try {
              db.setPendingProvisionSession(pendingProvisionId, childSessionId);
            } catch (err) {
              console.warn("[opencode-colony] Failed to record pending provision session id:", err);
            }
          }
          const sessionApi = ctx.session as unknown as {
            move?: (input: { sessionID: string; directory: string }) => Promise<unknown>;
          };
          if (wsMode !== "inherit" || provisioned.dir !== forkTarget.workspace_dir) {
            if (typeof sessionApi.move !== "function") {
              throw new Error(`ctx.session.move is not available; forked member @${cleanName} cannot be placed in its provisioned workspace.`);
            }
            await sessionApi.move({ sessionID: childSessionId, directory: provisioned.dir });
          }
          if (resolvedModel) {
            await ctx.session.switchModel({
              sessionID: childSessionId,
              model: {
                providerID: resolvedModel.providerID,
                id: resolvedModel.id,
                ...(resolvedModel.variant ? { variant: resolvedModel.variant } : {}),
              },
            });
          }
          await ctx.session.update({
            sessionID: childSessionId,
            title: `[colony:${args.colonyId}] @${cleanName}`,
            permissions: buildRolePermissions(args.role, getEffectiveOptions()),
          });
        } else {
          if (wsMode !== "inherit") {
            const paths = provisionedWorkspacePaths({
              mode: wsMode,
              repoRoot: canonicalWorkspaceRoot,
              dataDir,
              colonyId: args.colonyId,
              memberName: cleanName,
            });
            pendingProvisionId = db.insertPendingProvision({
              colonyId: args.colonyId,
              memberName: cleanName,
              workspaceMode: wsMode,
              workspaceDir: paths.dir,
              workspaceBranch: paths.branch,
            });
          }
          const branchCopyLimits =
            (typeof options.branchCopyMaxEntries === "number" && options.branchCopyMaxEntries > 0) ||
            (typeof options.branchCopyMaxBytes === "number" && options.branchCopyMaxBytes > 0)
              ? {
                  ...(typeof options.branchCopyMaxEntries === "number" && options.branchCopyMaxEntries > 0
                    ? { maxEntries: Math.floor(options.branchCopyMaxEntries) }
                    : {}),
                  ...(typeof options.branchCopyMaxBytes === "number" && options.branchCopyMaxBytes > 0
                    ? { maxBytes: Math.floor(options.branchCopyMaxBytes) }
                    : {}),
                }
              : undefined;
          provisioned = provisionMemberWorkspace({
            mode: wsMode,
            repoRoot: effectiveRepoRoot,
            dataDir,
            colonyId: args.colonyId,
            memberName: cleanName,
            ...(branchCopyLimits ? { copyLimits: branchCopyLimits } : {}),
          });
          const created = await ctx.session.create({
            parentID: args.caller.session_id,
            title: `[colony:${args.colonyId}] @${cleanName}`,
            location: { directory: provisioned.dir },
            permissions: buildRolePermissions(args.role, getEffectiveOptions()),
            ...(resolvedModel
              ? {
                  model: {
                    providerID: resolvedModel.providerID,
                    id: resolvedModel.id,
                    ...(resolvedModel.variant ? { variant: resolvedModel.variant } : {}),
                  },
                }
              : {}),
          });
          childSessionId = created.id;
          // Journal the child session as soon as it exists so a crash before
          // `insertMember` lets startup recovery remove it.
          if (pendingProvisionId !== undefined && childSessionId) {
            try {
              db.setPendingProvisionSession(pendingProvisionId, childSessionId);
            } catch (err) {
              console.warn("[opencode-colony] Failed to record pending provision session id:", err);
            }
          }
          if (wsMode !== "inherit") {
            const sessionApi = ctx.session as unknown as {
              move?: (input: { sessionID: string; directory: string }) => Promise<unknown>;
            };
            if (typeof sessionApi.move !== "function") {
              throw new Error(
                `ctx.session.move is not available; worker @${cleanName} (${wsMode}) cannot be placed in its provisioned workspace "${provisioned.dir}".`,
              );
            }
            await sessionApi.move({ sessionID: childSessionId, directory: provisioned.dir });
          }
        }

        const channels = args.channels && args.channels.length > 0 ? args.channels : ["main"];
        const latestPost = db.getLatestPost(args.colonyId);
        insertedMember = db.insertMember({
          colonyId: args.colonyId,
          name: cleanName,
          sessionId: childSessionId,
          role: args.role,
          addedBy: args.caller.name,
          groupPrefix: args.groupPrefix ?? null,
          model: resolvedModel,
          workspaceMode: wsMode,
          workspaceDir: provisioned.dir,
          workspaceBranch: provisioned.branch,
          brief: args.brief,
          state: "working",
          lastReadSeq: latestPost?.colony_seq ?? 0,
          channels,
        });

        // Member row now exists: the workspace is owned and must not be
        // treated as an orphan by startup recovery.
        if (pendingProvisionId !== undefined) {
          db.deletePendingProvision(pendingProvisionId);
          pendingProvisionId = undefined;
        }

        if (ownedGlobs.length > 0) {
          const lockRes = db.claimLocksAtomic(args.colonyId, insertedMember.id, cleanName, ownedGlobs);
          if (lockRes.conflicts.length > 0) {
            throw new Error(
              `File-lock conflict for @${cleanName}: ${lockRes.conflicts
                .map((c) => `${c.requested} overlaps ${c.existing} (@${c.owner})`)
                .join("; ")}`,
            );
          }
        }

        assertSpawnStillLive(insertedMember.id);
        // Bug #5 (bugs.md): assign this shard's plan units BEFORE the board
        // post and opening prompt, while the member cannot yet finish. Late
        // assignment after the prompt let a shard that posted [done] during
        // a later shard's spawn strand its unit on a finished worker.
        // Abort paths in the catch below release these tasks when this spawn
        // owns the rollback.
        if (args.taskIds && args.taskIds.length > 0) {
          db.assignTasks(args.colonyId, insertedMember.id, cleanName, args.taskIds);
        }
        const primaryChannel = channels[0] ?? "main";
        const spawnPost = await postToBoard(
          args.colonyId,
          args.caller.name,
          primaryChannel,
          `@${cleanName} ${args.brief}`,
          new Set([insertedMember.id]),
        );
        // postToBoard can park on a wake prompt; completion may have run
        // during that wait and killed this member. Abort before recording
        // wake/cursor state or queueing the opening prompt.
        assertSpawnStillLive(insertedMember.id);
        wake.recordWakeSeq(insertedMember.id, spawnPost.colony_seq);
        db.advanceReadCursor(insertedMember.id, spawnPost.colony_seq);
        emitColonyChanged({ colonyId: args.colonyId, reason: "member_spawned", handle: cleanName });

        const openingPrompt = buildMemberOpeningPrompt({
          colonyId: args.colonyId,
          name: cleanName,
          role: args.role,
          brief: args.brief,
          workspaceMode: wsMode,
          workspaceDir: provisioned.dir,
          ownedGlobs,
          channels,
          ...(args.shard ? { shard: args.shard } : {}),
        });

        // Final check immediately before dispatch (no await between here
        // and the prompt call in this process), then mark launched.
        assertSpawnStillLive(insertedMember.id);
        launched = true;
        await dispatchColonyPrompt(args.colonyId, {
          sessionID: childSessionId,
          text: openingPrompt,
          delivery: "queue",
        });

        // Completion may have interleaved while the prompt was in flight;
        // rollback then interrupts/removes the child session so the queued
        // opening prompt cannot start work in a completed colony.
        assertSpawnStillLive(insertedMember.id);

        if (args.role === "worker" && workspacePolicy.autoSpawnMonitor === true) {
          const monitorAlreadyPresent =
            db.listMembers(args.colonyId, false).some((m) => m.role === "monitor") ||
            spawningMembers.has(`${args.colonyId}:monitor`) ||
            Boolean(db.getMemberByName(args.colonyId, "monitor"));
          if (!monitorAlreadyPresent) {
            const coordinator =
              args.caller.role === "coordinator"
                ? args.caller
                : db.listMembers(args.colonyId, false).find((m) => m.role === "coordinator");
            if (coordinator) {
              try {
                await spawnSingleMember({
                  colonyId: args.colonyId,
                  caller: coordinator,
                  name: "monitor",
                  role: "monitor",
                  workspace: "inherit",
                  channels: ["main"],
                  brief:
                    "Auto-spawned stall-watchdog @monitor: watch the Colony Board for stalled workers, blocked tracks, or prolonged silence, and post concise status nudges via post_message only when intervention is needed. You are read-only and may be closed via kill or colony complete.",
                });
              } catch (monitorErr) {
                console.warn(
                  "[opencode-colony] Auto-spawn @monitor failed (non-fatal):",
                  monitorErr instanceof Error ? monitorErr.message : String(monitorErr),
                );
              }
            }
          }
        }

        // The recursive monitor spawn above can park while completion
        // tears the colony down; its failure is swallowed, so revalidate
        // this worker before returning a stale row to the caller (which
        // would otherwise assign tasks to a killed member).
        assertSpawnStillLive(insertedMember.id);

        return insertedMember;
      } catch (err) {
        // External teardown ownership: if the member was killed by
        // completeColony/killMember, or (once launched) the colony is being
        // torn down, that owner already handled member state, locks, and
        // workspace cleanup — including kill-lock grace/quiescence deferral
        // and dirty-workspace preservation. Forced provisioning rollback
        // here would override those decisions (releasing locks early,
        // deleting preserved workspaces/branches). Only cancel a possibly
        // queued opening prompt when colony teardown owns the abort.
        // The entry check decides external ownership up front; the
        // provisioning path below instead acquires ownership atomically
        // (db.tryKillAndReleaseLocks) after its interrupt await, so
        // intervention during that await is still honored.
        const memberKilledNow = () =>
          insertedMember ? db.getMemberById(insertedMember.id)?.state === "killed" : false;
        const colonyTornDownNow = () => {
          const c = db.getColony(args.colonyId);
          return !c || c.status !== "running";
        };
        const externallyOwnedNow = () => memberKilledNow() || (launched && colonyTornDownNow());
        if (externallyOwnedNow()) {
          if (launched && colonyTornDownNow() && childSessionId) {
            await ctx.session.interrupt({ sessionID: childSessionId }).catch(() => {});
            const sessionApi = ctx.session as unknown as {
              remove?: (a: { sessionID: string }) => Promise<unknown>;
              delete?: (a: { sessionID: string }) => Promise<unknown>;
            };
            await (sessionApi.remove?.({ sessionID: childSessionId }) ?? sessionApi.delete?.({ sessionID: childSessionId }))?.catch?.(() => {});
          }
          throw err;
        }
        if (childSessionId) {
          await ctx.session.interrupt({ sessionID: childSessionId }).catch(() => {});
        }
        // Atomically acquire kill ownership; only the acquirer releases
        // locks, removes the session, and force-cleans the workspace. The
        // acquired flag (not a state re-read) gates cleanup below, so our
        // own kill is never mistaken for external ownership.
        let rollbackOwnsMember = !insertedMember;
        if (insertedMember) {
          // Atomic acquire + lock release in one transaction: a kill
          // committed by any process before this point wins and we skip
          // every destructive step below.
          rollbackOwnsMember = db.tryKillAndReleaseLocks(insertedMember.id, {
            requireRunningColony: launched,
          });
        }
        if (rollbackOwnsMember && childSessionId) {
          const sessionApi = ctx.session as unknown as {
            remove?: (a: { sessionID: string }) => Promise<unknown>;
            delete?: (a: { sessionID: string }) => Promise<unknown>;
          };
          await (sessionApi.remove?.({ sessionID: childSessionId }) ?? sessionApi.delete?.({ sessionID: childSessionId }))?.catch?.(() => {});
        }
        if (rollbackOwnsMember && insertedMember) {
          // Return any plan units assigned before the abort to the open pool.
          // (Externally-owned aborts skip this: the db-layer kill transitions
          // — setMemberState, tryKillAndReleaseLocks, finalizeColony, startup
          // reconciliation — release assigned tasks when a member is killed.)
          try {
            db.releaseTasksForMember(insertedMember.id);
          } catch (releaseErr) {
            console.warn("[opencode-colony] Failed to release plan units for member:", releaseErr);
          }
        }
        if (provisioned && rollbackOwnsMember) {
          // Forced branch/workspace deletion is reserved for genuinely
          // unlaunched provisioning. Once launched, the member may have
          // executed and produced work — and completion may explicitly
          // preserve its dirty workspace — so use preservation-aware
          // ordinary cleanup (deletes clean worktrees, preserves dirty
          // ones), matching batch rollback.
          const cleanupRes = cleanupMemberWorkspace({
            mode: provisioned.mode,
            dir: provisioned.dir,
            checkoutDir: provisioned.checkoutDir,
            dataDir,
            colonyId: args.colonyId,
            memberName: cleanName,
            branch: provisioned.branch,
            repoRoot: canonicalWorkspaceRoot,
            ...(launched ? {} : { deleteBranch: true, force: true }),
          });
          if (!cleanupRes.ok) {
            console.warn(
              `[opencode-colony] Rollback workspace cleanup warning for @${cleanName}: ${cleanupRes.error ?? "cleanup failed"}`,
            );
          }
        }
        if (pendingProvisionId !== undefined) {
          try {
            db.deletePendingProvision(pendingProvisionId);
          } catch {
            // Journal row cleanup is best effort here; startup recovery is
            // the backstop if this fails.
          }
          pendingProvisionId = undefined;
        }
        throw err;
      } finally {
        spawningMembers.delete(spawnKey);
      }
    }

    const getBoardUrl = () => (boardServer && !boardServerClosed && boardServer.isAlive() ? boardServer.url : "");

    // Register RPC domain early so GUI clients connecting during startup can
    // talk to the plugin before async recovery, mirror rebuild, and board server launch.
    let rpcCleanup: (() => Promise<void> | void) | undefined;
    let rpcHandlersRef: Record<string, (args?: Record<string, unknown>) => Promise<unknown>> | undefined;
    try {
      const rpcHandlers = createRpcHandlers({
        ctx,
        db,
        isDbClosed: () => dbClosed,
        getBoardUrl,
        getBoardToken: () => boardServer?.token ?? "",
        canonicalWorkspaceRoot,
        dataDir,
        roleModels,
        persistRoleModels,
        getAutoSpawnVerifier: () => workspacePolicy.autoSpawnVerifier !== false,
        setAutoSpawnVerifier: (enabled) => {
          workspacePolicy.autoSpawnVerifier = enabled;
          persistWorkspacePolicy();
        },
        getAutoAllowShell: () => workspacePolicy.autoAllowShell,
        setAutoAllowShell,
        getAutoSpawnMonitor: () => workspacePolicy.autoSpawnMonitor,
        setAutoSpawnMonitor,
        emitColonyChanged,
        resolveWaiterAborted,
        cancelQuotaAutoResume,
        maybeWakeIdleCoordinator,
        waitForQuiesce,
        pendingKillCleanup,
        drainInflightPromptDispatches,
        withSessionLifecycleLock,
        reconcileSessionHostState: reconcileSessionHostStateTracked,
        hostCall,
        switchMemberModelInPlace,
        restoreCoordinatorSessionModel,
        markSessionColonyExited: (sid, swId) => {
          exitedSessionColony.set(sid, swId || "*");
        },
        isSessionColonyExited: (sid, swId) => {
          const v = exitedSessionColony.get(sid);
          return v === "*" || v === swId;
        },
        beforeUninstallRuntimeDataDelete: async () => {
          stopMonitor?.();
          eventStreamAbortController?.abort();
          pendingCalls.clear();
          for (const entry of pendingKillCleanup.values()) {
            if (entry.timer) clearTimeout(entry.timer);
          }
          pendingKillCleanup.clear();
          abortAllWaiters();
          wake.clearCoordinatorWakeSeq();
          if (!dbClosed) {
            for (const activeColony of db.getActiveColonies()) {
              for (const m of db.listMembers(activeColony.id, false)) {
                try {
                  await ctx.session.interrupt({ sessionID: m.session_id });
                } catch {
                  // Ignore
                }
              }
              db.releaseAllLocksForColony(activeColony.id);
            }
          }
          if (boardServer && !boardServerClosed) {
            boardServerClosed = true;
            await boardServer.close().catch(() => {});
          }
          if (!dbClosed) {
            dbClosed = true;
            try {
              db.close();
            } catch {
              // Ignore
            }
          }
        },
      });
      rpcHandlersRef = rpcHandlers;
      rpcReg = await (ctx as unknown as {
        rpc?: {
          register?: (
            def: unknown,
            handlers: Record<string, (args?: Record<string, unknown>) => Promise<unknown>>,
          ) => Promise<RpcReg | void>;
        };
      }).rpc?.register?.(COLONY_RPC_DEF, rpcHandlers) ?? undefined;
      if (rpcReg && typeof rpcReg === "object" && "dispose" in rpcReg && typeof rpcReg.dispose === "function") {
        rpcCleanup = () => rpcReg!.dispose!();
      }
    } catch (err) {
      console.warn("[opencode-colony] Failed to register RPC domain:", err);
    }

    if (reconciled.length > 0) {
      // SEC-H7: Clear/restore session permissions for the current session ONLY
      // if that session actually belonged to a reconciled colony (its latest
      // membership / active membership is one of the reconciled colonies). A
      // session that has already re-entered a successor colony B keeps B's
      // permissions intact. Routed through the fenced lifecycle machinery and
      // re-verified inside the lock.
      let startupSessionId: string | undefined;
      try {
        const anyCtx = ctx as unknown as { sessionID?: string };
        startupSessionId = anyCtx.sessionID;
        if (startupSessionId) {
          const reconciledIds = new Set(reconciled.map((c) => c.id));
          const sessionOwnsReconciledColony = (): boolean => {
            const active = db.getActiveMemberBySession(startupSessionId!);
            if (active) return reconciledIds.has(active.colony_id);
            const latest = db.getLatestMemberBySession(startupSessionId!);
            return !!latest && reconciledIds.has(latest.colony_id);
          };
          if (sessionOwnsReconciledColony()) {
            await withSessionLifecycleLock(startupSessionId, async (lifecycle) => {
              if (!sessionOwnsReconciledColony()) return;
              const desiredSet = lifecycle.setDesired({ colonyId: null, permissions: [], model: null });
              if (!desiredSet) {
                throw new SessionLifecycleSupersededError(startupSessionId!, "startup permission clearing");
              }
              await lifecycle.mutate("session.update", (signal) =>
                ctx.session.update({ sessionID: startupSessionId!, permissions: [] }, { signal }),
              );
              // Dirty is cleared ONLY after this verified host clear + full
              // reconcile pass under the same lease.
              if (db.getSessionLifecycleState(startupSessionId!)?.host_state_dirty) {
                await lifecycle.reconcile();
              }
            });
          }
        }
      } catch (err) {
        if (isSessionLifecycleSupersededError(err)) {
          // A replacement lifecycle operation owns this session; its state was
          // reconciled to the successor and must not be touched.
        } else {
          if (startupSessionId) {
            try {
              db.markSessionLifecycleDirtyOrRetry(startupSessionId);
            } catch {
              // Pending registry still fails closed.
            }
          }
          console.warn(
            "[opencode-colony] Startup permission clearing failed; readiness stays fail-closed:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    // Recover workspaces that were provisioned but never recorded as members
    // (crash between provisioning and insertMember). Runs after stale-colony
    // reconciliation so killed members are already marked. Never fatal.
    try {
      const { recovered, orphanSessions } = recoverPendingProvisions(db, dataDir, canonicalWorkspaceRoot);
      if (recovered > 0) {
        console.warn(`[opencode-colony] Recovered ${recovered} orphaned pending workspace provision(s) on startup.`);
      }
      // A crash after `session.create`/`fork` but before `insertMember` leaves a
      // live child session with no member row. Remove those best effort; a
      // failure here must never abort setup.
      const sessionApi = ctx.session as unknown as {
        remove?: (a: { sessionID: string }) => Promise<unknown>;
      };
      if (typeof sessionApi.remove === "function") {
        for (const sessionID of orphanSessions) {
          try {
            await sessionApi.remove({ sessionID });
          } catch (err) {
            console.warn(
              `[opencode-colony] Failed to remove orphaned child session ${sessionID} on startup:`,
              err,
            );
          }
        }
      }
    } catch (err) {
      console.warn("[opencode-colony] Pending workspace recovery failed; continuing:", err);
    }

    // Repair the human/tooling-facing JSON mirrors from authoritative SQLite rows.
    // A crash between a DB commit and the mirror write can leave members.json
    // truncated or board.jsonl missing its last line; this converges both back.
    // Cheap on an empty DB and never fatal.
    try {
      db.rebuildMirrors();
    } catch (err) {
      console.warn("[opencode-colony] Mirror rebuild failed; continuing:", err);
    }

    // Start Colony Board web server (if enabled)
    if (options.boardServer !== false) {
      try {
        boardServer = await startBoardServer(
          {
            db,
            getAvailableModels: () => listAvailableModels(ctx, { all: false }),
            switchMemberModel: (colonyId, memberName, model, variant) =>
              switchMemberModelInPlace(colonyId, memberName, model, variant, { interruptAndRerunIfWorking: true }),
            setRoleModelDefault: (role, spec) => {
              roleModels[role] = spec;
              persistRoleModels();
              emitColonyChanged({
                colonyId: db.getActiveColonies()[0]?.id ?? "",
                reason: "role_model_changed",
                handle: role,
                summary: spec,
              });
            },
            getRoleModelDefaults: () => ({ ...roleModels }),
            stallTimeoutMs,
            workspaceRoot: canonicalWorkspaceRoot,
          },
          options.boardPort ?? 0,
        );
        emitColonyChanged({ colonyId: "", reason: "board_ready" });
      } catch (err) {
        console.warn("[opencode-colony] Failed to start board server:", err);
      }
    }

    // What a member's own location must answer with: the colony tools and the hooks that police and annotate its
    // sessions. Each is registered here, and again on that location's context when it attaches (see `colonyOwners`).
    const surface: Array<(c: Context) => Promise<unknown>> = [];
    const serve = async (register: (c: Context) => Promise<unknown>) => {
      surface.push(register);
      await register(ctx);
    };

    // -----------------------------------------------------------------------
    // 1. Register 4 Antigravity Core Tools: colony, post_message, read_board, colony_wait
    // -----------------------------------------------------------------------
    await serve((c) => registerColonyTools(c, {
      db,
      options,
      canonicalWorkspaceRoot,
      dataDir,
      roleModels,
      waiters,
      pendingKillCleanup,
      drainInflightPromptDispatches,
      withSessionLifecycleLock,
      hostCall,
      getBoardUrl,
      emitColonyChanged,
      colonyAddLocks,
      ensureCoordinator,
      resolveActiveReadyMember,
      restoreCoordinatorSessionModel,
      spawnSingleMember,
      switchMemberModelInPlace,
      postToBoard,
      maybeWakeIdleCoordinator,
      recheckVerifierAfterSubscribe: wake.recheckVerifierAfterSubscribe,
      blockedNoticeForPosts: wake.blockedNoticeForPosts,
      cancelQuotaAutoResume,
      getLastWakeSeq: wake.getLastWakeSeq,
      recordWakeSeq: wake.recordWakeSeq,
      resolveWaiterAborted,
      waitForQuiesce,
    }));

    // -----------------------------------------------------------------------
    // 2. Register V2 Slash Commands: /colony, /colony-stop, and /colony-models
    // -----------------------------------------------------------------------
    await registerColonyCommands(ctx, {
      db,
      stallTimeoutMs,
      exitedSessionColony,
      getRpcHandlers: () => rpcHandlersRef,
      ensureCoordinator,
      dispatchColonyPrompt,
      withSessionLifecycleLock,
      hostCall,
      reconcileSessionHostState: reconcileSessionHostStateTracked,
      restoreCoordinatorSessionModel,
      getActiveToolCount,
      resolveWaiterAborted,
      cancelQuotaAutoResume,
      emitColonyChanged,
    });

    // -----------------------------------------------------------------------
    // 3-5. Tool Execute, Permission Evaluate, and Compaction Hooks
    // -----------------------------------------------------------------------
    await registerPolicyHooks(serve, {
      db,
      canonicalWorkspaceRoot,
      getEffectiveOptions,
      debugHooks,
      hookDebugLogPath,
      logDebug,
      pendingCalls,
      cachePendingCall,
      incrementActiveTool,
      isDbClosed: () => dbClosed,
    });

    // -----------------------------------------------------------------------
    // 6. Event Stream Consumer
    // -----------------------------------------------------------------------
    const { abortController } = startEventStreamConsumer(ctx, {
      db,
      debugEvents,
      eventDebugLogPath,
      logDebug,
      pendingCalls,
      decrementActiveTool,
      clearActiveTools,
      cancelQuotaAutoResume,
      scheduleQuotaAutoResume,
      isQuotaOrRateLimitError,
      emitColonyChanged,
      maybeWakePendingMember: wake.maybeWakePendingMember,
      maybeWakeIdleCoordinator,
      resolveWaiterAborted,
      isDbClosed: () => dbClosed,
      canonicalWorkspaceRoot,
      dataDir,
      pendingKillCleanup,
    });
    eventStreamAbortController = abortController;

    // -----------------------------------------------------------------------
    // 7. Stall Monitor
    // -----------------------------------------------------------------------
    stopMonitor = startStallMonitor(
      db,
      { stallTimeoutMs, monitorIntervalMs, maxWorkers },
      async (colonyId, authorName, channel, text) => {
        const post = await postToBoard(colonyId, authorName, channel, text);
        await maybeWakeIdleCoordinator(colonyId, post).catch((err) => {
          console.warn("[opencode-colony] coordinator wake failed after monitor post:", err);
        });
        return post;
      },
    );

    // A member location attaches by registering the owner's surface on its own context; detaching disposes those
    // registrations, and the owner detaches every member location before it closes the board they read.
    const ownerKey = realpathSync(dataDir);
    const attached = new Set<() => Promise<void>>();
    let cleanedUp = false;
    const attach = async (memberCtx: Context) => {
      if (cleanedUp || dbClosed) return async () => {};
      const registrations: unknown[] = [];
      const disposeRegistrations = async () => {
        for (const registration of registrations) {
          try {
            await (registration as { dispose?: () => Promise<void> } | undefined)?.dispose?.();
          } catch (err) {
            console.warn("[opencode-colony] disposing member location registration failed:", err);
          }
        }
      };
      try {
        for (const register of surface) {
          if (cleanedUp || dbClosed) {
            await disposeRegistrations();
            return async () => {};
          }
          registrations.push(await register(memberCtx));
        }
      } catch (err) {
        await disposeRegistrations();
        throw err;
      }
      if (cleanedUp || dbClosed) {
        await disposeRegistrations();
        return async () => {};
      }
      const detach = async () => {
        if (!attached.delete(detach)) return;
        await disposeRegistrations();
      };
      attached.add(detach);
      return detach;
    };

    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (activePluginInstances.get(instanceKey) === cleanup) {
        activePluginInstances.delete(instanceKey);
      }
      if (colonyOwners.get(ownerKey) === attach) {
        colonyOwners.delete(ownerKey);
      }
      for (const detach of Array.from(attached)) {
        try {
          await detach();
        } catch (err) {
          console.warn("[opencode-colony] detaching a member location failed during shutdown:", err);
        }
      }
      stopMonitor?.();
      eventStreamAbortController?.abort();
      pendingCalls.clear();
      abortAllWaiters();
      wake.clearState();
      spawningMembers.clear();
      activeToolCalls.clear();
      quiesceResolvers.clear();
      exitedSessionColony.clear();
      preColonySessionModels.clear();
      failedInitPreColonyModelColonies.clear();
      inFlightCoordinatorInits.clear();
      incompleteColonyInitializations.clear();
      for (const timer of quotaResumeTimers.values()) {
        clearTimeout(timer);
      }
      quotaResumeTimers.clear();
      quotaResumeAttempts.clear();
      // Deferred kill cleanups for sessions that never quiesced before shutdown:
      // release their locks while the DB is still open (a same-PID reload makes
      // startup reconciliation skip the colony), but never delete the workspace,
      // since an in-flight tool or shell may still be using it.
      for (const [memberId, entry] of Array.from(pendingKillCleanup)) {
        pendingKillCleanup.delete(memberId);
        if (entry.timer) clearTimeout(entry.timer);
        try {
          entry.releaseLocks();
        } catch (err) {
          console.warn("[opencode-colony] deferred kill lock release error during shutdown:", err);
        }
      }
      pendingKillCleanup.clear();
      // Drain background host-state reconciliations (plugin-scheduled and
      // coordinator late-settlement compensations) BEFORE closing the DB so
      // they never observe a closed database during shutdown/tests.
      while (backgroundHostReconciliations.size > 0) {
        await Promise.allSettled(Array.from(backgroundHostReconciliations));
      }
      await drainLifecycleBackgroundWork();
      if (rpcCleanup) {
        try {
          await rpcCleanup();
        } catch (err) {
          console.warn("[opencode-colony] rpcCleanup error during shutdown:", err);
        }
      }
      if (boardServer && !boardServerClosed) {
        boardServerClosed = true;
        try {
          await boardServer.close();
        } catch (err) {
          console.warn("[opencode-colony] boardServer.close error during shutdown:", err);
        }
      }
      if (!dbClosed) {
        dbClosed = true;
        try {
          db.close();
        } catch (err) {
          console.warn("[opencode-colony] db.close error during shutdown:", err);
        }
      }
    };
    activePluginInstances.set(instanceKey, cleanup);
    colonyOwners.set(ownerKey, attach);
    return cleanup;
  },
});

export default colonyRuntimePlugin;
