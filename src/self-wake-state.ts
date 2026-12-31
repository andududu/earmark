import type { DB } from "./db.js";
export function ensureSelfWakeSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS self_wakes (
    id INTEGER PRIMARY KEY,
    handle TEXT NOT NULL, machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL,
    due_ms INTEGER NOT NULL, note TEXT NOT NULL, parent_addr TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','queued','cancelled','closed','delivered','unconfirmed')),
    message_id INTEGER, wake_request_id INTEGER UNIQUE, parent_message_id INTEGER,
    created_ms INTEGER NOT NULL, queued_ms INTEGER,
    closed_since_ms INTEGER, closed_reports INTEGER NOT NULL DEFAULT 0, last_closed_report_ms INTEGER, outcome TEXT,
    UNIQUE(handle,machine,harness,session_uuid,due_ms,note)
  );
  CREATE INDEX IF NOT EXISTS idx_self_wakes_due ON self_wakes(state,due_ms);
  CREATE INDEX IF NOT EXISTS idx_self_wakes_session ON self_wakes(machine,harness,session_uuid,state);`);
    const columns = new Set((db.prepare("PRAGMA table_info(self_wakes)").all() as {
        name: string;
    }[]).map(c => c.name));
    for (const [name, type] of Object.entries({ closed_since_ms: "INTEGER", closed_reports: "INTEGER NOT NULL DEFAULT 0", last_closed_report_ms: "INTEGER", outcome: "TEXT" }))
        if (!columns.has(name))
            db.exec(`ALTER TABLE self_wakes ADD COLUMN ${name} ${type}`);
}
