import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
import { senderSessionRefusal } from "./ledger-sender.js";
import { LATEST_LAUNCH_PARENT, ensureLaunchParentSchema } from "./launch-parents.js";
import { recordMessage } from "./team-space.js";
import { UUID } from "./tmux-runtime.js";
import { queuePlatformWake, WAKE_HARNESSES } from "./wake-requests.js";
import { ensureSelfWakeSchema } from "./self-wake-state.js";
import { sessionClosureEvidence } from "./session-closed.js";
export const SELF_WAKE_CLOSURE_MS = 3 * 60000;
export const SELF_WAKE_GAP_MS = 10 * 60000;
export const SELF_WAKE_HORIZON_MS = 7 * 24 * 3600000;
type Row = Record<string, any> & {
    machine: string;
    harness: string;
    session_uuid: string;
};
const hasResident = (db: DB) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get();
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
const base = "/api/v1/ledger/self-wakes";
function parentAddress(db: DB, agent: Row): string {
    ensureLaunchParentSchema(db);
    const parent = db.prepare(LATEST_LAUNCH_PARENT).get(agent.session_uuid, agent.machine) as Row | undefined;
    return parent?.kind === "owner" ? "human" : parent?.handle && parent.handle !== agent.handle ? parent.handle
        : parent?.session_uuid && parent.session_uuid !== agent.session_uuid ? `session:${parent.session_uuid}`
            : (hasResident(db) ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as Row | undefined)?.handle : null) ?? "human";
}
function closeWake(db: DB, row: Row, reason = "session closed"): void {
    const request = row.wake_request_id ? db.prepare("SELECT status FROM wake_requests WHERE id=?").get(row.wake_request_id) as Row | undefined : null;
    if (request && ["attempting", "submitted", "already_read", "unconfirmed"].includes(request.status))
        return;
    if (request?.status === "pending")
        db.prepare("UPDATE wake_requests SET status='unavailable',reason='identity_changed' WHERE id=? AND status='pending'").run(row.wake_request_id);
    const prior = db.prepare(`SELECT parent_message_id FROM self_wakes WHERE machine=? AND harness=? AND session_uuid=?
    AND state='closed' AND parent_message_id IS NOT NULL ORDER BY id LIMIT 1`).get(row.machine, row.harness, row.session_uuid) as Row | undefined;
    const siblings = db.prepare(`SELECT note FROM self_wakes WHERE machine=? AND harness=? AND session_uuid=?
    AND state IN ('pending','queued') ORDER BY due_ms,id`).all(row.machine, row.harness, row.session_uuid) as {
        note: string;
    }[];
    const id = prior?.parent_message_id ?? Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body) VALUES('earmark',?,'note','message',?)`)
        .run(row.parent_addr, `@${row.handle}'s scheduled wake ended (${reason}). Its session was not revived. Notes to itself:\n${siblings.map(s => `- ${s.note}`).join("\n")}`).lastInsertRowid);
    if (!prior)
        recordMessage(db, id, []);
    db.prepare("UPDATE self_wakes SET state='closed',parent_message_id=?,outcome=? WHERE id=?").run(id, reason, row.id);
}
export function runSelfWakePass(db: DB, now = Date.now(), log: (line: string) => void = console.error): void {
    ensureSelfWakeSchema(db);
    const rows = db.prepare("SELECT * FROM self_wakes WHERE state IN ('pending','queued') ORDER BY due_ms,id").all() as Row[];
    for (const snapshot of rows) {
        try {
            db.transaction(() => {
                const row = db.prepare("SELECT * FROM self_wakes WHERE id=?").get(snapshot.id) as Row | undefined;
                if (!row || !["pending", "queued"].includes(row.state))
                    return;
                if (ignoredSession(db, row.machine, row.session_uuid) || privateAgent(db, row.handle))
                    return;
                const wake = row.wake_request_id ? db.prepare("SELECT status FROM wake_requests WHERE id=?").get(row.wake_request_id) as Row | undefined : null;
                if (wake && !["pending", "attempting"].includes(wake.status)) {
                    if (["submitted", "already_read", "unconfirmed"].includes(wake.status))
                        db.prepare("UPDATE self_wakes SET state=?,outcome=? WHERE id=?").run(wake.status === "unconfirmed" ? "unconfirmed" : "delivered", wake.status, row.id);
                    else
                        closeWake(db, row, `wake ended ${wake.status}`);
                    return;
                }
                if (row.state === "queued" && !wake) {
                    closeWake(db, row, "wake request is no longer available");
                    return;
                }
                const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(row.handle) as Row | undefined;
                const resident = hasResident(db) ? db.prepare("SELECT handle,machine,session_uuid FROM resident_profile WHERE id='resident'").get() as Row | undefined : null;
                const same = agent && agent.machine === row.machine && agent.harness === row.harness &&
                    agent.session_uuid?.toLowerCase() === row.session_uuid.toLowerCase() && !agent.external;
                if (!same || ["human", "earmark", "all"].includes(row.handle) || !WAKE_HARNESSES.includes(row.harness) ||
                    resident?.handle === row.handle || (resident?.machine === row.machine && resident?.session_uuid?.toLowerCase() === row.session_uuid.toLowerCase())) {
                    closeWake(db, row, "original recipient is unavailable");
                    log(`earmark self-wakes: schedule ${row.id} ended: original recipient is unavailable`);
                    return;
                }
                if (row.state === "pending" && row.due_ms > now)
                    return;
                const ended = sessionClosureEvidence(db, row, now);
                if (ended) {
                    const since = row.closed_since_ms ?? now;
                    const reports = row.closed_reports + (ended.reportAt !== null && ended.reportAt > (row.last_closed_report_ms ?? -1) ? 1 : 0);
                    db.prepare("UPDATE self_wakes SET closed_since_ms=?,closed_reports=?,last_closed_report_ms=? WHERE id=?")
                        .run(since, reports, ended.reportAt ?? row.last_closed_report_ms, row.id);
                    if (now - since >= SELF_WAKE_CLOSURE_MS && (ended.definitive || reports >= 3))
                        closeWake(db, row);
                    return;
                }
                db.prepare("UPDATE self_wakes SET closed_since_ms=NULL,closed_reports=0,last_closed_report_ms=NULL WHERE id=?").run(row.id);
                if (row.state !== "pending")
                    return;
                if (db.prepare("SELECT 1 FROM self_wakes WHERE handle=? AND queued_ms>? LIMIT 1").get(row.handle, now - SELF_WAKE_GAP_MS))
                    return;
                if (db.prepare(`SELECT 1 FROM self_wakes s JOIN wake_requests w ON w.id=s.wake_request_id
        WHERE s.handle=? AND w.status IN ('pending','attempting') LIMIT 1`).get(row.handle))
                    return;
                const messageId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body) VALUES('earmark',?,'note','message',?)`)
                    .run(`session:${row.session_uuid}`, `Scheduled wake — your note to yourself: ${row.note}`).lastInsertRowid);
                recordMessage(db, messageId, []);
                const request = queuePlatformWake(db, messageId, row.handle);
                if (!request)
                    throw new Error("Self-wake recipient is no longer wakeable");
                db.prepare("UPDATE self_wakes SET state='queued',message_id=?,wake_request_id=?,queued_ms=? WHERE id=?")
                    .run(messageId, request.id, now, row.id);
            })();
        }
        catch {
            log(`earmark self-wakes: schedule ${snapshot.id} failed; left pending for a later pass`);
        }
    }
}
export function mountSelfWakes(app: Hono, db: DB, auth: Auth): void {
    ensureSelfWakeSchema(db);
    const identity = (c: any, from: unknown, session: unknown): Row | Response => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "Machine token required." }, 401);
        if (typeof from !== "string" || typeof session !== "string" || !UUID.test(session))
            return c.json({ error: "Your registered from and session are required." }, 400);
        const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=? AND machine=? AND external=0").get(from, caller.machine) as Row | undefined;
        const refusal = senderSessionRefusal(db, caller.machine, from, session);
        if (!agent || refusal || !WAKE_HARNESSES.includes(agent.harness) || ignoredSession(db, agent.machine, agent.session_uuid) || privateAgent(db, from))
            return c.json(refusal ?? { error: "Use your own registered supported session." }, 403);
        const resident = hasResident(db) ? db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as Row | undefined : undefined;
        if (agent.handle === resident?.handle)
            return c.json({ error: "The resident uses its own dispatcher." }, 403);
        return agent;
    };
    app.post(base, async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Send a JSON object." }, 400);
        const agent = identity(c, b.from, b.session);
        if (agent instanceof Response)
            return agent;
        if (Object.keys(b).some(k => !["from", "session", "at", "note"].includes(k)))
            return c.json({ error: "Only from, session, at and note are accepted. A self-wake cannot target anyone else." }, 400);
        const due = typeof b.at === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(b.at) ? Date.parse(b.at) : NaN;
        if (!Number.isFinite(due) || typeof b.note !== "string" || !b.note.trim() || b.note.length > 500)
            return c.json({ error: "Use an ISO time with timezone and a note of 1–500 characters." }, 400);
        const result = db.transaction(() => {
            const old = db.prepare("SELECT * FROM self_wakes WHERE handle=? AND machine=? AND harness=? AND session_uuid=? AND due_ms=? AND note=?")
                .get(agent.handle, agent.machine, agent.harness, agent.session_uuid, due, b.note.trim());
            if (old)
                return { ok: true, reused: true, wake: old };
            const now = Date.now();
            if (due < now + SELF_WAKE_GAP_MS || due > now + SELF_WAKE_HORIZON_MS)
                return { error: "Choose a time from ten minutes to seven days ahead.", code: 400 };
            if ((db.prepare("SELECT COUNT(*) n FROM self_wakes WHERE handle=? AND state IN ('pending','queued')").get(agent.handle) as {
                n: number;
            }).n >= 5)
                return { error: "Five self-wakes are already open. List or cancel one first.", code: 429 };
            if (db.prepare("SELECT 1 FROM self_wakes WHERE handle=? AND state IN ('pending','queued') AND ABS(due_ms-?)<?").get(agent.handle, due, SELF_WAKE_GAP_MS))
                return { error: "Space self-wakes at least ten minutes apart.", code: 429 };
            const id = Number(db.prepare(`INSERT INTO self_wakes(handle,machine,harness,session_uuid,due_ms,note,parent_addr,created_ms) VALUES(?,?,?,?,?,?,?,?)`)
                .run(agent.handle, agent.machine, agent.harness, agent.session_uuid, due, b.note.trim(), parentAddress(db, agent), now).lastInsertRowid);
            return { ok: true, wake: db.prepare("SELECT * FROM self_wakes WHERE id=?").get(id) };
        })();
        return c.json(result, "code" in result ? result.code as 400 | 429 : 200);
    });
    app.get(base, c => {
        const agent = identity(c, c.req.query("from"), c.req.query("session"));
        if (agent instanceof Response)
            return agent;
        return c.json(db.prepare("SELECT * FROM self_wakes WHERE handle=? AND machine=? AND harness=? AND session_uuid=? ORDER BY id DESC LIMIT 100")
            .all(agent.handle, agent.machine, agent.harness, agent.session_uuid));
    });
    app.post(base + "/:id/cancel", async (c) => {
        const b = await c.req.json().catch(() => null);
        const agent = identity(c, b?.from, b?.session);
        if (agent instanceof Response)
            return agent;
        return db.transaction(() => {
            const row = db.prepare("SELECT * FROM self_wakes WHERE id=? AND handle=? AND machine=? AND harness=? AND session_uuid=?")
                .get(c.req.param("id"), agent.handle, agent.machine, agent.harness, agent.session_uuid) as Row | undefined;
            if (!row)
                return c.json({ error: "No self-wake in your session." }, 404);
            if (row.state === "cancelled")
                return c.json({ ok: true });
            if (!["pending", "queued"].includes(row.state))
                return c.json({ error: "This wake already ended." }, 409);
            if (row.wake_request_id) {
                const request = db.prepare("SELECT status FROM wake_requests WHERE id=?").get(row.wake_request_id) as Row | undefined;
                if (request?.status !== "pending")
                    return c.json({ error: "Delivery has started; it cannot be cancelled." }, 409);
                db.prepare("UPDATE wake_requests SET status='unavailable',reason='changed' WHERE id=? AND status='pending'").run(row.wake_request_id);
            }
            db.prepare("UPDATE self_wakes SET state='cancelled' WHERE id=?").run(row.id);
            return c.json({ ok: true });
        })();
    });
}
