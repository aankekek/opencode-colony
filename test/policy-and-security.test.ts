import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ColonyBoardDB, openSqliteDatabase } from "../src/storage/db.js";
import { filterKnownMentions, parseMentionsFromText, stripFencedCodeBlocks } from "../src/core/mentions.js";
import { validateChannelName } from "../src/core/security.js";
import { buildMemberOpeningPrompt } from "../src/core/prompts.js";
import { evaluateActionForMember, resolveEffectivePluginOptions } from "../src/core/policy.js";
import type { MemberRole, PluginOptions, WorkspaceRuntimePolicy } from "../src/types.js";

describe("resolveEffectivePluginOptions", () => {
  test("returns base options unchanged when autoAllowShell is false", () => {
    const base: PluginOptions = {
      workerShellPolicy: "ask",
      verifierShellPolicy: "ask",
      coordinatorShellPolicy: "ask",
      overrideShellAllow: false,
      allowCoordinatorEdits: false,
    };
    const policy: WorkspaceRuntimePolicy = {
      autoAllowShell: false,
      autoSpawnMonitor: false,
    };

    const resolved = resolveEffectivePluginOptions(base, policy);
    expect(resolved).toBe(base);
    expect(resolved).toEqual(base);
  });

  test("elevates non-deny shell policies to allow and sets overrideShellAllow when autoAllowShell is true", () => {
    const base: PluginOptions = {
      workerShellPolicy: "ask",
      verifierShellPolicy: undefined,
      coordinatorShellPolicy: "ask",
      overrideShellAllow: false,
    };
    const resolved = resolveEffectivePluginOptions(base, {
      autoAllowShell: true,
      autoSpawnMonitor: false,
    });

    expect(resolved.overrideShellAllow).toBe(true);
    expect(resolved.workerShellPolicy).toBe("allow");
    expect(resolved.verifierShellPolicy).toBe("allow");
    expect(resolved.coordinatorShellPolicy).toBe("allow");
    // Does not mutate base options
    expect(base.overrideShellAllow).toBe(false);
    expect(base.workerShellPolicy).toBe("ask");
  });

  test("preserves any role statically set to deny even when autoAllowShell is true", () => {
    const workerDenied = resolveEffectivePluginOptions(
      { workerShellPolicy: "deny", verifierShellPolicy: "ask", coordinatorShellPolicy: "ask" },
      { autoAllowShell: true, autoSpawnMonitor: false },
    );
    expect(workerDenied.overrideShellAllow).toBe(true);
    expect(workerDenied.workerShellPolicy).toBe("deny");
    expect(workerDenied.verifierShellPolicy).toBe("allow");
    expect(workerDenied.coordinatorShellPolicy).toBe("allow");

    const verifierDenied = resolveEffectivePluginOptions(
      { verifierShellPolicy: "deny" },
      { autoAllowShell: true, autoSpawnMonitor: false },
    );
    expect(verifierDenied.overrideShellAllow).toBe(true);
    expect(verifierDenied.workerShellPolicy).toBe("allow");
    expect(verifierDenied.verifierShellPolicy).toBe("deny");
    expect(verifierDenied.coordinatorShellPolicy).toBe("allow");

    const coordDenied = resolveEffectivePluginOptions(
      { coordinatorShellPolicy: "deny" },
      { autoAllowShell: true, autoSpawnMonitor: true },
    );
    expect(coordDenied.overrideShellAllow).toBe(true);
    expect(coordDenied.workerShellPolicy).toBe("allow");
    expect(coordDenied.verifierShellPolicy).toBe("allow");
    expect(coordDenied.coordinatorShellPolicy).toBe("deny");
  });

  test("explicit autoAllowShell: false with autoAllowShellOverride downgrades static allow policies to ask while preserving deny", () => {
    const resolved = resolveEffectivePluginOptions(
      {
        overrideShellAllow: true,
        workerShellPolicy: "allow",
        verifierShellPolicy: "allow",
        coordinatorShellPolicy: "deny",
      },
      {
        autoAllowShell: false,
        autoAllowShellOverride: true,
        autoSpawnMonitor: false,
      },
    );

    expect(resolved.overrideShellAllow).toBe(false);
    expect(resolved.workerShellPolicy).toBe("ask");
    expect(resolved.verifierShellPolicy).toBe("ask");
    expect(resolved.coordinatorShellPolicy).toBe("deny");
  });
});

describe("evaluateActionForMember under Turbo (autoAllowShell: true)", () => {
  test("allows worker/verifier shell while denying verifier edits, worker out-of-scope edits, and external_directory for all roles", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-policy-turbo-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "docs"), { recursive: true });
      const ownedFile = join(root, "src", "feature.ts");
      const unownedFile = join(root, "docs", "readme.md");
      writeFileSync(ownedFile, "export const x = 1;\n", "utf8");
      writeFileSync(unownedFile, "# readme\n", "utf8");

      const sqlite = await openSqliteDatabase(":memory:");
      const db = new ColonyBoardDB(sqlite, root);
      try {
        const { colony, coordinator } = db.createColonyWithCoordinator({
          title: "Turbo Policy Test",
          objective: "Verify Turbo shell elevation keeps security fences intact",
          coordinatorSessionId: "sess-coord",
          workspaceDir: root,
        });
        const worker = db.insertMember({
          colonyId: colony.id,
          name: "w1",
          sessionId: "sess-w1",
          role: "worker",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Edit src only",
          channels: ["main"],
        });
        const verifier = db.insertMember({
          colonyId: colony.id,
          name: "verifier",
          sessionId: "sess-ver",
          role: "verifier",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Verify changes",
          channels: ["main"],
        });
        const monitor = db.insertMember({
          colonyId: colony.id,
          name: "monitor",
          sessionId: "sess-mon",
          role: "monitor",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Watch stalls",
          channels: ["main"],
        });
        const narrator = db.insertMember({
          colonyId: colony.id,
          name: "narrator",
          sessionId: "sess-nar",
          role: "narrator",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Narrate board",
          channels: ["main"],
        });

        const lockClaim = db.claimLocksAtomic(colony.id, worker.id, worker.name, ["src/**"]);
        expect(lockClaim.claimed).toEqual(["src/**"]);
        expect(lockClaim.conflicts).toEqual([]);

        const turboOpts = resolveEffectivePluginOptions(
          {},
          { autoAllowShell: true, autoSpawnMonitor: false },
        );

        // Worker and verifier shell actions are allowed under Turbo
        expect(evaluateActionForMember(db, root, worker, colony, "shell", [], turboOpts).decision).toBe("allow");
        expect(evaluateActionForMember(db, root, worker, colony, "bash", [], turboOpts).decision).toBe("allow");
        expect(evaluateActionForMember(db, root, verifier, colony, "shell", [], turboOpts).decision).toBe("allow");
        expect(evaluateActionForMember(db, root, verifier, colony, "bash", [], turboOpts).decision).toBe("allow");
        expect(evaluateActionForMember(db, root, coordinator, colony, "shell", [], turboOpts).decision).toBe("allow");

        // Monitor and narrator remain denied shell even under Turbo
        expect(evaluateActionForMember(db, root, monitor, colony, "shell", [], turboOpts).decision).toBe("deny");
        expect(evaluateActionForMember(db, root, narrator, colony, "shell", [], turboOpts).decision).toBe("deny");

        // Verifier edits remain strictly denied under Turbo
        const verEdit = evaluateActionForMember(db, root, verifier, colony, "edit", [ownedFile], turboOpts);
        expect(verEdit.decision).toBe("deny");
        expect(verEdit.reason).toContain("read-only");
        expect(evaluateActionForMember(db, root, verifier, colony, "write_file", [ownedFile], turboOpts).decision).toBe("deny");

        // Worker edits inside owned_globs are allowed, outside owned_globs remain denied
        expect(evaluateActionForMember(db, root, worker, colony, "edit", [ownedFile], turboOpts).decision).toBe("allow");
        const outOfScope = evaluateActionForMember(db, root, worker, colony, "edit", [unownedFile], turboOpts);
        expect(outOfScope.decision).toBe("deny");
        expect(outOfScope.reason).toContain("outside @w1's owned globs");

        // external_directory remains denied for EVERY role under Turbo
        const allMembers: Array<{ role: MemberRole; row: typeof worker }> = [
          { role: "coordinator", row: coordinator },
          { role: "worker", row: worker },
          { role: "verifier", row: verifier },
          { role: "monitor", row: monitor },
          { role: "narrator", row: narrator },
        ];
        for (const { row } of allMembers) {
          const ext = evaluateActionForMember(db, root, row, colony, "external_directory", ["/etc/passwd"], turboOpts);
          expect(ext.decision).toBe("deny");
          expect(ext.reason).toContain("External directory access is denied");
        }

        // Static "deny" for a role still overrides Turbo in evaluateActionForMember
        const staticDenyTurbo = resolveEffectivePluginOptions(
          { workerShellPolicy: "deny" },
          { autoAllowShell: true, autoSpawnMonitor: false },
        );
        expect(evaluateActionForMember(db, root, worker, colony, "shell", [], staticDenyTurbo).decision).toBe("deny");
        expect(evaluateActionForMember(db, root, verifier, colony, "shell", [], staticDenyTurbo).decision).toBe("allow");
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("fence-aware mention parsing", () => {
  test("stripFencedCodeBlocks handles backtick and tilde fences, indentation, info strings, and nested shorter fences", () => {
    const input = [
      "before @outside",
      "```ts",
      "const msg = '@worker @all @#main';",
      "```",
      "   ~~~md",
      "   @inside-tilde @#main",
      "   ~~~",
      "````md",
      "```",
      "@nested-inside-longer",
      "```",
      "@still-inside-longer",
      "````",
      "after `@inline-worker`",
    ].join("\n");

    const stripped = stripFencedCodeBlocks(input);
    expect(stripped).toBe(["before @outside", "after `@inline-worker`"].join("\n"));

    const parsed = parseMentionsFromText(input);
    expect(parsed.isAll).toBe(false);
    expect(parsed.channelMentions).toEqual([]);
    expect(parsed.memberMentions).toEqual(["outside", "inline-worker"]);
  });

  test("filterKnownMentions drops CSS at-rules and npm scopes while preserving members, group prefixes, and built-in roles", () => {
    const parsed = parseMentionsFromText(
      "PASS @coordinator — verified @media (prefers-reduced-motion), @keyframes spin, @opencode/plugin, @types/node, @lint, and @css-dev.",
    );
    const filtered = filterKnownMentions(parsed.memberMentions, [
      { name: "coordinator", group_prefix: null, role: "coordinator" },
      { name: "css-dev", group_prefix: null, role: "worker" },
      { name: "lint-1", group_prefix: "lint", role: "worker" },
    ]);
    expect(filtered).toEqual(["coordinator", "lint", "css-dev"]);

    // Built-in roles (verifier, monitor) are kept even before spawning.
    expect(filterKnownMentions(["verifier", "monitor", "media"], [])).toEqual(["verifier", "monitor"]);

    // If a member is actually named "media", it is preserved.
    expect(
      filterKnownMentions(["media"], [{ name: "media", group_prefix: null, role: "worker" }]),
    ).toEqual(["media"]);
  });
});

describe("reserved channel names", () => {
  test("validateChannelName rejects main, all, and here as reserved", () => {
    expect(() => validateChannelName("main")).toThrow('Channel name "main" is reserved.');
    expect(() => validateChannelName("all")).toThrow('Channel name "all" is reserved.');
    expect(() => validateChannelName("here")).toThrow('Channel name "here" is reserved.');
    expect(() => validateChannelName("#HERE")).toThrow('Channel name "here" is reserved.');
  });
});

describe("buildMemberOpeningPrompt sharding", () => {
  test("emits deterministic copy/shard rule when shard.total > 1", () => {
    const prompt = buildMemberOpeningPrompt({
      colonyId: "col-123",
      name: "lint-2",
      role: "worker",
      brief: "Fix lint errors",
      workspaceMode: "inherit",
      workspaceDir: "/repo",
      ownedGlobs: ["src/**"],
      channels: ["main"],
      shard: { index: 2, total: 3, groupPrefix: "lint" },
    });

    expect(prompt).toContain("copy 2 of 3");
    expect(prompt).toContain("@lint");
    expect(prompt).toContain("0-based index mod 3 == 1");
    expect(prompt).toContain("read_board{seqs:[...]}");
  });
});

describe("read-only role allowlist & default-deny (Bug #6 / SEC-H3)", () => {
  test("evaluateActionForMember denies unknown/MCP tools without write keywords and allowlists read-only & colony tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-readonly-allowlist-"));
    try {
      const sqlite = await openSqliteDatabase(":memory:");
      const db = new ColonyBoardDB(sqlite, root);
      try {
        const { colony } = db.createColonyWithCoordinator({
          title: "Read-only Allowlist Test",
          objective: "Verify read-only tool allowlist and narrator post_message denial",
          coordinatorSessionId: "sess-coord",
          workspaceDir: root,
        });
        const verifier = db.insertMember({
          colonyId: colony.id,
          name: "verifier",
          sessionId: "sess-ver",
          role: "verifier",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Verify",
          channels: ["main"],
        });
        const monitor = db.insertMember({
          colonyId: colony.id,
          name: "monitor",
          sessionId: "sess-mon",
          role: "monitor",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Monitor",
          channels: ["main"],
        });
        const narrator = db.insertMember({
          colonyId: colony.id,
          name: "narrator",
          sessionId: "sess-nar",
          role: "narrator",
          addedBy: "coordinator",
          workspaceMode: "inherit",
          workspaceDir: root,
          brief: "Narrate",
          channels: ["main"],
        });

        const opts: PluginOptions = { verifierShellPolicy: "ask" };
        const readOnlyMembers = [verifier, monitor, narrator];

        for (const member of readOnlyMembers) {
          // Unknown / MCP mutating tools without write keywords must be denied
          expect(
            evaluateActionForMember(db, root, member, colony, "mcp__github__merge_pull_request", [], opts).decision,
          ).toBe("deny");
          expect(
            evaluateActionForMember(db, root, member, colony, "mcp__slack__post", [], opts).decision,
          ).toBe("deny");

          // Standard read-only tools must be allowed
          for (const tool of ["read", "glob", "grep", "list", "ls", "view", "webfetch", "websearch", "todoread", "question"]) {
            expect(evaluateActionForMember(db, root, member, colony, tool, [], opts).decision).toBe("allow");
          }

          // Permitted colony tools must be allowed
          for (const tool of ["read_board", "colony_wait", "colony"]) {
            expect(evaluateActionForMember(db, root, member, colony, tool, [], opts).decision).toBe("allow");
          }
        }

        // post_message allowed for verifier and monitor, denied for narrator
        expect(evaluateActionForMember(db, root, verifier, colony, "post_message", [], opts).decision).toBe("allow");
        expect(evaluateActionForMember(db, root, monitor, colony, "post_message", [], opts).decision).toBe("allow");
        const narPost = evaluateActionForMember(db, root, narrator, colony, "post_message", [], opts);
        expect(narPost.decision).toBe("deny");
        expect(narPost.reason).toContain("read-only");
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
