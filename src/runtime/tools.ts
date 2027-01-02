import type { Plugin } from "@opencode/plugin";
import { KILL_LOCK_GRACE_MS, type ColonyBoardDB } from "../storage/db.js";
import { checkPendingWakePosts, parseMentionsFromText, stripFencedCodeBlocks } from "../core/mentions.js";
import { formatModelSpec, isModelSpecInCatalog, listAvailableModels } from "../core/models.js";
import { hasFreshVerifierPass } from "./monitor.js";
import { isDoneHandoffText, parseVerifierVerdict } from "../core/verdict.js";
import { isVerificationTask } from "../core/verification-tasks.js";
import type { ColonyChangedEvent } from "../bridge/rpc.js";
import { normalizeChannelName, normalizeHandle, validateMemberName } from "../core/security.js";
import type {
  BoardPostRow,
  MemberRole,
  MemberRow,
  PendingKillCleanupEntry,
  PluginOptions,
  ColonyTaskRow,
  WorkspaceMode,
} from "../types.js";
import type { WaiterEntry } from "./wake.js";
import { cleanupMemberWorkspace } from "../workspace/workspace.js";
import {
  createStandaloneSessionLifecycleContext,
  isSessionLifecycleSupersededError,
  isSessionLifecycleTimeoutError,
  SessionLifecycleSupersededError,
  type SessionHostCall,
  type SessionLifecycleContext,
} from "./session-lifecycle.js";

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

export const MAX_POST_MESSAGE_BYTES = 65_536;
export const MAX_BRIEF_BYTES = 262_144;
export const MAX_CHANNEL_TOPIC_BYTES = 1_024;
export const MAX_READ_BOARD_BYTES = 48 * 1024;
export const POST_RATE_LIMIT_PER_MINUTE = 60;
const POST_RATE_WINDOW_MS = 60_000;

function toolJson(payload: unknown): { content: string } {
  return { content: JSON.stringify(payload, null, 2) };
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

export interface ColonyToolsDeps {
  db: ColonyBoardDB;
  options: PluginOptions;
  canonicalWorkspaceRoot: string;
  dataDir?: string;
  roleModels: Partial<Record<MemberRole, string>>;
  waiters: Map<string, WaiterEntry>;
  pendingKillCleanup: Map<string, PendingKillCleanupEntry>;
  drainInflightPromptDispatches?: (colonyId: string) => Promise<void>;
  withSessionLifecycleLock?: <T>(
    sessionId: string,
    fn: (lifecycle: SessionLifecycleContext) => Promise<T>,
    opts?: { allowLiveTakeover?: boolean },
  ) => Promise<T>;
  hostCall?: SessionHostCall;
  getBoardUrl: () => string;
  emitColonyChanged: (event: ColonyChangedEvent) => void;
  colonyAddLocks: Map<string, Promise<unknown>>;
  ensureCoordinator: (sessionId: string, title?: string) => Promise<{ colonyId: string; coordinator: MemberRow }>;
  resolveActiveReadyMember?: (
    sessionId: string,
    opts?: { allowHistorical?: boolean },
  ) => Promise<MemberRow | undefined>;
  restoreCoordinatorSessionModel?: (
    sessionId: string,
    colonyId?: string,
    lifecycle?: SessionLifecycleContext,
  ) => Promise<void>;
  spawnSingleMember: (args: {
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
    groupPrefix?: string;
    taskIds?: number[];
    shard?: { index: number; total: number; groupPrefix: string };
  }) => Promise<MemberRow>;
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
  postToBoard: (
    colonyId: string,
    authorName: string,
    channel: string,
    text: string,
    excludeMemberIds?: Set<string>,
    opts?: { isDoneHandoff?: boolean },
  ) => Promise<BoardPostRow>;
  maybeWakeIdleCoordinator: (colonyId: string, triggerPost?: BoardPostRow) => Promise<void>;
  recheckVerifierAfterSubscribe?: (colonyId: string) => Promise<void>;
  blockedNoticeForPosts?: (colonyId: string, posts: BoardPostRow[]) => string | undefined;
  cancelQuotaAutoResume?: (memberId: string, resetAttempts?: boolean) => void;
  getLastWakeSeq: (memberId: string) => number;
  recordWakeSeq: (memberId: string, seq: number) => void;
  resolveWaiterAborted: (memberId: string) => void;
  waitForQuiesce: (sessionId: string, timeoutMs?: number) => Promise<boolean>;
}

export async function registerColonyTools(
  ctx: PluginContext,
  deps: ColonyToolsDeps,
): ReturnType<PluginContext["tool"]["transform"]> {
  const { db, waiters, emitColonyChanged } = deps;
  const memberPostTimestamps = new Map<string, number[]>();
  const hostCall: SessionHostCall =
    deps.hostCall ?? ((_operation, call) => call(new AbortController().signal));
  const withSessionLock = <T>(
    sessionId: string,
    fn: (lifecycle: SessionLifecycleContext) => Promise<T>,
  ): Promise<T> =>
    deps.withSessionLifecycleLock
      ? deps.withSessionLifecycleLock(sessionId, fn)
      : fn(createStandaloneSessionLifecycleContext(sessionId, hostCall));
  // One authoritative readiness resolution per tool entry: durable init state +
  // active membership, with DB errors propagating (fail closed). Never swallowed.
  const resolveReadyMember = (
    sessionId: string,
    opts?: { allowHistorical?: boolean },
  ): Promise<MemberRow | undefined> =>
    deps.resolveActiveReadyMember
      ? deps.resolveActiveReadyMember(sessionId, opts)
      : Promise.resolve(opts?.allowHistorical ? db.getLatestMemberBySession(sessionId) : db.getActiveMemberBySession(sessionId));

  return ctx.tool.transform((tools) => {
    tools.add({
      name: "colony",
      description:
        "Manage the colony: status, models (list models + variants), plan (record the unit list), add (spawn worker/group), model (live in-place model/variant switch), kill, title, channel, claim, complete.",
      input: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["status", "models", "plan", "add", "model", "kill", "title", "channel", "claim", "complete"],
          },
          all: { type: "boolean", description: "For models: include disabled/deprecated models." },
          name: { type: "string", description: "Worker name for add, model, or kill." },
          role: { type: "string", enum: ["worker", "verifier", "monitor", "narrator"] },
          brief: { type: "string", description: "Assignment brief for add." },
          model: { type: "string", description: "Manual 'providerID/modelID' or 'providerID/modelID#variant'." },
          variant: { type: "string", description: "Optional reasoning/effort variant ID." },
          workspace: { type: "string", enum: ["inherit", "share", "branch"] },
          fork: { type: "string", description: "Fork conversation history from member name or 'coordinator'." },
          n: { type: "number", description: "Spawn N homogeneous copies (<name>-1..<name>-N)." },
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "Per-worker slice targets, or the unit labels for action:'plan'.",
          },
          task_ids: {
            type: "array",
            items: { type: "number" },
            description: "Unit ids from colony{action:\"plan\"} to assign to this add.",
          },
          channels: { type: "array", items: { type: "string" } },
          owned_globs: { type: "array", items: { type: "string" } },
          title: { type: "string", description: "Colony title for action:'title'." },
          op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"] },
          channel: { type: "string" },
          topic: { type: "string" },
          globs: { type: "array", items: { type: "string" } },
          summary: { type: "string" },
        },
      },
      options: { codemode: false },
      async execute(rawInput, toolCtx) {
        const input = rawInput as Record<string, unknown>;
        const action = String(input.action ?? "");

        if (action === "models") {
          const catalog = await listAvailableModels(ctx, { all: Boolean(input.all) });
          const filteredRoleDefaults: Partial<Record<MemberRole, string>> = {};
          for (const [role, spec] of Object.entries(deps.roleModels)) {
            if (spec && (catalog.models.length === 0 || isModelSpecInCatalog(spec, catalog.models))) {
              filteredRoleDefaults[role as MemberRole] = spec;
            }
          }
          return toolJson({
            ok: true,
            default_model: catalog.defaultModel,
            role_defaults: filteredRoleDefaults,
            models: catalog.models,
          });
        }

        if (action === "title") {
          const title = String(input.title ?? "").trim();
          if (!title) return toolJson({ ok: false, error: "title is required." });
          let ensured: { colonyId: string; coordinator: MemberRow };
          try {
            ensured = await deps.ensureCoordinator(toolCtx.sessionID, title);
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          const { colonyId, coordinator } = ensured;
          // ensureCoordinator resolved readiness; re-verify the colony-level
          // dispatch readiness immediately before mutating (zero mutations when
          // dirty/unreconciled).
          const titleReadiness = db.getColonyDispatchReadiness(colonyId);
          if (!titleReadiness.ready) {
            return toolJson({
              ok: false,
              error:
                `[COLONY] Colony '${colonyId}' is not ready (${titleReadiness.reason}); ` +
                "refusing to change the title until host state is reconciled.",
            });
          }
          const caller = coordinator;
          if (caller.role !== "coordinator") {
            return toolJson({ ok: false, error: "Only @coordinator may change the colony title." });
          }
          db.setColonyTitle(colonyId, title);
          emitColonyChanged({ colonyId, reason: "colony_updated", summary: title });
          const colony = db.getColony(colonyId);
          return toolJson({
            ok: true,
            colony_id: colonyId,
            title,
            open_board: deps.getBoardUrl(),
            board_link: `colony://board/${colonyId}`,
            elapsed_ms: colony ? Math.max(0, Date.now() - colony.created_at) : 0,
          });
        }

        if (action === "plan") {
          const rawTasks = Array.isArray(input.tasks) ? input.tasks : [];
          const units = (rawTasks as unknown[])
            .map((t) => String(t).trim())
            .filter((t) => t.length > 0);
          if (units.length === 0) {
            return toolJson({ ok: false, error: "tasks must be a non-empty array of unit labels for action:'plan'." });
          }
          let ensured: { colonyId: string; coordinator: MemberRow };
          try {
            ensured = await deps.ensureCoordinator(toolCtx.sessionID);
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          const { colonyId, coordinator } = ensured;
          // ensureCoordinator resolved readiness; re-verify colony-level
          // dispatch readiness before recording/posting the plan (zero
          // mutations/posts when dirty/unreconciled).
          const planReadiness = db.getColonyDispatchReadiness(colonyId);
          if (!planReadiness.ready) {
            return toolJson({
              ok: false,
              error:
                `[COLONY] Colony '${colonyId}' is not ready (${planReadiness.reason}); ` +
                "refusing to record the plan until host state is reconciled.",
            });
          }
          const caller = coordinator;
          if (caller.role !== "coordinator") {
            return toolJson({ ok: false, error: "Only @coordinator may record the colony plan." });
          }
          try {
            const tasks = db.createPlan(colonyId, units);
            const colony = db.getColony(colonyId);
            const title = colony?.title || colonyId;
            const header = `#plan ${title}`;
            let body = header;
            for (const task of tasks) {
              const label = task.label.length > 200 ? `${task.label.slice(0, 197)}...` : task.label;
              const line = `\n${task.seq}. ${label}`;
              if (body.length + line.length > 4000) break;
              body += line;
            }
            db.addPost({
              colonyId,
              authorName: caller.name,
              channel: "main",
              mentions: [],
              channelMentions: [],
              isAll: false,
              body,
            });
            emitColonyChanged({ colonyId, reason: "board_post", summary: body });
            return toolJson({
              ok: true,
              units: tasks.length,
              task_ids: tasks.map((t) => t.id),
              open_board: deps.getBoardUrl(),
              board_link: `colony://board/${colonyId}`,
              elapsed_ms: colony ? Math.max(0, Date.now() - colony.created_at) : 0,
            });
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (action === "status") {
          let caller: MemberRow | undefined;
          try {
            caller = await resolveReadyMember(toolCtx.sessionID, { allowHistorical: true });
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          if (!caller) {
            return toolJson({
              ok: true,
              colony: null,
              open_board: "",
              board_link: "",
              elapsed_ms: 0,
              total_units: 0,
              open_units: 0,
              assigned_units: 0,
              done_units: 0,
              unassigned_units: 0,
              tasks: [],
              tasks_truncated: false,
            });
          }
          const colony = db.getColony(caller.colony_id);
          const members = db.listMembers(caller.colony_id, true);
          const locks = db.listLocks(caller.colony_id);
          const planTasks = db.listTasks(caller.colony_id);
          const counts = db.getTaskCounts(caller.colony_id);
          const visibleTasks = planTasks.slice(0, 100).map((t) => ({
            id: t.id,
            seq: t.seq,
            label: t.label,
            status: t.status,
            assignee: t.assignee_name,
          }));
          return toolJson({
            ok: true,
            colony,
            open_board: caller.role === "coordinator" ? deps.getBoardUrl() : "",
            board_link: `colony://board/${caller.colony_id}`,
            elapsed_ms: colony ? Math.max(0, Date.now() - colony.created_at) : 0,
            total_units: counts.total,
            open_units: counts.open,
            assigned_units: counts.assigned,
            done_units: counts.done,
            unassigned_units: counts.open,
            tasks: visibleTasks,
            tasks_truncated: planTasks.length > visibleTasks.length,
            members: members.map((m) => ({
              name: m.name,
              role: m.role,
              state: m.state,
              paused_quota: m.paused_quota === 1,
              model: formatModelSpec(
                m.model_provider && m.model_id
                  ? { providerID: m.model_provider, id: m.model_id, variant: m.model_variant ?? undefined }
                  : undefined,
              ),
              workspace: m.workspace_mode,
              workspace_dir: m.workspace_dir,
              channels: db.getMemberChannels(caller.colony_id, m.id),
              owned_globs: locks.filter((l) => l.owner_member_id === m.id).map((l) => l.glob_pattern),
              added_by: m.added_by,
            })),
          });
        }

        if (action === "add") {
          // Always resolve through ensureCoordinator: an existing-caller
          // shortcut alone would let a concurrent add spawn a worker while
          // the coordinator's mandatory permission installation is still in
          // flight (or after its init failed and was fenced). ensureCoordinator
          // returns the shared in-flight promise when init is running and
          // rejects fail-closed when it failed/rolled back.
          let ensured: { colonyId: string; coordinator: MemberRow };
          try {
            ensured = await deps.ensureCoordinator(toolCtx.sessionID);
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          // ensureCoordinator already awaited/verified durable readiness and
          // returned this session's active member (worker or coordinator); no
          // second independent lookup is performed here.
          const colonyId = ensured.colonyId;
          const caller = ensured.coordinator;
          const addReadiness = db.getColonyDispatchReadiness(colonyId);
          if (!addReadiness.ready) {
            return toolJson({
              ok: false,
              error:
                `[COLONY] Colony '${colonyId}' is not ready (${addReadiness.reason}); ` +
                "refusing to spawn members until host state is reconciled.",
            });
          }
          if (caller.role !== "coordinator" && caller.role !== "worker") {
            return toolJson({ ok: false, error: "Only @coordinator or a live worker may spawn colony members." });
          }
          const baseName = String(input.name ?? "").trim();
          const brief = String(input.brief ?? "").trim();
          if (!baseName || !brief) {
            return toolJson({ ok: false, error: "name and brief are required for action:'add'." });
          }
          const briefBytes = Buffer.byteLength(brief, "utf8");
          if (briefBytes > MAX_BRIEF_BYTES) {
            return toolJson({
              ok: false,
              error: `brief too large; post a summary and write details to a file (${briefBytes} bytes, limit ${MAX_BRIEF_BYTES})`,
            });
          }

          const rawRole = input.role !== undefined ? String(input.role).trim().toLowerCase() : "worker";
          const allowedRoles: MemberRole[] = ["worker", "verifier", "monitor", "narrator"];
          if (!allowedRoles.includes(rawRole as MemberRole)) {
            return toolJson({
              ok: false,
              error: `Invalid role "${rawRole}". Allowed roles for spawn: ${allowedRoles.join(", ")}. Coordinator cannot be spawned.`,
            });
          }
          const role = rawRole as MemberRole;
          let effectiveChannels = input.channels as string[] | undefined;
          let effectiveWorkspace = input.workspace as WorkspaceMode | undefined;
          if (caller.role === "worker") {
            if (role !== "worker") {
              return toolJson({ ok: false, error: "Workers may only spawn helper workers (role:'worker')." });
            }
            if (input.fork !== undefined && input.fork !== null && String(input.fork).trim() !== "") {
              return toolJson({ ok: false, error: "Only @coordinator may fork conversations." });
            }
            if (input.task_ids !== undefined) {
              return toolJson({ ok: false, error: "Only @coordinator may assign plan task_ids." });
            }
            const callerChannels = db.getMemberChannels(colonyId, caller.id);
            const callerChannelSet = new Set(callerChannels);
            if (!Array.isArray(input.channels) || input.channels.length === 0) {
              effectiveChannels = callerChannels.length > 0 ? callerChannels : ["main"];
            } else {
              const normalizedRequested: string[] = [];
              for (const rawCh of input.channels as unknown[]) {
                let cleanCh: string;
                try {
                  cleanCh = normalizeChannelName(String(rawCh));
                } catch {
                  return toolJson({ ok: false, error: `Invalid channel "${String(rawCh)}".` });
                }
                if (cleanCh !== "main" && !callerChannelSet.has(cleanCh)) {
                  return toolJson({
                    ok: false,
                    error: `Worker @${caller.name} is not subscribed to channel "#${cleanCh}".`,
                  });
                }
                normalizedRequested.push(cleanCh);
              }
              effectiveChannels = normalizedRequested;
            }
            if (effectiveWorkspace === undefined) {
              effectiveWorkspace = caller.workspace_mode;
            }
          }
          if (effectiveChannels !== undefined) {
            try {
              effectiveChannels = effectiveChannels.map((channel) => normalizeChannelName(String(channel)));
            } catch (err) {
              return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
            }
          }
          if (input.n !== undefined && (typeof input.n !== "number" || !Number.isInteger(input.n) || input.n < 1)) {
            return toolJson({
              ok: false,
              error: `n must be at least 1, got ${input.n}`,
            });
          }
          const tasks = Array.isArray(input.tasks) ? (input.tasks as string[]) : undefined;
          if (tasks) {
            if (tasks.length === 0) {
              return toolJson({
                ok: false,
                error: "tasks must contain at least one slice; omit it for a single worker.",
              });
            }
            for (let i = 0; i < tasks.length; i++) {
              if (typeof tasks[i] !== "string" || !tasks[i].trim()) {
                return toolJson({
                  ok: false,
                  error: `tasks[${i}] is empty: every worker needs an assignment.`,
                });
              }
            }
            if (input.n !== undefined && input.n !== tasks.length) {
              return toolJson({
                ok: false,
                error: `n (${input.n}) must match len(tasks) (${tasks.length}), or omit n.`,
              });
            }
          }
          const n = typeof input.n === "number" && input.n > 1 ? input.n : undefined;
          const count = tasks ? tasks.length : n;
          let requestedTaskIds: number[] | undefined;
          if (input.task_ids !== undefined) {
            if (!Array.isArray(input.task_ids)) {
              return toolJson({ ok: false, error: "task_ids must be an array of integer unit ids." });
            }
            const rawIds = input.task_ids as unknown[];
            if (!rawIds.every((id) => typeof id === "number" && Number.isInteger(id))) {
              return toolJson({ ok: false, error: "task_ids must be an array of integer unit ids." });
            }
            requestedTaskIds = rawIds as number[];
          }
          if (requestedTaskIds && role !== "worker") {
            return toolJson({
              ok: false,
              error: `task_ids can only be assigned to workers; ${role}s do not own units.`,
            });
          }
          if (requestedTaskIds && requestedTaskIds.length === 0) {
            return toolJson({ ok: false, error: "task_ids must contain at least one unit id." });
          }
          const uniqueTaskIds = requestedTaskIds ? Array.from(new Set(requestedTaskIds)) : undefined;
          const cap = positiveInt(deps.options.maxWorkers) ?? 10;
          const shardCap = positiveInt(deps.options.maxShardsPerAdd) ?? 8;

          if (count !== undefined && count > shardCap) {
            return toolJson({
              ok: false,
              error: `At most ${shardCap} shards per add. Group the units into batches of <=${shardCap} with tasks, or spawn groups sequentially.`,
            });
          }

          const requested = count ?? 1;
          if (uniqueTaskIds && requested > 1 && uniqueTaskIds.length !== requested) {
            return toolJson({
              ok: false,
              error: `task_ids has ${uniqueTaskIds.length} unique id(s) but ${requested} member(s) will be spawned; provide exactly one id per member (or spawn 1 worker to group multiple ids).`,
            });
          }
          const prev = deps.colonyAddLocks.get(colonyId) ?? Promise.resolve();
          const next = prev.catch(() => {}).then(async () => {
            const activeWorkersBefore = db
              .listMembers(colonyId, false)
              .filter((m) => m.role === "worker" && m.track_status === "open");
            if (role === "worker" && activeWorkersBefore.length + requested > cap) {
              return toolJson({
                ok: false,
                error: `Worker cap ${cap} reached (${activeWorkersBefore.length} active + ${requested} requested). Group units or finish tracks first.`,
                workers: activeWorkersBefore.length,
                cap,
              });
            }

            // Resolve which plan units this add owns before spawning anything.
            const planTasks = db.listTasks(colonyId);
            let unitByIndex: ColonyTaskRow[][] = [];
            if (uniqueTaskIds) {
              const byId = new Map(planTasks.map((t) => [t.id, t]));
              const missing = uniqueTaskIds.filter((id) => !byId.has(id));
              if (missing.length > 0) {
                return toolJson({
                  ok: false,
                  error: `task_ids not found in this colony's plan: ${missing.join(", ")}.`,
                });
              }
              const unavailable = uniqueTaskIds.filter((id) => byId.get(id)!.status !== "open");
              if (unavailable.length > 0) {
                return toolJson({
                  ok: false,
                  error: `task_ids already taken: ${unavailable
                    .map((id) => `${id} (${byId.get(id)!.status})`)
                    .join(", ")}.`,
                });
              }
              if (requested === 1) {
                unitByIndex = [uniqueTaskIds.map((id) => byId.get(id)!)];
              } else {
                unitByIndex = uniqueTaskIds.map((id) => [byId.get(id)!]);
              }
            } else if (planTasks.length > 0 && role === "worker" && caller.role === "coordinator") {
              const openTasks = planTasks.filter((t) => t.status === "open");
              if (openTasks.length < requested) {
                return toolJson({
                  ok: false,
                  error: `Plan has ${openTasks.length} open unit(s); spawning ${requested} worker(s) would leave some without a unit. Reduce the batch, add units, or spawn without a plan.`,
                });
              }
              unitByIndex = openTasks.slice(0, requested).map((t) => [t]);
            }
            const briefFor = (index: number): string => {
              if (tasks && typeof tasks[index] === "string") {
                return `${brief}\n\nAssigned slice: ${tasks[index]}`;
              }
              const units = unitByIndex[index] ?? [];
              if (units.length === 1) return `${brief}\n\nAssigned unit: ${units[0].label}`;
              if (units.length > 1) {
                return `${brief}\n\nAssigned units:\n${units.map((u) => `- ${u.label}`).join("\n")}`;
              }
              return brief;
            };

            const spawned: Array<{ name: string; session_id: string; model: string; workspace: string }> = [];
            const spawnedMembers: MemberRow[] = [];
            try {
              if (count && count > 1) {
                const wsMode = effectiveWorkspace ?? "inherit";
                const globs = (input.owned_globs as string[] | undefined) ?? [];
                if (globs.length > 0 && wsMode === "inherit") {
                  return toolJson({
                    ok: false,
                    error:
                      "Cannot assign identical owned_globs to multiple inherit-mode shards; spawn individually with disjoint owned_globs or use workspace:'share'.",
                  });
                }
                for (let i = 0; i < count; i++) {
                  const sliceBriefBytes = Buffer.byteLength(briefFor(i), "utf8");
                  if (sliceBriefBytes > MAX_BRIEF_BYTES) {
                    return toolJson({
                      ok: false,
                      error: `brief too large; post a summary and write details to a file (${sliceBriefBytes} bytes, limit ${MAX_BRIEF_BYTES})`,
                    });
                  }
                  const shardName = validateMemberName(`${baseName}-${i + 1}`, role);
                  const existing = db.getMemberByName(colonyId, shardName);
                  if (existing) {
                    return toolJson({
                      ok: false,
                      error: `Member @${shardName} already exists in colony ${colonyId} (state: ${existing.state}).`,
                    });
                  }
                }
                const normalizedPrefix = normalizeHandle(baseName);
                for (let i = 0; i < count; i++) {
                  const sliceBrief = briefFor(i);
                  const m = await deps.spawnSingleMember({
                    colonyId,
                    caller,
                    name: `${baseName}-${i + 1}`,
                    role,
                    brief: sliceBrief,
                    model: input.model as string | undefined,
                    variant: input.variant as string | undefined,
                    workspace: effectiveWorkspace,
                    fork: input.fork as string | undefined,
                    channels: effectiveChannels,
                    ownedGlobs: input.owned_globs as string[] | undefined,
                    groupPrefix: normalizedPrefix,
                    // Bug #5 (bugs.md): hand the shard its plan units so they
                    // are assigned before the opening prompt, not in a late
                    // batch loop after every shard has spawned.
                    ...(unitByIndex[i]?.length ? { taskIds: unitByIndex[i].map((u) => u.id) } : {}),
                    ...(!tasks ? { shard: { index: i + 1, total: count, groupPrefix: normalizedPrefix } } : {}),
                  });
                  spawnedMembers.push(m);
                  spawned.push({
                    name: m.name,
                    session_id: m.session_id,
                    model: formatModelSpec(
                      m.model_provider && m.model_id
                        ? { providerID: m.model_provider, id: m.model_id, variant: m.model_variant ?? undefined }
                        : undefined,
                    ),
                    workspace: m.workspace_mode,
                  });
                }
              } else {
                const m = await deps.spawnSingleMember({
                  colonyId,
                  caller,
                  name: baseName,
                  role,
                  brief: briefFor(0),
                  model: input.model as string | undefined,
                  variant: input.variant as string | undefined,
                  workspace: effectiveWorkspace,
                  fork: input.fork as string | undefined,
                  channels: effectiveChannels,
                  ownedGlobs: input.owned_globs as string[] | undefined,
                  ...(unitByIndex[0]?.length ? { taskIds: unitByIndex[0].map((u) => u.id) } : {}),
                });
                spawnedMembers.push(m);
                spawned.push({
                  name: m.name,
                  session_id: m.session_id,
                  model: formatModelSpec(
                    m.model_provider && m.model_id
                      ? { providerID: m.model_provider, id: m.model_id, variant: m.model_variant ?? undefined }
                      : undefined,
                  ),
                  workspace: m.workspace_mode,
                });
              }
              // Plan units are assigned inside spawnSingleMember before each
              // shard's opening prompt (Bug #5, bugs.md); no late batch
              // assignment loop remains here.
              // A shard killed while a later shard was spawning must not be
              // reported as spawned.
              const liveSpawnedForReport = spawned.filter(
                (_, i) => db.getMemberById(spawnedMembers[i].id)?.state !== "killed",
              );
              const liveWorkersAfter = db.listMembers(colonyId, false).filter((m) => m.role === "worker");
              const counts = db.getTaskCounts(colonyId);
              return toolJson({
                ok: true,
                colony_id: colonyId,
                spawned: liveSpawnedForReport,
                workers: liveWorkersAfter.length,
                cap,
                open_tracks: liveWorkersAfter.filter((m) => m.track_status === "open").length,
                shard_cap: shardCap,
                total_units: counts.total,
                open_units: counts.open,
                assigned_units: counts.assigned,
                done_units: counts.done,
                unassigned_units: counts.open,
                open_board: deps.getBoardUrl(),
              });
            } catch (err) {
              for (const m of spawnedMembers) {
                // A member already killed by killMember/completion is owned
                // by that teardown (kill-lock grace, deferred workspace
                // cleanup); batch rollback must not override it.
                if (db.getMemberById(m.id)?.state === "killed") continue;
                await ctx.session.interrupt({ sessionID: m.session_id }).catch(() => {});
                // A kill may have landed during the interrupt await; only
                // the atomic ownership acquirer (kill + lock release in one
                // transaction) cleans up.
                if (!db.tryKillAndReleaseLocks(m.id, { requireRunningColony: true })) continue;
                try {
                  db.releaseTasksForMember(m.id);
                } catch (releaseErr) {
                  console.warn("[opencode-colony] Failed to release plan units for member:", releaseErr);
                }
                try {
                  cleanupMemberWorkspace({
                    mode: m.workspace_mode,
                    dir: m.workspace_dir,
                    dataDir: deps.dataDir,
                    colonyId: m.colony_id,
                    memberName: m.name,
                    branch: m.workspace_branch,
                    repoRoot: deps.canonicalWorkspaceRoot,
                  });
                } catch {
                  // Best-effort cleanup of a rolled-back member workspace.
                }
                try {
                  if (typeof (ctx.session as any).remove === "function") {
                    await (ctx.session as any).remove({ sessionID: m.session_id });
                  }
                } catch {
                  // Best-effort removal of the orphaned session.
                }
                emitColonyChanged({ colonyId, reason: "member_killed", handle: m.name });
              }
              const errMessage = err instanceof Error ? err.message : String(err);
              if (spawnedMembers.length > 0) {
                try {
                  const handles = spawnedMembers.map((m) => `@${m.name}`).join(", ");
                  const body = `[system] Rolled back ${handles} after add failed (assignment posts cancelled): ${errMessage}`;
                  db.addPost({
                    colonyId,
                    channel: "main",
                    authorName: "system",
                    body,
                    mentions: [],
                    channelMentions: [],
                    isAll: false,
                  });
                  emitColonyChanged({ colonyId, reason: "board_post", summary: body });
                } catch {
                  // Best-effort rollback notice; never mask the original error.
                }
              }
              return toolJson({ ok: false, error: errMessage });
            }
          });
          deps.colonyAddLocks.set(colonyId, next);
          try {
            return await next;
          } finally {
            if (deps.colonyAddLocks.get(colonyId) === next) deps.colonyAddLocks.delete(colonyId);
          }
        }

        let caller: MemberRow | undefined;
        if (action === "complete") {
          // Completion is the escape hatch for failed/dirty colonies: resolve
          // the caller's membership WITHOUT the dispatch-readiness gate, while
          // preserving the fenced teardown/ownership checks below.
          try {
            caller = db.getActiveMemberBySession(toolCtx.sessionID) ?? db.getLatestMemberBySession(toolCtx.sessionID);
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          if (!caller) {
            return toolJson({ ok: false, error: "Session is not part of a colony." });
          }
        } else {
          try {
            caller = await resolveReadyMember(toolCtx.sessionID);
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          if (!caller) {
            return toolJson({ ok: false, error: "Session is not part of an active colony." });
          }
        }

        if (action === "model") {
          const targetName = String(input.name ?? caller.name).trim();
          if (caller.role !== "coordinator" && targetName !== caller.name) {
            const target = db.getMemberByName(caller.colony_id, targetName);
            if (!target || target.added_by !== caller.name) {
              return toolJson({
                ok: false,
                error: `Only @coordinator or the member that added @${targetName} may switch its model.`,
              });
            }
          }
          try {
            const res = await deps.switchMemberModelInPlace(
              caller.colony_id,
              targetName,
              input.model as string | undefined,
              input.variant as string | undefined,
            );
            return toolJson({ ok: true, ...res });
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (action === "kill") {
          const rawTargetName = String(input.name ?? "").trim();
          if (!rawTargetName) return toolJson({ ok: false, error: "name is required for action:'kill'." });
          let targetName: string;
          try {
            targetName = normalizeHandle(rawTargetName);
          } catch {
            targetName = rawTargetName.toLowerCase();
          }
          const allMembers = db.listMembers(caller.colony_id, false);
          const exactMatches = allMembers.filter((m) => m.name === targetName);
          const targets =
            caller.role !== "coordinator" && exactMatches.length > 0
              ? exactMatches
              : allMembers.filter((m) => m.name === targetName || m.group_prefix === targetName);
          if (targets.length === 0) {
            return toolJson({ ok: false, error: `No live member found for "${rawTargetName}".` });
          }
          for (const t of targets) {
            if (t.role === "coordinator") {
              return toolJson({ ok: false, error: "Cannot kill @coordinator." });
            }
            if (caller.role !== "coordinator" && t.added_by !== caller.name) {
              return toolJson({
                ok: false,
                error: `@${caller.name} can only kill helpers it added (not @${t.name}).`,
              });
            }
          }
          const killed: string[] = [];
          const preservedWorkspaces: Array<{ name: string; path: string; reason: string; branch: string | null }> = [];
          let killedWorker = false;
          for (const t of targets) {
            deps.cancelQuotaAutoResume?.(t.id, true);
            db.setMemberState(t.id, "killed");
            try {
              db.releaseTasksForMember(t.id);
            } catch (err) {
              console.warn("[opencode-colony] Failed to release plan units for killed member:", err);
            }
            deps.resolveWaiterAborted(t.id);
            try {
              await ctx.session.interrupt({ sessionID: t.session_id });
            } catch {
              // Already idle
            }
            const releaseLocks = () => {
              db.releaseLocksForMember(t.id);
            };
            const cleanupWorkspace = () => {
              const res = cleanupMemberWorkspace({
                mode: t.workspace_mode,
                dir: t.workspace_dir,
                dataDir: deps.dataDir,
                colonyId: t.colony_id,
                memberName: t.name,
                branch: t.workspace_branch,
                repoRoot: deps.canonicalWorkspaceRoot,
              });
              if (res?.preserved) {
                preservedWorkspaces.push({
                  name: t.name,
                  path: res.path ?? t.workspace_dir,
                  reason: res.reason ?? "workspace preserved",
                  branch: t.workspace_branch,
                });
              }
            };
            const quiesced = await deps.waitForQuiesce(t.session_id, 400);
            if (quiesced) {
              releaseLocks();
              cleanupWorkspace();
            } else {
              const entry: PendingKillCleanupEntry = {
                memberId: t.id,
                sessionId: t.session_id,
                releaseLocks,
                cleanupWorkspace,
              };
              // Safety net: if the session never quiesces (e.g. the runtime
              // never emits tool.success/failed) release the locks after the
              // shared kill grace period. The workspace is intentionally left
              // in place: a tool may still be running in it, and it is reclaimed
              // on colony completion.
              entry.timer = setTimeout(() => {
                if (deps.pendingKillCleanup.get(t.id) !== entry) return;
                deps.pendingKillCleanup.delete(t.id);
                try {
                  releaseLocks();
                } catch {
                  // Best-effort deferred cleanup
                }
              }, KILL_LOCK_GRACE_MS);
              entry.timer.unref?.();
              deps.pendingKillCleanup.set(t.id, entry);
            }
            emitColonyChanged({
              colonyId: t.colony_id,
              reason: "member_killed",
              handle: t.name,
            });
            killed.push(t.name);
            if (t.role === "worker") killedWorker = true;
          }
          if (killed.length > 0) {
            emitColonyChanged({ colonyId: caller.colony_id, reason: "member_killed" });
            if (killedWorker) {
              try {
                await deps.maybeWakeIdleCoordinator(caller.colony_id);
              } catch (err) {
                console.warn("[opencode-colony] maybeWakeIdleCoordinator failed after kill:", err);
              }
            }
          }
          return toolJson({
            ok: true,
            killed,
            ...(preservedWorkspaces.length > 0 ? { preserved_workspaces: preservedWorkspaces } : {}),
          });
        }

        if (action === "channel") {
          const op = String(input.op ?? "list");
          const chName = String(input.channel ?? "");
          try {
            if (op === "list") {
              return toolJson({ ok: true, channels: db.listChannels(caller.colony_id) });
            }
            if (op === "create") {
              if (caller.role !== "coordinator") {
                return toolJson({ ok: false, error: "Only @coordinator may create channels." });
              }
              const topic = String(input.topic ?? "");
              const topicBytes = Buffer.byteLength(topic, "utf8");
              if (topicBytes > MAX_CHANNEL_TOPIC_BYTES) {
                return toolJson({
                  ok: false,
                  error: `topic is longer than ${MAX_CHANNEL_TOPIC_BYTES} bytes (${topicBytes} bytes)`,
                });
              }
              if (/[@\r\n]/.test(topic)) {
                return toolJson({ ok: false, error: "a topic may not contain '@' or line breaks" });
              }
              const created = db.createChannel(caller.colony_id, chName, topic, caller.name);
              return toolJson({ ok: true, channel: created });
            }
            if (op === "archive") {
              if (caller.role !== "coordinator") {
                return toolJson({ ok: false, error: "Only @coordinator may archive channels." });
              }
              const canonicalChannelName = normalizeChannelName(chName);
              db.archiveChannel(caller.colony_id, canonicalChannelName);
              return toolJson({ ok: true, archived: canonicalChannelName });
            }
            if (op === "subscribe" || op === "unsubscribe") {
              const targetName = String(input.name ?? caller.name);
              const target = db.getMemberByName(caller.colony_id, targetName);
              if (!target) return toolJson({ ok: false, error: `Member "${targetName}" not found.` });
              const canonicalChannelName = normalizeChannelName(chName);
              if (op === "subscribe") {
                if (caller.role !== "coordinator") {
                  return toolJson({ ok: false, error: "Only @coordinator may subscribe members to channels." });
                }
                db.subscribeMemberToChannel(caller.colony_id, canonicalChannelName, target.id);
                // Bug #7 remedy path: subscribing a verifier to a previously
                // blocked handoff channel must re-run verification now, or a
                // coordinator that re-parks in colony_wait hangs unverified.
                // Verification-only recheck (never prompts the coordinator,
                // who is the caller here) and only for live verifiers:
                // subscribing a worker must not trigger verification spawns.
                if (target.role === "verifier" && target.state !== "killed" && target.state !== "stopped") {
                  try {
                    await deps.recheckVerifierAfterSubscribe?.(caller.colony_id);
                  } catch (err) {
                    console.warn("[opencode-colony] verifier recheck failed after channel subscribe:", err);
                  }
                }
              } else {
                if (caller.role !== "coordinator" && target.id !== caller.id) {
                  return toolJson({ ok: false, error: `Only @coordinator or @${target.name} may unsubscribe @${target.name}.` });
                }
                db.unsubscribeMemberFromChannel(caller.colony_id, canonicalChannelName, target.id);
              }
              return toolJson({ ok: true, member: target.name, channels: db.getMemberChannels(caller.colony_id, target.id) });
            }
            return toolJson({ ok: false, error: `Unknown channel op "${op}".` });
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (action === "claim") {
          if (caller.role !== "coordinator" && caller.role !== "worker") {
            return toolJson({ ok: false, error: `Member @${caller.name} with role '${caller.role}' cannot claim locks.` });
          }
          if (caller.workspace_mode !== "inherit") {
            return toolJson({
              ok: false,
              error: `action:'claim' is only supported in workspace:'inherit' mode (got '${caller.workspace_mode}').`,
            });
          }
          const globs = Array.isArray(input.globs) ? (input.globs as string[]) : [];
          if (globs.length === 0) return toolJson({ ok: false, error: "globs array is required." });
          try {
            const res = db.claimLocksAtomic(caller.colony_id, caller.id, caller.name, globs);
            if (res.claimed.length > 0) {
              emitColonyChanged({
                colonyId: caller.colony_id,
                reason: "lock_changed",
                handle: caller.name,
              });
            }
            if (res.conflicts.length > 0) return toolJson({ ok: false, conflicts: res.conflicts });
            return toolJson({ ok: true, claimed: res.claimed });
          } catch (err) {
            return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (action === "complete") {
          if (caller.role !== "coordinator") {
            return toolJson({ ok: false, error: "Only @coordinator may complete the colony." });
          }
          let colony: ReturnType<typeof db.getColony>;
          try {
            colony = db.getColony(caller.colony_id);
          } catch {
            colony = undefined;
          }
          // Completion contract: teardown is best-effort per step and always attempts
          // the terminal state. The colony is marked `completing`, every child is torn
          // down independently (one DB error must not skip the rest), and the
          // finalization (kill coordinator, release locks, mark `completed`) runs in a
          // `finally` with each step individually guarded. On any failure the result is
          // `{ok:false, partial:true}` while the colony still ends `completed` and its
          // locks are released, so `getActiveColonies()` never stays blocked.
          const failures: string[] = [];
          const preservedWorkspaces: Array<{ name: string; path: string; reason: string; branch: string | null }> = [];
          const recordFailure = (step: string, err: unknown) => {
            failures.push(`${step}: ${err instanceof Error ? err.message : String(err)}`);
          };
          const handledMemberIds = new Set<string>();
          const killFailedMemberIds = new Set<string>();
          let terminalEstablished = false;
          // Bug #4: the member snapshot below is only safe once the colony
          // is observably `completing` (inserts are rejected from that
          // point). If the transition cannot be established, teardown still
          // proceeds (recorded as partial), but a reconcile sweep before
          // finalization must kill any member inserted after the snapshot
          // while the colony still reported `running`.
          let completingEstablished = false;
          for (let attempt = 0; attempt < 2 && !completingEstablished; attempt++) {
            try {
              completingEstablished = db.setColonyStatus(caller.colony_id, "completing");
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
              current = db.getColony(caller.colony_id);
            } catch (err) {
              recordFailure("getColonyAfterCompletingFailure", err);
            }
            // Another actor may already have completed the colony during
            // the retry delay; fall through to normal teardown/finalization
            // (teardown is idempotent for already-killed members).
            if (current?.status === "completed" || current?.status === "completing") {
              completingEstablished = true;
            }
          }
          try {
            await deps.drainInflightPromptDispatches?.(caller.colony_id);
          } catch (err) {
            recordFailure("drainInflightPromptDispatches", err);
          }
          try {
            let allMembers: MemberRow[] = [];
            try {
              // Include already-killed members: a kill whose cleanup was
              // deferred (pendingKillCleanup) left their workspace in place,
              // and listMembers(..., false) would skip reclaiming it here.
              allMembers = db.listMembers(caller.colony_id, true);
              allMembers.forEach((m) => handledMemberIds.add(m.id));
            } catch (err) {
              recordFailure("listMembers", err);
            }
            // Cancel deferred kill cleanups for this colony first, so no
            // timer can fire after completion and re-run lock release /
            // workspace cleanup against a completed colony.
            for (const m of allMembers) {
              const entry = deps.pendingKillCleanup?.get(m.id);
              if (entry) {
                if (entry.timer) clearTimeout(entry.timer);
                deps.pendingKillCleanup.delete(m.id);
              }
            }
            const cleanupWorkspace = (m: MemberRow) => {
              try {
                // cleanupMemberWorkspace catches its own errors and reports
                // them as { ok: false, error } instead of throwing, so the
                // return value must be checked or failures vanish silently.
                const res = cleanupMemberWorkspace({
                  mode: m.workspace_mode,
                  dir: m.workspace_dir,
                  dataDir: deps.dataDir,
                  colonyId: m.colony_id,
                  memberName: m.name,
                  branch: m.workspace_branch,
                  repoRoot: deps.canonicalWorkspaceRoot,
                });
                if (res?.preserved) {
                  const preservedPath = res.path ?? m.workspace_dir;
                  if (!preservedWorkspaces.some((p) => p.name === m.name && p.path === preservedPath)) {
                    preservedWorkspaces.push({
                      name: m.name,
                      path: preservedPath,
                      reason: res.reason ?? "workspace preserved",
                      branch: m.workspace_branch,
                    });
                  }
                }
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
            const children = allMembers.filter((m) => m.state !== "killed" && m.role !== "coordinator");
            for (const c of children) {
              try {
                deps.resolveWaiterAborted(c.id);
              } catch (err) {
                recordFailure(`resolveWaiterAborted(${c.name})`, err);
              }
              try {
                await ctx.session.interrupt({ sessionID: c.session_id });
              } catch {
                // Ignore
              }
              try {
                db.setMemberState(c.id, "killed");
              } catch (err) {
                killFailedMemberIds.add(c.id);
                recordFailure(`setMemberState(${c.name})`, err);
              }
              cleanupWorkspace(c);
            }
            // Reclaim workspaces of members killed earlier whose cleanup was
            // deferred. cleanupMemberWorkspace is idempotent (missing dir =>
            // ok, inherit => no-op), so already-cleaned members are harmless.
            for (const m of allMembers.filter((m) => m.state === "killed" && m.role !== "coordinator")) {
              cleanupWorkspace(m);
            }
            // Reconcile (unestablished-`completing` case only): repeatedly
            // re-establish the transition (contention may have cleared)
            // and tear down members inserted after the snapshot — queued
            // adds can resume during a sweep's interrupt awaits — until a
            // sweep finds none, before the finally block finalizes.
            if (!completingEstablished) {
              const handledIds = handledMemberIds;
              for (let sweep = 0; sweep < 10; sweep++) {
                if (!completingEstablished) {
                  try {
                    completingEstablished = db.setColonyStatus(caller.colony_id, "completing");
                  } catch {
                    // Contention may persist; sweep anyway.
                  }
                  if (!completingEstablished) {
                    try {
                      const s = db.getColony(caller.colony_id)?.status;
                      completingEstablished = s === "completing" || s === "completed";
                    } catch {
                      // Ignore; sweep anyway.
                    }
                  }
                }
                let lateMembers: MemberRow[];
                try {
                  lateMembers = db.listMembers(caller.colony_id, true).filter((m) => !handledIds.has(m.id));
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
            // Terminal admission barrier: completed + lock release +
            // member capture in one transaction, so a member inserted from
            // another connection after the reconcile sweeps is still
            // captured here (inserts after the barrier are rejected).
            let finalMembers: MemberRow[] = [];
            for (let attempt = 0; attempt < 3 && !terminalEstablished; attempt++) {
              try {
                finalMembers = db.finalizeColony(caller.colony_id, caller.id);
                terminalEstablished = true;
              } catch (err) {
                if (attempt === 2) {
                  recordFailure("finalizeColony", err);
                } else {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
              }
            }
            // If the barrier could not be established, locks/status are
            // left untouched (no blind fallback between separate
            // statements) and the actual status is reported below.
            for (const m of finalMembers) {
              // Process captured members not handled above, plus handled
              // members whose teardown kill failed (barrier killed their
              // rows atomically, but host interrupt/workspace cleanup is
              // still due).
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
                if (res?.preserved) {
                  const preservedPath = res.path ?? m.workspace_dir;
                  if (!preservedWorkspaces.some((p) => p.name === m.name && p.path === preservedPath)) {
                    preservedWorkspaces.push({
                      name: m.name,
                      path: preservedPath,
                      reason: res.reason ?? "workspace preserved",
                      branch: m.workspace_branch,
                    });
                  }
                }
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
            // Coordinator termination committed inside the barrier
            // transaction; completion event and coordinator exit handling
            // run only when the barrier was established. On failure the
            // coordinator stays live and authorized to retry completion.
            // Session cleanup is serialized with coordinator initialization
            // and re-checks ownership inside the lock, so a replacement
            // colony that started during teardown keeps its permissions/model.
            if (terminalEstablished) {
              try {
                await withSessionLock(caller.session_id, async (lifecycle) => {
                  const active = db.getActiveMemberBySession(caller.session_id);
                  const latest = db.getLatestMemberBySession(caller.session_id);
                  const ownsSession = active
                    ? active.colony_id === caller.colony_id
                    : !latest || latest.colony_id === caller.colony_id;
                  try {
                    emitColonyChanged({ colonyId: caller.colony_id, reason: "colony_completed" });
                  } catch (err) {
                    recordFailure("emitColonyChanged", err);
                  }
                  if (!ownsSession) return;

                  if (!lifecycle.setDesired({ colonyId: null, permissions: [], model: null })) {
                    throw new SessionLifecycleSupersededError(caller.session_id, "session completion cleanup");
                  }
                  // SEC-H7: Clear/restore coordinator session permissions.
                  // Reconciliation/DB/host failures propagate to the outer
                  // catch and are recorded as completion failures. A rejected
                  // clear leaves desired=[] with host permissions possibly
                  // leaked, so mark dirty for durable retry/recovery.
                  try {
                    await lifecycle.mutate("session.update", (signal) =>
                      ctx.session.update(
                        {
                          sessionID: caller.session_id,
                          permissions: [],
                        },
                        { signal },
                      ),
                    );
                  } catch (clearErr) {
                    if (!isSessionLifecycleSupersededError(clearErr)) {
                      try {
                        db.markSessionLifecycleDirtyOrRetry(caller.session_id);
                      } catch {
                        // Pending registry still fails closed.
                      }
                    }
                    throw clearErr;
                  }
                  await deps.restoreCoordinatorSessionModel?.(caller.session_id, caller.colony_id, lifecycle);
                  if (db.getSessionLifecycleState(caller.session_id)?.host_state_dirty) {
                    await lifecycle.reconcile();
                  }
                });
              } catch (err) {
                if (!isSessionLifecycleSupersededError(err)) {
                  recordFailure("sessionExitCleanup", err);
                }
              }
            }
          }

          const boardLink = `colony://board/${caller.colony_id}`;
          const elapsedMs = colony ? Math.max(0, Date.now() - colony.created_at) : 0;
          if (failures.length > 0) {
            let terminalStatus = "completing";
            if (terminalEstablished) {
              terminalStatus = "completed";
            } else {
              try {
                terminalStatus = db.getColony(caller.colony_id)?.status ?? "completing";
              } catch {
                // Keep the default above; partial failure is already recorded.
              }
            }
            return toolJson({
              ok: false,
              error: failures.join("; "),
              colony_id: caller.colony_id,
              status: terminalStatus,
              partial: true,
              board_link: boardLink,
              elapsed_ms: elapsedMs,
              ...(preservedWorkspaces.length > 0 ? { preserved_workspaces: preservedWorkspaces } : {}),
            });
          }
          return toolJson({
            ok: true,
            colony_id: caller.colony_id,
            status: "completed",
            board_link: boardLink,
            elapsed_ms: elapsedMs,
            ...(preservedWorkspaces.length > 0 ? { preserved_workspaces: preservedWorkspaces } : {}),
          });
        }

        return toolJson({ ok: false, error: `Unknown colony action "${action}".` });
      },
    });

    tools.add({
      name: "post_message",
      description: "Post a message to the shared colony board and wake @mentioned members.",
      input: {
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string" },
          channel: { type: "string", description: "Target channel (defaults to 'main')." },
          mark_done: { type: "boolean" },
        },
      },
      options: { codemode: false },
      async execute(rawInput, toolCtx) {
        if (toolCtx.signal?.aborted) {
          return toolJson({ woken: false, aborted: true, posts: [] });
        }
        let caller: MemberRow | undefined;
        try {
          caller = await resolveReadyMember(toolCtx.sessionID);
        } catch (err) {
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        if (!caller) return toolJson({ ok: false, error: "Session is not an active colony member." });
        if (caller.role === "narrator") {
          return toolJson({
            ok: false,
            error: `[COLONY] @${caller.name} (narrator) is read-only and may not post messages to the board.`,
          });
        }
        const input = rawInput as { text: string; channel?: string; mark_done?: boolean };
        const text = typeof input.text === "string" ? input.text : "";
        const textBytes = Buffer.byteLength(text, "utf8");
        if (textBytes > MAX_POST_MESSAGE_BYTES) {
          return toolJson({
            ok: false,
            error: `message too large; post a summary and write details to a file (${textBytes} bytes, limit ${MAX_POST_MESSAGE_BYTES})`,
          });
        }
        const now = Date.now();
        const cutoff = now - POST_RATE_WINDOW_MS;
        const recent = (memberPostTimestamps.get(caller.id) ?? []).filter((ts) => ts > cutoff);
        if (recent.length >= POST_RATE_LIMIT_PER_MINUTE) {
          memberPostTimestamps.set(caller.id, recent);
          return toolJson({
            ok: false,
            error: `posting too fast; slow down and retry (limit ${POST_RATE_LIMIT_PER_MINUTE} posts a minute)`,
          });
        }
        recent.push(now);
        memberPostTimestamps.set(caller.id, recent);

        const isDonePost = Boolean(input.mark_done) || isDoneHandoffText(text);
        const verifierVerdict = caller.role === "verifier" ? parseVerifierVerdict(text) : undefined;
        const isVerifierPass = verifierVerdict === "PASS";
        const isVerifierFail = verifierVerdict === "FAIL";

        let post: BoardPostRow;
        try {
          post = await deps.postToBoard(caller.colony_id, caller.name, input.channel ?? "main", text, undefined, {
            isDoneHandoff: isDonePost,
          });
        } catch (err) {
          if (recent[recent.length - 1] === now) {
            recent.pop();
          }
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }

        const parsed = parseMentionsFromText(text);
        if (parsed.memberMentions.includes("monitor") && /\bresume\b/i.test(stripFencedCodeBlocks(text))) {
          db.updateMonitorNudge(caller.colony_id, 0, 0);
        }

        // Completion state belongs to a successful board post. Updating it
        // before postToBoard let an unknown/archived channel return an error
        // while still marking the worker and its plan units done.
        if (isDonePost || isVerifierPass) {
          db.setTrackStatus(caller.id, "done");
          if (caller.role === "worker") {
            try {
              // Verification plan units are gates: only a fresh verifier PASS
              // may complete them, never a worker [done] post.
              const verificationTaskIds = db
                .listTasks(caller.colony_id)
                .filter(
                  (t) => t.assignee_member_id === caller.id && isVerificationTask(t),
                )
                .map((t) => t.id);
              db.completeTasksForMember(caller.id, verificationTaskIds);
            } catch (err) {
              console.warn("[opencode-colony] Failed to complete plan units for member:", err);
            }
          }
        }
        if (isVerifierPass) {
          try {
            const assignedVerificationTaskIds = db
              .listTasks(caller.colony_id)
              .filter((t) => t.status === "assigned" && isVerificationTask(t))
              .map((t) => t.id);
            db.completeTasksByIds(assignedVerificationTaskIds);
          } catch (err) {
            console.warn("[opencode-colony] Failed to complete verification plan units:", err);
          }
        }
        if (caller.role !== "coordinator" && (isDonePost || isVerifierPass || isVerifierFail)) {
          db.setMemberState(caller.id, "waiting", { activity: null, pausedQuota: false });
          emitColonyChanged({ colonyId: caller.colony_id, reason: "member_state", handle: caller.name });
        }

        try {
          await deps.maybeWakeIdleCoordinator(caller.colony_id, post);
        } catch (err) {
          // The post is already committed; a wake failure must not report the
          // post itself as failed and invite a duplicate retry.
          console.warn("[opencode-colony] coordinator wake failed after board post:", err);
        }
        const warnings: string[] = [];
        for (const ch of parsed.channelMentions) {
          const chRow = db.getChannel(caller.colony_id, ch);
          if (!chRow) {
            warnings.push(`@#${ch} addressed nobody (unknown channel)`);
          } else if (chRow.archived) {
            warnings.push(`@#${ch} addressed nobody (archived channel)`);
          }
        }
        return toolJson({
          ok: true,
          seq: post.colony_seq,
          channel: post.channel,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      },
    });

    tools.add({
      name: "read_board",
      description: "Read posts from the shared colony board or inspect member status.",
      input: {
        type: "object",
        properties: {
          since: { type: "number" },
          limit: { type: "number" },
          seqs: { type: "array", items: { type: "number" }, description: "Fetch specific post sequence numbers (max 50)." },
          channel: { type: "string", description: "Filter by channel name or '*' for all." },
          status: { type: "boolean", description: "Return member status summary instead of posts." },
        },
      },
      options: { codemode: false },
      async execute(rawInput, toolCtx) {
        let caller: MemberRow | undefined;
        try {
          caller = await resolveReadyMember(toolCtx.sessionID, { allowHistorical: true });
        } catch (err) {
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        if (!caller) return toolJson({ ok: false, error: "Session is not registered in any colony." });
        const input = (rawInput ?? {}) as {
          since?: number;
          limit?: number;
          seqs?: unknown;
          channel?: string;
          status?: boolean;
        };

        if (input.status) {
          const members = db.listMembers(caller.colony_id, true);
          return toolJson({
            colony_id: caller.colony_id,
            members: members.map((m) => ({
              name: m.name,
              role: m.role,
              state: m.state,
              wake_mode: m.wake_mode,
              wait_since: m.wait_since,
              last_read_seq: m.last_read_seq,
              last_post_seq: m.last_post_seq,
              channels: db.getMemberChannels(caller.colony_id, m.id),
            })),
          });
        }

        const isGlobal = caller.role === "coordinator" || caller.role === "monitor" || caller.role === "narrator";
        const myChannels = db.getMemberChannels(caller.colony_id, caller.id);

        // Medium 6: Channel isolation on read_board
        let filter: string[] | "*";
        try {
          if (isGlobal) {
            filter = input.channel === "*" || !input.channel ? "*" : [normalizeChannelName(input.channel)];
          } else {
            if (input.channel === "*") {
              filter = myChannels;
            } else if (input.channel) {
              const reqChan = normalizeChannelName(input.channel);
              if (!myChannels.includes(reqChan)) {
                return toolJson({ ok: false, error: `Member @${caller.name} is not subscribed to channel "#${reqChan}".` });
              }
              filter = [reqChan];
            } else {
              filter = myChannels;
            }
          }
        } catch (err) {
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }

        if (input.seqs !== undefined) {
          if (!Array.isArray(input.seqs)) {
            return toolJson({ ok: false, error: "seqs must be an array of positive integers (max 50)." });
          }
          if (input.seqs.length === 0) {
            return toolJson({ ok: false, error: "seqs must contain at least one positive integer." });
          }
          if (input.seqs.length > 50) {
            return toolJson({ ok: false, error: `seqs exceeds maximum of 50 (got ${input.seqs.length}).` });
          }
          for (let i = 0; i < input.seqs.length; i++) {
            const s = input.seqs[i];
            if (typeof s !== "number" || !Number.isInteger(s) || s <= 0) {
              return toolJson({ ok: false, error: `seqs[${i}] must be a positive integer.` });
            }
          }
          const uniqueSeqs = Array.from(new Set(input.seqs as number[]));
          const selected = db.getPostsByColonySeqs(caller.colony_id, uniqueSeqs, filter);
          return toolJson({
            colony_id: caller.colony_id,
            has_more: false,
            posts: selected.map((p) => ({
              seq: p.colony_seq,
              channel: p.channel,
              author: p.author_name,
              text: p.body,
              time: new Date(p.created_at).toISOString(),
            })),
          });
        }

        const since = typeof input.since === "number" ? input.since : caller.last_read_seq;
        const rawLimit = input.limit ?? 50;
        if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1) {
          return toolJson({ ok: false, error: "limit must be a positive integer" });
        }
        const limit = Math.min(rawLimit, 200);

        const { posts, hasMore } = db.getPostsPage(caller.colony_id, since, limit, filter);
        const formatted = posts.map((p) => ({
          seq: p.colony_seq,
          channel: p.channel,
          author: p.author_name,
          text: p.body,
          time: new Date(p.created_at).toISOString(),
        }));

        const fitted: typeof formatted = [];
        let usedBytes = 0;
        for (let i = 0; i < formatted.length; i++) {
          const itemBytes = Buffer.byteLength(JSON.stringify(formatted[i]), "utf8");
          if (fitted.length > 0 && usedBytes + itemBytes > MAX_READ_BOARD_BYTES) {
            break;
          }
          fitted.push(formatted[i]);
          usedBytes += itemBytes;
        }

        const truncated = fitted.length < posts.length;
        const lastReturnedSeq = fitted.length > 0 ? fitted[fitted.length - 1].seq : undefined;
        const readingAllVisible = !input.channel || input.channel === "*";
        if (lastReturnedSeq !== undefined && readingAllVisible) {
          db.advanceReadCursor(caller.id, lastReturnedSeq);
        }
        return toolJson({
          colony_id: caller.colony_id,
          has_more: hasMore || truncated,
          ...(truncated && lastReturnedSeq !== undefined
            ? {
                note: `Only the oldest ${fitted.length} of ${posts.length} messages fit in the output; read on with since=${lastReturnedSeq}.`,
              }
            : {}),
          posts: fitted,
        });
      },
    });

    tools.add({
      name: "colony_wait",
      description:
        "Block at 0 tokens until a matching board post arrives after board sequence number `since`. NOT a timer/sleep — do NOT call mid-task while you still have assigned work; finish and post [done] or PASS/FAIL (or [blocked] naming who you need) first.",
      input: {
        type: "object",
        properties: {
          since: {
            type: "number",
            description:
              "Board post sequence number (seq, e.g. 12) you have actually read — NOT seconds/ms and NOT the unread board head. Omit to use your current read/wake cursor.",
          },
          mentions_only: {
            type: "boolean",
            description: "Wait only for posts that @mention you (default true). Set false to wake on any board post.",
          },
        },
      },
      options: { codemode: false },
      async execute(rawInput, toolCtx) {
        const signal = toolCtx.signal;
        const abortedResult = () => toolJson({ woken: false, aborted: true, posts: [] });
        if (signal?.aborted) return abortedResult();
        let caller: MemberRow | undefined;
        try {
          if (!signal) {
            caller = await resolveReadyMember(toolCtx.sessionID);
          } else {
            // Abort handling covers the readiness await too: an aborted wait
            // must settle promptly instead of hanging behind in-flight
            // coordinator initialization or parking against an already-aborted
            // signal.
            const readiness = resolveReadyMember(toolCtx.sessionID).then(
              (member) => ({ kind: "ready" as const, member }),
              (error) => ({ kind: "error" as const, error }),
            );
            const outcome = await new Promise<
              | { kind: "ready"; member?: MemberRow }
              | { kind: "error"; error: unknown }
              | { kind: "aborted" }
            >((resolveOutcome) => {
              let settled = false;
              const onAbort = () => {
                if (settled) return;
                settled = true;
                resolveOutcome({ kind: "aborted" });
              };
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener("abort", onAbort, { once: true });
              void readiness.then((res) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", onAbort);
                resolveOutcome(res);
              });
            });
            if (outcome.kind === "aborted") return abortedResult();
            if (outcome.kind === "error") throw outcome.error;
            caller = outcome.member;
          }
        } catch (err) {
          if (signal?.aborted) return abortedResult();
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err), woken: false, posts: [] });
        }
        if (signal?.aborted) return abortedResult();
        if (!caller) return toolJson({ ok: false, error: "Session is not an active colony member." });
        const input = (rawInput ?? {}) as { since?: number; mentions_only?: boolean };
        const mentionsOnly = input.mentions_only ?? true;
        const latestSeq = db.getLatestPost(caller.colony_id)?.colony_seq ?? 0;
        const readFloor = Math.max(caller.last_read_seq, mentionsOnly ? deps.getLastWakeSeq(caller.id) : 0);
        const rawSince =
          typeof input.since === "number" && Number.isFinite(input.since)
            ? Math.max(0, Math.floor(input.since))
            : readFloor;
        const sinceSeq = Math.min(rawSince, latestSeq);

        // Race-free check: if matching posts already exist after sinceSeq, return immediately
        const immediate = checkPendingWakePosts(db, caller, sinceSeq, mentionsOnly);
        if (immediate.length > 0) {
          const maxSeq = immediate[immediate.length - 1].colony_seq;
          deps.recordWakeSeq(caller.id, maxSeq);
          if (!mentionsOnly) {
            db.advanceReadCursor(caller.id, maxSeq);
          }
          const blockedHandoff =
            caller.role === "coordinator" ? deps.blockedNoticeForPosts?.(caller.colony_id, immediate) : undefined;
          return toolJson({
            woken: true,
            ...(blockedHandoff ? { handoff: blockedHandoff } : {}),
            posts: immediate.map((p) => ({
              seq: p.colony_seq,
              channel: p.channel,
              author: p.author_name,
              text: p.body,
            })),
          });
        }

        // Park guard: prevent an agent from passing an unread board head as `since`
        // and sleeping right past unread matching posts between readFloor and sinceSeq.
        if (sinceSeq > readFloor) {
          const missed = checkPendingWakePosts(db, caller, readFloor, mentionsOnly);
          if (missed.length > 0) {
            const maxSeq = missed[missed.length - 1].colony_seq;
            deps.recordWakeSeq(caller.id, maxSeq);
            if (!mentionsOnly) {
              db.advanceReadCursor(caller.id, maxSeq);
            }
            const blockedHandoff =
              caller.role === "coordinator" ? deps.blockedNoticeForPosts?.(caller.colony_id, missed) : undefined;
            return toolJson({
              woken: true,
              ...(blockedHandoff ? { handoff: blockedHandoff } : {}),
              guard: "[board] new messages arrived before your requested `since`; read_board before waiting again.",
              posts: missed.map((p) => ({
                seq: p.colony_seq,
                channel: p.channel,
                author: p.author_name,
                text: p.body,
              })),
            });
          }
        }

        if (caller.role === "coordinator") {
          const members = db.listMembers(caller.colony_id, false);
          const nonCoord = members.filter(
            (m) => m.role !== "coordinator" && m.role !== "monitor" && m.role !== "narrator",
          );
          const anyWorking = nonCoord.some((m) => m.state === "working");
          const workers = nonCoord.filter((m) => m.role === "worker");
          const allWorkersDone = workers.length > 0 && workers.every((w) => w.track_status === "done");
          const openPlanUnits = db.getTaskCounts(caller.colony_id).open;
          if (allWorkersDone && openPlanUnits === 0 && !anyWorking && hasFreshVerifierPass(db, caller.colony_id, members)) {
            const unread = db
              .getPostsPage(caller.colony_id, sinceSeq, 50, "*")
              .posts.filter((p) => p.author_name !== caller.name);
            const latestPost = db.getLatestPost(caller.colony_id);
            const posts =
              unread.length > 0
                ? unread
                : latestPost && latestPost.author_name !== caller.name
                  ? [latestPost]
                  : [];
            if (posts.length > 0) {
              const maxSeq = posts[posts.length - 1].colony_seq;
              deps.recordWakeSeq(caller.id, maxSeq);
              db.advanceReadCursor(caller.id, maxSeq);
            }
            return toolJson({
              woken: true,
              handoff:
                'All colony members finished and @verifier posted PASS. Present the final summary to the user and call colony{action:"complete"}.',
              posts: posts.map((p) => ({
                seq: p.colony_seq,
                channel: p.channel,
                author: p.author_name,
                text: p.body,
              })),
            });
          }
        }

        // Re-check immediately before parking: an abort that arrived during
        // any await above must not mutate member wait state or park a waiter.
        if (signal?.aborted) return abortedResult();

        const prevWaiter = waiters.get(caller.id);
        if (prevWaiter) {
          waiters.delete(caller.id);
          prevWaiter.resolve({ posts: [], aborted: true });
        }

        const waitPromise = new Promise<{ posts: BoardPostRow[]; aborted?: boolean; handoff?: string }>(
          (resolveWait) => {
            if (signal?.aborted) {
              resolveWait({ posts: [], aborted: true });
              return;
            }
            const onAbort = () => {
              waiters.delete(caller.id);
              resolveWait({ posts: [], aborted: true });
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            waiters.set(caller.id, {
              sinceSeq,
              mentionsOnly,
              resolve: (res) => {
                signal?.removeEventListener("abort", onAbort);
                resolveWait(res);
              },
            });
          },
        );
        if (signal?.aborted) return abortedResult();

        db.setMemberWait(caller.id, mentionsOnly ? "mentions" : "any", sinceSeq);
        emitColonyChanged({ colonyId: caller.colony_id, reason: "member_state", handle: caller.name });
        if (caller.role !== "coordinator") {
          void deps.maybeWakeIdleCoordinator(caller.colony_id).catch((err) => {
            console.warn("[opencode-colony] coordinator wake error:", err);
          });
        }

        const waitResult = await waitPromise;

        const wokenPosts = waitResult.posts;
        if (wokenPosts.length > 0) {
          const maxSeq = wokenPosts[wokenPosts.length - 1].colony_seq;
          deps.recordWakeSeq(caller.id, maxSeq);
          if (!mentionsOnly) {
            db.advanceReadCursor(caller.id, maxSeq);
          }
        }

        return toolJson({
          woken: wokenPosts.length > 0,
          ...(waitResult.aborted ? { aborted: true } : {}),
          ...(waitResult.handoff ? { handoff: waitResult.handoff } : {}),
          posts: wokenPosts.map((p) => ({
            seq: p.colony_seq,
            channel: p.channel,
            author: p.author_name,
            text: p.body,
          })),
        });
      },
    });
  });
}
