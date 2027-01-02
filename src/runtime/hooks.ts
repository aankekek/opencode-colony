import type { Plugin } from "@opencode/plugin";
import { formatModelSpec } from "../core/models.js";
import {
  evaluateActionForMember,
  evaluateActionForUnregisteredSession,
  looksLikeWriteTool,
  SHELL_TOOLS,
  WRITE_TOOLS,
} from "../core/policy.js";
import { extractTargetPaths, tightenEffect } from "../core/security.js";
import type { ColonyChangedEvent } from "../bridge/rpc.js";
import { isColonyDispatchReadyFor, type ColonyBoardDB } from "../storage/db.js";
import type { CachedCall, MemberRow, PendingKillCleanupEntry, PluginOptions } from "../types.js";
import { cleanupMemberWorkspace } from "../workspace/workspace.js";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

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

export interface PolicyHooksDeps {
  db: ColonyBoardDB;
  canonicalWorkspaceRoot: string;
  getEffectiveOptions: () => PluginOptions;
  debugHooks: boolean;
  hookDebugLogPath: string;
  logDebug: (filePath: string, record: Record<string, unknown>) => void;
  pendingCalls: Map<string, CachedCall>;
  cachePendingCall: (callId: string, entry: CachedCall) => void;
  incrementActiveTool: (sessionId: string, callId?: string) => void;
  isDbClosed?: () => boolean;
}

export async function registerPolicyHooks(
  serve: (register: (c: Context) => Promise<unknown>) => Promise<void>,
  deps: PolicyHooksDeps,
): Promise<void> {
  const {
    db,
    canonicalWorkspaceRoot,
    getEffectiveOptions,
    debugHooks,
    hookDebugLogPath,
    logDebug,
    pendingCalls,
    cachePendingCall,
    incrementActiveTool,
    isDbClosed = () => false,
  } = deps;

  // Stale child-session guard: a non-coordinator session whose latest
  // membership is killed, or belongs to a completed/interrupted colony,
  // must not execute write/shell tools even when no colony is active
  // anymore (e.g. a queued opening prompt accepted by the host after
  // completion returned). Coordinator sessions are exempt: the same
  // session legitimately starts the next colony after completion.
  const terminatedChildMember = (sessionId?: string): MemberRow | undefined => {
    if (!sessionId) return undefined;
    const member = db.getLatestMemberBySession(sessionId);
    if (!member || member.role === "coordinator") return undefined;
    if (member.state === "killed") return member;
    const colony = db.getColony(member.colony_id);
    if (colony && (colony.status === "completed" || colony.status === "interrupted")) return member;
    return undefined;
  };

  // -----------------------------------------------------------------------
  // 3. Tool Execute Hook (Call-ID Cache + Defense-in-Depth)
  // -----------------------------------------------------------------------
  await serve((c) => c.tool.hook("execute.before", async (event) => {
    if (isDbClosed()) return;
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

    const stale = terminatedChildMember(event.sessionID);
    if (
      stale &&
      (WRITE_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName) || looksLikeWriteTool(toolName))
    ) {
      throw new Error(
        `[COLONY] Blocked '${toolName}': @${stale.name} belongs to a terminated colony and may no longer execute.`,
      );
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
      if (isKnownWrite || isKnownShell) incrementActiveTool(event.sessionID, event.id);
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
    if (isKnownWrite || isKnownShell) incrementActiveTool(event.sessionID, event.id);
  }));

  // -----------------------------------------------------------------------
  // 4. Permission Evaluate Hook (In-Place Mutation)
  // -----------------------------------------------------------------------
  await serve((c) => c.permission.hook("evaluate", async (event) => {
    if (isDbClosed()) return;
    const action = String(event.action ?? "").toLowerCase();
    if (action !== "edit" && action !== "shell" && action !== "external_directory") return;

    const effectBefore = event.effect;
    const staleSource = event.source as { id?: string } | undefined;
    const staleCallId = typeof staleSource?.id === "string" ? staleSource.id : undefined;
    const staleCached = staleCallId ? pendingCalls.get(staleCallId) : undefined;
    const stale = terminatedChildMember(event.sessionID || staleCached?.sessionID);
    if (stale) {
      event.effect = tightenEffect(event.effect, "deny");
      event.message = `[COLONY] Blocked '${action}': @${stale.name} belongs to a terminated colony and may no longer execute.`;
      return;
    }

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
          let colonyReadyForOverride = false;
          if (action === "shell" && overrideShell) {
            try {
              colonyReadyForOverride =
                typeof db.getColonyDispatchReadiness === "function"
                  ? db.getColonyDispatchReadiness(member.colony_id).ready
                  : isColonyDispatchReadyFor(db, member.colony_id, colony);
            } catch {
              colonyReadyForOverride = false;
            }
          }
          if (
            action === "shell" &&
            overrideShell &&
            colonyReadyForOverride &&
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
    if (isDbClosed()) return;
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
}

export interface EventStreamConsumerDeps {
  db: ColonyBoardDB;
  debugEvents: boolean;
  eventDebugLogPath: string;
  logDebug: (filePath: string, record: Record<string, unknown>) => void;
  pendingCalls: Map<string, CachedCall>;
  decrementActiveTool: (sessionId: string, callId?: string) => void;
  clearActiveTools: (sessionId: string) => void;
  cancelQuotaAutoResume: (memberId: string, resetAttempts?: boolean) => void;
  scheduleQuotaAutoResume: (member: MemberRow, rawError: unknown) => void;
  isQuotaOrRateLimitError: (raw: unknown) => boolean;
  emitColonyChanged: (event: ColonyChangedEvent) => void;
  maybeWakePendingMember: (memberId: string) => Promise<boolean>;
  maybeWakeIdleCoordinator: (colonyId: string) => Promise<void>;
  resolveWaiterAborted: (memberId: string) => void;
  isDbClosed?: () => boolean;
  /** Repo root used to clean up an isolated workspace when a session is deleted externally. Optional for direct unit-test callers. */
  canonicalWorkspaceRoot?: string;
  /** Colony data directory used to validate provisioned checkout roots during cleanup. */
  dataDir?: string;
  /** Deferred kill cleanups keyed by member id; a deleted session drains its entry instead of leaving the timer to fire later. Optional for direct unit-test callers. */
  pendingKillCleanup?: Map<string, PendingKillCleanupEntry>;
}

// -----------------------------------------------------------------------
// 6. Event Stream Consumer
// -----------------------------------------------------------------------
export function startEventStreamConsumer(
  ctx: Context,
  deps: EventStreamConsumerDeps,
): { abortController: AbortController } {
  const {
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
    maybeWakePendingMember,
    maybeWakeIdleCoordinator,
    resolveWaiterAborted,
    isDbClosed = () => false,
    canonicalWorkspaceRoot,
    dataDir,
    pendingKillCleanup,
  } = deps;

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
    while (!abortController.signal.aborted && !isDbClosed()) {
      let receivedEvent = false;
      try {
        const stream = ctx.event.subscribe({ signal: abortController.signal });
        for await (const rawEvent of stream) {
          if (abortController.signal.aborted || isDbClosed()) break;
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
              decrementActiveTool(sessionId, typeof data.id === "string" ? data.id : undefined);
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

            let member = db.getActiveMemberBySession(sessionId);
            if (!member && eventType === "session.deleted") {
              // A member killed with a deferred cleanup is already in state
              // 'killed', so the active lookup above misses it — yet its
              // pendingKillCleanup timer and workspace still need draining
              // when its session is finally deleted. Fall back to the latest
              // row for the session, restricted to still-active colonies.
              // Every step in the session.deleted branch is idempotent, so
              // re-running it for an already-settled member is harmless.
              const latest =
                typeof db.getLatestMemberBySession === "function"
                  ? db.getLatestMemberBySession(sessionId)
                  : undefined;
              if (latest) {
                const colony =
                  typeof db.getColony === "function" ? db.getColony(latest.colony_id) : undefined;
                if (colony && (colony.status === "running" || colony.status === "completing")) {
                  member = latest;
                }
              }
            }
            if (!member) continue;

            if (eventType === "session.status") {
              const statusObj = data.status as { type?: string; message?: string } | undefined;
              if (statusObj?.type === "idle") {
                if (member.paused_quota === 1 || member.state === "stopped") continue;
                cancelQuotaAutoResume(member.id, true);
                if (db.setMemberState(member.id, "waiting", { activity: null, pausedQuota: false })) {
                  emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                }
                const rewoke = await maybeWakePendingMember(member.id);
                if (!rewoke) {
                  await maybeWakeIdleCoordinator(member.colony_id);
                }
              } else if (statusObj?.type === "busy") {
                cancelQuotaAutoResume(member.id, false);
                if (db.setMemberState(member.id, "working", { pausedQuota: false })) {
                  emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                }
              } else if (statusObj?.type === "retry") {
                if (isQuotaOrRateLimitError(statusObj.message ?? data)) {
                  if (
                    db.setMemberState(member.id, "waiting", {
                      activity: null,
                      error: "Quota/rate limit reached",
                      pausedQuota: true,
                    })
                  ) {
                    emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
                  }
                  scheduleQuotaAutoResume(member, statusObj.message ?? data);
                }
              }
            } else if (eventType === "session.execution.started") {
              cancelQuotaAutoResume(member.id, false);
              if (db.setMemberState(member.id, "working", { pausedQuota: false })) {
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
            } else if (eventType === "session.execution.succeeded") {
              cancelQuotaAutoResume(member.id, true);
              if (db.setMemberState(member.id, "waiting", { activity: null, pausedQuota: false })) {
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
              const rewoke = await maybeWakePendingMember(member.id);
              if (!rewoke) {
                await maybeWakeIdleCoordinator(member.colony_id);
              }
            } else if (eventType === "session.idle") {
              if (member.paused_quota === 1 || member.state === "stopped") continue;
              cancelQuotaAutoResume(member.id, true);
              if (db.setMemberState(member.id, "waiting", { activity: null, pausedQuota: false })) {
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
              const rewoke = await maybeWakePendingMember(member.id);
              if (!rewoke) {
                await maybeWakeIdleCoordinator(member.colony_id);
              }
            } else if (eventType === "session.execution.interrupted") {
              cancelQuotaAutoResume(member.id, true);
              if (db.setMemberState(member.id, "stopped", { activity: null })) {
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
            } else if (eventType === "session.execution.failed") {
              const isQuota = isQuotaOrRateLimitError(data.error ?? data);
              const rawError = data.error;
              const errorMessage = typeof rawError === "string"
                ? rawError
                : rawError && typeof rawError === "object"
                  ? String(
                      (rawError as { message?: unknown; data?: { message?: unknown }; name?: unknown }).message ??
                      (rawError as { data?: { message?: unknown } }).data?.message ??
                      (rawError as { name?: unknown }).name ??
                      JSON.stringify(rawError),
                    )
                  : String(rawError ?? "Execution failed");
              if (
                db.setMemberState(member.id, "waiting", {
                  activity: null,
                  error: isQuota ? "Quota/rate limit reached" : errorMessage,
                  pausedQuota: isQuota,
                })
              ) {
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
              if (isQuota) {
                scheduleQuotaAutoResume(member, data.error ?? data);
              }
            } else if (eventType === "session.step.started") {
              db.incrementMemberSteps(member.id, "Thinking...", "thinking");
            } else if (eventType === "session.tool.called") {
              const toolLabel = pendingCalls.get(String(data.id))?.tool ?? String(data.tool ?? "tool");
              db.incrementMemberSteps(member.id, `Running ${toolLabel}`, "tool");
            } else if (eventType === "session.deleted") {
              cancelQuotaAutoResume(member.id, true);
              const stateChanged = db.setMemberState(member.id, "killed");
              // Same teardown as an explicit kill: reopen assigned plan units
              // (assigned -> open) so a replacement can claim them, instead of
              // leaving them stranded on a member whose session is gone.
              try {
                db.releaseTasksForMember(member.id);
              } catch (err) {
                console.warn("[opencode-colony] Failed to release plan units for deleted-session member:", err);
              }
              resolveWaiterAborted(member.id);
              db.releaseLocksForMember(member.id);
              // Drain any deferred kill cleanup for this member: cancel its
              // timer so it cannot fire (and re-release locks / re-clean the
              // workspace) after this handler has already settled everything.
              const pendingKill = pendingKillCleanup?.get(member.id);
              if (pendingKill) {
                if (pendingKill.timer) clearTimeout(pendingKill.timer);
                pendingKillCleanup?.delete(member.id);
                // Drain the deferred entry's own callbacks as well as the
                // direct teardown above/below. All of these are idempotent
                // (lock rows already deleted, workspace already removed), so
                // running both paths guarantees nothing is left whichever
                // wiring a caller used.
                try {
                  pendingKill.releaseLocks();
                } catch (err) {
                  console.warn("[opencode-colony] Deferred lock release failed for deleted-session member:", err);
                }
                try {
                  pendingKill.cleanupWorkspace();
                } catch (err) {
                  console.warn("[opencode-colony] Deferred workspace cleanup failed for deleted-session member:", err);
                }
              }
              // Clean up the isolated workspace now that the session (and any
              // tool it was running) is gone. `inherit` has no workspace to
              // remove; cleanupMemberWorkspace is idempotent on a missing dir.
              if (member.workspace_mode !== "inherit" && canonicalWorkspaceRoot !== undefined) {
                try {
                  const res = cleanupMemberWorkspace({
                    mode: member.workspace_mode,
                    dir: member.workspace_dir,
                    dataDir,
                    colonyId: member.colony_id,
                    memberName: member.name,
                    branch: member.workspace_branch,
                    repoRoot: canonicalWorkspaceRoot,
                  });
                  if (res && !res.ok) {
                    console.warn(
                      `[opencode-colony] Workspace cleanup failed for deleted-session member @${member.name}: ${res.error ?? "workspace cleanup failed"}`,
                    );
                  }
                } catch (err) {
                  console.warn("[opencode-colony] Failed to clean up workspace for deleted-session member:", err);
                }
              }
              if (stateChanged) {
                emitColonyChanged({ colonyId: member.colony_id, reason: "member_state", handle: member.name });
              }
              // If this was the last working member, a parked/idle coordinator
              // must be woken or it can stall forever waiting for work that
              // will never report back. The coordinator's own deletion has no
              // coordinator left to wake.
              if (member.role !== "coordinator") {
                try {
                  await maybeWakeIdleCoordinator(member.colony_id);
                } catch (err) {
                  console.warn("[opencode-colony] Failed to wake idle coordinator after session.deleted:", err);
                }
              }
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
        if (abortController.signal.aborted || isDbClosed()) break;
        console.warn("[opencode-colony] Event stream error, resubscribing:", err);
        await sleepAbortable(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5000);
      }
    }
  })();

  return { abortController };
}
