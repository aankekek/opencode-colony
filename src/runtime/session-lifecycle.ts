import { randomUUID } from "node:crypto";
import type { ColonyBoardDB, SessionLifecycleLease, SessionLifecycleStateRow } from "../storage/db.js";
import { isColonyReady } from "../storage/db.js";
import type { ModelSelection } from "../types.js";

export const DEFAULT_SESSION_LIFECYCLE_TIMEOUT_MS = 5_000;
export const DEFAULT_SESSION_LIFECYCLE_LEASE_MS = 300;

export class SessionLifecycleTimeoutError extends Error {
  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`[COLONY] ${operation} timed out after ${timeoutMs}ms`);
    this.name = "SessionLifecycleTimeoutError";
  }
}

export function isSessionLifecycleTimeoutError(err: unknown): err is SessionLifecycleTimeoutError {
  return err instanceof SessionLifecycleTimeoutError;
}

export class SessionLifecycleSupersededError extends Error {
  constructor(
    readonly sessionId: string,
    readonly operation: string,
  ) {
    super(`[COLONY] ${operation} was superseded by a newer lifecycle operation for this session`);
    this.name = "SessionLifecycleSupersededError";
  }
}

export function isSessionLifecycleSupersededError(err: unknown): err is SessionLifecycleSupersededError {
  return err instanceof SessionLifecycleSupersededError;
}

const SESSION_LIFECYCLE_FAULT = Symbol("colonySessionLifecycleFault");

/**
 * Tag an error as a lifecycle state/DB/reconciliation fault (not a plain host
 * call rejection and not a benign superseded outcome). Callers must propagate
 * these as failures instead of treating them as best-effort host errors.
 */
export function markSessionLifecycleFault<T>(err: T): T {
  if (typeof err === "object" && err !== null) {
    try {
      (err as Record<symbol, unknown>)[SESSION_LIFECYCLE_FAULT] = true;
    } catch {
      // Non-extensible error object: cannot tag; propagate as-is.
    }
  }
  return err;
}

export function isSessionLifecycleFaultError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as Record<symbol, unknown>)[SESSION_LIFECYCLE_FAULT] === true
  );
}

export type SessionHostCall = <T>(operation: string, call: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export interface SessionLifecycleDesiredState {
  colonyId: string | null;
  permissions: unknown[] | null;
  model: ModelSelection | null;
}

export interface SessionLifecycleContext {
  sessionId: string;
  lease: SessionLifecycleLease | null;
  /** Bounded non-mutating host call. */
  read<T>(operation: string, call: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * Fenced host mutation: refreshes/checks the durable cross-process lease
   * before issuing, and revalidates the fencing epoch after settlement. EVERY
   * settlement (resolve, reject, or a late resolve/reject after timeout) that
   * cannot be confirmed under the current epoch is handled as uncertain:
   * host state is marked dirty and reconciled to the current desired state
   * before the caller is told the outcome (or in the background for late
   * settlements, with dirty state staying fail-closed meanwhile).
   */
  mutate<T>(operation: string, call: (signal: AbortSignal) => Promise<T>): Promise<T>;
  setDesired(desired: SessionLifecycleDesiredState): boolean;
  clearDesiredIfColony(colonyId: string): boolean;
  getDesired(): SessionLifecycleDesiredState | null;
  /**
   * Reconcile the session host state to its durable desired state under the
   * CURRENTLY HELD lease (no second lease acquisition). If the lease is
   * superseded mid-pass, compensation re-acquires a fresh lease and reconciles
   * to the current desired state before SessionLifecycleSupersededError is
   * thrown; an impossible compensation surfaces as a non-benign fault error.
   * `skipModel` lets a caller allow skipping the redundant switchModel CALL
   * only when a host read-back verifies the current host model already equals
   * the desired model; verification itself is never skipped.
   */
  reconcile(opts?: { skipModel?: boolean }): Promise<void>;
  assertCurrent(operation?: string): void;
}

export function createStandaloneSessionLifecycleContext(
  sessionId: string,
  hostCall: SessionHostCall,
): SessionLifecycleContext {
  return {
    sessionId,
    lease: null,
    read: (operation, call) => hostCall(operation, call),
    mutate: (operation, call) => hostCall(operation, call),
    setDesired: () => true,
    clearDesiredIfColony: () => true,
    getDesired: () => null,
    reconcile: async () => {},
    assertCurrent: () => {},
  };
}

export interface SessionLifecycleCoordinatorOptions {
  db?: ColonyBoardDB;
  instanceId?: string;
  leaseTtlMs?: number;
  host?: {
    updatePermissions: (sessionId: string, permissions: unknown[], signal: AbortSignal) => Promise<unknown>;
    switchModel: (sessionId: string, model: ModelSelection, signal: AbortSignal) => Promise<unknown>;
    /**
     * Read the current host model (bounded read). When absent, reconciliation
     * cannot verify a model skip and always performs the switch call.
     */
    readModel?: (sessionId: string, signal: AbortSignal) => Promise<ModelSelection | null>;
  };
  /**
   * Derive a durable desired snapshot from the session's current colony
   * membership for sessions that have never recorded one (legacy colonies,
   * worker/verifier/monitor/narrator sessions spawned without a snapshot).
   * Invoked before the first fenced mutation on such a session so a later
   * reconcile never treats the session as an exited session and strips its
   * live permissions. Returns null when no safe snapshot can be derived.
   */
  deriveDesired?: (sessionId: string) => SessionLifecycleDesiredState | null;
}

/**
 * Serializes per-session lifecycle mutations (coordinator init / exit cleanup,
 * live policy/model changes) both in-process and across plugin instances /
 * processes sharing the SQLite DB, and bounds the host calls they make while
 * holding the lock.
 *
 * Cross-process exclusion is a durable per-session lease row with a monotonic
 * fencing epoch. Live holders heartbeat-renew their lease while awaiting host
 * calls, so a live (heartbeating) holder is NEVER stolen by reconciliation or
 * explicit lifecycle operations; waiters wait a bounded budget and fail closed
 * (retryable) instead. Only an expired lease can be taken over (incrementing
 * the epoch); a zero-work speculative takeover hands back the previous
 * holder's exact epoch/token so its continuation stays valid.
 *
 * Every fenced host mutation and every reconciliation step revalidates the
 * epoch after settlement. An uncertain stale outcome (stale resolve, stale
 * reject, or any late settlement after timeout) marks host readiness dirty and
 * reconciles to the current desired state; dirty is cleared only after a
 * complete reconcile pass verified that the desired state is unchanged, still
 * belongs to an eligible (durably ready) colony (or the exited state), and
 * every host mutation succeeded under the same lease epoch.
 */
export function createSessionLifecycleCoordinator(
  timeoutMs = DEFAULT_SESSION_LIFECYCLE_TIMEOUT_MS,
  opts: SessionLifecycleCoordinatorOptions = {},
) {
  const db = opts.db;
  const instanceId = opts.instanceId ?? `pid-${process.pid}`;
  const leaseTtlMs =
    typeof opts.leaseTtlMs === "number" && Number.isFinite(opts.leaseTtlMs) && opts.leaseTtlMs > 0
      ? opts.leaseTtlMs
      : Math.max(50, Math.min(timeoutMs, DEFAULT_SESSION_LIFECYCLE_LEASE_MS));
  const heartbeatIntervalMs = Math.max(10, Math.floor(leaseTtlMs / 3));
  const host = opts.host;
  const sessionLifecycleLocks = new Map<string, Promise<void>>();
  // Background compensations scheduled by late/stale settlements. Tracked so
  // shutdown/tests can drain them before closing the shared DB.
  const backgroundTasks = new Set<Promise<unknown>>();
  const trackBackground = (task: Promise<unknown>): void => {
    const tracked = task.then(
      () => {},
      () => {},
    ).finally(() => {
      backgroundTasks.delete(tracked);
    });
    backgroundTasks.add(tracked);
  };
  const drainBackgroundWork = async (): Promise<void> => {
    while (backgroundTasks.size > 0) {
      await Promise.allSettled(Array.from(backgroundTasks));
    }
  };

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const rawHostCall: SessionHostCall = async (operation, call) => {
    const controller = new AbortController();
    const timeoutError = new SessionLifecycleTimeoutError(operation, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError);
        reject(timeoutError);
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      const pending = Promise.resolve().then(() => call(controller.signal));
      return await Promise.race([pending, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  function startLeaseHeartbeat(sessionId: string, lease: SessionLifecycleLease): () => void {
    if (!db) return () => {};
    const timer = setInterval(() => {
      try {
        // Conditional on token: a superseded holder cannot renew someone
        // else's lease. A single failed tick during a transient foreign
        // (speculative) hold MUST NOT permanently stop the heartbeat: keep
        // retrying on the tick loop while this operation is still running and
        // stop only when the operation settles/releases (stopHeartbeat).
        const currentEpoch = db.getSessionLifecycleLeaseCurrentEpoch(sessionId, lease.token);
        if (currentEpoch === null) return;
        if (currentEpoch > lease.epoch) lease.epoch = currentEpoch;
        db.refreshSessionLifecycleLease(sessionId, lease.token, lease.epoch, leaseTtlMs);
      } catch (err) {
        console.warn("[opencode-colony] Failed to heartbeat session lifecycle lease:", err);
      }
    }, heartbeatIntervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Sync an in-memory lease epoch with the durable high-water epoch for its
   * token (a speculative hand-back can advance the epoch without changing the
   * holder token). Returns false when the token no longer owns the lease.
   * Throws a lifecycle fault on DB errors.
   */
  function syncLeaseEpoch(sessionId: string, lease: SessionLifecycleLease): boolean {
    if (!db) return true;
    try {
      const currentEpoch = db.getSessionLifecycleLeaseCurrentEpoch(sessionId, lease.token);
      if (currentEpoch === null) return false;
      if (currentEpoch > lease.epoch) lease.epoch = currentEpoch;
      return true;
    } catch (err) {
      throw markSessionLifecycleFault(err);
    }
  }

  async function acquireDurableLease(
    sessionId: string,
    operation: string,
    colonyId?: string | null,
    opts?: {
      /** Reconcile: wait for a live (heartbeating) holder instead of stealing it. */
      waitForLiveHolderMs?: number;
      /** Retained for API compatibility; live leases are never stolen. */
      allowLiveTakeover?: boolean;
    },
  ): Promise<SessionLifecycleLease | null> {
    if (!db) return null;
    const token = `${instanceId}:${process.pid}:${randomUUID()}`;
    // Wait budget covers the worst-case legitimate holder operation: a
    // heartbeat-renewed live holder is never stolen, so an explicit takeover
    // waits for it to release/expire and fails closed (retryable timeout) only
    // after this bounded budget.
    const waitBudgetMs = Math.max(timeoutMs * 2 + leaseTtlMs * 2, 2_000);
    const startedAt = Date.now();
    for (;;) {
      if (opts?.waitForLiveHolderMs) {
        const current = db.getSessionLifecycleState(sessionId);
        if (
          current?.lease_token &&
          Number(current.lease_expires_at) + opts.waitForLiveHolderMs > Date.now()
        ) {
          if (Date.now() - startedAt >= waitBudgetMs) {
            throw new SessionLifecycleTimeoutError(`session lifecycle lease (${operation})`, waitBudgetMs);
          }
          await sleep(10);
          continue;
        }
      }
      const lease = db.tryAcquireSessionLifecycleLease({
        sessionId,
        token,
        operation,
        colonyId: colonyId ?? null,
        pid: process.pid,
        instanceId,
        ttlMs: leaseTtlMs,
        // Live (heartbeating) leases are never taken over; only an expired
        // lease can be acquired (monotonic epoch increment on real takeover).
        allowLiveTakeover: false,
      });
      if (lease) return lease;
      if (Date.now() - startedAt >= waitBudgetMs) {
        throw new SessionLifecycleTimeoutError(`session lifecycle lease (${operation})`, waitBudgetMs);
      }
      await sleep(10);
    }
  }

  function parseDesiredModel(raw: string | null): ModelSelection | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ModelSelection> | null;
      if (parsed && typeof parsed.providerID === "string" && typeof parsed.id === "string") {
        return {
          providerID: parsed.providerID,
          id: parsed.id,
          ...(typeof parsed.variant === "string" ? { variant: parsed.variant } : {}),
        };
      }
    } catch {
      // Malformed desired model: leave as unknown; do not invent one.
    }
    return null;
  }

  function parseDesiredPermissions(raw: string | null): unknown[] | null {
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function desiredFromState(state: SessionLifecycleStateRow): SessionLifecycleDesiredState {
    return {
      colonyId: state.desired_colony_id ?? null,
      permissions: parseDesiredPermissions(state.desired_permissions_json),
      model: parseDesiredModel(state.desired_model_json),
    };
  }

  function markDirtyBestEffort(sessionId: string): void {
    if (!db) return;
    // Never silently lose the fail-closed signal: the DB helper retains an
    // in-process pending trigger and retries when the write fails (SQLITE_BUSY).
    try {
      db.markSessionLifecycleDirtyOrRetry(sessionId);
    } catch (err) {
      console.warn("[opencode-colony] Failed to mark session host state dirty:", err);
    }
  }

  function sameModelSelection(a: ModelSelection, b: ModelSelection): boolean {
    return (
      a.providerID === b.providerID &&
      a.id === b.id &&
      (a.variant ?? undefined) === (b.variant ?? undefined)
    );
  }

  type ReconcileTarget =
    | { kind: "apply"; version: number; permissions: unknown[]; model: ModelSelection | null }
    | { kind: "expire"; version: number; colonyId: string };

  /**
   * Authoritative desired host target for reconciliation. Re-reads the durable
   * desired state AND the desired colony's durable readiness:
   *  - UNINITIALIZED desired state (no colony AND NULL permissions) is UNKNOWN:
   *    fail closed (never treat it as an exited session and strip live perms);
   *  - desired colony failed/terminal/missing is EXPIRED (atomically rewritten
   *    to the exited target under the lease, then applied as permissions []);
   *  - desired colony still initializing (pending/unknown) fails closed;
   *  - eligible ready colony applies its recorded permissions/model.
   */
  function resolveReconcileTarget(sessionId: string, state: SessionLifecycleStateRow): ReconcileTarget {
    const version = Number(state.desired_version);
    const permissions = parseDesiredPermissions(state.desired_permissions_json);
    const model = parseDesiredModel(state.desired_model_json);
    if (state.desired_colony_id === null) {
      if (permissions === null) {
        throw new Error(
          `[COLONY] Cannot reconcile session '${sessionId}': desired host state is uninitialized/unknown (refusing to mutate host state).`,
        );
      }
      return { kind: "apply", version, permissions, model };
    }
    if (!db) {
      if (permissions === null) {
        throw new Error(
          `[COLONY] Cannot reconcile session '${sessionId}': desired permissions for colony '${state.desired_colony_id}' are missing.`,
        );
      }
      return { kind: "apply", version, permissions, model };
    }
    const colony = db.getColony(state.desired_colony_id);
    if (!colony) {
      return { kind: "expire", version, colonyId: state.desired_colony_id };
    }
    if (colony.status !== "running") {
      // Terminal / completing colony: its desired permissions no longer apply.
      return { kind: "expire", version, colonyId: state.desired_colony_id };
    }
    if (!isColonyReady(colony)) {
      if (colony.init_state === "failed") {
        return { kind: "expire", version, colonyId: state.desired_colony_id };
      }
      throw new Error(
        `[COLONY] Cannot reconcile session '${sessionId}': desired colony '${state.desired_colony_id}' is not eligible (` +
          `status=${colony.status}, init_state=${colony.init_state}).`,
      );
    }
    if (permissions === null) {
      throw new Error(
        `[COLONY] Cannot reconcile session '${sessionId}': desired permissions for colony '${state.desired_colony_id}' are missing.`,
      );
    }
    return { kind: "apply", version, permissions, model };
  }

  type SettlementOutcome = "resolved" | "rejected";

  /**
   * The single fenced host-call machinery used by BOTH lifecycle mutations and
   * reconciliation steps. Guarantees:
   *   - pre-issue epoch revalidation + lease refresh;
   *   - bounded call with abort on timeout;
   *   - post-settlement epoch revalidation wrapped so DB exceptions reject the
   *     enclosing promise (never wedge it / leak an unhandled rejection);
   *   - stale settlement (resolve OR reject) runs `onStaleSettlement` and only
   *     then settles (with the hook's error if reconciliation failed, never a
   *     benign superseded outcome);
   *   - timeout-then-late settlement (resolve OR reject) runs
   *     `onLateSettlement` and is never discarded.
   */
  function runFencedCall<T>(
    sessionId: string,
    lease: SessionLifecycleLease,
    operation: string,
    call: (signal: AbortSignal) => Promise<T>,
    hooks: {
      onStaleSettlement: () => Promise<void>;
      onLateSettlement: () => void;
      onTimeout: () => void;
    },
  ): Promise<T> {
    if (!db) return rawHostCall(operation, call);
    try {
      if (!syncLeaseEpoch(sessionId, lease)) {
        return Promise.reject(new SessionLifecycleSupersededError(sessionId, operation));
      }
      if (!db.isSessionLifecycleLeaseCurrent(sessionId, lease.token, lease.epoch)) {
        return Promise.reject(new SessionLifecycleSupersededError(sessionId, operation));
      }
      if (!db.refreshSessionLifecycleLease(sessionId, lease.token, lease.epoch, leaseTtlMs)) {
        return Promise.reject(new SessionLifecycleSupersededError(sessionId, operation));
      }
    } catch (err) {
      return Promise.reject(markSessionLifecycleFault(err));
    }
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const timeoutError = new SessionLifecycleTimeoutError(operation, timeoutMs);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = Promise.resolve().then(() => call(controller.signal));
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort(timeoutError);
        // The fenced mutation timed out: its host outcome is uncertain
        // (epoch-current or superseded-unknown). Mark dirty IMMEDIATELY before
        // rejecting so readiness fails closed and compensation can converge.
        try {
          hooks.onTimeout();
        } catch (timeoutHookErr) {
          console.warn("[opencode-colony] Timeout dirty-mark scheduling failed:", timeoutHookErr);
        }
        reject(timeoutError);
      }, timeoutMs);
      timer.unref?.();

      const settle = async (outcome: SettlementOutcome, value: T | undefined, callError: unknown) => {
        if (settled) {
          // Timed out earlier; the host settled anyway (late resolve OR late
          // reject). The outcome is ALWAYS uncertain and never discarded: mark
          // dirty and reconcile in the background to the current desired state.
          try {
            hooks.onLateSettlement();
          } catch (lateErr) {
            console.warn("[opencode-colony] Late stale mutation reconciliation scheduling failed:", lateErr);
          }
          return;
        }
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        let current: boolean;
        try {
          current = db!.isSessionLifecycleLeaseCurrent(sessionId, lease.token, lease.epoch);
        } catch (dbErr) {
          // Post-settlement DB failure: mark dirty best-effort (retaining an
          // in-process recovery trigger if the write itself fails) and
          // schedule reconciliation, then surface the DB error. Never silently
          // report success/current after an unverified settlement.
          markDirtyBestEffort(sessionId);
          try {
            hooks.onLateSettlement();
          } catch (lateErr) {
            console.warn("[opencode-colony] Post-settlement DB failure compensation scheduling failed:", lateErr);
          }
          reject(markSessionLifecycleFault(dbErr));
          return;
        }
        if (current) {
          if (outcome === "resolved") resolve(value as T);
          else reject(callError);
          return;
        }
        // Superseded while in flight: a rejected host request does NOT prove
        // the mutation never landed. Reconcile before reporting anything.
        try {
          await hooks.onStaleSettlement();
        } catch (reconcileErr) {
          reject(markSessionLifecycleFault(reconcileErr));
          return;
        }
        reject(new SessionLifecycleSupersededError(sessionId, operation));
      };

      pending.then(
        (value) => settle("resolved", value, undefined),
        (err) => settle("rejected", undefined, err),
      ).catch((settleErr) => {
        // Defensive: never leave the enclosing promise unsettled and never
        // surface an unhandled rejection from the detached settlement path.
        if (!settled) {
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          reject(markSessionLifecycleFault(settleErr));
        }
      });
    });
  }

  /**
   * Background compensation for a late (post-timeout) settlement: mark dirty
   * synchronously (fail closed immediately) and reconcile to current desired.
   */
  function scheduleCompensation(sessionId: string): void {
    if (!db) return;
    markDirtyBestEffort(sessionId);
    const task = reconcileSessionHostState(sessionId).catch((err) => {
      console.warn("[opencode-colony] Late stale mutation reconciliation failed:", err);
    });
    trackBackground(task);
  }

  /**
   * One reconciliation pass under an already-held lease. Returns "superseded"
   * when the lease epoch changed (caller re-acquires / retries or fails
   * closed); returns "done" only after desired was applied under the current
   * epoch with unchanged desired_version and eligible desired colony, and the
   * dirty marker was cleared. Never claims success with stale host state.
   */
  async function reconcilePass(
    sessionId: string,
    lease: SessionLifecycleLease,
    opts?: { skipModel?: boolean },
  ): Promise<"done" | "superseded"> {
    if (!db || !host) return "done";
    const isCurrent = () => {
      try {
        const currentEpoch = db!.getSessionLifecycleLeaseCurrentEpoch(sessionId, lease.token);
        if (currentEpoch === null) return false;
        if (currentEpoch > lease.epoch) lease.epoch = currentEpoch;
        return db!.isSessionLifecycleLeaseCurrent(sessionId, lease.token, lease.epoch);
      } catch {
        return false;
      }
    };
    const refresh = () => {
      try {
        const currentEpoch = db!.getSessionLifecycleLeaseCurrentEpoch(sessionId, lease.token);
        if (currentEpoch === null) return false;
        if (currentEpoch > lease.epoch) lease.epoch = currentEpoch;
        return db!.refreshSessionLifecycleLease(sessionId, lease.token, lease.epoch, leaseTtlMs);
      } catch {
        return false;
      }
    };
    const reconcileHooks = (operation: string) => ({
      onStaleSettlement: async () => {
        // A stale settlement must never lose the fail-closed signal even when
        // the DB write is transiently busy (pending registry retains it).
        markDirtyBestEffort(sessionId);
        throw new SessionLifecycleSupersededError(sessionId, operation);
      },
      onLateSettlement: () => scheduleCompensation(sessionId),
      onTimeout: () => markDirtyBestEffort(sessionId),
    });

    for (let inner = 0; inner < 12; inner++) {
      const state = db.getSessionLifecycleState(sessionId);
      if (!state) return "done";
      // Capture the durable dirty counter and the in-process pending
      // generation at the start of THIS iteration. Dirty may only be cleared
      // when neither changed during the pass: any dirty event that arrived
      // mid-pass (stale host mutation / BUSY-failed mark) forces another
      // full re-apply before the session can become ready.
      const dirtyVersion = Number(state.dirty_version ?? 0);
      const pendingDirtyGeneration = db.getSessionLifecycleDirtyPendingGeneration(sessionId);
      if (!isCurrent()) {
        markDirtyBestEffort(sessionId);
        return "superseded";
      }
      const version = Number(state.desired_version);
      const target = resolveReconcileTarget(sessionId, state);

      if (target.kind === "expire") {
        // Desired colony is failed/terminal/missing: atomically rewrite the
        // desired snapshot to the exited target under this lease/version, then
        // loop to apply permissions [] and only then clear dirty.
        if (!isCurrent()) {
          markDirtyBestEffort(sessionId);
          return "superseded";
        }
        const expired = db.expireSessionLifecycleDesiredIfColony(
          sessionId,
          lease,
          target.colonyId,
          version,
        );
        if (expired) {
          if (!refresh()) return "superseded";
          continue;
        }
        if (!isCurrent()) {
          markDirtyBestEffort(sessionId);
          return "superseded";
        }
        const fresh = db.getSessionLifecycleState(sessionId);
        if (!fresh) return "done";
        continue;
      }

      if (target.model !== null) {
        // skipModel may skip ONLY the switch CALL, and only when a bounded
        // host read-back verifies the current host model already equals the
        // target. Verification itself is never skipped; if the model drifted
        // (or cannot be read/verified) the switch is performed.
        let modelAlreadyVerified = false;
        if (opts?.skipModel) {
          if (host.readModel) {
            try {
              const currentModel = await rawHostCall("session.get", (signal) =>
                host!.readModel!(sessionId, signal),
              );
              modelAlreadyVerified =
                !!currentModel && sameModelSelection(currentModel, target.model);
            } catch {
              modelAlreadyVerified = false;
            }
          }
          if (!isCurrent()) {
            markDirtyBestEffort(sessionId);
            return "superseded";
          }
        }
        if (!modelAlreadyVerified) {
          try {
            await runFencedCall(
              sessionId,
              lease,
              "session.switchModel",
              (signal) => host!.switchModel(sessionId, target.model as ModelSelection, signal),
              reconcileHooks("session.switchModel"),
            );
          } catch (err) {
            if (isSessionLifecycleSupersededError(err)) {
              markDirtyBestEffort(sessionId);
              return "superseded";
            }
            markDirtyBestEffort(sessionId);
            throw err;
          }
        }
        // Re-read desired + eligibility + epoch after the await/verification.
        const afterModel = db.getSessionLifecycleState(sessionId);
        if (!afterModel) return "done";
        if (!isCurrent()) {
          markDirtyBestEffort(sessionId);
          return "superseded";
        }
        const nextModelTarget = resolveReconcileTarget(sessionId, afterModel);
        if (nextModelTarget.kind !== "apply" || nextModelTarget.version !== version) {
          if (!refresh()) return "superseded";
          continue;
        }
      }

      if (target.permissions !== null) {
        try {
          await runFencedCall(
            sessionId,
            lease,
            "session.update",
            (signal) => host!.updatePermissions(sessionId, target.permissions as unknown[], signal),
            reconcileHooks("session.update"),
          );
        } catch (err) {
          if (isSessionLifecycleSupersededError(err)) {
            markDirtyBestEffort(sessionId);
            return "superseded";
          }
          markDirtyBestEffort(sessionId);
          throw err;
        }
        const afterUpdate = db.getSessionLifecycleState(sessionId);
        if (!afterUpdate) return "done";
        if (!isCurrent()) {
          markDirtyBestEffort(sessionId);
          return "superseded";
        }
        const nextUpdateTarget = resolveReconcileTarget(sessionId, afterUpdate);
        if (nextUpdateTarget.kind !== "apply" || nextUpdateTarget.version !== version) {
          if (!refresh()) return "superseded";
          continue;
        }
      }

      const after = db.getSessionLifecycleState(sessionId);
      if (!after) return "done";
      // Final re-read before clearing: eligibility, version and epoch must
      // all still match what we just applied.
      const finalTarget = resolveReconcileTarget(sessionId, after);
      if (finalTarget.kind !== "apply" || finalTarget.version !== version) {
        if (!refresh()) return "superseded";
        continue;
      }
      if (!isCurrent()) {
        markDirtyBestEffort(sessionId);
        return "superseded";
      }
      // A new in-process dirty obligation (e.g. a late settlement whose
      // durable mark hit SQLITE_BUSY) must be reconciled before clearing.
      if (db.getSessionLifecycleDirtyPendingGeneration(sessionId) !== pendingDirtyGeneration) {
        if (!refresh()) return "superseded";
        continue;
      }
      if (
        db.clearSessionLifecycleDirtyIfVersion(
          sessionId,
          version,
          lease.token,
          lease.epoch,
          dirtyVersion,
        )
      ) {
        try {
          if (!db.clearPendingSessionLifecycleDirty(sessionId, pendingDirtyGeneration)) {
            // Defensive: a newer pending obligation appeared; keep fail-closed
            // and run another pass instead of claiming success.
            if (!refresh()) return "superseded";
            continue;
          }
        } catch {
          // Best effort cleanup of the in-process retry trigger; the pending
          // registry keeps readiness fail-closed if it could not be cleared.
        }
        return "done";
      }
      if (!isCurrent()) {
        markDirtyBestEffort(sessionId);
        return "superseded";
      }
    }
    // Desired kept changing under us: leave dirty and let the outer loop or a
    // later trigger reconcile to the newest desired state.
    markDirtyBestEffort(sessionId);
    return "superseded";
  }

  /**
   * Re-assert the authoritative desired host state for a session under its own
   * fresh lease. Serialized across processes via the same lease table; waits
   * for a live heartbeating holder instead of stealing it, and re-acquires
   * when the desired state changed or the epoch was lost mid-pass.
   */
  async function reconcileSessionHostState(sessionId: string): Promise<void> {
    if (!db || !host) return;
    for (let outer = 0; outer < 12; outer++) {
      // Prefer waiting for a live holder (whose heartbeat keeps its lease
      // fresh) to release rather than stealing a legitimate operation. A
      // crashed holder's expired lease is taken over after a short grace.
      const lease = await acquireDurableLease(sessionId, "reconcile", null, {
        waitForLiveHolderMs: Math.max(leaseTtlMs, 500),
      });
      if (!lease) return;
      const stopHeartbeat = startLeaseHeartbeat(sessionId, lease);
      let result: "done" | "superseded";
      try {
        result = await reconcilePass(sessionId, lease);
      } finally {
        stopHeartbeat();
        try {
          db.releaseSessionLifecycleLease(sessionId, lease.token);
        } catch (err) {
          console.warn("[opencode-colony] Failed to release reconcile lease:", err);
        }
      }
      if (result === "done") {
        // reconcilePass owns the single, generation-fenced pending-dirty clear
        // on its success path. Never clear pending here after the await: a
        // late settlement / BUSY-failed mark registered between the pass
        // returning and this continuation resuming must stay fail-closed.
        return;
      }
    }
    throw new SessionLifecycleTimeoutError("session host state reconciliation", timeoutMs);
  }

  function createContext(
    sessionId: string,
    lease: SessionLifecycleLease | null,
    markLeaseUsed: () => void = () => {},
  ): SessionLifecycleContext {
    const assertCurrent = (operation = "session lifecycle") => {
      if (lease && db) {
        if (!syncLeaseEpoch(sessionId, lease)) {
          throw new SessionLifecycleSupersededError(sessionId, operation);
        }
        if (!db.isSessionLifecycleLeaseCurrent(sessionId, lease.token, lease.epoch)) {
          throw new SessionLifecycleSupersededError(sessionId, operation);
        }
      }
    };

    const mutate = <T>(operation: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      if (!db || !lease) return rawHostCall(operation, call);
      markLeaseUsed();
      try {
        if (!syncLeaseEpoch(sessionId, lease)) {
          return Promise.reject(new SessionLifecycleSupersededError(sessionId, operation));
        }
      } catch (err) {
        return Promise.reject(markSessionLifecycleFault(err));
      }
      // Never let a first fenced mutation run on a session that has never
      // recorded a desired snapshot (legacy colonies / worker sessions):
      // derive and persist the desired state from current colony membership
      // BEFORE issuing the host call so an uncertain/timeout outcome cannot
      // reconcile a live session as an exited (permissions []) session.
      try {
        const state = db.getSessionLifecycleState(sessionId);
        if (!state || (state.desired_colony_id === null && state.desired_permissions_json === null)) {
          const derived = opts.deriveDesired?.(sessionId) ?? null;
          if (derived) {
            if (!db.setSessionLifecycleDesired(sessionId, lease, derived)) {
              return Promise.reject(new SessionLifecycleSupersededError(sessionId, operation));
            }
          }
        }
      } catch (err) {
        if (isSessionLifecycleSupersededError(err)) return Promise.reject(err);
        return Promise.reject(markSessionLifecycleFault(err));
      }
      return runFencedCall(sessionId, lease, operation, call, {
        onStaleSettlement: async () => {
          // Retain the fail-closed signal through the pending registry if the
          // durable dirty write is transiently busy, then immediately attempt
          // compensation under a fresh lease.
          markDirtyBestEffort(sessionId);
          await reconcileSessionHostState(sessionId);
        },
        onLateSettlement: () => scheduleCompensation(sessionId),
        // Timeout: immediately mark dirty and schedule compensation; late
        // settlement re-runs the same compensation path.
        onTimeout: () => scheduleCompensation(sessionId),
      });
    };

    return {
      sessionId,
      lease,
      read: (operation, call) => rawHostCall(operation, call),
      mutate,
      setDesired: (desired) => {
        if (!db || !lease) return true;
        markLeaseUsed();
        try {
          if (!syncLeaseEpoch(sessionId, lease)) return false;
          return db.setSessionLifecycleDesired(sessionId, lease, desired);
        } catch (err) {
          // A DB failure writing desired state is a lifecycle fault, never a
          // benign "false" that callers might ignore or classify as superseded.
          throw markSessionLifecycleFault(err);
        }
      },
      clearDesiredIfColony: (colonyId) => {
        if (!db || !lease) return true;
        try {
          if (!syncLeaseEpoch(sessionId, lease)) return false;
          const changed = db.clearSessionLifecycleDesiredIfColony(sessionId, lease, colonyId);
          if (changed) markLeaseUsed();
          return changed;
        } catch (err) {
          // Same contract as setDesired: DB failures are lifecycle faults, not
          // a benign "false"/superseded result.
          markLeaseUsed();
          throw markSessionLifecycleFault(err);
        }
      },
      getDesired: () => {
        if (!db) return null;
        try {
          const state = db.getSessionLifecycleState(sessionId);
          return state ? desiredFromState(state) : null;
        } catch {
          return null;
        }
      },
      reconcile: async (reconcileOpts) => {
        if (!db || !lease || !host) return;
        markLeaseUsed();
        // Bounded retries under the currently held lease (desired state may
        // keep changing mid-pass). If the lease itself is lost, compensate
        // with a fresh-lease full reconciliation BEFORE reporting the benign
        // superseded outcome; if compensation is impossible, surface a fault.
        for (let attempt = 0; attempt < 12; attempt++) {
          const result = await reconcilePass(sessionId, lease, reconcileOpts);
          if (result === "done") {
            // Single generation-fenced pending clear lives inside
            // reconcilePass; clearing again after this await could wipe a
            // newer BUSY-failed dirty obligation and report ready with a
            // clobbered host.
            return;
          }
          let stillHeld: boolean;
          try {
            stillHeld = syncLeaseEpoch(sessionId, lease);
          } catch (err) {
            throw markSessionLifecycleFault(err);
          }
          if (!stillHeld) {
            try {
              await reconcileSessionHostState(sessionId);
            } catch (compensationErr) {
              throw markSessionLifecycleFault(compensationErr);
            }
            throw new SessionLifecycleSupersededError(sessionId, "session host state reconciliation");
          }
          // Lease still held: loop and retry reconciling to the newest desired.
        }
        throw markSessionLifecycleFault(
          new Error(
            `[COLONY] Session host state reconciliation for '${sessionId}' did not converge under the current lifecycle lease.`,
          ),
        );
      },
      assertCurrent,
    };
  }

  async function withSessionLifecycleLock<T>(
    sessionId: string,
    fn: (lifecycle: SessionLifecycleContext) => Promise<T>,
    lockOpts?: { allowLiveTakeover?: boolean },
  ): Promise<T> {
    const prev = sessionLifecycleLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    sessionLifecycleLocks.set(sessionId, tail);
    await prev;
    let lease: SessionLifecycleLease | null = null;
    let leaseUsed = false;
    let stopHeartbeat: (() => void) | undefined;
    try {
      const acquired = await acquireDurableLease(sessionId, "lifecycle", null, {
        // Explicit lifecycle ops wait for a live (heartbeating) holder to
        // release/expire (bounded, retryable) and never steal its lease.
        allowLiveTakeover: false,
      });
      if (acquired) {
        lease = acquired;
        stopHeartbeat = startLeaseHeartbeat(sessionId, acquired);
      }
      return await fn(
        createContext(sessionId, lease, () => {
          leaseUsed = true;
        }),
      );
    } finally {
      stopHeartbeat?.();
      if (lease && db) {
        try {
          // If this operation took over an expired lease but never performed
          // any fenced work (no desired-state change, no host mutation), hand
          // the lease back to the original holder's token at the CURRENT
          // monotonic high-water epoch (the departing holder did zero fenced
          // work), so a live holder's continuation remains valid.
          try {
            const currentEpoch = db.getSessionLifecycleLeaseCurrentEpoch(sessionId, lease.token);
            if (currentEpoch !== null) lease.epoch = currentEpoch;
          } catch {
            // Best effort: release revalidates token/epoch itself.
          }
          const restore = lease.restore && !leaseUsed ? lease.restore : undefined;
          db.releaseSessionLifecycleLease(
            sessionId,
            lease.token,
            restore ? { epoch: lease.epoch, restore, ttlMs: leaseTtlMs } : undefined,
          );
        } catch (err) {
          console.warn("[opencode-colony] Failed to release session lifecycle lease:", err);
        }
      }
      release();
      if (sessionLifecycleLocks.get(sessionId) === tail) {
        sessionLifecycleLocks.delete(sessionId);
      }
    }
  }

  return {
    timeoutMs,
    leaseTtlMs,
    withSessionLifecycleLock,
    hostCall: rawHostCall,
    reconcileSessionHostState,
    drainBackgroundWork,
  };
}
