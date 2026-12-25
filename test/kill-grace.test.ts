import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KILL_LOCK_GRACE_MS, openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";
import { createRpcHandlers } from "../src/bridge/rpc-handlers.js";
import type { PendingKillCleanupEntry } from "../src/types.js";

describe("deferred kill lock grace", () => {
  test("RPC kill schedules lock release after the shared 60-second grace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-kill-grace-"));
    const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
    const pendingKillCleanup = new Map<string, PendingKillCleanupEntry>();
    try {
      const { colony } = db.createColonyWithCoordinator({
        title: "Kill grace",
        objective: "Timer contract",
        coordinatorSessionId: "coord-grace",
        workspaceDir: dir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "worker-grace",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work",
        channels: ["main"],
      });

      const handlers = createRpcHandlers({
        ctx: { session: { interrupt: async () => {} } } as any,
        db,
        isDbClosed: () => false,
        getBoardUrl: () => "",
        getBoardToken: () => "",
        canonicalWorkspaceRoot: dir,
        roleModels: {},
        persistRoleModels: () => {},
        getAutoSpawnVerifier: () => true,
        setAutoSpawnVerifier: () => {},
        emitColonyChanged: () => {},
        resolveWaiterAborted: () => {},
        waitForQuiesce: async () => false,
        pendingKillCleanup,
        switchMemberModelInPlace: async () => {
          throw new Error("unused");
        },
        beforeUninstallRuntimeDataDelete: async () => {},
      });

      const realSetTimeout = globalThis.setTimeout;
      const scheduledDelays: number[] = [];
      globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
        scheduledDelays.push(Number(delay));
        return (realSetTimeout as unknown as (handler: TimerHandler, delay?: number, ...args: any[]) => unknown)(
          handler,
          delay,
          ...args,
        );
      }) as unknown as typeof setTimeout;
      try {
        const result = (await handlers.killMember({
          colonyId: colony.id,
          handle: "w1",
          callerSessionId: "coord-grace",
        })) as { ok: boolean };
        expect(result.ok).toBe(true);
        expect(scheduledDelays).toContain(KILL_LOCK_GRACE_MS);
        expect(KILL_LOCK_GRACE_MS).toBe(60_000);
      } finally {
        globalThis.setTimeout = realSetTimeout;
        for (const entry of pendingKillCleanup.values()) {
          if (entry.timer) clearTimeout(entry.timer);
        }
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
