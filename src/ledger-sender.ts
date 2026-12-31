import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { UUID } from "./tmux-runtime.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { recordMessage } from "./team-space.js";
export type SenderSessionRefusal = {
    error: string;
    reason: "session_required" | "sender_session_mismatch";
    field: "session";
    hint: string;
};
export function senderSessionRefusal(db: DB, machine: string, from: string, rawSession: unknown, residentHeader?: string): SenderSessionRefusal | null {
    const sender = db.prepare("SELECT machine,session_uuid FROM ledger_agents WHERE handle=?").get(from) as {
        machine: string | null;
        session_uuid: string | null;
    } | undefined;
    const hint = 'Register your own handle with session_uuid and harness at POST /api/v1/ledger/register, then send {"from":"<your-handle>","session":"<your-session-id>",...}.';
    const resident = residentHeader && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string;
        } | undefined : undefined;
    const session = rawSession !== undefined ? rawSession
        : resident?.handle === from && residentSessionBound(db, machine, residentHeader, (m, u) => ignoredSession(db, m, u)).ok
            ? residentHeader : undefined;
    if (session === undefined && sender?.session_uuid)
        return { error: "This sender requires its registered session.", reason: "session_required", field: "session", hint };
    const registered = sender?.session_uuid;
    const matches = typeof session === "string" && typeof registered === "string" &&
        (UUID.test(session) && UUID.test(registered) ? session.toLowerCase() === registered.toLowerCase() : session === registered);
    if (session !== undefined && (typeof session !== "string" || !session.trim() || session === "unknown" ||
        !matches || sender?.machine !== machine))
        return { error: "session must match this handle's registered session on this machine.", reason: "sender_session_mismatch", field: "session",
            hint: sender?.machine === machine ? MISMATCH_HINT : hint };
    return null;
}
const MISMATCH_HINT = 'This handle is bound to another session on this device. If you are its successor (a later run of the same scheduled job, or launched by that session), re-register first: POST /api/v1/ledger/register {"handle":"<handle>","session_uuid":"<your-session-id>","harness":"<claude-code|codex|antigravity>"}; the hub moves the name when it can prove that, and otherwise answers 409 with the reason. If it is not yours, register and send from a handle of your own.';
export const SENDER_REFUSAL_GAP_MS = 24 * 60 * 60000;
export const SENDER_REFUSAL_NOTE_COUNT = 3;
export const SENDER_REFUSAL_NOTE_SPAN_MS = 60 * 60000;
export const SENDER_REFUSAL_RENOTE_MS = 24 * 60 * 60000;
const refusalSchema = new WeakSet<object>();
function ensureRefusalSchema(db: DB): void {
    if (refusalSchema.has(db))
        return;
    db.exec(`CREATE TABLE IF NOT EXISTS ledger_sender_refusals (
    handle TEXT NOT NULL, machine TEXT NOT NULL, reason TEXT NOT NULL,
    first_at TEXT NOT NULL, last_at TEXT NOT NULL, count INTEGER NOT NULL, noted_at TEXT,
    PRIMARY KEY(handle, machine, reason))`);
    refusalSchema.add(db);
}
export function noteSenderRefusal(db: DB, machine: string, from: string, refusal: SenderSessionRefusal, now = Date.now()): number | null {
    try {
        const agent = db.prepare("SELECT machine,harness,session_uuid,last_seen FROM ledger_agents WHERE handle=?").get(from) as {
            machine: string | null;
            harness: string | null;
            session_uuid: string | null;
            last_seen: string | null;
        } | undefined;
        if (!agent)
            return null;
        ensureRefusalSchema(db);
        const at = new Date(now).toISOString();
        const row = db.prepare("SELECT first_at,last_at,count,noted_at FROM ledger_sender_refusals WHERE handle=? AND machine=? AND reason=?")
            .get(from, machine, refusal.reason) as {
            first_at: string;
            last_at: string;
            count: number;
            noted_at: string | null;
        } | undefined;
        const fresh = !row || now - Date.parse(row.last_at) > SENDER_REFUSAL_GAP_MS;
        const first = fresh ? at : row!.first_at, count = fresh ? 1 : row!.count + 1;
        db.prepare(`INSERT INTO ledger_sender_refusals(handle,machine,reason,first_at,last_at,count,noted_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(handle,machine,reason) DO UPDATE SET first_at=excluded.first_at,last_at=excluded.last_at,count=excluded.count,noted_at=excluded.noted_at`)
            .run(from, machine, refusal.reason, first, at, count, fresh ? null : row!.noted_at);
        if (count === 1 || count % 10 === 0)
            console.error(`earmark sender: refused @${from} on ${machine} (${refusal.reason}); ${count} since ${first}; registered session ${agent.session_uuid ?? "none"} on ${agent.machine ?? "?"}`);
        const noted = fresh ? null : row!.noted_at;
        if (count < SENDER_REFUSAL_NOTE_COUNT || now - Date.parse(first) < SENDER_REFUSAL_NOTE_SPAN_MS ||
            (noted && now - Date.parse(noted) < SENDER_REFUSAL_RENOTE_MS))
            return null;
        const assistant = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
            ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
                handle: string | null;
            } | undefined)?.handle : null;
        if (!assistant || assistant === from)
            return null;
        const hours = Math.max(1, Math.round((now - Date.parse(first)) / (60 * 60000)));
        const body = `@${from} on ${machine} has had ${count} sends refused in ${hours} h (${refusal.reason}), so nothing it sent since ${first.slice(0, 16).replace("T", " ")} UTC arrived. ` +
            (refusal.reason === "sender_session_mismatch"
                ? `Its name is bound to session ${agent.session_uuid ?? "none"} (${agent.harness ?? "unknown harness"}, last seen ${agent.last_seen ?? "never"}). A job that starts a fresh session each run should re-register the name with its own session_uuid at the start of every run; the hub moves it to a later run of the same job. A different job or harness needs a handle of its own.`
                : `It sends without its registered session. It must send with "session":"<its session id>".`);
        return db.transaction(() => {
            const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority,ts)
        VALUES ('earmark',?,'note',?,'message','attention',?)`).run(assistant, body, at).lastInsertRowid);
            recordMessage(db, id, []);
            db.prepare("UPDATE ledger_sender_refusals SET noted_at=? WHERE handle=? AND machine=? AND reason=?").run(at, from, machine, refusal.reason);
            return id;
        })();
    }
    catch (e) {
        console.error(`earmark sender: could not record a refusal for @${from}: ${(e as Error).message}`);
        return null;
    }
}
