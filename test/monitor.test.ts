import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ColonyBoardDB } from "../src/storage/db.js";
import { openSqliteDatabase, ColonyBoardDB as BoardDB } from "../src/storage/db.js";
import {
  findChannelStall,
  findUnansweredMentionTarget,
  hasFreshVerifierPass,
  startStallMonitor,
} from "../src/runtime/monitor.js";
import { isDoneHandoffText, parseVerifierVerdict } from "../src/core/verdict.js";
import { parseMentionsFromText } from "../src/core/mentions.js";
import type { BoardPostRow, MemberRow, ColonyRow } from "../src/types.js";

function makeColony(overrides: Partial<ColonyRow> = {}): ColonyRow {
  const staleAt = Date.now() - 60_000;
  return {
    id: "sw_monitor",
    title: "Monitor Colony",
    objective: "Nudge bookkeeping",
    status: "running",
    init_state: "ready",
    owner_pid: process.pid,
    created_at: staleAt,
    updated_at: staleAt,
    last_monitor_nudge_seq: 0,
    monitor_nudge_count: 0,
    ...overrides,
  };
}

function makeMember(overrides: Partial<MemberRow> = {}): MemberRow {
  const staleAt = Date.now() - 60_000;
  return {
    id: "m_coordinator",
    colony_id: "sw_monitor",
    name: "coordinator",
    generation: 1,
    session_id: "sess_coordinator",
    role: "coordinator",
    added_by: "user",
    group_prefix: null,
    model_provider: null,
    model_id: null,
    model_variant: null,
    workspace_mode: "inherit",
    workspace_dir: "C:/repo",
    workspace_branch: null,
    brief: "coordinate",
    state: "waiting",
    wake_mode: "any",
    wait_since: 0,
    last_read_seq: 0,
    last_post_seq: 0,
    last_post_time: null,
    steps: 0,
    activity: null,
    activity_kind: null,
    last_error: null,
    paused_quota: 0,
    track_status: "open",
    last_active_at: staleAt,
    ...overrides,
  };
}

function makePost(overrides: Partial<BoardPostRow> = {}): BoardPostRow {
  return {
    seq: 1,
    colony_id: "sw_monitor",
    colony_seq: 10,
    channel: "main",
    author_name: "coordinator",
    mentions_json: "[]",
    channel_mentions_json: "[]",
    is_all: 0,
    body: "existing board traffic",
    created_at: Date.now() - 60_000,
    ...overrides,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return predicate();
}

describe("stall monitor nudge bookkeeping", () => {
  test("a post that outlives the race timeout commits its seq without a duplicate nudge", async () => {
    const colony = makeColony();
    const coordinator = makeMember();
    const posts: BoardPostRow[] = [makePost()];
    const nudgeUpdates: Array<{ seq: number; count: number }> = [];
    let onPostCalls = 0;

    const db = {
      getActiveColonies: () => [colony],
      listMembers: () => [coordinator],
      getLatestPost: (_colonyId: string) => posts[posts.length - 1] ?? null,
      getLatestPostsWindow: () => ({ posts: [...posts], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      updateMonitorNudge: (_colonyId: string, seq: number, count: number) => {
        nudgeUpdates.push({ seq, count });
        colony.last_monitor_nudge_seq = seq;
        colony.monitor_nudge_count = count;
      },
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      // monitorIntervalMs drives postTimeoutMs (floor of 100ms).
      { stallTimeoutMs: 500, monitorIntervalMs: 20 },
      async (colonyId, authorName, channel, body) => {
        onPostCalls += 1;
        // The real post settles well after the 100ms race timeout.
        await new Promise((r) => setTimeout(r, 150));
        const committed = makePost({
          seq: 100 + onPostCalls,
          colony_seq: 101,
          author_name: authorName,
          body,
          created_at: Date.now(),
          colony_id: colonyId,
          channel,
        });
        posts.push(committed);
        return committed;
      },
    );

    try {
      // 1) While the first post is still pending (after the 100ms race timeout
      //    but before its 150ms settle), a later tick must not start a second post.
      const sawSecondWhilePending = await waitUntil(() => onPostCalls > 1, 135);
      expect(onPostCalls).toBe(1);
      expect(sawSecondWhilePending).toBe(false);

      // 2) The real post's seq is recorded once the underlying promise settles.
      const recordedRealSeq = await waitUntil(() => nudgeUpdates.some((u) => u.seq === 101), 400);
      expect(recordedRealSeq).toBe(true);
      const realSeqUpdates = nudgeUpdates.filter((u) => u.seq === 101);
      expect(realSeqUpdates.length).toBe(1);
      expect(realSeqUpdates[0]).toEqual({ seq: 101, count: 1 });

      // 3) No duplicate nudge overall once the board moved to the committed post.
      await new Promise((r) => setTimeout(r, 120));
      expect(onPostCalls).toBe(1);
    } finally {
      stop();
    }
  });
});

interface CoverageFixture {
  colony: ColonyRow;
  members: MemberRow[];
  posts: BoardPostRow[];
  counts: { total: number; open: number; assigned: number; done: number };
  bodies: string[];
}

function makeCoverageFixture(overrides: {
  colony?: Partial<ColonyRow>;
  members?: MemberRow[];
  open?: number;
} = {}): CoverageFixture {
  const colony = makeColony(overrides.colony);
  const members = overrides.members ?? [makeMember(), makeMember({
    id: "m_worker",
    name: "worker-1",
    role: "worker",
    session_id: "sess_worker",
  })];
  const posts: BoardPostRow[] = [makePost({ colony_seq: 10 })];
  const open = overrides.open ?? 5;
  return {
    colony,
    members,
    posts,
    bodies: [],
    counts: { total: open, open, assigned: 0, done: 0 },
  };
}

function startCoverageMonitor(fixture: CoverageFixture, maxWorkers = 6): () => void {
  const db = {
    getActiveColonies: () => [fixture.colony],
    listMembers: () => fixture.members,
    getLatestPost: () => fixture.posts[fixture.posts.length - 1] ?? null,
    getLatestPostsWindow: () => ({ posts: [...fixture.posts], hasMore: false }),
    getTaskCounts: () => fixture.counts,
    updateMonitorNudge: (_colonyId: string, seq: number, count: number) => {
      fixture.colony.last_monitor_nudge_seq = seq;
      fixture.colony.monitor_nudge_count = count;
    },
  } as unknown as ColonyBoardDB;

  return startStallMonitor(
    db,
    { stallTimeoutMs: 500, monitorIntervalMs: 20, maxWorkers },
    async (colonyId, authorName, channel, body) => {
      fixture.bodies.push(body);
      const committed = makePost({
        seq: 100 + fixture.bodies.length,
        colony_seq: 101 + fixture.bodies.length - 1,
        author_name: authorName,
        body,
        created_at: Date.now() - 60_000,
        colony_id: colonyId,
        channel,
      });
      fixture.posts.push(committed);
      return committed;
    },
  );
}

function coverageBodies(fixture: CoverageFixture): string[] {
  return fixture.bodies.filter((b) => b.includes("[coverage]"));
}

describe("stall monitor coverage nudge", () => {
  test("nudges once for an under-sized worker pool, then only after board movement", async () => {
    const fixture = makeCoverageFixture({ open: 5 });
    const stop = startCoverageMonitor(fixture, 6);
    try {
      expect(await waitUntil(() => coverageBodies(fixture).length === 1, 1000)).toBe(true);
      const first = coverageBodies(fixture)[0];
      expect(first).toContain("5 unit(s) unassigned");
      expect(first).toContain("cap 6");
      expect(first).toContain("1 worker(s) live");

      // No board movement: further ticks must stay silent.
      await new Promise((r) => setTimeout(r, 120));
      expect(coverageBodies(fixture).length).toBe(1);

      // A real board post moves latestSeq and earns a fresh nudge.
      fixture.posts.push(makePost({ seq: 200, colony_seq: 110, body: "board moved", created_at: Date.now() - 60_000 }));
      expect(await waitUntil(() => coverageBodies(fixture).length === 2, 1000)).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(coverageBodies(fixture).length).toBe(2);
    } finally {
      stop();
    }
  });

  test("uses the at-cap message when active open-track workers reach maxWorkers", async () => {
    const workers = Array.from({ length: 6 }, (_, i) =>
      makeMember({
        id: `m_worker_${i}`,
        name: `worker-${i + 1}`,
        role: "worker",
        session_id: `sess_worker_${i}`,
        track_status: "open",
      }),
    );
    const fixture = makeCoverageFixture({ open: 4, members: [makeMember(), ...workers] });
    const stop = startCoverageMonitor(fixture, 6);
    try {
      expect(await waitUntil(() => coverageBodies(fixture).length === 1, 1000)).toBe(true);
      const body = coverageBodies(fixture)[0];
      expect(body).toContain("4 unit(s) unassigned");
      expect(body).toContain("cap 6 is reached");
    } finally {
      stop();
    }
  });

  test("does not treat finished track_status=done workers as occupying maxWorkers cap", async () => {
    const workers = Array.from({ length: 6 }, (_, i) =>
      makeMember({
        id: `m_worker_${i}`,
        name: `worker-${i + 1}`,
        role: "worker",
        session_id: `sess_worker_${i}`,
        track_status: "done",
      }),
    );
    const fixture = makeCoverageFixture({ open: 4, members: [makeMember(), ...workers] });
    const stop = startCoverageMonitor(fixture, 6);
    try {
      expect(await waitUntil(() => coverageBodies(fixture).length === 1, 1000)).toBe(true);
      const body = coverageBodies(fixture)[0];
      expect(body).toContain("4 unit(s) unassigned");
      expect(body).toContain("0 worker(s) live (cap 6)");
      expect(body).not.toContain("cap 6 is reached");
    } finally {
      stop();
    }
  });

  test("does not suggest colony{action:\"plan\"} when a plan is already in progress", async () => {
    const fixture = makeCoverageFixture({ open: 4 });
    fixture.counts = { total: 5, open: 4, assigned: 1, done: 0 };
    const stop = startCoverageMonitor(fixture, 6);
    try {
      expect(await waitUntil(() => coverageBodies(fixture).length === 1, 1000)).toBe(true);
      const body = coverageBodies(fixture)[0];
      expect(body).toContain("add{task_ids:[...]}");
      expect(body).not.toContain('colony{action:"plan"}');
    } finally {
      stop();
    }
  });

  test("does not nudge while a member is working", async () => {
    const working = makeMember({
      id: "m_worker",
      name: "worker-1",
      role: "worker",
      session_id: "sess_worker",
      state: "working",
      last_active_at: Date.now(),
    });
    const fixture = makeCoverageFixture({ open: 5, members: [makeMember(), working] });
    const stop = startCoverageMonitor(fixture, 6);
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(coverageBodies(fixture).length).toBe(0);
    } finally {
      stop();
    }
  });

  test("does not nudge below the open-unit threshold", async () => {
    const fixture = makeCoverageFixture({ open: 2 });
    const stop = startCoverageMonitor(fixture, 6);
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(coverageBodies(fixture).length).toBe(0);
    } finally {
      stop();
    }
  });

  test("does not nudge a colony that is not running", async () => {
    const fixture = makeCoverageFixture({ open: 5, colony: { status: "completed" } });
    const stop = startCoverageMonitor(fixture, 6);
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(coverageBodies(fixture).length).toBe(0);
    } finally {
      stop();
    }
  });
});

describe("hasFreshVerifierPass", () => {
  async function makeBoard() {
    const dir = mkdtempSync(join(tmpdir(), "colony-pass-fresh-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new BoardDB(sqlite, dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Fresh Pass",
      objective: "Verifier pass freshness",
      coordinatorSessionId: "sess_fresh_coord",
      workspaceDir: dir,
    });
    db.insertMember({
      colonyId: colony.id,
      name: "verifier",
      sessionId: "sess_fresh_verifier",
      role: "verifier",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "verify",
      channels: ["main"],
    });
    db.insertMember({
      colonyId: colony.id,
      name: "w1",
      sessionId: "sess_fresh_w1",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "work",
      channels: ["main"],
    });

    const post = (authorName: string, body: string) =>
      db.addPost({
        colonyId: colony.id,
        authorName,
        channel: "main",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body,
      });
    const chatter = (n: number) => {
      for (let i = 0; i < n; i++) post("coordinator", `status update ${i}: still coordinating`);
    };
    const close = () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    };

    return { dir, db, colony, post, chatter, close };
  }

  test("finds a PASS older than the newest 200 posts", async () => {
    const board = await makeBoard();
    try {
      board.post("verifier", "PASS — verified the parser and the CLI");
      board.chatter(250);

      // The pass is 251 posts back; a fixed 200-post window cannot see it.
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);
    } finally {
      board.close();
    }
  });

  test("a worker post after the PASS still invalidates it", async () => {
    const board = await makeBoard();
    try {
      board.post("verifier", "PASS");
      board.chatter(250);
      board.post("w1", "[done] changed the parser again");

      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(false);
    } finally {
      board.close();
    }
  });

  test("a FAIL anywhere above the PASS invalidates it", async () => {
    const board = await makeBoard();
    try {
      board.post("verifier", "PASS");
      board.chatter(250);
      board.post("verifier", "FAIL: the CLI still drops the flag");

      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(false);
    } finally {
      board.close();
    }
  });

  test("stops walking at the first decisive post instead of scanning the whole board", async () => {
    const board = await makeBoard();
    try {
      board.post("verifier", "PASS");
      board.chatter(5);
      board.post("w1", "[done] fresh work");

      // The newest decisive post is a worker post, so the PASS behind it must
      // not count.
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(false);
    } finally {
      board.close();
    }
  });

  test("ignores incremental VERIFIED posts that mention FAIL or withheld PASS", async () => {
    const board = await makeBoard();
    try {
      board.post(
        "verifier",
        "@coordinator VERIFIED (incremental): @checker's initial FAIL was accurate due to race; file now verified. Final PASS withheld until all tracks finish.",
      );
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(false);

      board.post("verifier", "PASS — all tracks verified");
      board.post(
        "verifier",
        "@coordinator VERIFIED (incremental): @checker's initial FAIL was accurate due to race; file now verified. Final PASS withheld until all tracks finish.",
      );
      // An incremental non-verdict post neither satisfies nor breaks an existing PASS.
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);
    } finally {
      board.close();
    }
  });

  test("a killed custom-named verifier's PASS still counts when only live members are passed in (Bug #38)", async () => {
    const board = await makeBoard();
    try {
      const qa = board.db.insertMember({
        colonyId: board.colony.id,
        name: "qa-check",
        sessionId: "sess_fresh_qa_check",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "verify",
        channels: ["main"],
      });
      board.post("qa-check", "PASS — verified the finished work");
      board.db.setMemberState(qa.id, "killed");

      // Sanity: the live-only list really omits the killed verifier.
      expect(board.db.listMembers(board.colony.id, false).some((m) => m.name === "qa-check")).toBe(false);
      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(true);
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);
    } finally {
      board.close();
    }
  });

  test("a system post after PASS does not invalidate it (Bug #38)", async () => {
    const board = await makeBoard();
    try {
      board.post("verifier", "PASS");
      board.post("system", "[quota] @w1 is paused: quota exhausted, auto-resume scheduled.");

      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(true);
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);
    } finally {
      board.close();
    }
  });

  test("a registered worker named system posting after PASS invalidates it (Bug #6)", async () => {
    const board = await makeBoard();
    try {
      // Legacy row predating the reserved-name check: insertMember does not
      // run validateMemberName, so a "system" worker can exist in the DB.
      const sys = board.db.insertMember({
        colonyId: board.colony.id,
        name: "system",
        sessionId: "sess_fresh_system",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "work",
        channels: ["main"],
      });

      board.post("system", "[done] revision 1");
      board.post("verifier", "PASS");
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);

      board.post("system", "[done] revision 2 complete (new unverified work)");
      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(false);
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(false);

      // A killed legacy "system" worker still invalidates (byName keeps it).
      board.post("verifier", "PASS");
      board.db.setMemberState(sys.id, "killed");
      board.post("system", "[done] revision 3 complete (new unverified work)");
      expect(board.db.listMembers(board.colony.id, false).some((m) => m.name === "system")).toBe(false);
      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(false);
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(false);
    } finally {
      board.close();
    }
  });

  test("a legacy system member with a non-worker role keeps role-based freshness semantics after PASS (Bug #6)", async () => {
    // Only a worker-role "system" member invalidates the PASS; monitor /
    // narrator / coordinator members are skipped by role, and a verifier-role
    // "system" member's non-verdict post neither breaks nor renews the PASS.
    const cases: Array<{ role: "monitor" | "narrator" | "coordinator" | "verifier"; body: string }> = [
      { role: "monitor", body: "[stall] colony looks idle" },
      { role: "narrator", body: "Overview: all tracks done" },
      { role: "coordinator", body: "status update: still coordinating" },
      { role: "verifier", body: "incremental check in progress" },
    ];
    for (const c of cases) {
      const board = await makeBoard();
      try {
        board.db.insertMember({
          colonyId: board.colony.id,
          name: "system",
          sessionId: `sess_fresh_system_${c.role}`,
          role: c.role,
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: board.dir,
          brief: "work",
          channels: ["main"],
        });

        board.post("verifier", "PASS — verified the finished work");
        board.post("system", c.body);

        expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(true);
        expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);
      } finally {
        board.close();
      }
    }
  });

  test("custom-named monitor/narrator posts after PASS do not invalidate it, even when killed (Bug #38)", async () => {
    const board = await makeBoard();
    try {
      const watchdog = board.db.insertMember({
        colonyId: board.colony.id,
        name: "watchdog",
        sessionId: "sess_fresh_watchdog",
        role: "monitor",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "watch",
        channels: ["main"],
      });
      const scribe = board.db.insertMember({
        colonyId: board.colony.id,
        name: "scribe",
        sessionId: "sess_fresh_scribe",
        role: "narrator",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "narrate",
        channels: ["main"],
      });

      board.post("verifier", "PASS");
      board.post("watchdog", "[stall] colony looks idle");
      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(true);

      board.post("scribe", "Overview: all tracks done, verdict PASS recorded.");
      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(true);

      board.db.setMemberState(watchdog.id, "killed");
      board.db.setMemberState(scribe.id, "killed");
      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(true);
      expect(hasFreshVerifierPass(board.db, board.colony.id)).toBe(true);
    } finally {
      board.close();
    }
  });

  test("a worker post after PASS still invalidates it when live members are passed in (Bug #38 control)", async () => {
    const board = await makeBoard();
    try {
      board.post("verifier", "PASS");
      board.post("w1", "[done] fresh work after the verdict");

      expect(hasFreshVerifierPass(board.db, board.colony.id, board.db.listMembers(board.colony.id, false))).toBe(false);
    } finally {
      board.close();
    }
  });
});

describe("parseVerifierVerdict", () => {
  test("parses explicit line-start and labeled verdicts", () => {
    expect(parseVerifierVerdict("PASS")).toBe("PASS");
    expect(parseVerifierVerdict("PASS — verified the parser and the CLI")).toBe("PASS");
    expect(parseVerifierVerdict("@coordinator PASS — verified both tracks")).toBe("PASS");
    expect(parseVerifierVerdict("PASS @coordinator — verified both tracks")).toBe("PASS");
    expect(parseVerifierVerdict("FAIL: the CLI still drops the flag")).toBe("FAIL");
    expect(parseVerifierVerdict("@worker FAIL — src/foo.ts:12 missing check")).toBe("FAIL");
    expect(parseVerifierVerdict("Previously saw FAIL in #3.\nVerdict: PASS")).toBe("PASS");
    expect(parseVerifierVerdict("```text\nFAIL test/foo.test.ts\n```\nVerdict: PASS")).toBe("PASS");
    expect(parseVerifierVerdict("- **PASS** — checked")).toBe("PASS");
    expect(parseVerifierVerdict("## [verifier] Verdict: FAIL")).toBe("FAIL");
  });

  test("rejects incidental mentions, blockquotes, fenced blocks, and qualified phrasing", () => {
    expect(
      parseVerifierVerdict(
        "@coordinator VERIFIED (incremental): @checker's initial FAIL was accurate due to race; file now verified. Final PASS withheld until all tracks finish.",
      ),
    ).toBeUndefined();
    expect(parseVerifierVerdict("> @checker posted FAIL earlier\nVERIFIED incrementally")).toBeUndefined();
    expect(parseVerifierVerdict("No FAIL found. Still checking before PASS or FAIL.")).toBeUndefined();
    expect(parseVerifierVerdict("PASS withheld")).toBeUndefined();
    expect(parseVerifierVerdict("PASS pending")).toBeUndefined();
    expect(parseVerifierVerdict("PASS or FAIL")).toBeUndefined();
    expect(parseVerifierVerdict("Verdict: PASS (deferred)")).toBeUndefined();
    expect(parseVerifierVerdict("Status: FAIL not yet confirmed")).toBeUndefined();
  });

  test("uses the last explicit verdict when multiple verdicts appear", () => {
    expect(parseVerifierVerdict("Verdict: FAIL\nAfter rerun:\nVerdict: PASS")).toBe("PASS");
    expect(parseVerifierVerdict("PASS initially\nVerdict: FAIL")).toBe("FAIL");
  });

  test("does not let tilde, 4-backtick, unclosed, or CRLF fenced blocks override FAIL (Bug #22)", () => {
    // Tilde fence containing PASS / Verdict: PASS after FAIL
    expect(
      parseVerifierVerdict(["FAIL: broken", "~~~", "PASS", "Verdict: PASS", "~~~"].join("\n")),
    ).toBe("FAIL");
    // 4-backtick fence containing inner 3-backtick fences and PASS after FAIL
    expect(
      parseVerifierVerdict(
        ["FAIL: broken", "````", "```", "PASS", "Verdict: PASS", "```", "````"].join("\n"),
      ),
    ).toBe("FAIL");
    // Unclosed fenced block containing PASS after FAIL swallows the rest of the body
    expect(
      parseVerifierVerdict(["FAIL: broken", "```", "PASS", "Verdict: PASS"].join("\n")),
    ).toBe("FAIL");
    // CRLF line endings (Windows CI safety): explicit \r\n joins, not file line endings
    expect(
      parseVerifierVerdict(
        ["FAIL: broken", "```text", "PASS", "Verdict: PASS", "```"].join("\r\n"),
      ),
    ).toBe("FAIL");
    expect(
      parseVerifierVerdict(
        ["FAIL: broken", "~~~text", "PASS", "Verdict: PASS", "~~~"].join("\r\n"),
      ),
    ).toBe("FAIL");
  });
});

describe("isDoneHandoffText", () => {
  test("matches line-anchored [done] handoffs with optional mentions and punctuation", () => {
    expect(isDoneHandoffText("[done] done")).toBe(true);
    expect(isDoneHandoffText("@coordinator [done] done")).toBe(true);
    expect(isDoneHandoffText("@coordinator: [done] done")).toBe(true);
    expect(isDoneHandoffText("@coordinator — [done] done")).toBe(true);
    expect(isDoneHandoffText("@coordinator - [done] done")).toBe(true);
    expect(isDoneHandoffText("@coordinator, @verifier [done] done")).toBe(true);
    expect(isDoneHandoffText("Status update\n@coordinator — [done] finished")).toBe(true);
  });

  test("ignores fenced code blocks, blockquotes, and mid-sentence prose", () => {
    expect(isDoneHandoffText("```text\n@coordinator [done] example\n```")).toBe(false);
    expect(isDoneHandoffText("~~~\n@coordinator [done] example\n~~~")).toBe(false);
    expect(isDoneHandoffText("> @coordinator [done] quoted")).toBe(false);
    expect(isDoneHandoffText("Waiting for @api [done] before starting")).toBe(false);
  });
});

describe("monitor stall targeting regressions", () => {
  test("coordinator-authored latest post with unread seq does not emit 'is unread' nudge", async () => {
    const staleAt = Date.now() - 60_000;
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      state: "waiting",
      last_read_seq: 1,
      last_active_at: staleAt,
    });
    const qa = makeMember({
      id: "m_qa",
      name: "qa",
      role: "verifier",
      session_id: "sess_qa",
      state: "waiting",
      last_post_seq: 2,
      last_active_at: staleAt,
    });
    const verifyPost: BoardPostRow = {
      seq: 3,
      colony_id: "sw_monitor",
      colony_seq: 3,
      channel: "main",
      author_name: "coordinator",
      body: "@qa [verify] All worker tracks are complete.",
      mentions_json: JSON.stringify(["qa"]),
      channel_mentions_json: "[]",
      is_all: 0,
      created_at: staleAt,
    };

    const nudges: string[] = [];
    const db = {
      getActiveColonies: () => [makeColony({ status: "running" })],
      listMembers: () => [coord, qa],
      getLatestPost: () => verifyPost,
      getLatestPostsWindow: () => ({ posts: [verifyPost], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      updateMonitorNudge: () => {},
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 1000, monitorIntervalMs: 25 },
      async (_c, _a, _ch, text) => {
        nudges.push(text);
        return {
          ...verifyPost,
          seq: 4,
          colony_seq: 4,
          author_name: "monitor",
          body: text,
        };
      },
    );
    try {
      expect(await waitUntil(() => nudges.length >= 1, 1000)).toBe(true);
      expect(nudges[0]).not.toContain("is unread");
      expect(nudges[0]).toContain("@qa [stall] #3 is waiting on your reply");
    } finally {
      stop();
    }
  });

  test("findUnansweredMentionTarget catches stuck working members and @verifier alias, and monitor escalates after one direct re-ping", async () => {
    const now = Date.now();
    const staleAt = now - 60_000;
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      state: "waiting",
      last_read_seq: 5,
      last_active_at: staleAt,
    });
    const stuckQa = makeMember({
      id: "m_qa",
      name: "qa",
      role: "verifier",
      session_id: "sess_qa",
      state: "working",
      last_post_seq: 2,
      last_active_at: staleAt,
    });
    const mentionPost: BoardPostRow = {
      seq: 3,
      colony_id: "sw_monitor",
      colony_seq: 3,
      channel: "main",
      author_name: "coordinator",
      body: "@verifier please verify completed work",
      mentions_json: JSON.stringify(["verifier"]),
      channel_mentions_json: "[]",
      is_all: 0,
      created_at: staleAt,
    };

    // Without stallTimeoutMs, working member is ignored
    expect(findUnansweredMentionTarget([coord, stuckQa], [mentionPost])).toBeUndefined();

    // With stallTimeoutMs, stuck working member is caught via @verifier alias
    const target = findUnansweredMentionTarget([coord, stuckQa], [mentionPost], {
      now,
      stallTimeoutMs: 1000,
    });
    expect(target?.member.name).toBe("qa");
    expect(target?.mentionPost.colony_seq).toBe(3);

    // startStallMonitor directly re-pings @qa once, then escalates to @coordinator
    const nudges: string[] = [];
    const colony = makeColony({ status: "running" });
    const db = {
      getActiveColonies: () => [colony],
      listMembers: () => [coord, stuckQa],
      getLatestPost: () => mentionPost,
      getLatestPostsWindow: () => ({ posts: [mentionPost], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      updateMonitorNudge: (_id: string, seq: number, count: number) => {
        colony.last_monitor_nudge_seq = seq;
        colony.monitor_nudge_count = count;
      },
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 1000, monitorIntervalMs: 25 },
      async (_c, _a, _ch, text) => {
        nudges.push(text);
        return {
          ...mentionPost,
          seq: 3 + nudges.length,
          colony_seq: 3 + nudges.length,
          author_name: "monitor",
          body: text,
        };
      },
    );
    try {
      expect(await waitUntil(() => nudges.length >= 2, 1000)).toBe(true);
      expect(nudges[0]).toContain("@qa [stall] #3 is waiting on your reply");
      expect(nudges[1]).toContain("@coordinator [stall] @qa has not answered #3 even after a direct re-ping");
    } finally {
      stop();
    }
  });
});

describe("Bug #30 direct stall re-ping targeting", () => {
  test("tick-1 re-ping mentions only the unanswered worker; tick-2 escalation mentions @coordinator", async () => {
    const staleAt = Date.now() - 60_000;
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      state: "waiting",
      last_read_seq: 5,
      last_active_at: staleAt,
    });
    const worker = makeMember({
      id: "m_worker",
      name: "worker-1",
      role: "worker",
      session_id: "sess_worker",
      state: "waiting",
      last_post_seq: 2,
      last_active_at: staleAt,
    });
    const mentionPost: BoardPostRow = {
      seq: 3,
      colony_id: "sw_monitor",
      colony_seq: 3,
      channel: "main",
      author_name: "coordinator",
      body: "@worker-1 please finish the track",
      mentions_json: JSON.stringify(["worker-1"]),
      channel_mentions_json: "[]",
      is_all: 0,
      created_at: staleAt,
    };

    const nudges: string[] = [];
    const colony = makeColony({ status: "running" });
    const db = {
      getActiveColonies: () => [colony],
      listMembers: () => [coord, worker],
      getLatestPost: () => mentionPost,
      getLatestPostsWindow: () => ({ posts: [mentionPost], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      updateMonitorNudge: (_id: string, seq: number, count: number) => {
        colony.last_monitor_nudge_seq = seq;
        colony.monitor_nudge_count = count;
      },
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 1000, monitorIntervalMs: 25 },
      async (_c, _a, _ch, text) => {
        nudges.push(text);
        return {
          ...mentionPost,
          seq: 3 + nudges.length,
          colony_seq: 3 + nudges.length,
          author_name: "monitor",
          body: text,
        };
      },
    );
    try {
      expect(await waitUntil(() => nudges.length >= 2, 1000)).toBe(true);
      // Tick 1: direct re-ping must not embed a literal @coordinator mention.
      expect(nudges[0]).toContain("@worker-1 [stall] #3 is waiting on your reply");
      expect(nudges[0]).toContain("to the coordinator.");
      expect(nudges[0]).not.toContain("@coordinator");
      expect(parseMentionsFromText(nudges[0]).memberMentions).toEqual(["worker-1"]);
      expect(parseMentionsFromText(nudges[0]).isAll).toBe(false);
      // Tick 2: escalation does address @coordinator.
      expect(nudges[1]).toContain("@coordinator [stall] @worker-1 has not answered #3 even after a direct re-ping");
      expect(parseMentionsFromText(nudges[1]).memberMentions).toEqual(["coordinator", "worker-1"]);
    } finally {
      stop();
    }
  });

  test("direct ping to waiting @verifier mentions only the verifier", async () => {
    const staleAt = Date.now() - 60_000;
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      state: "waiting",
      last_read_seq: 10,
      last_active_at: staleAt,
    });
    const worker = makeMember({
      id: "m_worker",
      name: "worker-1",
      role: "worker",
      session_id: "sess_worker",
      state: "waiting",
      last_post_seq: 2,
      track_status: "done",
      last_active_at: staleAt,
    });
    const verifier = makeMember({
      id: "m_verifier",
      name: "verifier",
      role: "verifier",
      session_id: "sess_verifier",
      state: "waiting",
      last_active_at: staleAt,
    });
    const donePost = makePost({
      seq: 2,
      colony_seq: 2,
      author_name: "worker-1",
      mentions_json: "[]",
      is_all: 0,
      body: "[done] finished the track",
      created_at: staleAt,
    });

    const nudges: string[] = [];
    const colony = makeColony({ status: "running" });
    const db = {
      getActiveColonies: () => [colony],
      listMembers: () => [coord, worker, verifier],
      getLatestPost: () => donePost,
      getLatestPostsWindow: () => ({ posts: [donePost], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      updateMonitorNudge: (_id: string, seq: number, count: number) => {
        colony.last_monitor_nudge_seq = seq;
        colony.monitor_nudge_count = count;
      },
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 1000, monitorIntervalMs: 25 },
      async (_c, _a, _ch, text) => {
        nudges.push(text);
        return makePost({
          seq: 2 + nudges.length,
          colony_seq: 2 + nudges.length,
          author_name: "monitor",
          body: text,
          created_at: Date.now(),
        });
      },
    );
    try {
      expect(await waitUntil(() => nudges.length >= 1, 1000)).toBe(true);
      expect(nudges[0]).toBe(
        "@verifier [stall] All worker tracks are done; please verify pending work or post PASS to the coordinator.",
      );
      expect(nudges[0]).not.toContain("@coordinator");
      expect(parseMentionsFromText(nudges[0]).memberMentions).toEqual(["verifier"]);
      expect(parseMentionsFromText(nudges[0]).isAll).toBe(false);
    } finally {
      stop();
    }
  });
});

describe("phase 3C monitor refinements", () => {
  test("result-to-nobody: worker post without @mentions or is_all emits specialized unread nudge", async () => {
    const staleAt = Date.now() - 60_000;
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      state: "waiting",
      last_read_seq: 1,
      last_active_at: staleAt,
    });
    const worker = makeMember({
      id: "m_w1",
      name: "worker-1",
      role: "worker",
      session_id: "sess_w1",
      state: "waiting",
      last_read_seq: 2,
      last_post_seq: 2,
      last_active_at: staleAt,
    });
    const workerDonePost = makePost({
      seq: 2,
      colony_seq: 2,
      author_name: "worker-1",
      mentions_json: "[]",
      is_all: 0,
      body: "[done] finished work",
      created_at: staleAt,
    });

    const nudges: string[] = [];
    const colony = makeColony({ status: "running" });
    const db = {
      getActiveColonies: () => [colony],
      listMembers: () => [coord, worker],
      getLatestPost: () => workerDonePost,
      getLatestPostsWindow: () => ({ posts: [workerDonePost], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      listChannels: () => [],
      getMemberChannels: () => ["main"],
      updateMonitorNudge: (_id: string, seq: number, count: number) => {
        colony.last_monitor_nudge_seq = seq;
        colony.monitor_nudge_count = count;
      },
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 1000, monitorIntervalMs: 25 },
      async (_c, _a, _ch, text) => {
        nudges.push(text);
        return makePost({
          seq: 3,
          colony_seq: 3,
          author_name: "monitor",
          body: text,
          created_at: Date.now(),
        });
      },
    );
    try {
      expect(await waitUntil(() => nudges.length >= 1, 1000)).toBe(true);
      expect(nudges[0]).toBe(
        "@coordinator [stall] #2 (from @worker-1) posted a result without @mentioning anyone and is unread; all members are waiting.",
      );
    } finally {
      stop();
    }
  });

  test("channel stall: detects unread active non-main channel post and ignores archived channels", async () => {
    const staleAt = Date.now() - 60_000;
    const dir = mkdtempSync(join(tmpdir(), "colony-ch-stall-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new BoardDB(sqlite, dir);

    try {
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Channel Stall",
        objective: "Detect unread channel traffic",
        coordinatorSessionId: "sess_ch_coord",
        workspaceDir: dir,
      });
      db.markColonyInitializationReady(colony.id, coordinator.id);

      db.createChannel(colony.id, "backend", "Backend sync", "coordinator");
      db.createChannel(colony.id, "old", "Archived", "coordinator");

      db.insertMember({
        colonyId: colony.id,
        name: "backend-lead",
        sessionId: "sess_lead",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "lead backend",
        channels: ["main", "backend", "old"],
      });
      db.insertMember({
        colonyId: colony.id,
        name: "api",
        sessionId: "sess_api",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "api worker",
        channels: ["main", "backend", "old"],
      });

      db.archiveChannel(colony.id, "old");

      // Post in archived channel #old (newer seq than #backend) — must be ignored.
      const backendPost = db.addPost({
        colonyId: colony.id,
        authorName: "backend-lead",
        channel: "backend",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: "Schema ready for API integration",
      });
      db.addPost({
        colonyId: colony.id,
        authorName: "backend-lead",
        channel: "old",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: "Old note",
      });
      // Coordinator read past all posts so coordinator-unread does not fire.
      const latest = db.getLatestPost(colony.id)!;
      const members = db.listMembers(colony.id, false).map((m) => ({
        ...m,
        state: "waiting" as const,
        last_active_at: staleAt,
        last_read_seq: m.role === "coordinator" ? latest.colony_seq : 0,
      }));
      const windowPosts = db.getLatestPostsWindow(colony.id, 200).posts;

      const detected = findChannelStall(db, colony.id, members, windowPosts);
      expect(detected).toBeDefined();
      expect(detected?.channel).toBe("backend");
      expect(detected?.post.colony_seq).toBe(backendPost.colony_seq);
      expect(detected?.waitingSubscribers).toEqual(["api"]);

      // Also verify startStallMonitor reports #backend and @api
      const staleColony = { ...db.getColony(colony.id)!, created_at: staleAt, updated_at: staleAt };
      const staleLatest = { ...latest, created_at: staleAt };
      const staleWindowPosts = windowPosts.map((p) => ({ ...p, created_at: staleAt }));
      const nudges: string[] = [];
      const monitorDb = {
        getActiveColonies: () => [staleColony],
        listMembers: () => members,
        getLatestPost: () => staleLatest,
        getLatestPostsWindow: () => ({ posts: staleWindowPosts, hasMore: false }),
        getPostsBefore: () => ({ posts: [], hasMore: false }),
        getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
        listChannels: (id: string) => db.listChannels(id),
        getMemberChannels: (id: string, memberId: string) => db.getMemberChannels(id, memberId),
        updateMonitorNudge: (_id: string, seq: number, count: number) => {
          staleColony.last_monitor_nudge_seq = seq;
          staleColony.monitor_nudge_count = count;
        },
      } as unknown as ColonyBoardDB;

      const stop = startStallMonitor(
        monitorDb,
        { stallTimeoutMs: 1000, monitorIntervalMs: 25 },
        async (_c, _a, _ch, text) => {
          nudges.push(text);
          return makePost({
            seq: latest.seq + 1,
            colony_seq: latest.colony_seq + 1,
            author_name: "monitor",
            body: text,
            created_at: Date.now(),
          });
        },
      );
      try {
        expect(await waitUntil(() => nudges.length >= 1, 1000)).toBe(true);
        expect(nudges[0]).toBe(
          `@coordinator [stall] Channel #backend stalled: #${backendPost.colony_seq} (from @backend-lead) is unread by waiting subscriber(s) (@api).`,
        );
      } finally {
        stop();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dormancy + resume: stops after 3 nudges without board movement and resumes after updateMonitorNudge(0, 0)", async () => {
    const staleAt = Date.now() - 60_000;
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      state: "waiting",
      last_read_seq: 10,
      last_active_at: staleAt,
    });
    const post = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "coordinator",
      created_at: staleAt,
    });
    const colony = makeColony({
      status: "running",
      last_monitor_nudge_seq: 10,
      monitor_nudge_count: 3,
    });

    const nudges: string[] = [];
    const db = {
      getActiveColonies: () => [colony],
      listMembers: () => [coord],
      getLatestPost: () => post,
      getLatestPostsWindow: () => ({ posts: [post], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      listChannels: () => [],
      getMemberChannels: () => ["main"],
      updateMonitorNudge: (_id: string, seq: number, count: number) => {
        colony.last_monitor_nudge_seq = seq;
        colony.monitor_nudge_count = count;
      },
    } as unknown as ColonyBoardDB;

    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 500, monitorIntervalMs: 25 },
      async (_c, _a, _ch, text) => {
        nudges.push(text);
        return makePost({
          seq: 10 + nudges.length,
          colony_seq: 10 + nudges.length,
          author_name: "monitor",
          body: text,
          created_at: Date.now(),
        });
      },
    );
    try {
      // Dormant at monitor_nudge_count === 3 with latestSeq <= last_monitor_nudge_seq
      await new Promise((r) => setTimeout(r, 120));
      expect(nudges.length).toBe(0);

      // Simulate @monitor resume resetting nudge tracking
      db.updateMonitorNudge(colony.id, 0, 0);

      expect(await waitUntil(() => nudges.length >= 1, 1000)).toBe(true);
      expect(colony.monitor_nudge_count).toBe(1);
    } finally {
      stop();
    }
  });
});
