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
    getColony: () => ({ id: "sw1", status: "running" }),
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
      getColony: () => ({ id: "sw1", status: "running" }),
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
      getColony: () => ({ id: "sw1", status: "running" }),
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

describe("Bug #30 monitor stall wake targeting", () => {
  function makeMonitorWakeFixture(
    opts: {
      workerTrack?: "open" | "done";
      autoSpawnVerifier?: boolean;
      initialPosts?: BoardPostRow[];
    } = {},
  ) {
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
      getColony: () => ({ id: "sw1", status: "running" }),
      getMemberById: (id: string) => findMember(id),
      getMemberByName: (_colonyId: string, name: string) => members.find((m) => m.name === name),
      getMemberChannels: () => ["main"],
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

    return { controller, waiters, coord, worker, verifier, storedPosts, addedPosts, promptCalls, spawnCalls, stateChanges };
  }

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
