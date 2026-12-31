import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { DB_PATH } from "./config.js";
import { createPrivateFile } from "./private-data.js";
import { SEED_PRICING } from "./pricing.js";
import type { PricingRow } from "./types.js";
export type DB = Database.Database;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT,
  info_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,               -- machine:harness:session_uuid
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  harness TEXT NOT NULL,
  session_uuid TEXT NOT NULL,
  cwd TEXT,
  git_remote TEXT,
  git_branch TEXT,
  title TEXT,
  first_prompt TEXT,
  prompt_samples_json TEXT,
  started_at TEXT,
  last_at TEXT,
  model_main TEXT
);


CREATE INDEX IF NOT EXISTS idx_sessions_identity ON sessions(session_uuid,harness,machine_id);



CREATE INDEX IF NOT EXISTS idx_sessions_last_at ON sessions(last_at);
CREATE TABLE IF NOT EXISTS events (
  key TEXT PRIMARY KEY,              -- machine:harness:uuid
  session_id TEXT NOT NULL,
  machine_id INTEGER NOT NULL,
  ts TEXT NOT NULL,
  harness TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_w5m_tokens INTEGER NOT NULL DEFAULT 0,
  cache_w1h_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_src TEXT NOT NULL DEFAULT 'imputed',
  sidechain INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);






CREATE INDEX IF NOT EXISTS idx_events_session_ts ON events(session_id, ts);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  color TEXT,
  auto INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('git_remote','cwd_prefix')),
  pattern TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 100,
  machine_id INTEGER, -- NULL = any machine
  UNIQUE(kind, pattern)
);
CREATE TABLE IF NOT EXISTS project_label_changes (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  operation TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_project_label_creates ON project_label_changes(operation,created_at);


CREATE TABLE IF NOT EXISTS project_classifier_labels (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT,
  description TEXT
);
CREATE TABLE IF NOT EXISTS assignments (
  session_id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('rule','llm','manual')),
  confidence REAL,
  classified_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS pricing (
  model TEXT PRIMARY KEY,
  input_per_mtok REAL NOT NULL,
  output_per_mtok REAL NOT NULL,
  cache_read_per_mtok REAL,
  cache_w5m_per_mtok REAL,
  cache_w1h_per_mtok REAL,
  cached_input_per_mtok REAL,
  estimated INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cursors (
  file TEXT PRIMARY KEY,
  inode INTEGER,
  offset INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS ignored_folders (
  id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(machine, path)
);

CREATE TABLE IF NOT EXISTS ignored_sessions (
  machine TEXT NOT NULL,
  session_key TEXT NOT NULL,
  session_uuid TEXT NOT NULL,
  PRIMARY KEY(machine, session_key)
);


CREATE INDEX IF NOT EXISTS idx_ignored_sessions_uuid ON ignored_sessions(machine, session_uuid);
CREATE TABLE IF NOT EXISTS ignored_files (file TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS launches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT 'claude-code',
  cwd TEXT,
  prompt TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','launched','failed')),
  tmux_target TEXT,
  error TEXT,
  requested_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at TEXT
);
CREATE TABLE IF NOT EXISTS kills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine TEXT NOT NULL,
  session_uuid TEXT NOT NULL,
  harness TEXT,
  tmux_target TEXT,
  cwd TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','done','failed')),
  error TEXT,
  requested_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at TEXT
);

CREATE TABLE IF NOT EXISTS loops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  machine TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT 'claude-code',
  cwd TEXT,
  model TEXT,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('interval','daily','once')),
  schedule_value TEXT NOT NULL, -- interval: minutes · daily: "HH:MM" local · once: ISO datetime
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT,
  last_launch_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);



CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','dispatched','done')),
  group_id INTEGER,
  launch_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at TEXT
);
CREATE TABLE IF NOT EXISTS todo_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS session_tags (
  session_id TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'llm' CHECK (source IN ('llm','manual')),
  confidence REAL, share REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (session_id, project_id)
);

CREATE TABLE IF NOT EXISTS classifier_feedback (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('assign','not')),
  evidence TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;
export function openDb(dbPath: string = DB_PATH): DB {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    if (dbPath !== ":memory:" && dbPath !== "") {
        createPrivateFile(dbPath);
    }
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    db.exec(SCHEMA);
    try {
        db.exec("ALTER TABLE sessions ADD COLUMN prompts_json TEXT");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE rules ADD COLUMN machine_id INTEGER");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE machines ADD COLUMN agent_version TEXT");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE machines ADD COLUMN copy_protocol INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
    try {
        db.exec("ALTER TABLE sessions ADD COLUMN tmux_target TEXT");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE projects ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE projects ADD COLUMN label_revision INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
    try {
        db.exec("ALTER TABLE kills ADD COLUMN cwd TEXT");
    }
    catch {
    }
    try {
        db.exec("ALTER TABLE launches ADD COLUMN model TEXT");
    }
    catch {
    }
    for (const col of ["summary TEXT", "summary_at TEXT", "tail_json TEXT"]) {
        try {
            db.exec(`ALTER TABLE sessions ADD COLUMN ${col}`);
        }
        catch {
        }
    }
    for (const col of ["resume_session_id TEXT", "resume_uuid TEXT", "agent_name TEXT", "reasoning_effort TEXT", "reuse_pane_json TEXT", "no_prompt INTEGER NOT NULL DEFAULT 0", "tmux_pane_id TEXT", "executor_version INTEGER NOT NULL DEFAULT 1", "copy_source_uuid TEXT", "force_revive INTEGER NOT NULL DEFAULT 0",
        "claimed_at TEXT", "claim_token TEXT", "received_at TEXT", "claim_offers INTEGER NOT NULL DEFAULT 0", "claim_outcome TEXT",
        "system_prompt TEXT",
        "launch_mode TEXT",
        "fallback_from TEXT",
        "name_given INTEGER NOT NULL DEFAULT 0"]) {
        try {
            db.exec(`ALTER TABLE launches ADD COLUMN ${col}`);
        }
        catch { }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS session_copies (
    launch_id INTEGER PRIMARY KEY REFERENCES launches(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL UNIQUE, source_machine TEXT NOT NULL, source_uuid TEXT NOT NULL,
    source_cwd TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'exporting', payload BLOB,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_imports (
    machine TEXT NOT NULL, session_uuid TEXT NOT NULL, event_count INTEGER NOT NULL,
    PRIMARY KEY(machine,session_uuid)
  )`);
    try {
        db.exec("ALTER TABLE session_imports ADD COLUMN history_until TEXT");
    }
    catch { }
    db.exec(`CREATE TABLE IF NOT EXISTS tmux_inventory (
    machine TEXT PRIMARY KEY, panes_json TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, event_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL, received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    pane_id TEXT, session_uuid TEXT, launch_id INTEGER, outcome TEXT NOT NULL, message_id INTEGER,
    UNIQUE(machine,event_id)
  ); CREATE INDEX IF NOT EXISTS idx_runtime_events_machine ON runtime_events(machine,sequence)`);
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_wakes (
    machine TEXT NOT NULL, wake_id TEXT NOT NULL, pane_id TEXT NOT NULL, session_uuid TEXT NOT NULL,
    harness TEXT NOT NULL, launch_id INTEGER, message_id INTEGER NOT NULL, urgency TEXT NOT NULL,
    started_at TEXT NOT NULL, submitted_at TEXT, ended_at TEXT, observed_until TEXT,
    status TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(machine,wake_id)
  ); CREATE INDEX IF NOT EXISTS idx_runtime_wakes_started ON runtime_wakes(machine,started_at)`);
    db.exec(`CREATE TABLE IF NOT EXISTS wake_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL,
    machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL, message_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT 'queued', pane_id TEXT, wake_id TEXT,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL, attempted_at TEXT,
    UNIQUE(machine,harness,session_uuid,message_id)
  ); CREATE INDEX IF NOT EXISTS idx_wake_requests_pending ON wake_requests(machine,status,id);

  CREATE INDEX IF NOT EXISTS idx_wake_requests_message ON wake_requests(message_id);

  CREATE INDEX IF NOT EXISTS idx_wake_requests_session ON wake_requests(session_uuid COLLATE NOCASE, message_id, attempted_at)`);
    try {
        db.exec("ALTER TABLE wake_requests ADD COLUMN busy_seen_at TEXT");
    }
    catch { }
    try {
        db.exec("ALTER TABLE wake_requests ADD COLUMN no_session_at TEXT");
    }
    catch { }
    try {
        db.exec("ALTER TABLE wake_requests ADD COLUMN kind TEXT");
    }
    catch { }
    try {
        db.exec("ALTER TABLE kills ADD COLUMN tmux_pane_id TEXT");
    }
    catch { }
    for (const column of ["cleanup_request_id TEXT", "cleanup_hours INTEGER", "cleanup_cutoff TEXT", "cleanup_expires_at TEXT", "cleanup_result_json TEXT", "cleanup_target_json TEXT", "claimed_at TEXT",
        "claim_token TEXT", "received_at TEXT", "claim_offers INTEGER NOT NULL DEFAULT 0", "claim_outcome TEXT"]) {
        try {
            db.exec(`ALTER TABLE kills ADD COLUMN ${column}`);
        }
        catch { }
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_kills_cleanup_request ON kills(machine,cleanup_request_id) WHERE cleanup_request_id IS NOT NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_kills_session ON kills(machine,session_uuid)");
    db.exec(`CREATE TABLE IF NOT EXISTS session_runtime (
    machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL, tmux_target TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY(machine,harness,session_uuid)
  )`);
    seedPricing(db);
    return db;
}
function seedPricing(db: DB) {
    const ins = db.prepare(`INSERT OR IGNORE INTO pricing (model, input_per_mtok, output_per_mtok, cache_read_per_mtok,
     cache_w5m_per_mtok, cache_w1h_per_mtok, cached_input_per_mtok, estimated)
     VALUES (?,?,?,?,?,?,?,?)`);
    const tx = db.transaction((rows: PricingRow[]) => {
        for (const r of rows) {
            ins.run(r.model, r.inputPerMtok, r.outputPerMtok, r.cacheReadPerMtok, r.cacheW5mPerMtok, r.cacheW1hPerMtok, r.cachedInputPerMtok, r.estimated ? 1 : 0);
        }
    });
    tx(SEED_PRICING);
    db.prepare(`UPDATE pricing SET input_per_mtok=2, output_per_mtok=10 WHERE model='claude-sonnet-5'
    AND input_per_mtok=3 AND output_per_mtok=15 AND cache_read_per_mtok IS NULL AND cache_w5m_per_mtok IS NULL
    AND cache_w1h_per_mtok IS NULL AND cached_input_per_mtok IS NULL`).run();
    db.prepare(`UPDATE pricing SET cache_read_per_mtok=0.25 WHERE model='claude-fable-5-1'
    AND input_per_mtok=10 AND output_per_mtok=50 AND cache_read_per_mtok IS NULL AND cache_w5m_per_mtok IS NULL
    AND cache_w1h_per_mtok IS NULL AND cached_input_per_mtok IS NULL`).run();
    db.prepare(`UPDATE pricing SET cache_read_per_mtok=0.1 WHERE model IN ('claude-sonnet-5-5','claude-sonnet-5*')
    AND input_per_mtok=2 AND output_per_mtok=10 AND cache_read_per_mtok=0.2 AND cache_w5m_per_mtok IS NULL
    AND cache_w1h_per_mtok IS NULL AND cached_input_per_mtok IS NULL`).run();
}
export function loadPricing(db: DB): PricingRow[] {
    const rows = db.prepare("SELECT * FROM pricing").all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
        model: r.model as string,
        inputPerMtok: r.input_per_mtok as number,
        outputPerMtok: r.output_per_mtok as number,
        cacheReadPerMtok: r.cache_read_per_mtok as number | null,
        cacheW5mPerMtok: r.cache_w5m_per_mtok as number | null,
        cacheW1hPerMtok: r.cache_w1h_per_mtok as number | null,
        cachedInputPerMtok: r.cached_input_per_mtok as number | null,
        estimated: !!r.estimated,
    }));
}
export function getOrCreateMachine(db: DB, name: string): number {
    db.prepare("INSERT OR IGNORE INTO machines (name) VALUES (?)").run(name);
    const row = db.prepare("SELECT id FROM machines WHERE name = ?").get(name) as {
        id: number;
    };
    db.prepare("UPDATE machines SET last_seen = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(row.id);
    return row.id;
}
