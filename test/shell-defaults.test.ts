import { describe, expect, test } from "bun:test";
import {
  buildRolePermissions,
  effectiveShellPolicy,
  evaluateActionForMember,
  resolveCoordinatorShellPolicy,
} from "../src/core/policy.js";
import type { MemberRole, MemberRow, PermissionEffect, PluginOptions, ColonyRow } from "../src/types.js";

/**
 * Low-level shell gate stays fail-closed.
 *
 * `buildRolePermissions` is what the permission hook evaluates against, so a
 * role's resolved effect here is the ceiling the plugin can grant when called
 * with raw options. Fresh workspace Turbo ON is applied upstream by workspace
 * policy via `resolveEffectivePluginOptions()`, which sets
 * `overrideShellAllow: true` and raises non-deny shell policies to `allow`.
 */

function shellEffect(role: MemberRole, options: PluginOptions): PermissionEffect | undefined {
  return buildRolePermissions(role, options).find((p) => p.action === "shell")?.effect;
}

const colony: ColonyRow = {
  id: "sw_shell",
  title: "Shell fence",
  objective: "Test",
  status: "running",
  created_at: 0,
  updated_at: 0,
  last_monitor_nudge_seq: 0,
  monitor_nudge_count: 0,
};

function member(role: MemberRole): MemberRow {
  return {
    id: "m_shell",
    colony_id: colony.id,
    name: role,
    generation: 1,
    session_id: "s_shell",
    role,
    added_by: "coordinator",
    group_prefix: null,
    model_provider: null,
    model_id: null,
    model_variant: null,
    workspace_mode: "inherit",
    workspace_dir: "C:/fake/repo",
    workspace_branch: null,
    brief: "",
    state: "working",
    wake_mode: "mentions",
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
    last_active_at: 0,
  };
}

const mockDb = { listLocks: () => [] } as any;

describe("shell policy defaults", () => {
  test("no options leaves every role's shell at ask or deny, never allow", () => {
    expect(shellEffect("coordinator", {})).toBe("ask");
    expect(shellEffect("worker", {})).toBe("ask");
    expect(shellEffect("verifier", {})).toBe("ask");
    expect(shellEffect("monitor", {})).toBe("deny");
    expect(shellEffect("narrator", {})).toBe("deny");
  });

  test("overrideShellAllow defaults to false", () => {
    expect(resolveCoordinatorShellPolicy({})).toBe("ask");
    expect(resolveCoordinatorShellPolicy({ overrideShellAllow: false })).toBe("ask");
  });

  test("overrideShellAllow: true still only reaches allow through the coordinator policy", () => {
    expect(resolveCoordinatorShellPolicy({ overrideShellAllow: true })).toBe("allow");
    expect(resolveCoordinatorShellPolicy({ overrideShellAllow: true, coordinatorShellPolicy: "deny" })).toBe("deny");
    // An explicit "allow" without the opt-in must be downgraded to "ask";
    // previously this returned "allow" and silently widened shell permission.
    expect(resolveCoordinatorShellPolicy({ coordinatorShellPolicy: "allow" })).toBe("ask");
  });

  test("per-role policies are honored explicitly, including deny", () => {
    // Same fence for workers: an "allow" policy alone cannot widen shell.
    expect(shellEffect("worker", { workerShellPolicy: "allow" })).toBe("ask");
    expect(shellEffect("worker", { overrideShellAllow: true, workerShellPolicy: "allow" })).toBe("allow");
    expect(shellEffect("worker", { workerShellPolicy: "deny" })).toBe("deny");
    expect(shellEffect("verifier", { verifierShellPolicy: "deny" })).toBe("deny");
    expect(shellEffect("monitor", { verifierShellPolicy: "allow" })).toBe("deny");
  });

  test("an explicit allow policy does not touch edit or external_directory fences", () => {
    const perms = buildRolePermissions("coordinator", { coordinatorShellPolicy: "allow", overrideShellAllow: true });
    expect(perms.find((p) => p.action === "shell")?.effect).toBe("allow");
    expect(perms.find((p) => p.action === "edit")?.effect).toBe("deny");
    expect(perms.find((p) => p.action === "external_directory")?.effect).toBe("deny");
  });
});

describe("effectiveShellPolicy fence", () => {
  test("deny is always honored, allow needs overrideShellAllow, otherwise policy ?? fallback", () => {
    expect(effectiveShellPolicy({}, "deny", "allow")).toBe("deny");
    expect(effectiveShellPolicy({}, "allow", "ask")).toBe("ask");
    expect(effectiveShellPolicy({ overrideShellAllow: true }, "allow", "ask")).toBe("allow");
    expect(effectiveShellPolicy({ overrideShellAllow: true }, undefined, "ask")).toBe("ask");
    expect(effectiveShellPolicy({ overrideShellAllow: true, workerShellPolicy: "ask" }, "ask", "allow")).toBe("ask");
  });

  test("session permissions and evaluated verdicts match for every role", () => {
    const cases: Array<{ role: MemberRole; options: PluginOptions; expected: PermissionEffect }> = [
      { role: "coordinator", options: { coordinatorShellPolicy: "allow" }, expected: "ask" },
      { role: "coordinator", options: { overrideShellAllow: true, coordinatorShellPolicy: "allow" }, expected: "allow" },
      { role: "coordinator", options: { coordinatorShellPolicy: "deny" }, expected: "deny" },
      { role: "worker", options: { workerShellPolicy: "allow" }, expected: "ask" },
      { role: "worker", options: { overrideShellAllow: true, workerShellPolicy: "allow" }, expected: "allow" },
      { role: "worker", options: { workerShellPolicy: "deny" }, expected: "deny" },
      { role: "verifier", options: { verifierShellPolicy: "allow" }, expected: "ask" },
      { role: "verifier", options: { overrideShellAllow: true, verifierShellPolicy: "allow" }, expected: "allow" },
      { role: "verifier", options: { verifierShellPolicy: "deny" }, expected: "deny" },
    ];

    for (const { role, options, expected } of cases) {
      const sessionEffect = shellEffect(role, options);
      const verdict = evaluateActionForMember(mockDb, "C:/fake/repo", member(role), colony, "shell", [], options);
      expect(sessionEffect).toBe(expected);
      expect(verdict.decision).toBe(expected);
    }
  });
});
