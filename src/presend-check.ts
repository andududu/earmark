import type { DB } from "./db.js";
import { LATEST_LAUNCH_PARENT, ensureLaunchParentSchema } from "./launch-parents.js";
import { importantTask } from "./work-policy.js";
import { SECOND_PASS_PROMPT, queueAutomaticMessageWakes } from "./wake-requests.js";
import { recordMessage } from "./team-space.js";

export const HOLD_EXPIRY_MS = 10 * 60000;
export const HOLD_COOLDOWN_MS = 20 * 60000;
export const EXPIRY_MARGIN_MS = 2 * 60000;
export const SHORT_ANSWER = 40;
const SITE_OWNER = "human";
export const UNCHECKED_MARK = "\n\n[Sent without its pre-send check: the agent did not confirm it within 10 minutes.]";
const has = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const iso = (ms: number) => new Date(ms).toISOString();
export function ensurePresendSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS presend_holds (
    id INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, session_uuid TEXT NOT NULL, from_handle TEXT NOT NULL,
    to_addr TEXT NOT NULL, kind TEXT NOT NULL, reply_to INTEGER, body TEXT NOT NULL, project_id INTEGER, launch_id INTEGER NOT NULL,
    rule TEXT NOT NULL, created_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'held', resolved_at TEXT, message_id INTEGER)`);
    db.exec("CREATE INDEX IF NOT EXISTS presend_holds_session ON presend_holds(session_uuid, created_at)");
    db.exec("CREATE INDEX IF NOT EXISTS presend_holds_state ON presend_holds(state, created_at)");
    db.exec(`CREATE TABLE IF NOT EXISTS presend_checks (
    session_uuid TEXT NOT NULL, message_id INTEGER NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY(session_uuid, message_id))`);
}
export type PresendInput = {
    beforeSend?: boolean;
    machine: string | null;
    from: string;
    session: string | null;
    to: string;
    kind: string;
    topic: string;
    priority: unknown;
    extras: boolean;
    checked: boolean;
    replyTo: number | null;
    body: string;
    project: number | null;
    replyFrom?: string | null;
};
export function presendScope(db: DB, s: PresendInput): {
    launch_id: number;
    rule: string;
} | null {
    if (s.beforeSend !== true)
        return null;
    if (!s.machine || !s.session || s.extras || s.checked)
        return null;
    if (s.to.includes(":") || ["all", "earmark"].includes(s.to) || s.from === s.to)
        return null;
    const toOwner = s.to === SITE_OWNER;
    if (toOwner && (s.kind === "answer" || s.replyFrom === SITE_OWNER))
        return null;
    if (/^(?:hello|hi|hey)(?:[\s,.!:]|$)/i.test(s.body.trimStart()))
        return null;
    if (toOwner && !db.prepare("SELECT 1 FROM ledger_messages WHERE from_handle=? AND to_addr=? LIMIT 1").get(s.from, SITE_OWNER))
        return null;
    if (!["note", "answer"].includes(s.kind) || s.topic !== "message" || (s.priority !== undefined && s.priority !== null && s.priority !== "normal"))
        return null;
    if (s.kind === "answer" && [...s.body.trim()].length < SHORT_ANSWER)
        return null;
    const assistant = has(db, "resident_profile") ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string | null;
    } | undefined)?.handle ?? null : null;
    if (s.from === assistant)
        return null;
    const sender = db.prepare("SELECT session_uuid,external FROM ledger_agents WHERE handle=?").get(s.from) as {
        session_uuid: string | null;
        external: number;
    } | undefined;
    if (!sender || sender.external || String(sender.session_uuid ?? "").toLowerCase() !== s.session.toLowerCase())
        return null;
    if (!toOwner) {
        const target = db.prepare("SELECT external FROM ledger_agents WHERE handle=?").get(s.to) as {
            external: number;
        } | undefined;
        if (!target || target.external)
            return null;
    }
    ensureLaunchParentSchema(db);
    const edge = db.prepare(LATEST_LAUNCH_PARENT).get(s.session.toLowerCase(), s.machine) as {
        launch_id: number;
        handle: string | null;
    } | undefined;
    if (!edge || (!toOwner && s.to !== edge.handle && s.to !== assistant))
        return null;
    const launch = db.prepare("SELECT prompt,system_prompt FROM launches WHERE id=?").get(edge.launch_id) as {
        prompt: string | null;
        system_prompt: string | null;
    } | undefined;
    if (!launch)
        return null;
    const job = has(db, "device_job_launches") && has(db, "device_jobs")
        ? db.prepare("SELECT j.name,j.description FROM device_job_launches n JOIN device_jobs j ON j.id=n.job_id WHERE n.launch_id=?").get(edge.launch_id) as {
            name: string;
            description: string;
        } | undefined : undefined;
    
    const important = importantTask({ prompt: launch.prompt ?? "", system: launch.system_prompt, job: job ?? null });
    return important.important ? { launch_id: edge.launch_id, rule: important.rule } : null;
}
export function presendResend(db: DB, s: PresendInput): boolean {
    try {
        return presendScope(db, s) !== null;
    }
    catch {
        return false;
    }
}
export function presendHold(db: DB, s: PresendInput, now = Date.now()): Record<string, unknown> | null {
    try {
        const scope = presendScope(db, s);
        if (!scope)
            return null;
        ensurePresendSchema(db);
        const since = iso(now - HOLD_COOLDOWN_MS), session = s.session!.toLowerCase();
        const open = db.prepare("SELECT id FROM presend_holds WHERE session_uuid=? AND to_addr=? AND state='held' AND created_at>=? ORDER BY id DESC LIMIT 1")
            .get(session, s.to, iso(now - HOLD_EXPIRY_MS - EXPIRY_MARGIN_MS)) as {
            id: number;
        } | undefined;
        if (open) {
            db.prepare("UPDATE presend_holds SET body=?,kind=?,reply_to=?,project_id=? WHERE id=?").run(s.body, s.kind, s.replyTo, s.project, open.id);
            console.error(`[presend] plain resend from @${s.from} to @${s.to} kept held, hold ${open.id}: needs "checked": true`);
            return { ok: false, held: true, hold_id: open.id, delivered: false,
                check: `Still not sent: your earlier message is held for Earmark's check, and resending it does not skip that. ${SECOND_PASS_PROMPT} ` +
                    `Then send it with "checked": true; only that one is delivered. This text now replaces the held draft, which goes out as it is, marked unchecked, 10 minutes after it was first held.` };
        }
        if (db.prepare("SELECT 1 FROM presend_holds WHERE session_uuid=? AND created_at>=? LIMIT 1").get(session, since))
            return null;
        if (db.prepare("SELECT 1 FROM presend_checks WHERE session_uuid=? AND checked_at>=? LIMIT 1").get(session, since))
            return null;
        const id = Number(db.prepare(`INSERT INTO presend_holds(machine,session_uuid,from_handle,to_addr,kind,reply_to,body,project_id,launch_id,rule,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(s.machine, session, s.from, s.to, s.kind, s.replyTo, s.body, s.project, scope.launch_id, scope.rule, iso(now)).lastInsertRowid);
        console.error(`[presend] held message from @${s.from} to @${s.to} (launch ${scope.launch_id}, ${scope.rule}), hold ${id}`);
        return { ok: false, held: true, hold_id: id, delivered: false,
            check: `Not sent yet: Earmark's check before your first message on an important task. ${SECOND_PASS_PROMPT} ` +
                `Then send it again with "checked": true, the same text or a corrected one. Only that one is delivered. Unconfirmed, this draft is delivered as it is in 10 minutes, marked unchecked.` };
    }
    catch (error) {
        console.error("[presend] check skipped:", error instanceof Error ? error.message.slice(0, 160) : "failed");
        return null;
    }
}
export function closeHolds(db: DB, session: string | null, to: string, messageId: number, checked: boolean, now = Date.now()): void {
    if (!session || !has(db, "presend_holds"))
        return;
    const s = session.toLowerCase();
    db.prepare("UPDATE presend_holds SET state=?,resolved_at=?,message_id=? WHERE session_uuid=? AND to_addr=? AND state='held'")
        .run(checked ? "replaced" : "superseded", iso(now), messageId, s, to);
    if (checked)
        db.prepare("INSERT OR IGNORE INTO presend_checks(session_uuid,message_id,checked_at) VALUES (?,?,?)").run(s, messageId, iso(now));
}
export function recordChecked(db: DB, session: string | null, to: string, messageId: number, now = Date.now()): void {
    if (!session)
        return;
    ensurePresendSchema(db);
    closeHolds(db, session, to, messageId, true, now);
}
export function checkedSince(db: DB, session: string, since: string): boolean {
    if (!has(db, "presend_checks"))
        return false;
    return !!db.prepare("SELECT 1 FROM presend_checks WHERE session_uuid=? AND checked_at>=? LIMIT 1").get(session.toLowerCase(), since);
}
export function deliverExpiredHolds(db: DB, now = Date.now()): number {
    if (!has(db, "presend_holds"))
        return 0;
    const rows = db.prepare("SELECT * FROM presend_holds WHERE state='held' AND created_at<=? ORDER BY id LIMIT 20").all(iso(now - HOLD_EXPIRY_MS)) as {
        id: number;
        from_handle: string;
        to_addr: string;
        kind: string;
        reply_to: number | null;
        body: string;
        project_id: number | null;
    }[];
    const assistant = has(db, "resident_profile") ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string | null;
    } | undefined)?.handle ?? null : null;
    let sent = 0;
    for (const h of rows) {
        try {
            db.transaction(() => {
                db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
          ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(iso(now));
                const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,reply_to,body,topic,priority,project_id)
          VALUES (?,?,?,?,?,'message','normal',?)`).run(h.from_handle, h.to_addr, h.kind, h.reply_to, h.body + UNCHECKED_MARK, h.project_id).lastInsertRowid);
                recordMessage(db, id, []);
                db.prepare("UPDATE presend_holds SET state='delivered_unchecked',resolved_at=?,message_id=? WHERE id=? AND state='held'").run(iso(now), id, h.id);
                queueAutomaticMessageWakes(db, id);
                if (assistant && h.to_addr !== assistant) {
                    const note = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES ('earmark',?,'note',?,'message','normal')")
                        .run(assistant, `@${h.from_handle} did not confirm its held message to @${h.to_addr} within 10 minutes, so it was delivered unchecked (message ${id}).`).lastInsertRowid);
                    recordMessage(db, note, []);
                }
            })();
            console.error(`[presend] hold ${h.id} delivered unchecked`);
            sent++;
        }
        catch (error) {
            console.error(`[presend] hold ${h.id} delivery failed:`, error instanceof Error ? error.message.slice(0, 160) : "failed");
        }
    }
    return sent;
}
