import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";
import { recoverPendingProvisions } from "../src/workspace/workspace.js";

describe("ColonyBoardDB & Crash Recovery", () => {
  test("same-session re-init after completion & startup crash recovery (Review 3 Tests 3 & 4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-db-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite1 = await openSqliteDatabase(dbPath);
      const db1 = new ColonyBoardDB(sqlite1, dir);

      const { colony: s1, coordinator: c1 } = db1.createColonyWithCoordinator({
        title: "First Colony",
        objective: "Test re-init",
        coordinatorSessionId: "sess_coord",
        workspaceDir: dir,
      });

      // Simulate completion
      db1.setMemberState(c1.id, "killed");
      db1.setColonyStatus(s1.id, "completed");

      // Re-init in the SAME session (Review 3 Test 4)
      const { colony: s2 } = db1.createColonyWithCoordinator({
        title: "Second Colony",
        objective: "Test crash recovery",
        coordinatorSessionId: "sess_coord",
        workspaceDir: dir,
      });
      db1.close();

      // Reopen DB -> same-PID reload must preserve the live colony (S2)
      const sqlite2 = await openSqliteDatabase(dbPath);
      const db2 = new ColonyBoardDB(sqlite2, dir);
      const samePidReconciled = db2.reconcileStaleColoniesOnStartup();
      expect(samePidReconciled.length).toBe(0);
      expect(db2.getColony(s2.id)?.status).toBe("running");

      // S1: Second active colony in the same workspace is rejected while s2 is running
      expect(() =>
        db2.createColonyWithCoordinator({
          title: "Duplicate Workspace Colony",
          objective: "Should fail",
          coordinatorSessionId: "sess_coord_2",
          workspaceDir: dir,
        }),
      ).toThrow(/Workspace already has an active colony/);

      // Simulate dead foreign PID crash recovery
      sqlite2.prepare(`UPDATE colonies SET owner_pid = 999999 WHERE id = ?`).run(s2.id);
      const reconciled = db2.reconcileStaleColoniesOnStartup();
      expect(reconciled.length).toBe(1);
      expect(reconciled[0].id).toBe(s2.id);
      expect(db2.getColony(s2.id)?.status).toBe("interrupted");
      expect(db2.listLocks(s2.id).length).toBe(0);

      // Verify Antigravity file mirrors exist
      expect(existsSync(join(dir, "colonies", s2.id, "members.json"))).toBe(true);
      expect(existsSync(join(dir, "colonies", s2.id, "board.jsonl"))).toBe(true);
      expect(readFileSync(join(dir, "colonies", s2.id, "board.jsonl"), "utf8")).toContain("Recovered on plugin startup");

      // RT-H1: Verify restart allows creating a new colony in the same session immediately
      const { colony: s3 } = db2.createColonyWithCoordinator({
        title: "Third Colony after restart",
        objective: "Verify restart does not brick session",
        coordinatorSessionId: "sess_coord",
        workspaceDir: dir,
      });
      expect(s3.id).toBeDefined();

      db2.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("dead-owner lock claim in db.ts steals or reassigns locks (RT-H4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-lock-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);

      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Lock Colony",
        objective: "Test dead-owner locks",
        coordinatorSessionId: "coord_sess",
        workspaceDir: dir,
      });

      const w1 = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "s_w1",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });

      const res1 = db.claimLocksAtomic(colony.id, w1.id, w1.name, ["src/**/*.ts"]);
      expect(res1.claimed).toEqual(["src/**/*.ts"]);
      expect(res1.conflicts.length).toBe(0);

      // Kill w1 without releasing lock. This mirrors the real kill path:
      // state flips to 'killed' before the member's in-flight tools finish,
      // so the lock must stay held until releaseLocksForMember runs.
      db.setMemberState(w1.id, "killed");

      const w2 = db.insertMember({
        colonyId: colony.id,
        name: "w2",
        sessionId: "s_w2",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work2",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });

      // w2 cannot take the killed owner's glob while its tools may still run.
      const blocked = db.claimLocksAtomic(colony.id, w2.id, w2.name, ["src/**/*.ts"]);
      expect(blocked.claimed).toEqual([]);
      expect(blocked.conflicts).toHaveLength(1);
      expect(blocked.conflicts[0].owner).toBe("w1");

      // Only once the deferred kill cleanup releases w1's locks may w2 claim.
      db.releaseLocksForMember(w1.id);
      const res2 = db.claimLocksAtomic(colony.id, w2.id, w2.name, ["src/**/*.ts"]);
      expect(res2.claimed).toEqual(["src/**/*.ts"]);
      expect(res2.conflicts.length).toBe(0);

      const activeLocks = db.listLocks(colony.id);
      expect(activeLocks.length).toBe(1);
      expect(activeLocks[0].owner_name).toBe("w2");
      expect(activeLocks[0].owner_member_id).toBe(w2.id);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("live member keeps a long-held lock past the kill grace window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-lock-live-"));
    const dbPath = join(dir, "board.db");
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(dbPath), dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Live Lock Colony",
        objective: "Live owner keeps its lock regardless of age",
        coordinatorSessionId: "coord_sess",
        workspaceDir: dir,
      });
      const w1 = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "s_w1",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });
      const claim = db.claimLocksAtomic(colony.id, w1.id, w1.name, ["src/a/**"]);
      expect(claim.claimed).toEqual(["src/a/**"]);
      const claimedAt = db.listLocks(colony.id)[0].claimed_at;

      const w2 = db.insertMember({
        colonyId: colony.id,
        name: "w2",
        sessionId: "s_w2",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work2",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });

      // 61s later the owner is still live: the lock must survive the claim.
      const res = db.claimLocksAtomic(colony.id, w2.id, w2.name, ["src/a/**"], claimedAt + 61_000);
      expect(res.claimed).toEqual([]);
      expect(res.conflicts).toHaveLength(1);
      expect(res.conflicts[0].owner).toBe("w1");

      const locks = db.listLocks(colony.id);
      expect(locks).toHaveLength(1);
      expect(locks[0].owner_member_id).toBe(w1.id);
      expect(locks[0].owner_name).toBe("w1");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("killed owner's lock is reclaimed after the grace window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-lock-expired-"));
    const dbPath = join(dir, "board.db");
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(dbPath), dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Expired Lock Colony",
        objective: "Killed owner lock expires after the grace window",
        coordinatorSessionId: "coord_sess",
        workspaceDir: dir,
      });
      const w1 = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "s_w1",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });
      const claim = db.claimLocksAtomic(colony.id, w1.id, w1.name, ["src/a/**"]);
      expect(claim.claimed).toEqual(["src/a/**"]);
      const claimedAt = db.listLocks(colony.id)[0].claimed_at;
      db.setMemberState(w1.id, "killed");

      const w2 = db.insertMember({
        colonyId: colony.id,
        name: "w2",
        sessionId: "s_w2",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work2",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });

      // 61s after claiming, a killed owner's lock is outside the grace window
      // and may be reclaimed by the next claim.
      const res = db.claimLocksAtomic(colony.id, w2.id, w2.name, ["src/a/**"], claimedAt + 61_000);
      expect(res.claimed).toEqual(["src/a/**"]);
      expect(res.conflicts).toHaveLength(0);

      const locks = db.listLocks(colony.id);
      expect(locks).toHaveLength(1);
      expect(locks[0].owner_name).toBe("w2");
      expect(locks[0].owner_member_id).toBe(w2.id);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("killed owner's lock claimed >60s earlier still gets full post-kill grace window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-lock-kill-anchor-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Kill Anchor Colony",
        objective: "Grace window is anchored to kill time",
        coordinatorSessionId: "coord_sess",
        workspaceDir: dir,
      });
      const w1 = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "s_w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work",
        state: "working",
      });
      const w2 = db.insertMember({
        colonyId: colony.id,
        name: "w2",
        sessionId: "s_w2",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work2",
        state: "working",
      });

      expect(db.claimLocksAtomic(colony.id, w1.id, w1.name, ["src/a/**"]).claimed).toEqual(["src/a/**"]);
      // Backdate claimed_at to >60s before kill time
      sqlite.prepare("UPDATE file_locks SET claimed_at = ? WHERE owner_member_id = ?").run(Date.now() - 65_000, w1.id);
      db.setMemberState(w1.id, "killed");
      const killTime = db.getMemberById(w1.id)!.last_active_at;

      // 500ms after kill, the lock must still be protected by the post-kill grace window
      const earlyClaim = db.claimLocksAtomic(colony.id, w2.id, w2.name, ["src/a/**"], killTime + 500);
      expect(earlyClaim.claimed).toEqual([]);
      expect(earlyClaim.conflicts).toHaveLength(1);

      // Once KILL_LOCK_GRACE_MS elapses after killTime, the lock can be reclaimed
      const afterGrace = db.claimLocksAtomic(colony.id, w2.id, w2.name, ["src/a/**"], killTime + 60_001);
      expect(afterGrace.claimed).toEqual(["src/a/**"]);
      expect(afterGrace.conflicts).toHaveLength(0);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("reconcileStaleColoniesOnStartup transitions a stale colony exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-reconcile-once-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Stale Once Colony",
        objective: "Atomic reconcile",
        coordinatorSessionId: "coord_once",
        workspaceDir: dir,
      });
      sqlite.prepare(`UPDATE colonies SET owner_pid = 999999 WHERE id = ?`).run(colony.id);

      const first = db.reconcileStaleColoniesOnStartup();
      expect(first.map((s) => s.id)).toEqual([colony.id]);

      // Second pass must observe the transition and skip the colony entirely.
      const second = db.reconcileStaleColoniesOnStartup();
      expect(second).toEqual([]);

      const recoveryPosts = db
        .getPostsPage(colony.id, 0, 100)
        .posts.filter((p) => p.body.includes("Recovered on plugin startup"));
      expect(recoveryPosts).toHaveLength(1);
      expect(db.getColony(colony.id)?.status).toBe("interrupted");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("reconcileStaleColoniesOnStartup tolerates addPost failure and still reconciles every stale colony", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-reconcile-post-fail-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);

      const { colony: firstColony } = db.createColonyWithCoordinator({
        title: "First Stale Colony",
        objective: "First",
        coordinatorSessionId: "coord_first",
        workspaceDir: dir,
      });
      // Free the workspace so a second active colony can be created.
      db.setColonyStatus(firstColony.id, "completed");
      const { colony: secondColony } = db.createColonyWithCoordinator({
        title: "Second Stale Colony",
        objective: "Second",
        coordinatorSessionId: "coord_second",
        workspaceDir: dir,
      });
      sqlite
        .prepare(`UPDATE colonies SET status = 'running', owner_pid = 999999 WHERE id IN (?, ?)`)
        .run(firstColony.id, secondColony.id);

      const originalAddPost = db.addPost.bind(db);
      let addPostCalls = 0;
      (db as any).addPost = (args: any) => {
        addPostCalls += 1;
        if (addPostCalls === 1) throw new Error("simulated addPost failure");
        return originalAddPost(args);
      };

      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...parts: any[]) => {
        warnings.push(parts.map(String).join(" "));
      };

      let reconciled: ReturnType<typeof db.reconcileStaleColoniesOnStartup>;
      try {
        reconciled = db.reconcileStaleColoniesOnStartup();
      } finally {
        console.warn = originalWarn;
        (db as any).addPost = originalAddPost;
      }

      // A throwing addPost must not abort the loop: both colonies are reconciled.
      expect(addPostCalls).toBe(2);
      expect(reconciled!.map((s) => s.id).sort()).toEqual([firstColony.id, secondColony.id].sort());
      expect(db.getColony(firstColony.id)?.status).toBe("interrupted");
      expect(db.getColony(secondColony.id)?.status).toBe("interrupted");
      expect(warnings.some((w) => w.includes("Failed to post recovery notice"))).toBe(true);

      // Exactly the non-failing post succeeded; the other failure was logged, not silent.
      const recoveryPosts = [
        ...db.getPostsPage(firstColony.id, 0, 100).posts,
        ...db.getPostsPage(secondColony.id, 0, 100).posts,
      ].filter((p) => p.body.includes("Recovered on plugin startup"));
      expect(recoveryPosts).toHaveLength(1);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("recoverPendingProvisions removes an orphaned workspace inside dataDir and deletes the journal row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-recover-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
      const ws = join(dir, "worktrees", "sw_x", "w1");
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, "marker.txt"), "orphan");

      const rowId = db.insertPendingProvision({
        colonyId: "sw_x",
        memberName: "w1",
        workspaceMode: "share",
        workspaceDir: ws,
        workspaceBranch: "colony/sw_x/w1",
      });
      expect(existsSync(ws)).toBe(true);
      expect(db.listPendingProvisions().map((r) => r.id)).toEqual([rowId]);

      // repoRoot is not a git repo here, so branch cleanup is skipped safely.
      const { recovered, orphanSessions } = recoverPendingProvisions(db, dir, dir);
      expect(recovered).toBe(1);
      expect(orphanSessions).toEqual([]);
      expect(existsSync(ws)).toBe(false);
      expect(db.listPendingProvisions()).toEqual([]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("recoverPendingProvisions preserves a workspace and session already owned by a member", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-recover-owned-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Owned recovery",
        objective: "Crash after member insert",
        coordinatorSessionId: "coord_owned",
        workspaceDir: dir,
      });
      const ws = join(dir, "worktrees", colony.id, "w1");
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, "uncommitted.txt"), "keep me", "utf8");

      const rowId = db.insertPendingProvision({
        colonyId: colony.id,
        memberName: "w1",
        workspaceMode: "share",
        workspaceDir: ws,
        workspaceBranch: `colony/${colony.id}/w1`,
      });
      db.setPendingProvisionSession(rowId, "sess_owned_w1");
      db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "sess_owned_w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "share",
        workspaceDir: ws,
        workspaceBranch: `colony/${colony.id}/w1`,
        brief: "work",
        channels: ["main"],
      });

      const result = recoverPendingProvisions(db, dir, dir);

      expect(result).toEqual({ recovered: 0, orphanSessions: [] });
      expect(existsSync(ws)).toBe(true);
      expect(readFileSync(join(ws, "uncommitted.txt"), "utf8")).toBe("keep me");
      expect(db.getLatestMemberBySession("sess_owned_w1")?.name).toBe("w1");
      expect(db.listPendingProvisions()).toEqual([]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("recoverPendingProvisions never deletes a workspace outside dataDir and drops the journal row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-recover-outside-"));
    const outside = mkdtempSync(join(tmpdir(), "colony-recover-sentinel-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
      const sentinel = join(outside, "sentinel.txt");
      writeFileSync(sentinel, "do not delete");

      const rowId = db.insertPendingProvision({
        colonyId: "sw_x",
        memberName: "w_out",
        workspaceMode: "branch",
        workspaceDir: outside,
        workspaceBranch: "colony/sw_x/w_out",
      });
      db.setPendingProvisionSession(rowId, "sess_dropped_outside");
      expect(rowId).toBeGreaterThan(0);

      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...parts: any[]) => {
        warnings.push(parts.map(String).join(" "));
      };
      let recovered: number;
      let orphanSessions: string[];
      try {
        ({ recovered, orphanSessions } = recoverPendingProvisions(db, dir, dir));
      } finally {
        console.warn = originalWarn;
      }

      // Policy: skip removal and drop the row (we do not retry foreign paths).
      expect(recovered).toBe(0);
      // Dropped rows still surface their child session for best-effort removal.
      expect(orphanSessions).toEqual(["sess_dropped_outside"]);
      expect(existsSync(outside)).toBe(true);
      expect(existsSync(sentinel)).toBe(true);
      expect(readFileSync(sentinel, "utf8")).toBe("do not delete");
      expect(db.listPendingProvisions()).toEqual([]);
      expect(warnings.some((w) => w.includes("outside the data dir"))).toBe(true);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
      try {
        rmSync(outside, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("recoverPendingProvisions is a no-op for an empty journal and tolerates a missing directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-recover-missing-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);

      // Empty journal: no-op, returns 0, never throws.
      expect(() => recoverPendingProvisions(db, dir, dir)).not.toThrow();
      expect(recoverPendingProvisions(db, dir, dir)).toEqual({ recovered: 0, orphanSessions: [] });

      // Row whose directory never materialized: row is cleaned up, no throw.
      db.insertPendingProvision({
        colonyId: "sw_x",
        memberName: "w_missing",
        workspaceMode: "branch",
        workspaceDir: join(dir, "clones", "sw_x", "w_missing"),
        workspaceBranch: "colony/sw_x/w_missing",
      });
      let recovered = 0;
      expect(() => {
        recovered = recoverPendingProvisions(db, dir, dir).recovered;
      }).not.toThrow();
      expect(recovered).toBe(1);
      expect(db.listPendingProvisions()).toEqual([]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("setPendingProvisionSession updates the journal row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-pending-session-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
      const rowId = db.insertPendingProvision({
        colonyId: "sw_x",
        memberName: "w1",
        workspaceMode: "share",
        workspaceDir: join(dir, "worktrees", "sw_x", "w1"),
        workspaceBranch: "colony/sw_x/w1",
      });
      expect(db.listPendingProvisions()[0].session_id).toBeNull();

      db.setPendingProvisionSession(rowId, "sess_child_1");

      const rows = db.listPendingProvisions();
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(rowId);
      expect(rows[0].session_id).toBe("sess_child_1");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("recoverPendingProvisions surfaces a recovered row's session id in orphanSessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-recover-session-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
      const ws = join(dir, "worktrees", "sw_x", "w1");
      mkdirSync(ws, { recursive: true });

      const rowId = db.insertPendingProvision({
        colonyId: "sw_x",
        memberName: "w1",
        workspaceMode: "share",
        workspaceDir: ws,
        workspaceBranch: "colony/sw_x/w1",
      });
      db.setPendingProvisionSession(rowId, "sess_orphan_1");

      const { recovered, orphanSessions } = recoverPendingProvisions(db, dir, dir);
      expect(recovered).toBe(1);
      expect(orphanSessions).toEqual(["sess_orphan_1"]);
      expect(existsSync(ws)).toBe(false);
      expect(db.listPendingProvisions()).toEqual([]);

      // A row without a session id yields an empty orphan list.
      const rowId2 = db.insertPendingProvision({
        colonyId: "sw_x",
        memberName: "w2",
        workspaceMode: "share",
        workspaceDir: join(dir, "worktrees", "sw_x", "w2"),
        workspaceBranch: "colony/sw_x/w2",
      });
      expect(rowId2).toBeGreaterThan(0);
      const second = recoverPendingProvisions(db, dir, dir);
      expect(second.recovered).toBe(1);
      expect(second.orphanSessions).toEqual([]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("reconcile reclaims a same-pid colony owned by a previous instance (plugin reload)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-instance-reload-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Reloaded Colony",
        objective: "Same-pid reload",
        coordinatorSessionId: "coord_reload",
        workspaceDir: dir,
        ownerInstance: "A",
      });
      const claimed = db.claimLocksAtomic(colony.id, coordinator.id, "coordinator", ["src/**"]);
      expect(claimed.claimed).toEqual(["src/**"]);
      expect(db.listLocks(colony.id).length).toBe(1);

      // A new plugin instance in the same process: same pid, new instance id.
      const reconciled = db.reconcileStaleColoniesOnStartup("B");

      expect(reconciled.map((s) => s.id)).toEqual([colony.id]);
      expect(db.getColony(colony.id)?.status).toBe("interrupted");
      expect(db.listLocks(colony.id)).toEqual([]);
      expect(db.listMembers(colony.id, false)).toEqual([]);
      expect(db.getMemberById(coordinator.id)?.state).toBe("killed");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("reconcile leaves a colony owned by the current instance untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-instance-live-"));
    const dbPath = join(dir, "board.db");
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(dbPath), dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Live Colony",
        objective: "Same instance",
        coordinatorSessionId: "coord_live",
        workspaceDir: dir,
        ownerInstance: "A",
      });

      const reconciled = db.reconcileStaleColoniesOnStartup("A");

      expect(reconciled).toEqual([]);
      expect(db.getColony(colony.id)?.status).toBe("running");
      expect(db.getMemberById(coordinator.id)?.state).toBe("working");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("reconcile leaves a running colony owned by another live process untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-instance-foreign-live-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      expect(child.pid).toBeGreaterThan(0);
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Other Window Colony",
        objective: "Foreign live owner",
        coordinatorSessionId: "coord_foreign",
        workspaceDir: dir,
        ownerInstance: "A",
      });
      // Simulate another OpenCode window: different instance id AND a live pid.
      sqlite.prepare("UPDATE colonies SET owner_pid = ? WHERE id = ?").run(child.pid!, colony.id);
      const claimed = db.claimLocksAtomic(colony.id, coordinator.id, "coordinator", ["src/**"]);
      expect(claimed.claimed).toEqual(["src/**"]);

      const reconciled = db.reconcileStaleColoniesOnStartup("B");

      expect(reconciled).toEqual([]);
      expect(db.getColony(colony.id)?.status).toBe("running");
      expect(db.getMemberById(coordinator.id)?.state).toBe("working");
      expect(db.listLocks(colony.id).length).toBe(1);
      db.close();
    } finally {
      child.kill();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("recoverPendingProvisions skips a provision owned by another live process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-provision-foreign-live-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      expect(child.pid).toBeGreaterThan(0);
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Mid-spawn Colony",
        objective: "Foreign live owner",
        coordinatorSessionId: "coord_midspawn",
        workspaceDir: dir,
        ownerInstance: "A",
      });
      sqlite.prepare("UPDATE colonies SET owner_pid = ? WHERE id = ?").run(child.pid!, colony.id);

      const workspaceDir = join(dir, "worktrees", colony.id, "worker");
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(join(workspaceDir, "keep.txt"), "still in use");
      db.insertPendingProvision({
        colonyId: colony.id,
        memberName: "worker",
        workspaceMode: "share",
        workspaceDir,
        workspaceBranch: `colony/${colony.id}/worker`,
      });

      const result = recoverPendingProvisions(db, dir, dir);

      expect(result).toEqual({ recovered: 0, orphanSessions: [] });
      expect(existsSync(join(workspaceDir, "keep.txt"))).toBe(true);
      expect(db.listPendingProvisions().length).toBe(1);
      db.close();
    } finally {
      child.kill();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("reconcile treats a legacy NULL-instance row owned by this pid as stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-instance-legacy-pid-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      // No ownerInstance -> legacy NULL row written with process.pid.
      const { colony } = db.createColonyWithCoordinator({
        title: "Legacy Colony",
        objective: "Legacy row",
        coordinatorSessionId: "coord_legacy",
        workspaceDir: dir,
      });
      const legacy = db.getColony(colony.id) as { owner_instance?: string | null } | undefined;
      expect(legacy?.owner_instance ?? null).toBeNull();

      const reconciled = db.reconcileStaleColoniesOnStartup("B");

      expect(reconciled.map((s) => s.id)).toEqual([colony.id]);
      expect(db.getColony(colony.id)?.status).toBe("interrupted");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("reconcile without an instance id keeps the legacy pid-only behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-instance-bwc-"));
    const dbPath = join(dir, "board.db");
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(dbPath), dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Backwards Compat Colony",
        objective: "No instance arg",
        coordinatorSessionId: "coord_bwc",
        workspaceDir: dir,
      });

      // No currentInstance supplied: same-pid ownership is still considered live.
      expect(db.reconcileStaleColoniesOnStartup()).toEqual([]);
      expect(db.getColony(colony.id)?.status).toBe("running");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("schema migration adds owner_instance to a pre-existing colonies table", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-instance-migrate-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      // Simulate a database created before owner_instance existed.
      sqlite.exec(`
        CREATE TABLE colonies (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          objective TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          owner_pid INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_monitor_nudge_seq INTEGER NOT NULL DEFAULT 0,
          monitor_nudge_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      expect(() => new ColonyBoardDB(sqlite, dir)).not.toThrow();

      const columns = (sqlite.prepare(`PRAGMA table_info(colonies)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(columns).toContain("owner_instance");

      // Legacy rows read as NULL and remain reconcilable by pid.
      sqlite
        .prepare(
          `INSERT INTO colonies (id, title, objective, status, owner_pid, created_at, updated_at)
           VALUES ('sw_legacy', 'Legacy', 'Legacy', 'running', 999999, 1, 1)`,
        )
        .run();
      sqlite.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("syncMembersJson writes valid JSON atomically and leaves no temp files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-mirror-atomic-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Mirror Atomic Colony",
        objective: "Mirror durability",
        coordinatorSessionId: "coord_mirror_atomic",
        workspaceDir: dir,
      });

      const colonyDir = db.getColonyDir(colony.id);
      const membersPath = join(colonyDir, "members.json");
      const raw = readFileSync(membersPath, "utf8");
      const parsed = JSON.parse(raw) as { title: string; members: Record<string, unknown> };
      expect(parsed.title).toBe("Mirror Atomic Colony");
      expect(Object.keys(parsed.members)).toEqual(["coordinator"]);

      // A fresh sync replaces the file in place and must not leave temp files.
      db.syncMembersJson(colony.id);
      expect(JSON.parse(readFileSync(membersPath, "utf8")).title).toBe("Mirror Atomic Colony");
      const leftovers = readdirSync(colonyDir).filter((name) => name.includes(".tmp-"));
      expect(leftovers).toEqual([]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("rebuildMirrors repairs a truncated members.json from the DB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-mirror-repair-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Mirror Repair Colony",
        objective: "Repair members.json",
        coordinatorSessionId: "coord_mirror_repair",
        workspaceDir: dir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "worker-1",
        sessionId: "sess_worker_1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "worker",
      });

      const membersPath = join(db.getColonyDir(colony.id), "members.json");
      // Simulate a crash mid-write: truncated, unparseable JSON.
      writeFileSync(membersPath, '{"title": "Mirror Rep', "utf8");
      expect(() => JSON.parse(readFileSync(membersPath, "utf8"))).toThrow();

      db.rebuildMirrors();

      const repaired = JSON.parse(readFileSync(membersPath, "utf8")) as {
        members: Record<string, unknown>;
      };
      const dbNames = db
        .listMembers(colony.id, true)
        .map((m) => m.name)
        .sort();
      expect(Object.keys(repaired.members).sort()).toEqual(dbNames);
      expect(dbNames).toEqual(["coordinator", "worker-1"]);

      const leftovers = readdirSync(db.getColonyDir(colony.id)).filter((name) => name.includes(".tmp-"));
      expect(leftovers).toEqual([]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("rebuildMirrors restores a board.jsonl line lost after commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-mirror-board-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Mirror Board Colony",
        objective: "Repair board.jsonl",
        coordinatorSessionId: "coord_mirror_board",
        workspaceDir: dir,
      });

      for (let i = 1; i <= 3; i++) {
        db.addPost({
          colonyId: colony.id,
          authorName: "coordinator",
          channel: "main",
          mentions: [],
          channelMentions: [],
          isAll: false,
          body: `post ${i}`,
        });
      }

      const boardPath = join(db.getColonyDir(colony.id), "board.jsonl");
      const lines = readFileSync(boardPath, "utf8").split("\n").filter((l) => l.length > 0);
      expect(lines.length).toBe(3);
      // Simulate a mirror that fell behind the DB (torn write, or a crash in an
      // older run before the append moved inside addPost's transaction).
      writeFileSync(boardPath, lines.slice(0, -1).join("\n") + "\n", "utf8");

      db.rebuildMirrors();

      const rebuilt = readFileSync(boardPath, "utf8").split("\n").filter((l) => l.length > 0);
      const count = (
        sqlite.prepare(`SELECT COUNT(*) AS n FROM board_posts WHERE colony_id = ?`).get(colony.id) as {
          n: number;
        }
      ).n;
      expect(rebuilt.length).toBe(count);
      expect(count).toBe(3);
      const parsed = rebuilt.map((l) => JSON.parse(l) as { seq: number; text: string });
      expect(parsed.map((p) => p.seq)).toEqual([1, 2, 3]);
      expect(parsed.map((p) => p.text)).toEqual(["post 1", "post 2", "post 3"]);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("a failed board.jsonl append still commits the post and repairs the mirror", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-mirror-append-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Append Failure Colony",
        objective: "Mirror append failure",
        coordinatorSessionId: "coord_append_fail",
        workspaceDir: dir,
      });

      const boardPath = join(db.getColonyDir(colony.id), "board.jsonl");
      const realAppend = (db as unknown as { appendBoardJsonl: (post: unknown) => void }).appendBoardJsonl.bind(db);
      let appendCalls = 0;
      (db as unknown as { appendBoardJsonl: (post: unknown) => void }).appendBoardJsonl = () => {
        appendCalls += 1;
        throw new Error("EPERM: mirror is locked");
      };

      let post;
      try {
        post = db.addPost({
          colonyId: colony.id,
          authorName: "coordinator",
          channel: "main",
          mentions: [],
          channelMentions: [],
          isAll: false,
          body: "survived the mirror failure",
        });
      } finally {
        (db as unknown as { appendBoardJsonl: (post: unknown) => void }).appendBoardJsonl = realAppend;
      }

      // One append attempt, which threw: the failure is recorded, not retried.
      expect(appendCalls).toBe(1);
      expect(post.colony_seq).toBe(1);

      // The post is committed to SQLite...
      const rows = db.getPostsPage(colony.id, 0, 10).posts;
      expect(rows.length).toBe(1);
      expect(rows[0].body).toBe("survived the mirror failure");

      // ...and the mirror was rewritten from those rows instead of staying a
      // line short.
      const lines = readFileSync(boardPath, "utf8").split("\n").filter((l) => l.length > 0);
      expect(lines.length).toBe(1);
      const mirror = JSON.parse(lines[0]) as { seq: number; text: string };
      expect(mirror.seq).toBe(1);
      expect(mirror.text).toBe("survived the mirror failure");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("rebuildMirrors does not throw on an empty DB or a missing data dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-mirror-empty-"));
    const dbPath = join(dir, "board.db");
    const missingDataDir = join(dir, "missing-data-dir");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, missingDataDir);
      expect(() => db.rebuildMirrors()).not.toThrow();

      const { colony } = db.createColonyWithCoordinator({
        title: "Mirror Missing Dir Colony",
        objective: "Missing data dir",
        coordinatorSessionId: "coord_mirror_missing",
        workspaceDir: dir,
      });
      expect(() => db.rebuildMirrors()).not.toThrow();
      expect(existsSync(join(missingDataDir, "colonies", colony.id, "members.json"))).toBe(true);
      expect(existsSync(join(missingDataDir, "colonies", colony.id, "board.jsonl"))).toBe(true);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });
});

describe("Colony unit plan", () => {
  test("createPlan inserts ordered rows, replaces open plans, and rejects invalid lists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-plan-"));
    try {
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Plan Colony",
        objective: "Record a plan",
        coordinatorSessionId: "sess_plan_db",
        workspaceDir: dir,
      });

      const tasks = db.createPlan(colony.id, ["  alpha  ", "", "beta", "beta"]);
      expect(tasks.map((t) => t.seq)).toEqual([1, 2, 3]);
      expect(tasks.map((t) => t.label)).toEqual(["alpha", "beta", "beta"]);
      expect(tasks.every((t) => t.status === "open")).toBe(true);

      const replaced = db.createPlan(colony.id, ["one", "two"]);
      expect(replaced.map((t) => t.seq)).toEqual([1, 2]);
      expect(db.listTasks(colony.id).map((t) => t.label)).toEqual(["one", "two"]);

      expect(() => db.createPlan(colony.id, ["   "])).toThrow("At least one unit is required.");
      expect(() =>
        db.createPlan(
          colony.id,
          Array.from({ length: 51 }, (_, i) => `unit-${i}`),
        ),
      ).toThrow("at most 50");

      const assigned = db.assignTasks(colony.id, coordinator.id, coordinator.name, [replaced[0].id]);
      expect(assigned).toHaveLength(1);
      expect(assigned[0].status).toBe("assigned");
      expect(assigned[0].assignee_name).toBe(coordinator.name);

      expect(() => db.createPlan(colony.id, ["again"])).toThrow("already in progress");
      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("assignTasks validates ids, getTaskCounts reports, and completeTasksForMember marks only its rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-plan-"));
    try {
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Plan Counts",
        objective: "Count plan units",
        coordinatorSessionId: "sess_plan_counts",
        workspaceDir: dir,
      });
      const worker = db.insertMember({
        colonyId: colony.id,
        name: "worker-a",
        sessionId: "sess_plan_worker",
        role: "worker",
        addedBy: coordinator.name,
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work",
      });

      const [t1, t2, t3] = db.createPlan(colony.id, ["a", "b", "c"]);
      expect(db.getTaskCounts(colony.id)).toEqual({ total: 3, open: 3, assigned: 0, done: 0 });

      expect(() => db.assignTasks(colony.id, worker.id, worker.name, [9999])).toThrow("does not exist");
      expect(() => db.assignTasks(colony.id, worker.id, worker.name, [t1.id, 999999])).toThrow("does not exist");

      db.assignTasks(colony.id, worker.id, worker.name, [t1.id, t2.id]);
      expect(db.getTaskCounts(colony.id)).toEqual({ total: 3, open: 1, assigned: 2, done: 0 });
      expect(() => db.assignTasks(colony.id, worker.id, worker.name, [t1.id])).toThrow("already assigned");

      expect(db.completeTasksForMember(worker.id, [t1.id])).toBe(1);
      expect(db.getTaskCounts(colony.id)).toEqual({ total: 3, open: 1, assigned: 1, done: 1 });
      expect(db.listTasks(colony.id).find((t) => t.id === t1.id)?.status).toBe("assigned");
      expect(db.listTasks(colony.id).find((t) => t.id === t2.id)?.status).toBe("done");
      expect(db.completeTasksByIds([t1.id])).toBe(1);
      expect(db.getTaskCounts(colony.id)).toEqual({ total: 3, open: 1, assigned: 0, done: 2 });
      expect(db.listTasks(colony.id).find((t) => t.id === t3.id)?.status).toBe("open");
      expect(db.completeTasksForMember(worker.id)).toBe(0);
      expect(db.completeTasksByIds([])).toBe(0);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("releaseTasksForMember reopens only the units assigned to that member", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-plan-"));
    try {
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Plan Release",
        objective: "Release assigned units",
        coordinatorSessionId: "sess_plan_release",
        workspaceDir: dir,
      });
      const workerA = db.insertMember({
        colonyId: colony.id,
        name: "worker-a",
        sessionId: "sess_release_a",
        role: "worker",
        addedBy: coordinator.name,
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work a",
      });
      const workerB = db.insertMember({
        colonyId: colony.id,
        name: "worker-b",
        sessionId: "sess_release_b",
        role: "worker",
        addedBy: coordinator.name,
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work b",
      });

      const [t1, t2, t3] = db.createPlan(colony.id, ["a", "b", "c"]);
      db.assignTasks(colony.id, workerA.id, workerA.name, [t1.id, t2.id]);
      db.assignTasks(colony.id, workerB.id, workerB.name, [t3.id]);
      expect(db.getTaskCounts(colony.id)).toEqual({ total: 3, open: 0, assigned: 3, done: 0 });

      expect(db.releaseTasksForMember(workerA.id)).toBe(2);
      expect(db.getTaskCounts(colony.id)).toEqual({ total: 3, open: 2, assigned: 1, done: 0 });

      const rows = db.listTasks(colony.id);
      const released = rows.filter((t) => t.id === t1.id || t.id === t2.id);
      expect(released.every((t) => t.status === "open")).toBe(true);
      expect(released.every((t) => t.assignee_member_id === null && t.assignee_name === null)).toBe(true);
      const kept = rows.find((t) => t.id === t3.id);
      expect(kept?.status).toBe("assigned");
      expect(kept?.assignee_member_id).toBe(workerB.id);
      expect(kept?.assignee_name).toBe(workerB.name);

      expect(db.releaseTasksForMember(workerA.id)).toBe(0);

      // Releasing a worker with 'done' units must not un-complete them.
      expect(db.completeTasksForMember(workerB.id)).toBe(1);
      expect(db.releaseTasksForMember(workerB.id)).toBe(0);
      const afterDone = db.listTasks(colony.id).find((t) => t.id === t3.id);
      expect(afterDone?.status).toBe("done");
      expect(afterDone?.assignee_member_id).toBe(workerB.id);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("setColonyStatus immediately syncs status to members.json on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-status-sync-"));
    try {
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Status Sync",
        objective: "Verify members.json status stays in sync",
        coordinatorSessionId: "sess_status_sync",
        workspaceDir: dir,
      });

      const membersJsonPath = join(dir, "colonies", colony.id, "members.json");
      const readStatus = () => JSON.parse(readFileSync(membersJsonPath, "utf8")).status;

      db.setColonyStatus(colony.id, "completing");
      expect(readStatus()).toBe("completing");

      db.setMemberState(coordinator.id, "killed");
      expect(readStatus()).toBe("completing");

      db.setColonyStatus(colony.id, "completed");
      expect(readStatus()).toBe("completed");

      db.setColonyStatus(colony.id, "interrupted");
      expect(readStatus()).toBe("interrupted");

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("setMemberState clears activity/activity_kind on explicit null but preserves on omitted (Bug #23)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-activity-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Activity Colony",
        objective: "Verify activity clearing",
        coordinatorSessionId: "sess_activity_coord",
        workspaceDir: dir,
      });

      const w1 = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "s_activity_w1",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });

      const activityOf = () => {
        const m = db.getMemberById(w1.id);
        return { activity: m?.activity ?? null, activityKind: m?.activity_kind ?? null };
      };

      // Seed activity + kind
      db.setMemberState(w1.id, "working", { activity: "Running bun test", activityKind: "shell" });
      expect(activityOf()).toEqual({ activity: "Running bun test", activityKind: "shell" });

      // Omitting activity/activityKind preserves both
      db.setMemberState(w1.id, "working");
      expect(activityOf()).toEqual({ activity: "Running bun test", activityKind: "shell" });

      // Explicit nulls clear both columns (regression: COALESCE made these silent no-ops)
      db.setMemberState(w1.id, "waiting", { activity: null, activityKind: null });
      expect(db.getMemberById(w1.id)?.state).toBe("waiting");
      expect(activityOf()).toEqual({ activity: null, activityKind: null });

      // Clearing activity alone also clears its kind (idle/error callers pass only { activity: null })
      db.setMemberState(w1.id, "working", { activity: "Running bun test", activityKind: "shell" });
      db.setMemberState(w1.id, "waiting", { activity: null });
      expect(activityOf()).toEqual({ activity: null, activityKind: null });

      // An explicitly passed kind wins over the paired clear
      db.setMemberState(w1.id, "working", { activity: "Running bun test", activityKind: "tool" });
      db.setMemberState(w1.id, "waiting", { activity: null, activityKind: "shell" });
      expect(activityOf()).toEqual({ activity: null, activityKind: "shell" });

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("setMemberState returns false and skips members.json rewrite when state fields are unchanged (plan.md Bug #23)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-noop-state-"));
    const dbPath = join(dir, "board.db");
    try {
      const sqlite = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Noop State Colony",
        objective: "Verify no-op setMemberState short-circuits",
        coordinatorSessionId: "sess_noop_coord",
        workspaceDir: dir,
      });

      const w1 = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "s_noop_w1",
        role: "worker",
        addedBy: "coordinator",
        groupPrefix: null,
        model: undefined,
        workspaceMode: "inherit",
        workspaceDir: dir,
        workspaceBranch: null,
        brief: "work",
        state: "working",
        lastReadSeq: 0,
        channels: ["main"],
      });

      let syncCount = 0;
      const origSync = (db as unknown as { syncMembersJson: (colonyId: string) => void }).syncMembersJson.bind(db);
      (db as unknown as { syncMembersJson: (colonyId: string) => void }).syncMembersJson = (colonyId: string) => {
        syncCount += 1;
        origSync(colonyId);
      };

      // Transition from working -> waiting writes once and returns true
      expect(db.setMemberState(w1.id, "waiting", { activity: null, pausedQuota: false })).toBe(true);
      expect(syncCount).toBe(1);

      // Repeated identical calls return false and do not rewrite members.json
      expect(db.setMemberState(w1.id, "waiting", { activity: null, pausedQuota: false })).toBe(false);
      expect(db.setMemberState(w1.id, "waiting")).toBe(false);
      expect(syncCount).toBe(1);

      // Changing any single field (error, pausedQuota, activity, activityKind, state) writes and returns true
      expect(db.setMemberState(w1.id, "waiting", { error: "Quota/rate limit reached", pausedQuota: true })).toBe(true);
      expect(syncCount).toBe(2);
      expect(db.setMemberState(w1.id, "waiting", { error: "Quota/rate limit reached", pausedQuota: true })).toBe(false);
      expect(syncCount).toBe(2);

      // Missing member and reviving killed member return false without writing
      expect(db.setMemberState("nonexistent", "waiting")).toBe(false);
      expect(db.setMemberState(w1.id, "killed")).toBe(true);
      expect(syncCount).toBe(3);
      expect(db.setMemberState(w1.id, "waiting")).toBe(false);
      expect(syncCount).toBe(3);

      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });
});
