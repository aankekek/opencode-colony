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
import { openSqliteDatabase, ColonyBoardDB } from "../storage/db.js";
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
import { AUTO_VERIFIER_CHANNELS, createWakeController, type WaiterEntry } from "./wake.js";

const IS_WINDOWS = process.platform === "win32";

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
    const instanceKey = IS_WINDOWS ? dbPath.toLowerCase() : dbPath;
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
    // Opening-prompt dispatches still in flight, per colony. Completion
    // drains these (bounded) after marking the colony `completing` and
    // before snapshotting members, so a dispatch accepted by the host is
    // covered by teardown interrupts instead of landing afterwards.
    const inflightPromptDispatches = new Map<string, Set<Promise<unknown>>>();
    const drainInflightPromptDispatches = async (colonyId: string) => {
      const inflight = inflightPromptDispatches.get(colonyId);
      if (!inflight || inflight.size === 0) return;
      await Promise.race([
        Promise.allSettled([...inflight]),
        // A queue call should settle promptly; bound the wait so a gated
        // or wedged host dispatch cannot hang completion indefinitely.
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    };
    const inFlightCoordinatorInits = new Map<string, Promise<{ colonyId: string; coordinator: MemberRow }>>();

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
        const info = await ctx.session.get({ sessionID: sessionId });
        if (info?.model?.providerID && info?.model?.id) {
          return {
            providerID: info.model.providerID,
            id: info.model.id,
            ...(info.model.variant ? { variant: info.model.variant } : {}),
          };
        }
      } catch {
        // Ignore
      }
      return undefined;
    }

    const exitedSessionColony = new Map<string, string>();
    const preColonySessionModels = new Map<string, { previous: ModelSelection; applied: ModelSelection }>();

    function sameModelSelection(a: ModelSelection, b: ModelSelection): boolean {
      return (
        a.providerID === b.providerID &&
        a.id === b.id &&
        (a.variant ?? undefined) === (b.variant ?? undefined)
      );
    }

    async function restoreCoordinatorSessionModel(sessionId: string): Promise<void> {
      const saved = preColonySessionModels.get(sessionId);
      if (!saved) return;
      preColonySessionModels.delete(sessionId);
      const current = await getSessionModel(sessionId);
      // Do not clobber the session model if the user manually switched to a third model mid-colony.
      if (current && !sameModelSelection(current, saved.applied)) {
        return;
      }
      try {
        await ctx.session.switchModel({
          sessionID: sessionId,
          model: {
            providerID: saved.previous.providerID,
            id: saved.previous.id,
            ...(saved.previous.variant ? { variant: saved.previous.variant } : {}),
          },
        });
      } catch (err) {
        console.warn(
          `[opencode-colony] Could not restore coordinator model to ${saved.previous.providerID}/${saved.previous.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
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
      if (member.role === "coordinator") return;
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
        if (dbClosed || eventStreamAbortController?.signal.aborted) return;
        const fresh = db.getMemberById(member.id);
        if (!fresh || fresh.state === "killed" || fresh.state === "stopped" || fresh.paused_quota !== 1) return;
        const colony = db.getColony(fresh.colony_id);
        if (!colony || colony.status !== "running") return;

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
          await ctx.session.prompt({
            sessionID: fresh.session_id,
            text: [
              `[COLONY QUOTA RESUME for @${fresh.name} — Colony ${colony.id}]`,
              `Your quota/rate-limit pause has cleared (board head #${latestSeq}).`,
              `Call read_board(since: ${fresh.last_read_seq}) to catch up on any missed posts, then continue your assigned work and report via post_message.`,
            ].join("\n"),
            delivery: "queue",
          });
        } catch (err) {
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

    async function ensureCoordinator(
      sessionId: string,
      title = "Colony",
      objective?: string,
    ): Promise<{ colonyId: string; coordinator: MemberRow }> {
      exitedSessionColony.delete(sessionId);
      const existing = db.getActiveMemberBySession(sessionId);
      if (existing) {
        return { colonyId: existing.colony_id, coordinator: existing };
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
      const inFlight = inFlightCoordinatorInits.get(sessionId);
      if (inFlight) return inFlight;
      const pending = (async () => {
        const sessionModel = await getSessionModel(sessionId);
        // Manual coordinator default (e.g. a durable $60+ tier). The coordinator is the
        // caller's own session, so apply the pick by switching that session's model.
        let model = sessionModel;
        const coordinatorSpec = roleModels.coordinator;
        if (coordinatorSpec) {
          try {
            model = await resolveAndValidateModel(ctx, coordinatorSpec, undefined, sessionModel);
          } catch (err) {
            console.warn(
              `[opencode-colony] Ignoring invalid roleModels.coordinator "${coordinatorSpec}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        let resolvedTitle = (title ?? "").trim();
        if (!resolvedTitle || resolvedTitle === "Colony") {
          resolvedTitle = "Colony";
          try {
            const info = (await ctx.session.get?.({ sessionID: sessionId })) as
              | { title?: unknown; data?: { title?: unknown } }
              | undefined;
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
          } catch {
            // Ignore if session title cannot be fetched
          }
        }
        // Defensive re-check: another path may have created the colony while
        // the awaits above were in flight.
        const raced = db.getActiveMemberBySession(sessionId);
        if (raced) {
          return { colonyId: raced.colony_id, coordinator: raced };
        }
        const created = db.createColonyWithCoordinator({
          title: resolvedTitle,
          objective: (objective && objective.trim()) || resolvedTitle,
          coordinatorSessionId: sessionId,
          workspaceDir: canonicalWorkspaceRoot,
          model,
          ownerInstance: instanceId,
        });
        emitColonyChanged({ colonyId: created.colony.id, reason: "colony_created", summary: resolvedTitle });
        const changedModel =
          !!model &&
          !!sessionModel &&
          !sameModelSelection(sessionModel, model);
        if (model && (changedModel || !sessionModel)) {
          try {
            await ctx.session.switchModel({
              sessionID: sessionId,
              model: {
                providerID: model.providerID,
                id: model.id,
                ...(model.variant ? { variant: model.variant } : {}),
              },
            });
            if (changedModel && sessionModel && !preColonySessionModels.has(sessionId)) {
              preColonySessionModels.set(sessionId, {
                previous: sessionModel,
                applied: model,
              });
            }
          } catch (err) {
            console.warn(
              `[opencode-colony] Could not switch coordinator model to ${model.providerID}/${model.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        // Apply coordinator permissions to current session
        try {
          await ctx.session.update({
            sessionID: sessionId,
            permissions: buildRolePermissions("coordinator", getEffectiveOptions()),
          });
        } catch {
          // Ignore if session update unsupported
        }
        return { colonyId: created.colony.id, coordinator: created.coordinator };
      })().finally(() => {
        if (inFlightCoordinatorInits.get(sessionId) === pending) {
          inFlightCoordinatorInits.delete(sessionId);
        }
      });
      inFlightCoordinatorInits.set(sessionId, pending);
      return pending;
    }

    async function setAutoAllowShell(enabled: boolean): Promise<boolean> {
      workspacePolicy.autoAllowShell = enabled;
      workspacePolicy.autoAllowShellOverride = true;
      persistWorkspacePolicy();
      const effective = getEffectiveOptions();
      const activeColonies = dbClosed ? [] : db.getActiveColonies();
      for (const colony of activeColonies) {
        for (const m of db.listMembers(colony.id, false)) {
          if (m.state === "killed") continue;
          try {
            await ctx.session.update({
              sessionID: m.session_id,
              permissions: buildRolePermissions(m.role, effective),
            });
          } catch {
            // Best-effort live permission update
          }
        }
      }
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
      promptSession: (args) => ctx.session.prompt(args),
      emitColonyChanged,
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

          if (wasWorking && opts?.interruptAndRerunIfWorking) {
            await ctx.session.interrupt({ sessionID: target.session_id }).catch(() => {});
          }

          await ctx.session.switchModel({
            sessionID: target.session_id,
            model: {
              providerID: resolved.providerID,
              id: resolved.id,
              ...(resolved.variant ? { variant: resolved.variant } : {}),
            },
          });
          cancelQuotaAutoResume(target.id, true);
          db.setMemberModel(target.id, resolved);

          const latest = db.getMemberById(target.id);
          const shouldRerun = Boolean(
            opts?.interruptAndRerunIfWorking &&
              (wasWorking || wasPausedQuota) &&
              target.role !== "coordinator" &&
              latest &&
              latest.state !== "killed",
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
              await ctx.session.prompt({
                sessionID: target.session_id,
                text: rerunPrompt,
                delivery: "queue",
              });
            } catch (err) {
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
              throw err;
            }
          }

          emitColonyChanged({
            colonyId: target.colony_id,
            reason: "member_model_changed",
            handle: target.name,
          });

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
        const colony = db.getColony(args.colonyId);
        if (!colony || colony.status !== "running") {
          throw new Error(
            `Colony "${args.colonyId}" is no longer running (status: ${colony?.status ?? "missing"}); aborting spawn of "@${cleanName}".`,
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
        let dispatchSet = inflightPromptDispatches.get(args.colonyId);
        if (!dispatchSet) {
          dispatchSet = new Set();
          inflightPromptDispatches.set(args.colonyId, dispatchSet);
        }
        const dispatchPromise = ctx.session.prompt({
          sessionID: childSessionId,
          text: openingPrompt,
          delivery: "queue",
        });
        dispatchSet.add(dispatchPromise);
        try {
          await dispatchPromise;
        } finally {
          dispatchSet.delete(dispatchPromise);
          if (dispatchSet.size === 0) inflightPromptDispatches.delete(args.colonyId);
        }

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
      // SEC-H7: Clear/restore session permissions for the current session if it was part of reconciled colonies
      try {
        const anyCtx = ctx as unknown as { sessionID?: string };
        if (anyCtx.sessionID) {
          await ctx.session.update({
            sessionID: anyCtx.sessionID,
            permissions: [],
          });
        }
      } catch {
        // Ignore if unsupported or sessionID not present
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
      getBoardUrl,
      emitColonyChanged,
      colonyAddLocks,
      ensureCoordinator,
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
      inFlightCoordinatorInits.clear();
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
