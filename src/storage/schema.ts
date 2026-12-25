import type { SqliteDb } from "./sqlite.js";

/**
 * Initialize SQLite PRAGMAs, tables, indexes, and idempotent column migrations
 * for the Colony Board database.
 */
export function initializeColonySchema(db: SqliteDb): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS colonies (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      owner_pid INTEGER,
      owner_instance TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_monitor_nudge_seq INTEGER NOT NULL DEFAULT 0,
      monitor_nudge_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS channels (
      colony_id TEXT NOT NULL REFERENCES colonies(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      topic TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (colony_id, name)
    );

    CREATE TABLE IF NOT EXISTS members (
      id TEXT PRIMARY KEY,
      colony_id TEXT NOT NULL REFERENCES colonies(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      added_by TEXT NOT NULL DEFAULT 'coordinator',
      group_prefix TEXT,
      model_provider TEXT,
      model_id TEXT,
      model_variant TEXT,
      workspace_mode TEXT NOT NULL DEFAULT 'inherit',
      workspace_dir TEXT NOT NULL,
      workspace_branch TEXT,
      brief TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'waiting',
      wake_mode TEXT NOT NULL DEFAULT 'mentions',
      wait_since INTEGER NOT NULL DEFAULT 0,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      last_post_seq INTEGER NOT NULL DEFAULT 0,
      last_post_time INTEGER,
      steps INTEGER NOT NULL DEFAULT 0,
      activity TEXT,
      activity_kind TEXT,
      last_error TEXT,
      paused_quota INTEGER NOT NULL DEFAULT 0,
      track_status TEXT NOT NULL DEFAULT 'open',
      last_active_at INTEGER NOT NULL,
      UNIQUE(colony_id, name)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_active_member_session
      ON members(session_id)
      WHERE state != 'killed';

    CREATE TABLE IF NOT EXISTS channel_members (
      colony_id TEXT NOT NULL REFERENCES colonies(id) ON DELETE CASCADE,
      channel_name TEXT NOT NULL,
      member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      PRIMARY KEY (colony_id, channel_name, member_id)
    );

    CREATE TABLE IF NOT EXISTS board_posts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      colony_id TEXT NOT NULL REFERENCES colonies(id) ON DELETE CASCADE,
      colony_seq INTEGER NOT NULL,
      channel TEXT NOT NULL DEFAULT 'main',
      author_name TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      channel_mentions_json TEXT NOT NULL DEFAULT '[]',
      is_all INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(colony_id, colony_seq)
    );

    CREATE TABLE IF NOT EXISTS file_locks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      colony_id TEXT NOT NULL REFERENCES colonies(id) ON DELETE CASCADE,
      glob_pattern TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      owner_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      claimed_at INTEGER NOT NULL,
      UNIQUE(colony_id, glob_pattern)
    );

    CREATE TABLE IF NOT EXISTS pending_provisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      colony_id TEXT NOT NULL,
      member_name TEXT NOT NULL,
      workspace_mode TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      workspace_branch TEXT,
      session_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS colony_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      colony_id TEXT NOT NULL REFERENCES colonies(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      assignee_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
      assignee_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(colony_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_posts_colony ON board_posts(colony_id, colony_seq);
    CREATE INDEX IF NOT EXISTS idx_members_colony ON members(colony_id, state);
    CREATE INDEX IF NOT EXISTS idx_members_session ON members(session_id);
    CREATE INDEX IF NOT EXISTS idx_locks_colony ON file_locks(colony_id, owner_member_id);
    CREATE INDEX IF NOT EXISTS idx_colony_tasks_colony ON colony_tasks(colony_id, status);
  `);

  // Safe migration for existing databases missing owner_pid
  try {
    db.exec("ALTER TABLE colonies ADD COLUMN owner_pid INTEGER;");
  } catch {
    // Column already exists
  }

  // Safe migration for existing databases missing owner_instance. Legacy rows keep
  // NULL; reconciliation falls back to pid liveness for those.
  try {
    db.exec("ALTER TABLE colonies ADD COLUMN owner_instance TEXT;");
  } catch {
    // Column already exists
  }

  // Safe migration for existing databases missing pending_provisions.session_id.
  // Legacy rows keep NULL; recovery simply has no session to remove for them.
  try {
    db.exec("ALTER TABLE pending_provisions ADD COLUMN session_id TEXT;");
  } catch {
    // Column already exists
  }
}
