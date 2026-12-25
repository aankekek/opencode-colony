import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_COLONY_SETTINGS,
  applyIfCurrent,
  normalizeColonySnapshot,
  parseVerifierVerdict,
  snapshotSignature,
  unwrapRpcOutput,
  unwrapRpcEventData,
} from "../gui/state.js";

describe("applyIfCurrent", () => {
  test("stale request sequence does not invoke the callback and does not throw", () => {
    let calls = 0;
    let result: boolean | undefined;
    expect(() => {
      result = applyIfCurrent(1, 2, () => {
        calls += 1;
      });
    }).not.toThrow();
    expect(result).toBe(false);
    expect(calls).toBe(0);
  });

  test("matching sequence returns true and invokes the callback exactly once", () => {
    let calls = 0;
    const result = applyIfCurrent(7, 7, () => {
      calls += 1;
    });
    expect(result).toBe(true);
    expect(calls).toBe(1);
  });

  test("a throwing callback propagates (the guard is not an error boundary)", () => {
    let calls = 0;
    expect(() =>
      applyIfCurrent(3, 3, () => {
        calls += 1;
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(calls).toBe(1);
  });
});

describe("snapshotSignature", () => {
  const base = {
    colonyId: "sw_1",
    title: "Original title",
    status: "running",
    members: [
      {
        handle: "w1",
        state: "waiting",
        trackStatus: "open",
        model: "anthropic/old",
        variant: "low",
        ownedGlobs: ["src/**"],
      },
    ],
    posts: [],
    locks: [{ glob: "src/**", owner: "w1", acquiredAt: "2026-01-01T00:00:00Z" }],
  };

  test("identical snapshots keep a stable signature", () => {
    expect(snapshotSignature(base)).toBe(snapshotSignature(structuredClone(base)));
  });

  test("title, model, variant, quota, ownership, and lock changes invalidate it", () => {
    const original = snapshotSignature(base);
    const variants = [
      { ...base, title: "Renamed" },
      { ...base, members: [{ ...base.members[0], model: "openai/new" }] },
      { ...base, members: [{ ...base.members[0], variant: "high" }] },
      { ...base, members: [{ ...base.members[0], paused_quota: true }] },
      { ...base, members: [{ ...base.members[0], ownedGlobs: ["tests/**"] }] },
      { ...base, locks: [] },
    ];
    for (const variant of variants) {
      expect(snapshotSignature(variant)).not.toBe(original);
    }
  });
});

describe("unwrapRpcOutput", () => {
  test("unwraps { output: x } envelope", () => {
    const payload = { ok: true, colonies: [] };
    expect(unwrapRpcOutput({ output: payload })).toEqual(payload);
  });

  test("returns direct object payload unchanged", () => {
    const payload = { ok: true, autoSpawnVerifier: false };
    expect(unwrapRpcOutput(payload)).toEqual(payload);
  });

  test("returns null for non-object inputs", () => {
    expect(unwrapRpcOutput(null)).toBeNull();
    expect(unwrapRpcOutput(undefined)).toBeNull();
    expect(unwrapRpcOutput("raw")).toBeNull();
  });
});

describe("unwrapRpcEventData", () => {
  test("returns direct event data payload", () => {
    const event = { data: { reason: "session_exited", colonyId: "c1" } };
    expect(unwrapRpcEventData(event)).toEqual({ reason: "session_exited", colonyId: "c1" });
  });

  test("unwraps nested { data: { data: ... } } event envelope", () => {
    const event = { data: { data: { reason: "session_exited", handle: "s1" } } };
    expect(unwrapRpcEventData(event)).toEqual({ reason: "session_exited", handle: "s1" });
  });
});

describe("gui/init.js stale role-config guard", () => {
  test("getRoleConfig then-block is wrapped in applyIfCurrent", () => {
    const guiPath = join(dirname(fileURLToPath(import.meta.url)), "..", "gui", "init.js");
    const source = readFileSync(guiPath, "utf8");

    expect(source).toContain("applyIfCurrent(mySeq, refreshSeq, () => {");

    const roleCfgBlock =
      /callRpc\("getRoleConfig"[\s\S]{0,400}?\.then\(\(rawCfg\) => \{\s*applyIfCurrent\(mySeq, refreshSeq, \(\) => \{[\s\S]{0,600}?autoSpawnVerifier = cfg\.autoSpawnVerifier;/;
    expect(roleCfgBlock.test(source)).toBe(true);

    // The catch is still present and fire-and-forget.
    expect(source).toContain(".catch(() => {});");
  });
});

describe("gui/init.js reconnect and RPC event handling", () => {
  const guiPath = join(dirname(fileURLToPath(import.meta.url)), "..", "gui", "init.js");
  const source = readFileSync(guiPath, "utf8");

  test("Server.Connected.Connect triggers refresh() on reconnect", () => {
    const reconnect =
      /Server\.Connected\.Connect\(\(up\)\s*=>\s*\{\s*if\s*\(!up\)\s*\{\s*readyRpcDirs\.clear\(\);\s*\}\s*else\s*\{\s*void\s+refresh\(\);\s*refreshTitlebar\(\);\s*\}\s*\}\);/;
    expect(reconnect.test(source)).toBe(true);
  });

  test("Server.OnEvent for rpc.local.opencode-colony.changed unwraps via unwrapRpcEventData", () => {
    const handler =
      /Server\.OnEvent\("rpc\.local\.opencode-colony\.changed"\)\.Connect\(\(event\)\s*=>\s*\{\s*const\s+ev\s*=\s*unwrapRpcEventData\(event\);/;
    expect(handler.test(source)).toBe(true);
  });
});

describe("DEFAULT_COLONY_SETTINGS", () => {
  test("showWhenIdle defaults to false", () => {
    expect(DEFAULT_COLONY_SETTINGS.showWhenIdle).toBe(false);
  });
});

describe("parseVerifierVerdict", () => {
  test("parses explicit PASS and FAIL verdicts", () => {
    expect(parseVerifierVerdict("PASS @coordinator — verified")).toBe("PASS");
    expect(parseVerifierVerdict("Verdict: FAIL — tests failed")).toBe("FAIL");
    expect(parseVerifierVerdict("**@coordinator** [done] PASS — all checks green")).toBe("PASS");
    expect(parseVerifierVerdict("### Final Status: FAIL")).toBe("FAIL");
  });

  test("ignores incremental Run 2 post with quoted FAIL and Final PASS withheld", () => {
    const body = [
      "VERIFIED batch 2 — 3/5 tracks checked.",
      "> FAIL — earlier build error in worker-1",
      "Final PASS withheld until remaining tracks finish.",
      "Track status: PASS or FAIL pending final integration.",
    ].join("\n");
    expect(parseVerifierVerdict(body)).toBeUndefined();
  });

  test("ignores verdicts inside fenced code blocks and blockquotes", () => {
    const body = [
      "Summary of checks:",
      "```",
      "Verdict: FAIL",
      "PASS",
      "```",
      "> Verdict: PASS",
    ].join("\n");
    expect(parseVerifierVerdict(body)).toBeUndefined();
  });

  test("uses last explicit verdict wins", () => {
    const body = [
      "FAIL — initial run had a lint issue.",
      "Re-ran after fix.",
      "Verdict: PASS",
    ].join("\n");
    expect(parseVerifierVerdict(body)).toBe("PASS");
  });
});

describe("normalizeColonySnapshot verifier detection", () => {
  test("recognizes custom-named verifier by role", () => {
    const snap = normalizeColonySnapshot({
      colony: { id: "c1", title: "Test", status: "running" },
      members: [
        { handle: "qa", role: "verifier", state: "waiting" },
        { handle: "w1", role: "worker", state: "waiting" },
      ],
      board_posts: [
        { seq: 1, author: "@qa", body: "PASS @coordinator — verified" },
      ],
      file_locks: [],
    });
    expect(snap?.verifierStatus).toBe("PASS");
  });

  test("returns undefined when latest verifier post is incremental without explicit verdict", () => {
    const snap = normalizeColonySnapshot({
      colony: { id: "c2", title: "Run 2", status: "running" },
      members: [{ handle: "verifier", role: "verifier", state: "waiting" }],
      board_posts: [
        { seq: 1, author: "verifier", body: "FAIL — round 1 had errors" },
        {
          seq: 2,
          author: "verifier",
          body: "VERIFIED batch 2.\n> FAIL — earlier note\nFinal PASS withheld until track 3 lands.",
        },
      ],
      file_locks: [],
    });
    expect(snap?.verifierStatus).toBeUndefined();
  });
});
