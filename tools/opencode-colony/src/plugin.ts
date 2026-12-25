import { Plugin } from "@opencode/plugin";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startBoardServer, type BoardServerHandle } from "./board-server.js";
import { COLONY_RPC_DEF, type ColonyChangedEvent, type UninstallSelection } from "./rpc.js";
import { openSqliteDatabase, ColonyBoardDB } from "./db.js";
import { formatModelSpec, listAvailableModels, parseModelSpec, resolveAndValidateModel } from "./models.js";
import { startStallMonitor } from "./monitor.js";
import {
  buildRolePermissions,
  evaluateActionForMember,
  evaluateActionForUnregisteredSession,
  looksLikeWriteTool,
  resolveEffectivePluginOptions,
  SHELL_TOOLS,
  WRITE_TOOLS,
} from "./policy.js";
import { buildMemberOpeningPrompt, COORDINATOR_PROTOCOL } from "./prompts.js";
import { createRpcHandlers } from "./rpc-handlers.js";
import { extractTargetPaths, normalizeHandle, tightenEffect, validateMemberName } from "./security.js";
import { registerColonyTools } from "./tools.js";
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
} from "./types.js";
import { createWakeController, type WaiterEntry } from "./wake.js";
import {
  cleanupMemberWorkspace,
  isMemberWorkspace,
  provisionedWorkspacePaths,
  provisionMemberWorkspace,
  recoverPendingProvisions,
} from "./workspace.js";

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

function cloneToolInput(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object") return undefined;
  try {
    return structuredClone(input) as Record<string, unknown>;
  } catch {
    try {
      return JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
    } catch {
      return { ...(input as Record<string, unknown>) };
    }
  }
}

const activePluginInstances = new Map<string, () => Promise<void>>();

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
        : 6;
    const debugEvents = options.debugEvents ?? false;
    const debugHooks = options.debugHooks ?? false;
    let autoSpawnVerifier = options.autoSpawnVerifier !== false;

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
      autoAllowShell: Boolean(options.overrideShellAllow === true && options.workerShellPolicy === "allow"),
      autoSpawnMonitor: options.autoSpawnMonitor === true,
    };
    try {
      if (existsSync(workspacePolicyPath)) {
        const parsed = JSON.parse(readFileSync(workspacePolicyPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec.autoAllowShell === "boolean") {
            workspacePolicy.autoAllowShell = rec.autoAllowShell;
          }
          if (typeof rec.autoSpawnMonitor === "boolean") {
            workspacePolicy.autoSpawnMonitor = rec.autoSpawnMonitor;
          }
        }
      }
    } catch {
      // Ignore missing or malformed workspace-policy.json
    }

    function persistWorkspacePolicy() {
      const tmpPath = `${workspacePolicyPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify(workspacePolicy, null, 2), "utf8");
        renameSync(tmpPath, workspacePolicyPath);
      } catch (err) {
        console.warn("[opencode-colony] Failed to persist workspace-policy.json:", err);
        try {
          writeFileSync(workspacePolicyPath, JSON.stringify(workspacePolicy, null, 2), "utf8");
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
    const activeToolCounts = new Map<string, number>();
    const quiesceResolvers = new Map<string, Array<() => void>>();
    const pendingKillCleanup = new Map<string, PendingKillCleanupEntry>();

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

    function incrementActiveTool(sessionId: string) {
      activeToolCounts.set(sessionId, (activeToolCounts.get(sessionId) ?? 0) + 1);
    }

    function decrementActiveTool(sessionId: string) {
      const cur = activeToolCounts.get(sessionId) ?? 0;
      if (cur <= 1) {
        activeToolCounts.delete(sessionId);
        notifySessionQuiesced(sessionId);
      } else {
        activeToolCounts.set(sessionId, cur - 1);
      }
    }

    function clearActiveTools(sessionId: string) {
      // A kill is waiting for this session's tools to finish. `execution.*`
      // events can arrive while tool parts are still running, so deleting the
      // counts here is fine but must NOT fake quiescence: only the real
      // `session.tool.success|failed` decrement may trigger deferred cleanup,
      // otherwise we could rmSync a worktree under a still-running tool.
      if (hasPendingKillForSession(sessionId)) {
        activeToolCounts.delete(sessionId);
        return;
      }
      if (activeToolCounts.has(sessionId) || quiesceResolvers.has(sessionId)) {
        activeToolCounts.delete(sessionId);
        notifySessionQuiesced(sessionId);
      }
    }

    function waitForQuiesce(sessionId: string, timeoutMs = 400): Promise<boolean> {
      if ((activeToolCounts.get(sessionId) ?? 0) === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolveWait) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolveWait((activeToolCounts.get(sessionId) ?? 0) === 0);
        }, timeoutMs);
        const list = quiesceResolvers.get(sessionId) ?? [];
        list.push(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveWait(true);
        });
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
        if (dbClosed || abortController.signal.aborted) return;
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
      const created = db.createColonyWithCoordinator({
        title,
        objective: (objective && objective.trim()) || title,
        coordinatorSessionId: sessionId,
        workspaceDir: canonicalWorkspaceRoot,
        model,
        ownerInstance: instanceId,
      });
      emitColonyChanged({ colonyId: created.colony.id, reason: "colony_created", summary: title });
      const changedModel =
        !!model &&
        !!sessionModel &&
        (sessionModel.providerID !== model.providerID ||
          sessionModel.id !== model.id ||
          (sessionModel.variant ?? undefined) !== (model.variant ?? undefined));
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
    }

    async function setAutoAllowShell(enabled: boolean): Promise<boolean> {
      workspacePolicy.autoAllowShell = enabled;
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
      getAutoSpawnVerifier: () => autoSpawnVerifier,
      waiters,
      promptSession: (args) => ctx.session.prompt(args),
      emitColonyChanged,
      spawnVerifier: (args) =>
        spawnSingleMember({
          ...args,
          role: "verifier",
          workspace: "inherit",
          channels: ["main"],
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
      const lockKey = `${colonyId}:${memberName}`;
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

          const shouldRerun = Boolean(opts?.interruptAndRerunIfWorking && (wasWorking || wasPausedQuota) && target.role !== "coordinator");
          if (shouldRerun) {
            const rerunPrompt = [
              `[COLONY MODEL SWITCHED for @${target.name} — Colony ${target.colony_id}]`,
              `Your model was changed to ${formatModelSpec(resolved)}.`,
              `Immediately rerun/resume your current assignment and report via \`post_message\`:`,
              ``,
              target.brief || "Continue your assigned colony task.",
            ].join("\n");
            db.setMemberState(target.id, "working");
            await ctx.session.prompt({
              sessionID: target.session_id,
              text: rerunPrompt,
              delivery: "queue",
            });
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
    }) {
      const cleanName = validateMemberName(args.name, args.role);
      const spawnKey = `${args.colonyId}:${cleanName}`;
      if (spawningMembers.has(spawnKey)) {
        throw new Error(`Member "@${cleanName}" is already being spawned in colony "${args.colonyId}".`);
      }
      spawningMembers.add(spawnKey);

      let provisioned: { mode: WorkspaceMode; dir: string; branch: string | null } | undefined;
      let insertedMember: MemberRow | undefined;
      let childSessionId: string | undefined;
      let pendingProvisionId: number | undefined;

      try {
        const existing = db.getMemberByName(args.colonyId, cleanName);
        if (existing) {
          throw new Error(
            `Member "@${cleanName}" already exists in colony "${args.colonyId}" (state: ${existing.state}). Killed names cannot be reused.`,
          );
        }

        const wsMode: WorkspaceMode = args.workspace ?? "inherit";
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
        if (!args.model && !args.variant && roleDefaultSpec && roleDefault?.providerID && roleDefault?.id) {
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
            repoRoot: canonicalWorkspaceRoot,
            dataDir,
            colonyId: args.colonyId,
            memberName: cleanName,
            ...(branchCopyLimits ? { copyLimits: branchCopyLimits } : {}),
          });
          const forked = await forkFn({ sessionID: forkTarget.session_id });
          childSessionId = forked.id;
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
            repoRoot: canonicalWorkspaceRoot,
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
        }

        // Journal the child session as soon as it exists so a crash before
        // `insertMember` lets startup recovery remove it. Best effort: the
        // journal row is deleted right after the member row is inserted.
        if (pendingProvisionId !== undefined && childSessionId) {
          try {
            db.setPendingProvisionSession(pendingProvisionId, childSessionId);
          } catch (err) {
            console.warn("[opencode-colony] Failed to record pending provision session id:", err);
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

        const primaryChannel = channels[0] ?? "main";
        const spawnPost = await postToBoard(
          args.colonyId,
          args.caller.name,
          primaryChannel,
          `@${cleanName} ${args.brief}`,
          new Set([insertedMember.id]),
        );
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
        });

        await ctx.session.prompt({
          sessionID: childSessionId,
          text: openingPrompt,
          delivery: "queue",
        });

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

        return insertedMember;
      } catch (err) {
        if (childSessionId) {
          await ctx.session.interrupt({ sessionID: childSessionId }).catch(() => {});
          const sessionApi = ctx.session as unknown as {
            remove?: (a: { sessionID: string }) => Promise<unknown>;
            delete?: (a: { sessionID: string }) => Promise<unknown>;
          };
          await (sessionApi.remove?.({ sessionID: childSessionId }) ?? sessionApi.delete?.({ sessionID: childSessionId }))?.catch?.(() => {});
        }
        if (insertedMember) {
          db.setMemberState(insertedMember.id, "killed");
          db.releaseLocksForMember(insertedMember.id);
        }
        if (provisioned) {
          cleanupMemberWorkspace({
            mode: provisioned.mode,
            dir: provisioned.dir,
            branch: provisioned.branch,
            repoRoot: canonicalWorkspaceRoot,
            deleteBranch: true,
          });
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

    // Start Colony Board web server (if enabled)
    let boardServer: BoardServerHandle | undefined;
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
            },
            getRoleModelDefaults: () => ({ ...roleModels }),
          },
          options.boardPort ?? 0,
        );
      } catch (err) {
        console.warn("[opencode-colony] Failed to start board server:", err);
      }
    }

    const getBoardUrl = () => (boardServer && !boardServerClosed && boardServer.isAlive() ? boardServer.url : "");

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
        roleModels,
        persistRoleModels,
        getAutoSpawnVerifier: () => autoSpawnVerifier,
        setAutoSpawnVerifier: (enabled) => {
          autoSpawnVerifier = enabled;
        },
        getAutoAllowShell: () => workspacePolicy.autoAllowShell,
        setAutoAllowShell,
        getAutoSpawnMonitor: () => workspacePolicy.autoSpawnMonitor,
        setAutoSpawnMonitor,
        emitColonyChanged,
        resolveWaiterAborted,
        waitForQuiesce,
        pendingKillCleanup,
        switchMemberModelInPlace,
        markSessionColonyExited: (sid, swId) => {
          exitedSessionColony.set(sid, swId || "*");
        },
        isSessionColonyExited: (sid, swId) => {
          const v = exitedSessionColony.get(sid);
          return v === "*" || v === swId;
        },
        beforeUninstallRuntimeDataDelete: async () => {
          stopMonitor();
          abortController.abort();
          pendingCalls.clear();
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
      roleModels,
      waiters,
      pendingKillCleanup,
      getBoardUrl,
      emitColonyChanged,
      ensureCoordinator,
      spawnSingleMember,
      switchMemberModelInPlace,
      postToBoard,
      maybeWakeIdleCoordinator,
      getLastWakeSeq: wake.getLastWakeSeq,
      recordWakeSeq: wake.recordWakeSeq,
      resolveWaiterAborted,
      waitForQuiesce,
    }));

    // -----------------------------------------------------------------------
    // 2. Register V2 Slash Commands: /colony and /colony-models
    // -----------------------------------------------------------------------
    // Identify an active colony that blocks this session from becoming a coordinator.
    // A colony blocks us unless its *live* coordinator is this very session. A running
    // colony with no live coordinator row is also blocking (it is a pure orphan).
    const findBlockingColony = (sessionID: string) => {
      for (const colony of db.getActiveColonies()) {
        const coordinator = db
          .listMembers(colony.id, false)
          .find((m) => m.role === "coordinator");
        if (!coordinator || coordinator.session_id !== sessionID) {
          return { colony, coordinator };
        }
      }
      return undefined;
    };

    const sendColonyStartFailure = async (
      sessionID: string,
      blocking: { colony: { id: string; title: string } } | undefined,
      reason: string,
    ) => {
      const lines = blocking
        ? [
            `[colony] Cannot start a new colony: this workspace already has active colony '${blocking.colony.id}' ("${blocking.colony.title}").`,
            `Reason: ${reason}.`,
            "",
            "Recovery:",
            `- From that colony's coordinator session (if it still exists), run colony{action:"complete"} to finish it, then run /colony again.`,
            `- Or let it go idle (no working members for ${Math.round(stallTimeoutMs / 1000)}s) so /colony can reclaim it automatically.`,
          ]
        : [
            `[colony] Cannot start a new colony: ${reason}.`,
            "Complete any active colony with colony{action:\"complete\"} and try /colony again.",
          ];
      const text = lines.join("\n");
      await ctx.session.synthetic({ sessionID, text });
    };

    // Try to reclaim an orphaned active colony (no live coordinator for this session, no
    // worker still running, idle past the stall threshold) so /colony can proceed. Never
    // deletes worktrees or branches: only mark state, release locks, and post a notice.
    const tryReclaimOrphanedColony = async (
      blocking: {
        colony: { id: string; title: string; updated_at: number };
        coordinator?: { session_id: string | null };
      },
    ): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const colonyId = blocking.colony.id;
      const liveMembers = db.listMembers(colonyId, false);
      // The coordinator's own `working` state is not a signal: nothing transitions it
      // when its session disappears, so stale rows would never be reclaimable. The
      // coordinator is instead protected by the idle threshold below.
      const workingMember = liveMembers.find((m) => m.role !== "coordinator" && m.state === "working");
      if (workingMember) {
        return { ok: false, reason: `a worker ('${workingMember.name}') is still working` };
      }
      const latestPost = db.getLatestPost(colonyId);
      const lastActivity = Math.max(
        blocking.colony.updated_at,
        latestPost?.created_at ?? 0,
        ...liveMembers.map((m) => m.last_active_at ?? 0),
      );
      const idleMs = Date.now() - lastActivity;
      if (idleMs < stallTimeoutMs) {
        return {
          ok: false,
          reason: `active only ${Math.round(idleMs / 1000)}s ago (needs ${Math.round(stallTimeoutMs / 1000)}s idle)`,
        };
      }

      for (const member of liveMembers) {
        if (member.role === "coordinator" || !member.session_id) continue;
        try {
          await ctx.session.interrupt({ sessionID: member.session_id });
        } catch {
          // Best effort: the session may already be gone.
        }
      }
      for (const member of liveMembers) {
        db.setMemberState(member.id, "killed");
      }
      db.releaseAllLocksForColony(colonyId);
      db.setColonyStatus(colonyId, "interrupted");
      const shortSession = blocking.coordinator?.session_id?.slice(0, 12) ?? "unknown";
      db.addPost({
        colonyId,
        authorName: "monitor",
        channel: "main",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: `Reclaimed as orphaned by a new /colony in session ${shortSession}; no working members and idle > ${Math.round(stallTimeoutMs / 1000)}s; worktrees left in place.`,
      });
      emitColonyChanged({ colonyId, reason: "colony_interrupted" });
      return { ok: true };
    };

    const exitSessionColony = async (sessionID: string) => {
      if (rpcHandlersRef?.completeColony) {
        const res = (await rpcHandlersRef.completeColony({
          colonyId: "",
          exitSession: true,
          callerSessionId: sessionID,
          sessionId: sessionID,
          summary: "Exited Colony mode",
        })) as { ok?: boolean; error?: string } | undefined;
        if (res?.ok === false) {
          await ctx.session.synthetic({
            sessionID,
            text: `[colony] Could not exit Colony mode: ${res.error ?? "unknown error"}`,
          });
          return;
        }
      } else {
        exitedSessionColony.set(sessionID, "*");
        try {
          await ctx.session.update({ sessionID, permissions: [] });
        } catch {
          // Ignore
        }
        emitColonyChanged({ colonyId: "", reason: "session_exited", handle: sessionID, summary: "Exited Colony mode" });
      }
      await ctx.session.synthetic({
        sessionID,
        text: "[colony] Exited Colony mode for this session. All Colony UI and coordinator restrictions have been removed — you are back to the original composer.",
      });
    };

    await ctx.command.transform((cmds) => {
      cmds.add({
        name: "colony",
        description: "Start a 1:1 Antigravity-style parallel colony with manual model/variant control.",
        async execute(invocation) {
          const rawPrompt = invocation.prompt as unknown;
          const text =
            typeof rawPrompt === "string"
              ? rawPrompt
              : rawPrompt && typeof rawPrompt === "object" && "text" in rawPrompt
                ? String((rawPrompt as { text?: unknown }).text ?? "")
                : JSON.stringify(rawPrompt ?? "");
          if (/^(stop|end|exit|off|leave)$/i.test(text.trim())) {
            await exitSessionColony(invocation.sessionID);
            return;
          }
          const cleanTitle = text.trim().split(/\r?\n/)[0]?.slice(0, 64) || "Colony";
          const cleanObjective = text.trim().replace(/\s+/g, " ").slice(0, 240) || cleanTitle;

          // Clear stale rows owned by dead processes before touching coordinator state.
          // Startup already reclaimed rows from a previous plugin instance; rows left
          // here are handled by the orphan-reclaim path below, which checks liveness.
          db.reconcileStaleColoniesOnStartup();

          try {
            await ensureCoordinator(invocation.sessionID, cleanTitle, cleanObjective);
          } catch (err) {
            const failure = err instanceof Error ? err.message : String(err);
            const blocking = findBlockingColony(invocation.sessionID);
            if (!blocking) {
              await sendColonyStartFailure(invocation.sessionID, undefined, failure);
              return;
            }
            const reclaimed = await tryReclaimOrphanedColony(blocking);
            if (!reclaimed.ok) {
              await sendColonyStartFailure(invocation.sessionID, blocking, reclaimed.reason);
              return;
            }
            try {
              await ensureCoordinator(invocation.sessionID, cleanTitle, cleanObjective);
            } catch (retryErr) {
              const retryFailure = retryErr instanceof Error ? retryErr.message : String(retryErr);
              await sendColonyStartFailure(
                invocation.sessionID,
                undefined,
                `reclaimed orphaned colony '${blocking.colony.id}' but creating a new colony still failed: ${retryFailure}`,
              );
              return;
            }
          }

          await ctx.session.prompt({
            sessionID: invocation.sessionID,
            text: `${COORDINATOR_PROTOCOL}\n\nUser request:\n${text}`,
            delivery: invocation.delivery,
          });
        },
      });

      cmds.add({
        name: "colony-stop",
        description: "Stop any active colony and exit Colony mode in the current session, restoring the original composer.",
        async execute(invocation) {
          await exitSessionColony(invocation.sessionID);
        },
      });

      cmds.add({
        name: "colony-models",
        description: "List available models & variants.",
        async execute(invocation) {
          const catalog = await listAvailableModels(ctx, { all: false });
          const lines = [
            `Available Models & Variants (manual pick):`,
            ...catalog.models.map(
              (m) => `- ${m.spec}${m.variants.length > 0 ? ` [variants: ${m.variants.join(", ")}]` : ""}`,
            ),
          ];
          await ctx.session.synthetic({
            sessionID: invocation.sessionID,
            text: lines.join("\n"),
          });
        },
      });
    });

    // -----------------------------------------------------------------------
    // 3. Tool Execute Hook (Call-ID Cache + Defense-in-Depth)
    // -----------------------------------------------------------------------
    await serve((c) => c.tool.hook("execute.before", async (event) => {
      const toolName = String(event.tool ?? "").toLowerCase();
      if (event.id) {
        cachePendingCall(event.id, {
          tool: toolName,
          input: cloneToolInput(event.input),
          sessionID: event.sessionID,
          ts: Date.now(),
        });
      }

      if (debugHooks) {
        logDebug(hookDebugLogPath, {
          hook: "tool.execute.before",
          id: event.id,
          tool: toolName,
          sessionID: event.sessionID,
        });
      }

      const activeColonies = db.getActiveColonies();
      if (activeColonies.length === 0) return;

      const effectiveOptions = getEffectiveOptions();

      // SEC-M4: Fail closed without sessionID when colonies are active
      if (!event.sessionID) {
        if (WRITE_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName)) {
          throw new Error(`[COLONY] Blocked '${toolName}': missing sessionID while active colony is running.`);
        }
        return;
      }

      const member = db.getMemberForActiveColonyPolicy(event.sessionID);
      if (!member) {
        if (
          WRITE_TOOLS.has(toolName) ||
          (effectiveOptions.lockUnregisteredSessions === true && SHELL_TOOLS.has(toolName))
        ) {
          const targets = extractTargetPaths(toolName, event.input);
          const verdict = evaluateActionForUnregisteredSession(
            db,
            canonicalWorkspaceRoot,
            activeColonies,
            toolName,
            targets,
            effectiveOptions,
          );
          if (verdict.decision === "deny") {
            throw new Error(
              verdict.reason ?? `[COLONY] Blocked '${toolName}' from unregistered session while an active colony is running.`,
            );
          }
        }
        return;
      }

      if (member.state === "killed") {
        throw new Error(`[COLONY] Blocked '${toolName}': @${member.name} has been killed.`);
      }

      // The active-tool counter is incremented only once every policy check
      // below has passed. Counting a rejected tool leaked a permanent increment
      // when the host does not emit session.tool.failed for hook denials, so
      // waitForQuiesce could never observe quiescence after a kill.

      // SEC-H3: For read-only roles, deny write and shell tools or any unapproved tool
      const isReadOnlyRole = member.role === "verifier" || member.role === "monitor" || member.role === "narrator";
      const isKnownWrite = WRITE_TOOLS.has(toolName);
      const isKnownShell = SHELL_TOOLS.has(toolName);
      const looksWrite = looksLikeWriteTool(toolName);

      // SEC: unrecognized write-capable tools (e.g. MCP/custom write tools) are
      // not in WRITE_TOOLS, so path/lock evaluation cannot reason about them.
      // Fail closed for every role except a coordinator explicitly allowed to edit.
      if (looksWrite && !isKnownWrite) {
        if (member.role === "coordinator" && effectiveOptions.allowCoordinatorEdits === true) {
          return;
        }
        throw new Error(
          `[COLONY] Blocked '${toolName}': write-capable tool is not listed in WRITE_TOOLS and @${member.name} (${member.role}) may not run it.`,
        );
      }

      if (isReadOnlyRole) {
        if (
          isKnownWrite ||
          isKnownShell ||
          looksWrite ||
          toolName.includes("write") ||
          toolName.includes("edit") ||
          toolName.includes("exec")
        ) {
          const colony = db.getColony(member.colony_id);
          if (colony) {
            const targets = extractTargetPaths(toolName, event.input);
            const verdict = evaluateActionForMember(
              db,
              canonicalWorkspaceRoot,
              member,
              colony,
              toolName,
              targets,
              effectiveOptions,
            );
            if (verdict.decision === "deny") {
              throw new Error(verdict.reason ?? `[COLONY] Blocked '${toolName}' for read-only @${member.name}.`);
            }
          }
        }
        if (isKnownWrite || isKnownShell) incrementActiveTool(event.sessionID);
        return;
      }

      if (!isKnownWrite && !isKnownShell && !looksWrite) return;

      const colony = db.getColony(member.colony_id);
      if (!colony) return;

      const targets = extractTargetPaths(toolName, event.input);
      const verdict = evaluateActionForMember(
        db,
        canonicalWorkspaceRoot,
        member,
        colony,
        toolName,
        targets,
        effectiveOptions,
      );
      if (verdict.decision === "deny") {
        throw new Error(verdict.reason ?? `[COLONY] Blocked '${toolName}' for @${member.name}.`);
      }
      if (isKnownWrite || isKnownShell) incrementActiveTool(event.sessionID);
    }));

    // -----------------------------------------------------------------------
    // 4. Permission Evaluate Hook (In-Place Mutation)
    // -----------------------------------------------------------------------
    await serve((c) => c.permission.hook("evaluate", async (event) => {
      const action = String(event.action ?? "").toLowerCase();
      if (action !== "edit" && action !== "shell" && action !== "external_directory") return;

      const effectBefore = event.effect;
      const activeColonies = db.getActiveColonies();
      if (activeColonies.length === 0) return;

      const effectiveOptions = getEffectiveOptions();

      const source = event.source as { id?: string } | undefined;
      const callId = typeof source?.id === "string" ? source.id : undefined;
      const cached = callId ? pendingCalls.get(callId) : undefined;
      const sessionId = event.sessionID || cached?.sessionID;

      let reason: string | undefined;
      if (!sessionId) {
        event.effect = tightenEffect(event.effect, "deny");
        reason = "[COLONY FAIL-CLOSED] permission.evaluate had no sessionID while a colony is active.";
      } else {
        const member = db.getMemberForActiveColonyPolicy(sessionId);
        if (!member) {
          const targetSet = new Set<string>([
            ...(event.resources ?? []),
            ...(cached ? extractTargetPaths(cached.tool, cached.input) : []),
          ]);
          const verdict = evaluateActionForUnregisteredSession(
            db,
            canonicalWorkspaceRoot,
            activeColonies,
            action,
            Array.from(targetSet),
            effectiveOptions,
          );
          if (verdict.decision === "deny") {
            event.effect = tightenEffect(event.effect, verdict.decision);
          }
          reason = verdict.reason;
        } else {
          const colony = db.getColony(member.colony_id);
          if (colony) {
            const targetSet = new Set<string>([
              ...(event.resources ?? []),
              ...(cached ? extractTargetPaths(cached.tool, cached.input) : []),
            ]);
            const verdict = evaluateActionForMember(
              db,
              canonicalWorkspaceRoot,
              member,
              colony,
              action,
              Array.from(targetSet),
              effectiveOptions,
            );

            // Shell override support:
            // when action === "shell" and the member's resolved shell policy is "allow"
            // AND overrideShellAllow === true (for live non-killed members), explicitly set event.effect = "allow",
            // while keeping edit and external_directory strictly fenced via tightenEffect.
            //
            // Off by default: the plugin must never widen the host's own shell
            // permission unless the user opts in.
            const overrideShell = effectiveOptions.overrideShellAllow ?? false;
            if (
              action === "shell" &&
              overrideShell &&
              event.effect !== "deny" &&
              verdict.decision === "allow" &&
              member.state !== "killed" &&
              member.state !== "stopped" &&
              member.paused_quota !== 1
            ) {
              event.effect = "allow";
            } else {
              event.effect = tightenEffect(event.effect, verdict.decision);
            }
            reason = verdict.reason;
          }
        }
      }

      if (reason && event.effect === "deny") {
        event.message = reason;
      }

      if (debugHooks) {
        logDebug(hookDebugLogPath, {
          hook: "permission.evaluate",
          action,
          callId: callId ?? null,
          hasCachedInput: Boolean(cached),
          sessionId: sessionId ?? null,
          resources: event.resources,
          effectBefore,
          effectAfter: event.effect,
          reason: reason ?? null,
        });
      }
    }));

    // -----------------------------------------------------------------------
    // 5. Compaction Hook
    // -----------------------------------------------------------------------
    await serve((c) => c.session.hook("compaction", async (event) => {
      const member = db.getActiveMemberBySession(event.sessionID);
      if (!member) return;
      const locks = db
        .listLocks(member.colony_id)
        .filter((l) => l.owner_member_id === member.id)
        .map((l) => l.glob_pattern);
      const modelSpec = formatModelSpec(
        member.model_provider && member.model_id
          ? { providerID: member.model_provider, id: member.model_id, variant: member.model_variant ?? undefined }
          : undefined,
      );
      event.system.push({
        type: "text",
        text: `Preserve in compaction summary: Colony=${member.colony_id}, Member=@${member.name}, Role=${member.role}, Model=${modelSpec}, Workspace=${member.workspace_mode}:${member.workspace_dir}, OwnedGlobs=[${locks.join(", ")}], LastReadSeq=${member.last_read_seq}.`,
      });
    }));

    // -----------------------------------------------------------------------
    // 6. Event Stream Consumer
    // -----------------------------------------------------------------------
    const abortController = new AbortController();
    void (async () => {
      let backoffMs = 250;
      const sleepAbortable = (ms: number) =>
        new Promise<void>((resolveDelay) => {
          if (abortController.signal.aborted) {
            resolveDelay();
            return;
          }
          let timer: ReturnType<typeof setTimeout>;
          const onAbort = () => {
            clearTimeout(timer);
            resolveDelay();
          };
          timer = setTimeout(() => {
            abortController.signal.removeEventListener("abort", onAbort);
            resolveDelay();
          }, ms);
          abortController.signal.addEventListener("abort", onAbort, { once: true });
        });
      while (!abortController.signal.aborted) {
        let receivedEvent = false;
        try {
          const stream = ctx.event.subscribe({ signal: abortController.signal });
          for await (const rawEvent of stream) {
            if (abortController.signal.aborted) break;
            if (!receivedEvent) {
              receivedEvent = true;
              // Reset only once the subscription proves healthy; a host that
              // returns an empty iterator must still grow the backoff.
              backoffMs = 250;
            }
            try {
              if (debugEvents) logDebug(eventDebugLogPath, { event: rawEvent });

              const ev = rawEvent as unknown as { type?: string; data?: Record<string, unknown> };
              const eventType = String(ev.type ?? "");
              const data = ev.data ?? {};
              const sessionId = typeof data.sessionID === "string" ? data.sessionID : undefined;
              if (!sessionId) continue;

              if (eventType === "session.tool.success" || eventType === "session.tool.failed") {
                decrementActiveTool(sessionId);
              } else if (
                eventType === "session.idle" ||
                eventType === "session.execution.succeeded" ||
                eventType === "session.execution.interrupted" ||
                eventType === "session.execution.failed" ||
                eventType === "session.deleted" ||
                (eventType === "session.status" &&
                  (data.status as { type?: string } | undefined)?.type === "idle")
              ) {
                clearActiveTools(sessionId);
              }

              const member = db.getActiveMemberBySession(sessionId);
              if (!member) continue;

              if (eventType === "session.status") {
                const statusObj = data.status as { type?: string; message?: string } | undefined;
                if (statusObj?.type === "idle") {
                  cancelQuotaAutoResume(member.id, true);
                  db.setMemberState(member.id, "waiting", { activity: null, pausedQuota: false });
                  emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                  const rewoke = await wake.maybeWakePendingMember(member.id);
                  if (!rewoke) {
                    await maybeWakeIdleCoordinator(member.colony_id);
                  }
                } else if (statusObj?.type === "busy") {
                  cancelQuotaAutoResume(member.id, false);
                  db.setMemberState(member.id, "working", { pausedQuota: false });
                  emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                } else if (statusObj?.type === "retry") {
                  if (isQuotaOrRateLimitError(statusObj.message ?? data)) {
                    db.setMemberState(member.id, "waiting", {
                      activity: null,
                      error: "Quota/rate limit reached",
                      pausedQuota: true,
                    });
                    emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                    scheduleQuotaAutoResume(member, statusObj.message ?? data);
                  }
                }
              } else if (eventType === "session.execution.started") {
                cancelQuotaAutoResume(member.id, false);
                db.setMemberState(member.id, "working", { pausedQuota: false });
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              } else if (eventType === "session.idle" || eventType === "session.execution.succeeded") {
                cancelQuotaAutoResume(member.id, true);
                db.setMemberState(member.id, "waiting", { activity: null, pausedQuota: false });
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                const rewoke = await wake.maybeWakePendingMember(member.id);
                if (!rewoke) {
                  await maybeWakeIdleCoordinator(member.colony_id);
                }
              } else if (eventType === "session.execution.interrupted") {
                cancelQuotaAutoResume(member.id, true);
                db.setMemberState(member.id, "stopped", { activity: null });
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              } else if (eventType === "session.execution.failed") {
                const isQuota = isQuotaOrRateLimitError(data.error ?? data);
                db.setMemberState(member.id, "waiting", {
                  activity: null,
                  error: isQuota ? "Quota/rate limit reached" : String(data.error ?? "Execution failed"),
                  pausedQuota: isQuota,
                });
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                if (isQuota) {
                  scheduleQuotaAutoResume(member, data.error ?? data);
                }
              } else if (eventType === "session.step.started") {
                db.incrementMemberSteps(member.id, "Thinking...");
              } else if (eventType === "session.tool.called") {
                const toolLabel = pendingCalls.get(String(data.id))?.tool ?? String(data.tool ?? "tool");
                db.incrementMemberSteps(member.id, `Running ${toolLabel}`, "tool");
              } else if (eventType === "session.deleted") {
                cancelQuotaAutoResume(member.id, true);
                db.setMemberState(member.id, "killed");
                resolveWaiterAborted(member.id);
                db.releaseLocksForMember(member.id);
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
            } catch (evErr) {
              console.warn("[opencode-colony] Event handler error:", evErr);
            }
          }
          if (abortController.signal.aborted) break;
          // The host ends the iterator cleanly when the transport closes and does
          // not reconnect on its own, so a clean EOF must resubscribe just like a
          // thrown stream error instead of stopping the consumer permanently.
          await sleepAbortable(backoffMs);
          if (!receivedEvent) backoffMs = Math.min(backoffMs * 2, 5000);
        } catch (err) {
          if (abortController.signal.aborted) break;
          console.warn("[opencode-colony] Event stream error, resubscribing:", err);
          await sleepAbortable(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 5000);
        }
      }
    })();

    // -----------------------------------------------------------------------
    // 7. Stall Monitor
    // -----------------------------------------------------------------------
    const stopMonitor = startStallMonitor(
      db,
      { stallTimeoutMs, monitorIntervalMs, maxWorkers },
      (colonyId, authorName, channel, text) => postToBoard(colonyId, authorName, channel, text),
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
      stopMonitor();
      abortController.abort();
      pendingCalls.clear();
      abortAllWaiters();
      wake.clearState();
      spawningMembers.clear();
      activeToolCounts.clear();
      quiesceResolvers.clear();
      exitedSessionColony.clear();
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
