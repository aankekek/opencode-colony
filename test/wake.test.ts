import { describe, expect, test } from "bun:test";
import type { ColonyBoardDB } from "../src/storage/db.js";
import type { BoardPostRow, MemberRow } from "../src/types.js";
import { createWakeController, type WaiterEntry } from "../src/runtime/wake.js";

function makeMember(overrides: Partial<MemberRow> = {}): MemberRow {
  return {
    id: "m_worker",
    colony_id: "sw1",
    name: "worker1",
    generation: 1,
    session_id: "sess_worker1",
    role: "worker",
    added_by: "coordinator",
    group_prefix: null,
    model_provider: null,
    model_id: null,
    model_variant: null,
    workspace_mode: "inherit",
    workspace_dir: "/tmp/repo",
    workspace_branch: null,
    brief: "work",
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
    track_status: "done",
    last_active_at: 0,
    ...overrides,
  };
}

function makePost(overrides: Partial<BoardPostRow> = {}): BoardPostRow {
  return {
    seq: 1,
    colony_id: "sw1",
    colony_seq: 5,
    channel: "main",
    author_name: "coordinator",
    mentions_json: "[]",
    channel_mentions_json: "[]",
    is_all: 0,
    body: "latest board traffic",
    created_at: 0,
    ...overrides,
  };
}

interface StubOptions {
  setMemberState?: (id: string, state: string) => void;
  advanceReadCursor?: (id: string, seq: number) => void;
  getPostsPage?: () => { posts: BoardPostRow[]; hasMore: boolean };
}

function makeDeps(options: StubOptions = {}) {
  const worker = makeMember();
  const coord = makeMember({
    id: "m_coord",
    name: "coordinator",
    role: "coordinator",
    session_id: "sess_coord",
  });
  const latestPost = makePost({ author_name: "worker" });
  const dbStub = {
    getColony: () => ({ id: "sw1", status: "running", init_state: "ready" }),
    getMemberById: (id: string) => (id === coord.id ? coord : worker),
    getMemberChannels: () => ["main"],
    getMemberByName: (_colonyId: string, name: string) => (name === coord.name ? coord : worker),
    listMembers: () => [coord, worker],
    getLatestPostsWindow: () => ({ posts: [] }),
    getLatestPost: () => latestPost,
    getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
    getPostsPage: options.getPostsPage ?? (() => ({ posts: [latestPost], hasMore: false })),
    setMemberState: options.setMemberState ?? (() => {}),
    advanceReadCursor: options.advanceReadCursor ?? (() => {}),
    addPost: () => makePost(),
  };
  const waiters = new Map<string, WaiterEntry>();
  const emitted: unknown[] = [];
  const controller = createWakeController({
    db: dbStub as unknown as ColonyBoardDB,
    getAutoSpawnVerifier: () => false,
    waiters,
    promptSession: async () => undefined,
    emitColonyChanged: (event) => {
      emitted.push(event);
    },
    spawnVerifier: async () => undefined,
  });
  return { controller, waiters, worker, coord, latestPost, emitted };
}

function parkWaiter(
  waiters: Map<string, WaiterEntry>,
  memberId: string,
  sinceSeq = 0,
  mentionsOnly = false,
) {
  const resolved: Array<{ posts: BoardPostRow[]; aborted?: boolean; handoff?: string }> = [];
  waiters.set(memberId, {
    sinceSeq,
    mentionsOnly,
    resolve: (res) => resolved.push(res),
  });
  return resolved;
}

describe("wake controller settles parked waiters even when DB work throws", () => {
  test("wakeMember resolves a parked waiter when db.setMemberState throws", async () => {
    const { controller, waiters, worker, latestPost } = makeDeps({
      setMemberState: () => {
        throw new Error("setMemberState failed");
      },
    });
    const resolved = parkWaiter(waiters, worker.id);

    await expect(controller.wakeMember(worker, latestPost)).resolves.toBeUndefined();

    expect(waiters.has(worker.id)).toBe(false);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].posts).toHaveLength(1);
    expect(resolved[0].posts[0].colony_seq).toBe(latestPost.colony_seq);
  });

  test("wakeMember resolves a parked waiter when db.advanceReadCursor throws", async () => {
    const { controller, waiters, worker, latestPost } = makeDeps({
      advanceReadCursor: () => {
        throw new Error("advanceReadCursor failed");
      },
    });
    const resolved = parkWaiter(waiters, worker.id);

    await expect(controller.wakeMember(worker, latestPost)).resolves.toBeUndefined();

    expect(waiters.has(worker.id)).toBe(false);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].posts[0].colony_seq).toBe(latestPost.colony_seq);
    expect(resolved[0].aborted).toBeUndefined();
  });

  test("maybeWakeIdleCoordinator resolves a parked coordinator when db.getPostsPage throws", async () => {
    const { controller, waiters, coord, latestPost } = makeDeps({
      getPostsPage: () => {
        throw new Error("getPostsPage failed");
      },
    });
    const resolved = parkWaiter(waiters, coord.id);

    await expect(controller.maybeWakeIdleCoordinator("sw1", latestPost)).resolves.toBeUndefined();

    // The coordinator waiter must be removed and resolved, not left orphaned.
    expect(waiters.has(coord.id)).toBe(false);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].handoff).toBeDefined();
    expect(resolved[0].posts).toHaveLength(1);
    expect(resolved[0].posts[0].colony_seq).toBe(latestPost.colony_seq);
  });

  test("maybeWakeIdleCoordinator resolves a parked coordinator when db.advanceReadCursor throws", async () => {
    const { controller, waiters, coord, latestPost } = makeDeps({
      advanceReadCursor: () => {
        throw new Error("advanceReadCursor failed");
      },
    });
    const resolved = parkWaiter(waiters, coord.id);

    await expect(controller.maybeWakeIdleCoordinator("sw1", latestPost)).resolves.toBeUndefined();

    expect(waiters.has(coord.id)).toBe(false);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].handoff).toBeDefined();
  });
});

describe("verification requests are serialized per colony", () => {
  test("concurrent ensureVerifierForCompletedWork posts [verify] exactly once", async () => {
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      session_id: "sess_coord",
    });
    // Stub deliberately keeps the verifier in "waiting": member-state writes are
    // not persisted, so both overlapping calls reach the dedupe guards instead of
    // short-circuiting on the transient "working" state.
    const verifier = makeMember({
      id: "m_ver",
      name: "verifier",
      role: "verifier",
      session_id: "sess_ver",
      wake_mode: "any",
      state: "waiting",
    });
    const latestPost = makePost({ author_name: "worker1", colony_seq: 5 });
    const addedPosts: Array<{ body: string; colony_seq: number }> = [];

    const dbStub = {
      getColony: () => ({ id: "sw1", status: "running", init_state: "ready" }),
      getMemberById: (id: string) => (id === coord.id ? coord : verifier),
      getMemberByName: (_colonyId: string, name: string) =>
        name === coord.name ? coord : name === verifier.name ? verifier : undefined,
      getMemberChannels: () => ["main"],
      getChannel: () => ({ id: "ch_main", colony_id: "sw1", name: "main", archived: 0 }),
      listMembers: () => [coord, verifier],
      getLatestPost: () => latestPost,
      getPostsPage: () => ({
        posts: [makePost({ author_name: "coordinator", colony_seq: 6, body: "@verifier [verify]" })],
        hasMore: false,
      }),
      setMemberState: () => {},
      advanceReadCursor: () => {},
      addPost: (args: { body: string }) => {
        const post = makePost({ author_name: "coordinator", colony_seq: 6, body: args.body });
        addedPosts.push({ body: post.body, colony_seq: post.colony_seq });
        return post;
      },
    };

    const controller = createWakeController({
      db: dbStub as unknown as ColonyBoardDB,
      getAutoSpawnVerifier: () => true,
      waiters: new Map<string, WaiterEntry>(),
      // Delay inside postToBoard's wake delivery keeps the request in flight.
      promptSession: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      emitColonyChanged: () => {},
      spawnVerifier: async () => undefined,
    });

    const outcomes = await Promise.all([
      controller.ensureVerifierForCompletedWork("sw1", coord, latestPost),
      controller.ensureVerifierForCompletedWork("sw1", coord, latestPost),
    ]);

    expect(addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(1);
    expect(outcomes.filter((o) => o === "requested")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "in_progress")).toHaveLength(1);
    expect(outcomes.sort()).toEqual(["in_progress", "requested"]);

    // The seq guard still suppresses a later request for the same post.
    await expect(controller.ensureVerifierForCompletedWork("sw1", coord, latestPost)).resolves.toBe(
      "in_progress",
    );
    expect(addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(1);
  });

  test("postToBoard filters unknown @tokens like @media out of stored mentions", async () => {
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      session_id: "sess_coord",
    });
    const worker = makeMember({
      id: "m_css",
      name: "css-dev",
      role: "worker",
      session_id: "sess_css",
    });
    const recordedMentions: string[][] = [];
    const dbStub = {
      getColony: () => ({ id: "sw1", status: "running", init_state: "ready" }),
      getChannel: () => ({ id: "ch_main", colony_id: "sw1", name: "main", archived: 0 }),
      getMemberByName: (_colonyId: string, name: string) =>
        name === coord.name ? coord : name === worker.name ? worker : undefined,
      getMemberChannels: () => ["main"],
      listMembers: () => [coord, worker],
      addPost: (args: { body: string; mentions: string[] }) => {
        recordedMentions.push(args.mentions);
        return makePost({
          author_name: "verifier",
          body: args.body,
          mentions_json: JSON.stringify(args.mentions),
        });
      },
      setMemberState: () => {},
      advanceReadCursor: () => {},
      getPostsPage: () => ({ posts: [], hasMore: false }),
    };

    const controller = createWakeController({
      db: dbStub as unknown as ColonyBoardDB,
      getAutoSpawnVerifier: () => false,
      waiters: new Map<string, WaiterEntry>(),
      promptSession: async () => undefined,
      emitColonyChanged: () => {},
      spawnVerifier: async () => undefined,
    });

    await controller.postToBoard(
      "sw1",
      "verifier",
      "main",
      "PASS @coordinator — checked @media (prefers-reduced-motion) and @css-dev output.",
    );
    expect(recordedMentions).toEqual([["coordinator", "css-dev"]]);
  });
});

describe("Bug #7: automatic verifier cannot cite a handoff it cannot read", () => {
  function makeVisibilityFixture(opts: {
    withVerifier: boolean;
    verifierChannels?: string[];
    verifierState?: MemberRow["state"];
    verifierPausedQuota?: number;
    autoSpawnVerifier?: boolean;
    extraVerifiers?: Array<{
      id: string;
      name: string;
      state: MemberRow["state"];
      channels: string[];
      pausedQuota?: number;
    }>;
  }) {
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      session_id: "sess_coord",
    });
    const verifier = opts.withVerifier
      ? makeMember({
          id: "m_ver",
          name: "verifier",
          role: "verifier",
          session_id: "sess_ver",
          wake_mode: "any",
          state: opts.verifierState ?? "waiting",
          paused_quota: opts.verifierPausedQuota ?? 0,
        })
      : undefined;
    const extraVerifiers = (opts.extraVerifiers ?? []).map((v) =>
      makeMember({
        id: v.id,
        name: v.name,
        role: "verifier",
        session_id: `sess_${v.name}`,
        wake_mode: "any",
        state: v.state,
        paused_quota: v.pausedQuota ?? 0,
      }),
    );
    const worker = makeMember({
      id: "m_worker",
      name: "worker1",
      role: "worker",
      session_id: "sess_worker1",
      state: "waiting",
      track_status: "done",
    });
    const members = [coord, worker, ...(verifier ? [verifier] : []), ...extraVerifiers];
    let windowPosts: BoardPostRow[] = [];
    const channelsByMemberId = new Map<string, string[]>([
      ...(verifier ? [[verifier.id, opts.verifierChannels ?? ["main"]] as const] : []),
      ...(opts.extraVerifiers ?? []).map((v) => [v.id, v.channels] as const),
    ]);
    const addedPosts: Array<{ body: string; colony_seq: number }> = [];
    const spawnCalls: Array<{ name: string; brief: string; channels?: string[] }> = [];

    const dbStub = {
      getColony: () => ({ id: "sw1", status: "running", init_state: "ready" }),
      getMemberById: (id: string) => members.find((m) => m.id === id),
      getMemberByName: (_colonyId: string, name: string) => members.find((m) => m.name === name),
      getMemberChannels: (_colonyId: string, memberId: string) =>
        channelsByMemberId.get(memberId) ?? ["main"],
      getChannel: () => ({ id: "ch_main", colony_id: "sw1", name: "main", archived: 0 }),
      listMembers: (_colonyId: string, includeKilled?: boolean) =>
        includeKilled ? [...members] : members.filter((m) => m.state !== "killed"),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      getLatestPostsWindow: () => ({ posts: [...windowPosts], hasMore: false }),
      getLatestPost: () => makePost({ author_name: "worker1", colony_seq: 5 }),
      getPostsPage: () => ({
        posts: [makePost({ author_name: "coordinator", colony_seq: 6, body: "@verifier [verify]" })],
        hasMore: false,
      }),
      setMemberState: () => {},
      advanceReadCursor: () => {},
      addPost: (args: { body: string }) => {
        const post = makePost({ author_name: "coordinator", colony_seq: 6 + addedPosts.length, body: args.body });
        addedPosts.push({ body: post.body, colony_seq: post.colony_seq });
        return post;
      },
    };

    const controller = createWakeController({
      db: dbStub as unknown as ColonyBoardDB,
      getAutoSpawnVerifier: () => opts.autoSpawnVerifier ?? true,
      waiters: new Map<string, WaiterEntry>(),
      promptSession: async () => undefined,
      emitColonyChanged: () => {},
      spawnVerifier: async (args) => {
        spawnCalls.push(args);
      },
    });
    return {
      controller,
      coord,
      addedPosts,
      spawnCalls,
      setVerifierChannels: (channels: string[]) => {
        if (verifier) channelsByMemberId.set(verifier.id, channels);
      },
      setWindowPosts: (posts: BoardPostRow[]) => {
        windowPosts = posts;
      },
    };
  }

  test("new verifier: non-main handoff is not cited and no verifier is spawned", async () => {
    const fx = makeVisibilityFixture({ withVerifier: false });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "unavailable",
    );
    expect(fx.spawnCalls).toHaveLength(0);
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);

    // Blocked calls must not burn spawn attempts (cap is 3): repeat past the
    // cap, then a visible (main) handoff must still spawn.
    for (let i = 0; i < 3; i++) {
      await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
        "unavailable",
      );
    }
    expect(fx.spawnCalls).toHaveLength(0);

    const mainHandoff = makePost({ author_name: "worker1", colony_seq: 6, channel: "main" });
    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, mainHandoff)).resolves.toBe(
      "spawned",
    );
    expect(fx.spawnCalls).toHaveLength(1);
    expect(fx.spawnCalls[0].channels).toEqual(["main"]);
    expect(fx.spawnCalls[0].brief).toContain("#6");

    // The same gate covers the incremental brief: no second spawn for a
    // non-main incremental handoff.
    const incrementalHandoff = makePost({ author_name: "worker1", colony_seq: 7, channel: "tests" });
    await expect(
      fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, incrementalHandoff, { incremental: true }),
    ).resolves.toBe("unavailable");
    expect(fx.spawnCalls).toHaveLength(1);
  });

  test("existing verifier subscribed only to main: non-main handoff returns unavailable without posting [verify]", async () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main"] });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "unavailable",
    );
    expect(fx.spawnCalls).toHaveLength(0);
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);

    // No dedupe record was written, so a retry is unavailable again (not in_progress).
    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "unavailable",
    );
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);
  });

  test("existing verifier subscribed to the handoff channel: [verify] is requested as before", async () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main", "tests"] });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "requested",
    );
    expect(fx.spawnCalls).toHaveLength(0);
    const verifyPosts = fx.addedPosts.filter((p) => p.body.includes("[verify]"));
    expect(verifyPosts).toHaveLength(1);
    expect(verifyPosts[0].body).toContain("handoff #5");
  });

  test("working verifier that cannot read the handoff channel does not defer as in_progress", async () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main"], verifierState: "working" });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "unavailable",
    );
    expect(fx.spawnCalls).toHaveLength(0);
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);
  });

  test("working verifier subscribed to the handoff channel still defers as in_progress", async () => {
    const fx = makeVisibilityFixture({
      withVerifier: true,
      verifierChannels: ["main", "tests"],
      verifierState: "working",
    });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "in_progress",
    );
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);
  });

  test("mixed verifiers: main-only working verifier does not block a tests-subscribed waiting verifier", async () => {
    const fx = makeVisibilityFixture({
      withVerifier: true,
      verifierChannels: ["main"],
      verifierState: "working",
      extraVerifiers: [{ id: "m_ver2", name: "verifier-2", state: "waiting", channels: ["main", "tests"] }],
    });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "requested",
    );
    expect(fx.spawnCalls).toHaveLength(0);
    const verifyPosts = fx.addedPosts.filter((p) => p.body.includes("[verify]"));
    expect(verifyPosts).toHaveLength(1);
    expect(verifyPosts[0].body).toContain("@verifier-2");
    expect(verifyPosts[0].body).toContain("handoff #5");
  });

  test("existing tests-subscribed verifier: incremental handoff is requested with incremental brief", async () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main", "tests"] });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(
      fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff, { incremental: true }),
    ).resolves.toBe("requested");
    const verifyPosts = fx.addedPosts.filter((p) => p.body.includes("[verify]"));
    expect(verifyPosts).toHaveLength(1);
    expect(verifyPosts[0].body).toContain("Incremental verification ready");
    expect(verifyPosts[0].body).toContain("handoff #5");
  });

  test("paused waiting verifier is skipped in favor of the next eligible visible verifier", async () => {
    const fx = makeVisibilityFixture({
      withVerifier: true,
      verifierChannels: ["main", "tests"],
      verifierPausedQuota: 1,
      extraVerifiers: [{ id: "m_ver2", name: "verifier-2", state: "waiting", channels: ["main", "tests"] }],
    });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "requested",
    );
    const verifyPosts = fx.addedPosts.filter((p) => p.body.includes("[verify]"));
    expect(verifyPosts).toHaveLength(1);
    expect(verifyPosts[0].body).toContain("@verifier-2");
  });

  test("paused-only visible verifier returns unavailable without posting [verify]", async () => {
    const fx = makeVisibilityFixture({
      withVerifier: true,
      verifierChannels: ["main", "tests"],
      verifierPausedQuota: 1,
    });
    const testsHandoff = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsHandoff)).resolves.toBe(
      "unavailable",
    );
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);
  });

  test("blockedNoticeForPosts: plain unreadable done handoff produces the remedy", () => {
    const fx = makeVisibilityFixture({ withVerifier: false });
    const done = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] tests finished" });
    const notice = fx.controller.blockedNoticeForPosts("sw1", [done]);
    expect(notice).toContain("cannot read handoff #5");
    expect(notice).toContain('channels:["tests"]');
  });

  test("blockedNoticeForPosts: newer main repost by same author supersedes older tests handoff", () => {
    const fx = makeVisibilityFixture({ withVerifier: false });
    const oldDone = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] on tests" });
    const newDone = makePost({ author_name: "worker1", colony_seq: 6, channel: "main", body: "[done] on main" });
    expect(fx.controller.blockedNoticeForPosts("sw1", [oldDone, newDone])).toBeUndefined();
  });

  test("blockedNoticeForPosts: newer verifier verdict in the batch supersedes older blocked handoff", () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main"] });
    const oldDone = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] on tests" });
    const pass = makePost({ author_name: "verifier", colony_seq: 7, channel: "main", body: "PASS @coordinator verified" });
    expect(fx.controller.blockedNoticeForPosts("sw1", [oldDone, pass])).toBeUndefined();
  });

  test("blockedNoticeForPosts: silent when autoSpawnVerifier is disabled", () => {
    const fx = makeVisibilityFixture({ withVerifier: false, autoSpawnVerifier: false });
    const done = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] tests finished" });
    expect(fx.controller.blockedNoticeForPosts("sw1", [done])).toBeUndefined();
  });

  test("recheckVerifierAfterSubscribe resumes verification even when latest post is a monitor post", async () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main"] });
    const donePost = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] tests finished" });
    const monitorPost = makePost({ author_name: "monitor", colony_seq: 6, channel: "main", body: "[stall] checking" });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, donePost)).resolves.toBe(
      "unavailable",
    );
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);

    // Coordinator subscribes the verifier to #tests; latest board post is the monitor's.
    fx.setVerifierChannels(["main", "tests"]);
    fx.setWindowPosts([donePost, monitorPost]);
    await fx.controller.recheckVerifierAfterSubscribe("sw1");

    const verifyPosts = fx.addedPosts.filter((p) => p.body.includes("[verify]"));
    expect(verifyPosts).toHaveLength(1);
    expect(verifyPosts[0].body).toContain("handoff #5");
    expect(fx.spawnCalls).toHaveLength(0);
  });

  test("blockedNoticeForPosts: gate-recorded seq counts as done even without [done] text (mark_done-only)", async () => {
    const fx = makeVisibilityFixture({ withVerifier: false });
    const donePost = makePost({
      author_name: "worker1",
      colony_seq: 5,
      channel: "tests",
      body: "@coordinator finished tests",
    });

    // Gate records seq 5 as blocked although the body has no [done] marker.
    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, donePost)).resolves.toBe(
      "unavailable",
    );

    const notice = fx.controller.blockedNoticeForPosts("sw1", [donePost]);
    expect(notice).toContain("cannot read handoff #5");
  });

  test("blockedNoticeForPosts: killed custom-named verifier FAIL still supersedes older blocked handoff", () => {
    const fx = makeVisibilityFixture({
      withVerifier: false,
      extraVerifiers: [{ id: "m_checker", name: "checker", state: "killed", channels: ["main"] }],
    });
    const oldDone = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] on tests" });
    const fail = makePost({
      author_name: "checker",
      colony_seq: 6,
      channel: "main",
      body: "FAIL @coordinator @worker1 broken",
    });
    expect(fx.controller.blockedNoticeForPosts("sw1", [oldDone, fail])).toBeUndefined();
  });

  test("recheckVerifierAfterSubscribe does not re-request verification after a manual verifier verdict", async () => {
    const fx = makeVisibilityFixture({ withVerifier: true, verifierChannels: ["main"] });
    const donePost = makePost({ author_name: "worker1", colony_seq: 5, channel: "tests", body: "[done] tests finished" });
    const failPost = makePost({
      author_name: "verifier",
      colony_seq: 6,
      channel: "main",
      body: "FAIL @coordinator @worker1 broken",
    });

    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, donePost)).resolves.toBe(
      "unavailable",
    );

    fx.setVerifierChannels(["main", "tests"]);
    fx.setWindowPosts([donePost, failPost]);
    await fx.controller.recheckVerifierAfterSubscribe("sw1");

    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);
    expect(fx.spawnCalls).toHaveLength(0);
  });
});

describe("Bug #30 monitor stall wake targeting", () => {
  function makeMonitorWakeFixture(
    opts: {
      workerTrack?: "open" | "done";
      autoSpawnVerifier?: boolean;
      initialPosts?: BoardPostRow[];
      verifierChannels?: string[];
    } = {},
  ) {
    let currentVerifierChannels = opts.verifierChannels ?? ["main"];
    const coord = makeMember({
      id: "m_coord",
      name: "coordinator",
      role: "coordinator",
      session_id: "sess_coord",
      state: "waiting",
      wake_mode: "mentions",
      last_read_seq: 0,
      track_status: "open",
    });
    const worker = makeMember({
      id: "m_worker",
      name: "worker1",
      role: "worker",
      session_id: "sess_worker1",
      state: "waiting",
      wake_mode: "mentions",
      track_status: opts.workerTrack ?? "open",
    });
    const verifier = makeMember({
      id: "m_ver",
      name: "verifier",
      role: "verifier",
      session_id: "sess_ver",
      state: "waiting",
      wake_mode: "mentions",
      track_status: "open",
    });
    const members = [coord, worker, verifier];
    const storedPosts: BoardPostRow[] = [...(opts.initialPosts ?? [])];
    const addedPosts: BoardPostRow[] = [];
    const promptCalls: Array<{ sessionID: string; text: string }> = [];
    const spawnCalls: unknown[] = [];
    const stateChanges: Array<{ id: string; state: string }> = [];
    const findMember = (id: string) => members.find((m) => m.id === id);

    const dbStub = {
      getColony: () => ({ id: "sw1", status: "running", init_state: "ready" }),
      getMemberById: (id: string) => findMember(id),
      getMemberByName: (_colonyId: string, name: string) => members.find((m) => m.name === name),
      getMemberChannels: () => currentVerifierChannels,
      getChannel: () => ({ id: "ch_main", colony_id: "sw1", name: "main", archived: 0 }),
      listMembers: () => [...members],
      getLatestPost: () => storedPosts[storedPosts.length - 1] ?? null,
      getLatestPostsWindow: () => ({ posts: [...storedPosts], hasMore: false }),
      getPostsBefore: () => ({ posts: [], hasMore: false }),
      getTaskCounts: () => ({ total: 0, open: 0, assigned: 0, done: 0 }),
      getPostsPage: (_colonyId: string, afterSeq: number) => ({
        posts: storedPosts.filter((p) => p.colony_seq > afterSeq),
        hasMore: false,
      }),
      setMemberState: (id: string, state: string) => {
        stateChanges.push({ id, state });
        const member = findMember(id);
        if (member) member.state = state as MemberRow["state"];
      },
      advanceReadCursor: (id: string, seq: number) => {
        const member = findMember(id);
        if (member) member.last_read_seq = Math.max(member.last_read_seq, seq);
      },
      addPost: (args: {
        authorName: string;
        channel?: string;
        body: string;
        mentions?: string[];
        channelMentions?: string[];
        isAll?: boolean;
      }) => {
        const nextSeq = (storedPosts[storedPosts.length - 1]?.colony_seq ?? 0) + 1;
        const post = makePost({
          seq: nextSeq,
          colony_seq: nextSeq,
          author_name: args.authorName,
          channel: args.channel ?? "main",
          body: args.body,
          mentions_json: JSON.stringify(args.mentions ?? []),
          channel_mentions_json: JSON.stringify(args.channelMentions ?? []),
          is_all: args.isAll ? 1 : 0,
        });
        storedPosts.push(post);
        addedPosts.push(post);
        return post;
      },
    };

    const waiters = new Map<string, WaiterEntry>();
    const controller = createWakeController({
      db: dbStub as unknown as ColonyBoardDB,
      getAutoSpawnVerifier: () => opts.autoSpawnVerifier ?? false,
      waiters,
      promptSession: async (args) => {
        promptCalls.push({ sessionID: args.sessionID, text: args.text });
      },
      emitColonyChanged: () => {},
      spawnVerifier: async (args) => {
        spawnCalls.push(args);
      },
    });

    return {
      controller,
      waiters,
      coord,
      worker,
      verifier,
      storedPosts,
      addedPosts,
      promptCalls,
      spawnCalls,
      stateChanges,
      setVerifierChannels: (channels: string[]) => {
        currentVerifierChannels = channels;
      },
    };
  }

  test("Bug #7: maybeWakeIdleCoordinator surfaces the blocked-channel remedy for an unreadable handoff", async () => {
    const trigger = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "worker1",
      channel: "tests",
      body: "@coordinator [done] tests finished",
      mentions_json: JSON.stringify(["coordinator"]),
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "done", autoSpawnVerifier: true, initialPosts: [trigger] });
    const resolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    await fx.controller.maybeWakeIdleCoordinator("sw1", trigger);

    expect(resolved).toHaveLength(1);
    expect(resolved[0].handoff).toBeDefined();
    expect(resolved[0].handoff).toContain("cannot read handoff #10");
    expect(resolved[0].handoff).toContain('channel:"tests"');
    expect(resolved[0].handoff).toContain('channels:["tests"]');
    expect(resolved[0].handoff).toContain("repost the handoff on #main");
    // The unreadable handoff was never cited to the main-only verifier.
    expect(fx.spawnCalls).toHaveLength(0);
    expect(fx.addedPosts.filter((p) => p.body.includes("[verify]"))).toHaveLength(0);
  });

  test("Bug #7: stale blocked record is dropped once the verifier can read the channel (monitor wake)", async () => {
    const donePost = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "worker1",
      channel: "tests",
      body: "@coordinator [done] tests finished",
      mentions_json: JSON.stringify(["coordinator"]),
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "done", autoSpawnVerifier: true, initialPosts: [donePost] });

    // Record a blocked handoff while the verifier is main-only.
    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, donePost)).resolves.toBe(
      "unavailable",
    );

    // Coordinator manually subscribes the verifier to #tests (no ensure run),
    // then a monitor post wakes the coordinator via a path that skips ensure.
    fx.setVerifierChannels(["main", "tests"]);
    const monitorPost = makePost({
      seq: 11,
      colony_seq: 11,
      author_name: "monitor",
      body: "@coordinator [stall] @worker1 has not answered #10 even after a direct re-ping. It may be stuck.",
      mentions_json: JSON.stringify(["coordinator", "worker1"]),
    });
    fx.storedPosts.push(monitorPost);
    const resolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    await fx.controller.maybeWakeIdleCoordinator("sw1", monitorPost);

    expect(resolved).toHaveLength(1);
    expect(resolved[0].handoff).toBeDefined();
    expect(resolved[0].handoff).not.toContain("cannot read handoff");
    expect(resolved[0].handoff).not.toContain("no verifier is subscribed");
  });

  test("Bug #7: main repost verification supersedes blocked record; FAIL wake is not hijacked", async () => {
    const testsDone = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "worker1",
      channel: "tests",
      body: "@coordinator [done] tests finished",
      mentions_json: JSON.stringify(["coordinator"]),
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "done", autoSpawnVerifier: true, initialPosts: [testsDone] });

    // Blocked on #tests while verifier is main-only.
    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, testsDone)).resolves.toBe(
      "unavailable",
    );

    // Remedy #3: same worker reposts [done] on #main; verification is requested.
    const mainDone = makePost({
      seq: 11,
      colony_seq: 11,
      author_name: "worker1",
      channel: "main",
      body: "@coordinator [done] tests finished (repost)",
      mentions_json: JSON.stringify(["coordinator"]),
    });
    fx.storedPosts.push(mainDone);
    await expect(fx.controller.ensureVerifierForCompletedWork("sw1", fx.coord, mainDone)).resolves.toBe("requested");
    expect(fx.addedPosts.filter((p) => p.body.includes("handoff #11"))).toHaveLength(1);

    // Verifier posts FAIL; coordinator wake must show the FAIL cycle, not the stale block.
    const failPost = makePost({
      seq: 12,
      colony_seq: 12,
      author_name: "verifier",
      channel: "main",
      body: "FAIL @coordinator @worker1 tests are broken",
      mentions_json: JSON.stringify(["coordinator", "worker1"]),
    });
    fx.storedPosts.push(failPost);
    // post_message parks a verdict author before maybeWakeIdleCoordinator runs.
    fx.verifier.state = "waiting";
    const resolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);
    await fx.controller.maybeWakeIdleCoordinator("sw1", failPost);

    expect(resolved).toHaveLength(1);
    expect(resolved[0].handoff).toBeDefined();
    expect(resolved[0].handoff).not.toContain("cannot read handoff");
    expect(resolved[0].handoff).not.toContain("no verifier is subscribed");
  });

  test("maybeWakeIdleCoordinator does not wake @coordinator for a tick-1 monitor re-ping of a worker", async () => {
    const trigger = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "monitor",
      body: "@worker1 [stall] #3 is waiting on your reply (last_post_seq=0). Please respond or post [blocked] to the coordinator.",
      mentions_json: JSON.stringify(["worker1"]),
      is_all: 0,
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "open", initialPosts: [trigger] });
    const resolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    await fx.controller.maybeWakeIdleCoordinator("sw1", trigger);

    expect(resolved).toHaveLength(0);
    expect(fx.waiters.has(fx.coord.id)).toBe(true);
    expect(fx.promptCalls).toHaveLength(0);
    expect(fx.stateChanges.filter((c) => c.id === fx.coord.id)).toHaveLength(0);
    expect(fx.coord.state).toBe("waiting");
  });

  test("maybeWakeIdleCoordinator does not wake @coordinator for a direct monitor ping to @verifier when tracks are done", async () => {
    const trigger = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "monitor",
      body: "@verifier [stall] All worker tracks are done; please verify pending work or post PASS to the coordinator.",
      mentions_json: JSON.stringify(["verifier"]),
      is_all: 0,
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "done", autoSpawnVerifier: true, initialPosts: [trigger] });
    const resolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    await fx.controller.maybeWakeIdleCoordinator("sw1", trigger);

    expect(resolved).toHaveLength(0);
    expect(fx.waiters.has(fx.coord.id)).toBe(true);
    expect(fx.promptCalls).toHaveLength(0);
    expect(fx.coord.state).toBe("waiting");
    // Any monitor post must also suppress auto-verifier re-entry.
    expect(fx.spawnCalls).toHaveLength(0);
    expect(fx.addedPosts).toHaveLength(0);
  });

  test("maybeWakeIdleCoordinator wakes @coordinator on tick-2 escalation, without re-triggering [verify]", async () => {
    const trigger = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "monitor",
      body: "@coordinator [stall] @worker1 has not answered #3 even after a direct re-ping. It may be stuck.",
      mentions_json: JSON.stringify(["coordinator", "worker1"]),
      is_all: 0,
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "done", autoSpawnVerifier: true, initialPosts: [trigger] });
    const resolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    await fx.controller.maybeWakeIdleCoordinator("sw1", trigger);

    expect(resolved).toHaveLength(1);
    expect(resolved[0].handoff).toBeDefined();
    expect(fx.waiters.has(fx.coord.id)).toBe(false);
    expect(fx.spawnCalls).toHaveLength(0);
    expect(fx.addedPosts).toHaveLength(0);
  });

  test("maybeWakeIdleCoordinator wakes @coordinator on a monitor @all stall", async () => {
    const trigger = makePost({
      seq: 10,
      colony_seq: 10,
      author_name: "monitor",
      body: "@all [stall] Colony is idle.",
      mentions_json: "[]",
      is_all: 1,
    });
    const fx = makeMonitorWakeFixture({ workerTrack: "done", initialPosts: [trigger] });

    await fx.controller.maybeWakeIdleCoordinator("sw1", trigger);

    expect(fx.promptCalls.map((c) => c.sessionID)).toEqual(["sess_coord"]);
  });

  test("postToBoard tick-1 direct re-ping wakes only the worker, not @coordinator", async () => {
    const fx = makeMonitorWakeFixture({ workerTrack: "open" });
    const coordResolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    const post = await fx.controller.postToBoard(
      "sw1",
      "monitor",
      "main",
      "@worker1 [stall] #3 is waiting on your reply (last_post_seq=2). Please respond or post [blocked] to the coordinator.",
    );

    expect(JSON.parse(post.mentions_json)).toEqual(["worker1"]);
    expect(coordResolved).toHaveLength(0);
    expect(fx.waiters.has(fx.coord.id)).toBe(true);
    expect(fx.promptCalls.map((c) => c.sessionID)).toEqual(["sess_worker1"]);
  });

  test("postToBoard direct monitor ping to @verifier wakes only the verifier, not @coordinator", async () => {
    const fx = makeMonitorWakeFixture({ workerTrack: "done" });
    const coordResolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    const post = await fx.controller.postToBoard(
      "sw1",
      "monitor",
      "main",
      "@verifier [stall] All worker tracks are done; please verify pending work or post PASS to the coordinator.",
    );

    expect(JSON.parse(post.mentions_json)).toEqual(["verifier"]);
    expect(coordResolved).toHaveLength(0);
    expect(fx.waiters.has(fx.coord.id)).toBe(true);
    expect(fx.promptCalls.map((c) => c.sessionID)).toEqual(["sess_ver"]);
  });

  test("postToBoard tick-2 escalation wakes @coordinator", async () => {
    const fx = makeMonitorWakeFixture({ workerTrack: "open" });
    const coordResolved = parkWaiter(fx.waiters, fx.coord.id, 0, true);

    const post = await fx.controller.postToBoard(
      "sw1",
      "monitor",
      "main",
      "@coordinator [stall] @worker1 has not answered #3 even after a direct re-ping. It may be stuck or out of quota.",
    );

    expect(JSON.parse(post.mentions_json)).toEqual(["coordinator", "worker1"]);
    expect(coordResolved).toHaveLength(1);
    expect(coordResolved[0].posts[0].colony_seq).toBe(post.colony_seq);
    expect(fx.waiters.has(fx.coord.id)).toBe(false);
  });
});
