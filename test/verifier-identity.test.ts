import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";
import { hasFreshVerifierPass, isVerifierAuthor } from "../src/runtime/monitor.js";
import { validateMemberName } from "../src/core/security.js";

describe("verifier identity", () => {
  test("verifier-N names are reserved for the verifier role", () => {
    expect(() => validateMemberName("verifier-2", "worker")).toThrow(/Reserved role name/);
    expect(() => validateMemberName("verifier-99", "monitor")).toThrow(/Reserved role name/);
    expect(validateMemberName("verifier-2", "verifier")).toBe("verifier-2");
  });

  test("a present member row must have the verifier role; legacy rows keep the name fallback", () => {
    expect(isVerifierAuthor("verifier-2", undefined)).toBe(true);
    expect(isVerifierAuthor("verifier", undefined)).toBe(true);
    expect(isVerifierAuthor("verifier-2", { role: "worker" } as any)).toBe(false);
    expect(isVerifierAuthor("verifier-2", { role: "verifier" } as any)).toBe(true);
  });

  test("a worker named verifier-2 cannot satisfy the PASS gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-verifier-identity-"));
    const db = new ColonyBoardDB(await openSqliteDatabase(join(dir, "board.db")), dir);
    try {
      const { colony } = db.createColonyWithCoordinator({
        title: "Verifier identity",
        objective: "PASS role check",
        coordinatorSessionId: "coord-identity",
        workspaceDir: dir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "verifier-2",
        sessionId: "worker-verifier-2",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work",
        channels: ["main"],
      });
      db.addPost({
        colonyId: colony.id,
        authorName: "verifier-2",
        channel: "main",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: "PASS",
      });
      expect(hasFreshVerifierPass(db, colony.id)).toBe(false);
      // Bug #38: layering live members on top of all-members must preserve this.
      expect(hasFreshVerifierPass(db, colony.id, db.listMembers(colony.id, false))).toBe(false);

      db.insertMember({
        colonyId: colony.id,
        name: "verifier",
        sessionId: "real-verifier",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "verify",
        channels: ["main"],
      });
      db.addPost({
        colonyId: colony.id,
        authorName: "verifier",
        channel: "main",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: "PASS",
      });
      expect(hasFreshVerifierPass(db, colony.id)).toBe(true);
      expect(hasFreshVerifierPass(db, colony.id, db.listMembers(colony.id, false))).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
