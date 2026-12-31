import type { Hono } from "hono";
import type { DB } from "./db.js";
import { sessionClosed, sessionClosureEvidence } from "./session-closed.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
type Row = Record<string, any>;
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export type OwnerRunMark = {
    note: string;
    owner_message_id: number;
    marked_at: string;
};
export function ensureOwnerRunSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_run_marks (
    handle TEXT PRIMARY KEY, machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL,
    note TEXT NOT NULL, owner_message_id INTEGER NOT NULL, marked_at TEXT NOT NULL,
    closed_since_ms INTEGER, closed_reports INTEGER NOT NULL DEFAULT 0, last_closed_report_ms INTEGER
  )`);
    const cols = new Set((db.prepare("PRAGMA table_info(owner_run_marks)").all() as {
        name: string;
    }[]).map(c => c.name));
    for (const [name, type] of Object.entries({ closed_since_ms: "INTEGER", closed_reports: "INTEGER NOT NULL DEFAULT 0", last_closed_report_ms: "INTEGER" }))
        if (!cols.has(name))
            db.exec(`ALTER TABLE owner_run_marks ADD COLUMN ${name} ${type}`);
}
const failures = new WeakMap<DB, Map<string, number>>();
function noteFailure(db: DB, key: string, now: number, log: (line: string) => void): void {
    const seen = failures.get(db) ?? new Map<string, number>();
    failures.set(db, seen);
    const last = seen.get(key);
    if (last !== undefined && now - last < 60000)
        return;
    seen.set(key, now);
    log("earmark owner-runs: mark check failed; prior state kept, other work continues");
}
const hasMarks = (db: DB) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_run_marks'").get();
export function expireOwnerRuns(db: DB, now = Date.now(), log: (line: string) => void = console.error): void {
    let marks: Row[];
    try {
        ensureOwnerRunSchema(db);
        marks = db.prepare("SELECT handle FROM owner_run_marks").all() as Row[];
    }
    catch {
        noteFailure(db, "pass", now, log);
        return;
    }
    for (const snapshot of marks) {
        try {
            db.transaction(() => {
                const mark = db.prepare("SELECT * FROM owner_run_marks WHERE handle=?").get(snapshot.handle) as (Row & {
                    machine: string;
                    harness: string;
                    session_uuid: string;
                }) | undefined;
                if (!mark)
                    return;
                if (ignoredSession(db, mark.machine, mark.session_uuid) || privateAgent(db, mark.handle))
                    return;
                const agent = db.prepare("SELECT machine,harness,session_uuid,external FROM ledger_agents WHERE handle=?").get(mark.handle) as Row | undefined;
                if (!agent || agent.external || agent.machine !== mark.machine || agent.harness !== mark.harness ||
                    agent.session_uuid?.toLowerCase() !== mark.session_uuid.toLowerCase()) {
                    db.prepare("DELETE FROM owner_run_marks WHERE handle=?").run(mark.handle);
                    return;
                }
                const evidence = sessionClosureEvidence(db, mark, now);
                if (!evidence) {
                    if (mark.closed_since_ms !== null || mark.closed_reports !== 0 || mark.last_closed_report_ms !== null)
                        db.prepare("UPDATE owner_run_marks SET closed_since_ms=NULL,closed_reports=0,last_closed_report_ms=NULL WHERE handle=?").run(mark.handle);
                    return;
                }
                const since = mark.closed_since_ms ?? now;
                const reports = mark.closed_reports + (evidence.reportAt !== null && evidence.reportAt > (mark.last_closed_report_ms ?? -1) ? 1 : 0);
                const lastReport = evidence.reportAt ?? mark.last_closed_report_ms;
                if (now - since >= 3 * 60000 && (evidence.definitive || reports >= 3))
                    db.prepare("DELETE FROM owner_run_marks WHERE handle=?").run(mark.handle);
                else if (since !== mark.closed_since_ms || reports !== mark.closed_reports || lastReport !== mark.last_closed_report_ms)
                    db.prepare("UPDATE owner_run_marks SET closed_since_ms=?,closed_reports=?,last_closed_report_ms=? WHERE handle=?")
                        .run(since, reports, lastReport, mark.handle);
            })();
        }
        catch {
            noteFailure(db, snapshot.handle, now, log);
        }
    }
}
function visibleMark(db: DB, mark: Row, agent: Row | undefined): OwnerRunMark | null {
    if (!agent || agent.external || agent.machine !== mark.machine || agent.harness !== mark.harness ||
        agent.session_uuid?.toLowerCase() !== mark.session_uuid.toLowerCase() || ignoredSession(db, mark.machine, mark.session_uuid) || privateAgent(db, mark.handle))
        return null;
    return { note: mark.note, owner_message_id: mark.owner_message_id, marked_at: mark.marked_at };
}
export function ownerRunMark(db: DB, handle: string, now = Date.now()): OwnerRunMark | null {
    try {
        if (!hasMarks(db))
            return null;
        const mark = db.prepare("SELECT * FROM owner_run_marks WHERE handle=?").get(handle) as Row | undefined;
        if (!mark)
            return null;
        const agent = db.prepare("SELECT machine,harness,session_uuid,external FROM ledger_agents WHERE handle=?").get(handle) as Row | undefined;
        return visibleMark(db, mark, agent);
    }
    catch {
        noteFailure(db, "read", now, console.error);
        return null;
    }
}
export function annotateOwnerRuns(db: DB, agents: Row[], now = Date.now()): void {
    for (const agent of agents)
        agent.owner_run = null;
    let marks: Map<string, Row>;
    try {
        if (!hasMarks(db))
            return;
        marks = new Map((db.prepare("SELECT * FROM owner_run_marks").all() as Row[]).map(m => [m.handle, m]));
    }
    catch {
        noteFailure(db, "directory", now, console.error);
        return;
    }
    for (const agent of agents) {
        const mark = marks.get(agent.handle);
        if (!mark)
            continue;
        try {
            agent.owner_run = visibleMark(db, mark, agent);
        }
        catch {
            noteFailure(db, agent.handle, now, console.error);
        }
    }
}
export function mountOwnerRuns(app: Hono, db: DB, auth: Auth, options: {
    strictResident: (c: any, machine: string) => boolean;
    ownDevices: () => readonly string[];
}): void {
    ensureOwnerRunSchema(db);
    app.post("/api/v1/ledger/agents/:handle/owner-run", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine || !options.strictResident(c, caller.machine))
            return c.json({ error: "Only the strictly bound resident can mark agents run by Owner." }, 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.active !== "boolean" || typeof b.session_uuid !== "string")
            return c.json({ error: "Supply active and the agent's current session_uuid." }, 400);
        const current = auth(c);
        if (!current.ok || current.machine !== caller.machine || !options.strictResident(c, caller.machine))
            return c.json({ error: "Resident binding changed." }, 403);
        return db.transaction(() => {
            const handle = c.req.param("handle").toLowerCase();
            const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=? AND external=0").get(handle) as Row | undefined;
            const resident = db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as Row | undefined;
            if (!agent?.session_uuid || !agent.machine || !agent.harness || !options.ownDevices().some(m => m.toLowerCase() === agent.machine.toLowerCase()) ||
                privateAgent(db, handle) || ignoredSession(db, agent.machine, agent.session_uuid) || ["human", "earmark", "all", resident?.handle].includes(handle))
                return c.json({ error: "Choose a registered internal agent on Owner's devices." }, 404);
            if (agent.session_uuid.toLowerCase() !== b.session_uuid.toLowerCase())
                return c.json({ error: "Agent session changed; read its info again." }, 409);
            if (!b.active) {
                db.prepare("DELETE FROM owner_run_marks WHERE handle=?").run(handle);
                return c.json({ ok: true, owner_run: null });
            }
            if (sessionClosed(db, { machine: agent.machine, harness: agent.harness, session_uuid: agent.session_uuid }))
                return c.json({ error: "This agent's session is closed." }, 409);
            if (typeof b.note !== "string" || !b.note.trim() || b.note.length > 500 || !Number.isSafeInteger(b.owner_message_id) || b.owner_message_id < 1)
                return c.json({ error: "Supply a short note and Owner's original ledger message id." }, 400);
            if (!db.prepare("SELECT 1 FROM ledger_messages WHERE id=? AND from_handle='human'").get(b.owner_message_id))
                return c.json({ error: "The evidence must be an original message from Owner." }, 400);
            const at = new Date().toISOString();
            db.prepare(`INSERT INTO owner_run_marks(handle,machine,harness,session_uuid,note,owner_message_id,marked_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(handle) DO UPDATE SET machine=excluded.machine,harness=excluded.harness,session_uuid=excluded.session_uuid,
          note=excluded.note,owner_message_id=excluded.owner_message_id,marked_at=excluded.marked_at,closed_since_ms=NULL,closed_reports=0,last_closed_report_ms=NULL`)
                .run(handle, agent.machine, agent.harness, agent.session_uuid, b.note.trim(), b.owner_message_id, at);
            return c.json({ ok: true, owner_run: { note: b.note.trim(), owner_message_id: b.owner_message_id, marked_at: at } });
        })();
    });
}
