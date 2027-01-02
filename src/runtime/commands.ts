import type { Plugin } from "@opencode/plugin";
import { listAvailableModels } from "../core/models.js";
import { COORDINATOR_PROTOCOL } from "../core/prompts.js";
import type { ColonyChangedEvent } from "../bridge/rpc.js";
import { isColonyReady, isWorkspaceConflictError, type ColonyBoardDB } from "../storage/db.js";
import type { MemberRow } from "../types.js";
import {
  createStandaloneSessionLifecycleContext,
  isSessionLifecycleSupersededError,
  isSessionLifecycleTimeoutError,
  SessionLifecycleSupersededError,
  type SessionHostCall,
  type SessionLifecycleContext,
} from "./session-lifecycle.js";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

export interface ColonyCommandsDeps {
  db: ColonyBoardDB;
  stallTimeoutMs: number;
  exitedSessionColony: Map<string, string>;
  getRpcHandlers: () => Record<string, (args?: Record<string, unknown>) => Promise<unknown>> | undefined;
  ensureCoordinator: (sessionId: string, title?: string, objective?: string) => Promise<{ colonyId: string; coordinator: MemberRow }>;
  dispatchColonyPrompt?: (
    colonyId: string,
    args: { sessionID: string; text: string; delivery?: "queue" | "steer" },
  ) => Promise<unknown>;
  withSessionLifecycleLock?: <T>(
    sessionId: string,
    fn: (lifecycle: SessionLifecycleContext) => Promise<T>,
    opts?: { allowLiveTakeover?: boolean },
  ) => Promise<T>;
  hostCall?: SessionHostCall;
  reconcileSessionHostState?: (sessionId: string) => Promise<void>;
  restoreCoordinatorSessionModel?: (
    sessionId: string,
    colonyId?: string,
    lifecycle?: SessionLifecycleContext,
  ) => Promise<void>;
  getActiveToolCount?: (sessionId: string) => number;
  resolveWaiterAborted?: (memberId: string) => void;
  cancelQuotaAutoResume?: (memberId: string, resetAttempts?: boolean) => void;
  emitColonyChanged: (event: ColonyChangedEvent) => void;
}

export async function registerColonyCommands(ctx: Context, deps: ColonyCommandsDeps): Promise<void> {
  const { db, stallTimeoutMs, exitedSessionColony, ensureCoordinator, emitColonyChanged } = deps;
  const hostCall: SessionHostCall =
    deps.hostCall ?? ((_operation, call) => call(new AbortController().signal));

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
    // Never reclaim a colony whose coordinator initialization is still pending
    // or durably failed/fenced: permissions were never confirmed, and another
    // live process may still be initializing it.
    const targetColony = db.getColony(colonyId);
    if (!targetColony || !isColonyReady(targetColony)) {
      return {
        ok: false,
        reason: `colony '${colonyId}' coordinator initialization is in progress or incomplete (permissions not confirmed)`,
      };
    }
    const liveMembers = db.listMembers(colonyId, false);
    // The coordinator's own `working` state is not a signal: nothing transitions it
    // when its session disappears, so stale rows would never be reclaimable. The
    // coordinator is instead protected by the idle threshold below.
    // Non-coordinator `working` rows block reclaim unless every one of them has zero
    // active tool calls and has been inactive for at least `zombieThresholdMs`.
    const zombieThresholdMs = Math.max(stallTimeoutMs * 2, 120_000);
    const now = Date.now();
    const workingMembers = liveMembers.filter((m) => m.role !== "coordinator" && m.state === "working");
    for (const workingMember of workingMembers) {
      const activeTools = workingMember.session_id ? (deps.getActiveToolCount?.(workingMember.session_id) ?? 0) : 0;
      const inactiveMs = now - (workingMember.last_active_at ?? 0);
      if (activeTools > 0 || inactiveMs < zombieThresholdMs) {
        return {
          ok: false,
          reason:
            activeTools > 0
              ? `a worker ('${workingMember.name}') is still working (${activeTools} active tool call${activeTools === 1 ? "" : "s"})`
              : `a worker ('${workingMember.name}') is still working (inactive ${Math.round(inactiveMs / 1000)}s < ${Math.round(zombieThresholdMs / 1000)}s zombie threshold)`,
        };
      }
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
      deps.resolveWaiterAborted?.(member.id);
      deps.cancelQuotaAutoResume?.(member.id, true);
      db.setMemberState(member.id, "killed");
    }
    db.releaseAllLocksForColony(colonyId);
    db.setColonyStatus(colonyId, "interrupted");
    // Expire the reclaimed colony's desired snapshots (identity-fenced), and
    // clear the coordinator session's host permissions under the fenced
    // lifecycle lock; dirty is cleared only after verified host clear.
    const coordSessionId = blocking.coordinator?.session_id ?? undefined;
    try {
      db.expireSessionLifecycleDesiredForColony(colonyId, {
        markCoordinatorDirty: Boolean(coordSessionId),
      });
    } catch (expireErr) {
      console.warn("[opencode-colony] Failed to expire orphaned colony desired state:", expireErr);
    }
    if (coordSessionId) {
      const markOrphanDirty = () => {
        try {
          db.markSessionLifecycleDirtyOrRetry(coordSessionId);
        } catch {
          // Pending registry still fails closed.
        }
        void deps.reconcileSessionHostState?.(coordSessionId).catch(() => {});
      };
      try {
        if (deps.withSessionLifecycleLock) {
          await deps.withSessionLifecycleLock(
            coordSessionId,
            async (lifecycle) => {
              const activeNow = db.getActiveMemberBySession(coordSessionId);
              if (activeNow && activeNow.colony_id !== colonyId) return;
              if (!lifecycle.setDesired({ colonyId: null, permissions: [], model: null })) {
                throw new SessionLifecycleSupersededError(coordSessionId, "orphan reclaim cleanup");
              }
              await lifecycle.mutate("session.update", (signal) =>
                ctx.session.update({ sessionID: coordSessionId, permissions: [] }, { signal }),
              );
              await lifecycle.reconcile();
            },
            { allowLiveTakeover: false },
          );
        } else {
          await ctx.session.update({ sessionID: coordSessionId, permissions: [] });
          try {
            db.markSessionLifecycleDirtyOrRetry(coordSessionId);
          } catch {
            // Pending registry still fails closed.
          }
          await deps.reconcileSessionHostState?.(coordSessionId);
        }
      } catch (cleanupErr) {
        if (!isSessionLifecycleSupersededError(cleanupErr)) {
          markOrphanDirty();
        }
      }
    }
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
    const rpcHandlersRef = deps.getRpcHandlers();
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
      const cleanup = async (lifecycle: SessionLifecycleContext) => {
        // Never strip a colony that concurrently started in this session.
        if (db.getActiveMemberBySession(sessionID)) {
          throw new Error("A colony is active in this session; complete it instead.");
        }
        if (!lifecycle.setDesired({ colonyId: null, permissions: [], model: null })) {
          throw new SessionLifecycleSupersededError(sessionID, "session exit cleanup");
        }
        // Host/reconcile/DB failures propagate (only superseded is benign). A
        // rejected permissions clear leaves desired=[] with host permissions
        // possibly leaked, so mark dirty for durable retry/recovery.
        try {
          await lifecycle.mutate("session.update", (signal) =>
            ctx.session.update({ sessionID, permissions: [] }, { signal }),
          );
        } catch (clearErr) {
          if (!isSessionLifecycleSupersededError(clearErr)) {
            try {
              db.markSessionLifecycleDirtyOrRetry(sessionID);
            } catch {
              // Pending registry still fails closed.
            }
          }
          throw clearErr;
        }
        const latestForRestore = db.getLatestMemberBySession(sessionID);
        await deps.restoreCoordinatorSessionModel?.(sessionID, latestForRestore?.colony_id, lifecycle);
        if (db.getSessionLifecycleState(sessionID)?.host_state_dirty) {
          await lifecycle.reconcile();
        }
        lifecycle.assertCurrent("session exit event");
        // Exit marker only after every host/desired step succeeded.
        exitedSessionColony.set(sessionID, "*");
        emitColonyChanged({ colonyId: "", reason: "session_exited", handle: sessionID, summary: "Exited Colony mode" });
      };
      try {
        if (deps.withSessionLifecycleLock) {
          await deps.withSessionLifecycleLock(sessionID, cleanup);
        } else {
          await cleanup(createStandaloneSessionLifecycleContext(sessionID, hostCall));
        }
      } catch (err) {
        if (isSessionLifecycleSupersededError(err)) {
          // A replacement lifecycle operation took over this session; the
          // stale cleanup was reconciled to the successor's state.
          return;
        }
        await ctx.session.synthetic({
          sessionID,
          text: `[colony] Could not exit Colony mode: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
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

        let initialized: { colonyId: string; coordinator: MemberRow } | undefined;
        try {
          // Clear stale rows owned by dead processes before touching coordinator
          // state. Startup already reclaimed rows from a previous plugin instance;
          // rows left here are handled by the orphan-reclaim path below, which
          // checks liveness. DB errors here fail the start without reclamation.
          db.reconcileStaleColoniesOnStartup();
          initialized = await ensureCoordinator(invocation.sessionID, cleanTitle, cleanObjective);
        } catch (err) {
          const failure = err instanceof Error ? err.message : String(err);
          // Only a positively identified workspace-conflict error may trigger
          // orphan reclamation. DB failures (including SQLITE_BUSY), readiness
          // lookup errors, lifecycle timeouts and all other failures return
          // the start failure immediately with no interrupt/retry/dispatch.
          if (!isWorkspaceConflictError(err)) {
            await sendColonyStartFailure(invocation.sessionID, undefined, failure);
            return;
          }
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
            initialized = await ensureCoordinator(invocation.sessionID, cleanTitle, cleanObjective);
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
        if (!initialized) return;

        // Fresh authoritative dispatch-readiness check immediately before the
        // tracked dispatch (no await between this check and registration):
        // completion, failed/fenced init, missing live coordinator, or dirty
        // unconfirmed host state may have raced initialization.
        const readiness = db.getColonyDispatchReadiness(initialized.colonyId);
        if (!readiness.ready) {
          await sendColonyStartFailure(
            invocation.sessionID,
            undefined,
            `colony '${initialized.colonyId}' is not ready (${readiness.reason}); refusing to dispatch the coordinator prompt`,
          );
          return;
        }
        const promptArgs = {
          sessionID: invocation.sessionID,
          text: `${COORDINATOR_PROTOCOL}\n\nUser request:\n${text}`,
          delivery: invocation.delivery,
        };
        if (deps.dispatchColonyPrompt) {
          await deps.dispatchColonyPrompt(initialized.colonyId, promptArgs);
        } else {
          await ctx.session.prompt(promptArgs);
        }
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
}
