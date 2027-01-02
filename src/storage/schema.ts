import type { SqliteDb } from "./sqlite.js";

function isDuplicateColumnError(err: unknown): boolean {
  const record = typeof err === "object" && err !== null ? (err as { code?: unknown; message?: unknown }) : undefined;
  const code = record?.code !== undefined ? String(record.code) : "";
  const message =
    err instanceof Error
      ? err.message
      : typeof record?.message === "string"
        ? record.message
        : String(err);
  return /duplicate column name/i.test(`${code} ${message}`);
}

function addColumnIfMissing(db: SqliteDb, table: string, column: string, definition: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition};`);
  } catch (err) {
    // Only a benign "column already exists" result is ignored. Any other
    // failure (disk I/O, corrupt schema, lock exhaustion) must propagate so
    // startup never silently continues without required columns.
    if (!isDuplicateColumnError(err)) throw err;
  }
}

function verifyRequiredColumns(db: SqliteDb, table: string, required: string[]): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  const present = new Set(rows.map((r) => String(r.name ?? "")));
  for (const column of required) {
    if (!present.has(column)) {
      throw new Error(`[COLONY] Schema migration failed: required column '${table}.${column}' is missing.`);
    }
  }
}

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
      init_state TEXT NOT NULL DEFAULT 'ready',
      init_error TEXT,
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

    CREATE TABLE IF NOT EXISTS session_lifecycle (
      session_id TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL DEFAULT 0,
      next_epoch INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_pid INTEGER,
      lease_instance TEXT,
      lease_operation TEXT,
      lease_colony_id TEXT,
      lease_expires_at INTEGER NOT NULL DEFAULT 0,
      desired_colony_id TEXT,
      desired_permissions_json TEXT,
      desired_model_json TEXT,
      desired_version INTEGER NOT NULL DEFAULT 0,
      host_state_dirty INTEGER NOT NULL DEFAULT 0,
      dirty_version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_posts_colony ON board_posts(colony_id, colony_seq);
    CREATE INDEX IF NOT EXISTS idx_members_colony ON members(colony_id, state);
    CREATE INDEX IF NOT EXISTS idx_members_session ON members(session_id);
    CREATE INDEX IF NOT EXISTS idx_locks_colony ON file_locks(colony_id, owner_member_id);
    CREATE INDEX IF NOT EXISTS idx_colony_tasks_colony ON colony_tasks(colony_id, status);
  `);

  // Safe migrations for existing databases missing newer columns. Each one
  // distinguishes the benign duplicate-column outcome from genuine failures,
  // and every required column is verified after migration.
  addColumnIfMissing(db, "colonies", "owner_pid", "owner_pid INTEGER");
  addColumnIfMissing(db, "colonies", "owner_instance", "owner_instance TEXT");
  addColumnIfMissing(db, "pending_provisions", "session_id", "session_id TEXT");

  // Durable coordinator-initialization readiness. Rows created before this
  // column existed were initialized by older plugin versions without the
  // pending handshake, so they migrate as 'ready'. New colonies are inserted
  // explicitly as 'pending' and only become 'ready' after mandatory
  // coordinator permissions are installed.
  addColumnIfMissing(
    db,
    "colonies",
    "init_state",
    "init_state TEXT NOT NULL DEFAULT 'ready'",
  );
  addColumnIfMissing(db, "colonies", "init_error", "init_error TEXT");
  // Persistent monotonic lease-epoch high-water counter. Older rows default to
  // 0 and are backfilled from epoch; neither takeover nor speculative hand-back
  // may ever lower it, so every allocation is strictly greater than every
  // epoch ever issued for the session (across restores and restarts).
  addColumnIfMissing(db, "session_lifecycle", "next_epoch", "next_epoch INTEGER NOT NULL DEFAULT 0");
  db.exec(`UPDATE session_lifecycle SET next_epoch = epoch WHERE next_epoch < epoch;`);
  // Monotonic durable dirty-event counter, incremented on every dirty mark so
  // an in-flight reconciliation pass can prove no new dirty obligation arrived
  // since it captured the value (legacy rows default to 0).
  addColumnIfMissing(db, "session_lifecycle", "dirty_version", "dirty_version INTEGER NOT NULL DEFAULT 0");

  verifyRequiredColumns(db, "colonies", ["owner_pid", "owner_instance", "init_state", "init_error"]);
  verifyRequiredColumns(db, "pending_provisions", ["session_id"]);
  // Every column the runtime lease/reconcile statements touch must exist; an
  // older/partial session_lifecycle table fails here with a clear schema
  // error instead of surfacing later as an opaque acquisition failure.
  verifyRequiredColumns(db, "session_lifecycle", [
    "session_id",
    "epoch",
    "next_epoch",
    "lease_token",
    "lease_pid",
    "lease_instance",
    "lease_operation",
    "lease_colony_id",
    "lease_expires_at",
    "desired_colony_id",
    "desired_permissions_json",
    "desired_model_json",
    "desired_version",
    "host_state_dirty",
    "dirty_version",
    "updated_at",
  ]);
}
