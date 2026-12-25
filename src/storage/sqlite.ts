import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { BoardPostRow } from "../types.js";

export interface SqliteStmt {
  run(...params: unknown[]): { lastInsertRowid: number | bigint; changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

export async function openSqliteDatabase(dbPath: string): Promise<SqliteDb> {
  const mod = (await import("node:sqlite")) as { DatabaseSync: new (path: string) => SqliteDb };
  return new mod.DatabaseSync(dbPath);
}

/**
 * Write `contents` to `targetPath` atomically: write a sibling temp file, then
 * rename it over the target. A crash mid-write can therefore never leave a
 * truncated/invalid file at the target path. The temp file is removed if the
 * write or rename fails.
 */
export function writeFileAtomic(targetPath: string, contents: string): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeFileSync(tmpPath, contents, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Temp file may not exist; nothing to clean up.
    }
    throw err;
  }
}

/** One board.jsonl line. Shared by the append path and the mirror rebuild. */
export function formatBoardJsonlLine(post: BoardPostRow): string {
  return JSON.stringify({
    seq: post.colony_seq,
    channel: post.channel,
    agent: post.author_name,
    text: post.body,
    time: new Date(post.created_at).toISOString(),
  });
}
