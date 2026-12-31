import { createHmac, randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { ResidentStore } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { isResidentOwnerRequest, ensureResidentReadState, residentWorkerHighWater } from "./resident-wake-work.js";
import { recordMessage } from "./team-space.js";
import { dispatchHistory, readResidentDispatch } from "./resident-dispatch.js";
import type { DispatchState } from "./resident-dispatch.js";
export const PICKUP_ALERT_MS = 3 * 60000;
export const PICKUP_REALERT_MS = 15 * 60000;
export const PICKUP_SHOWN_ALERT_MS = 15 * 60000;
export const PICKUP_BURST_MS = 2 * 60000;
export function ensurePickupSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_pickup_alerts(
    request_id INTEGER NOT NULL,revision TEXT NOT NULL,outbox_id INTEGER,message_id INTEGER,alerted_at INTEGER NOT NULL,
    PRIMARY KEY(request_id,revision))`);
    try {
        db.exec("ALTER TABLE resident_pickup_alerts ADD COLUMN session_uuid TEXT");
    }
    catch { }
}
export function residentPickupPass(db: DB, now = Date.now()): {
    message_id: number | null;
    outbox_id: number | null;
} | null {
    const store = new ResidentStore(db), p = store.getProfile();
    if (!p.enabled)
        return null;
    ensurePickupSchema(db);
    ensureResidentReadState(db);
    const read = db.prepare("SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?");
    const alerted = db.prepare("SELECT 1 FROM resident_pickup_alerts WHERE request_id=? AND revision=?");
    const supervised = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_response_notice_incidents'").get()
        ? db.prepare("SELECT 1 FROM resident_response_notice_incidents WHERE request_id=? LIMIT 1") : null;
    const late = store.pendingRequests(1000).filter(r => isResidentOwnerRequest(r, p) && Date.parse(r.created_at) <= now - PICKUP_ALERT_MS)
        .map(r => ({ r, revision: residentRequestRevision(r) }))
        .filter(({ r, revision }) => !read.get(r.id, p.session_uuid, revision) && !alerted.get(r.id, revision) && !supervised?.get(r.id))
        .map(x => ({ ...x, shown: residentHookShown(db, p.session_uuid, x.r.id, x.revision) }))
        .filter(({ r, shown }) => !shown || Date.parse(r.created_at) <= now - PICKUP_SHOWN_ALERT_MS)
        .filter(({ r }) => !residentActedOn(db, p.handle, r));
    if (!late.length)
        return null;
    const lastAlert = (db.prepare("SELECT MAX(alerted_at) at FROM resident_pickup_alerts WHERE session_uuid IS ?").get(p.session_uuid ?? null) as {
        at: number | null;
    }).at;
    if (lastAlert !== null && now - lastAlert < PICKUP_REALERT_MS &&
        !db.prepare("SELECT 1 FROM resident_request_reads WHERE session_uuid=? AND read_at>? LIMIT 1").get(p.session_uuid, lastAlert))
        return null;
    const minutes = Math.max(3, Math.round((now - Math.min(...late.map(({ r }) => Date.parse(r.created_at)))) / 60000));
    const body = late.every(x => x.shown)
        ? late.length === 1
            ? `⚠️ Resident was given your message from ${minutes} min ago but hasn't replied or acted on it yet. It's saved.`
            : `⚠️ Resident was given ${late.length} of your messages (oldest ${minutes} min ago) but hasn't replied or acted on them yet. They're saved.`
        : late.length === 1
            ? `⚠️ Resident hasn't picked up your message from ${minutes} min ago. It's saved, and Earmark keeps delivering it.`
            : `⚠️ Resident hasn't picked up ${late.length} of your messages (oldest ${minutes} min ago). They're saved, and Earmark keeps delivering them.`;
    const newest = late[late.length - 1].r, at = new Date(now).toISOString();
    const ledger = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_messages'").get();
    if (!ledger && !(p.telegram_enabled && p.telegram_chat_id))
        return null;
    return db.transaction(() => {
        const sent = notifyOwner(db, p, body, at, newest.source === "telegram" && newest.chat_id === p.telegram_chat_id ? newest.source_message_id : null);
        const record = db.prepare("INSERT INTO resident_pickup_alerts(request_id,revision,outbox_id,message_id,alerted_at,session_uuid) VALUES (?,?,?,?,?,?)");
        for (const { r, revision } of late)
            record.run(r.id, revision, sent.outbox_id, sent.message_id, now, p.session_uuid);
        return sent;
    })();
}
export function residentHookShown(db: DB, session: string | null, requestId: number, revision: string): boolean {
    if (!session || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_hook_offers'").get())
        return false;
    return !!db.prepare(`SELECT 1 FROM resident_hook_offers o, json_each(o.requests_json) j
    WHERE o.session_uuid=? AND o.shown_at IS NOT NULL AND json_valid(o.requests_json)
      AND json_extract(j.value,'$.id')=? AND json_extract(j.value,'$.revision')=? LIMIT 1`).get(session, requestId, revision);
}
export function residentActedOn(db: DB, handle: string | null, r: {
    ledger_message_id: number | null;
    created_at: string;
}): boolean {
    if (!handle || r.ledger_message_id == null)
        return false;
    const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const ids = new Set<number>([r.ledger_message_id]);
    let card: number | null = null;
    if (has("for_you_questions")) {
        const q = db.prepare("SELECT id,question_message_id,context FROM for_you_questions WHERE answer_message_id=?").get(r.ledger_message_id) as {
            id: number;
            question_message_id: number | null;
            context: string | null;
        } | undefined;
        if (q) {
            card = q.id;
            if (q.question_message_id != null)
                ids.add(q.question_message_id);
            for (const m of String(q.context ?? "").match(/\b\d{5,9}\b/g) ?? [])
                ids.add(Number(m));
        }
    }
    const cites = (text: string | null) => !!text && ([...ids].some(id => new RegExp(`(^|[^0-9])${id}([^0-9]|$)`).test(text)) ||
        (card !== null && new RegExp(`for you #${card}([^0-9]|$)`, "i").test(text)));
    if (has("ledger_messages")) {
        const end = Date.parse(r.created_at) + PICKUP_BURST_MS;
        const burst = new Set(Number.isFinite(end) ? (db.prepare(`SELECT m.id FROM ledger_messages m JOIN ledger_messages first ON first.id=?
      WHERE m.from_handle='human' AND m.to_addr=? AND m.id>first.id AND m.ts<=? AND m.root_id IS NOT NULL AND m.root_id=COALESCE(first.root_id,first.id) ORDER BY m.id LIMIT 50`)
            .all(r.ledger_message_id, handle, new Date(end).toISOString()) as {
            id: number;
        }[]).map(m => m.id) : []);
        const sent = db.prepare("SELECT reply_to,body FROM ledger_messages WHERE from_handle=? AND ts>=? ORDER BY id LIMIT 200").all(handle, r.created_at) as {
            reply_to: number | null;
            body: string;
        }[];
        if (sent.some(m => (m.reply_to != null && (ids.has(m.reply_to) || burst.has(m.reply_to))) || cites(m.body)))
            return true;
    }
    if (has("launches") && has("launch_parents")) {
        const launched = db.prepare(`SELECT l.prompt FROM launches l JOIN launch_parents p ON p.launch_id=l.id
      WHERE p.handle=? AND l.created_at>=? ORDER BY l.id LIMIT 50`).all(handle, r.created_at) as {
            prompt: string | null;
        }[];
        if (launched.some(l => cites(l.prompt)))
            return true;
    }
    return false;
}
function notifyOwner(db: DB, p: ReturnType<ResidentStore["getProfile"]>, body: string, at: string, replyTo: number | string | null, telegram = true): {
    message_id: number | null;
    outbox_id: number | null;
} {
    const ledger = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_messages'").get();
    const message_id = ledger ? Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority,ts)
    VALUES ('earmark','human','note',?,'message','attention',?)`).run(body, at).lastInsertRowid) : null;
    if (message_id !== null)
        recordMessage(db, message_id, []);
    const outbox_id = telegram && p.telegram_enabled && p.telegram_chat_id ? Number(db.prepare(`INSERT INTO resident_outbox
    (request_id,part_index,kind,body,chat_id,reply_to_message_id,not_before,created_at,updated_at)
    VALUES (NULL,0,'text',?,?,?,?,?,?)`).run(body, p.telegram_chat_id, replyTo, at, at, at).lastInsertRowid) : null;
    return { message_id, outbox_id };
}
const DRAFT_KEY = randomBytes(32);
const fingerprint = (draft: string) => "\0ref:" + createHmac("sha256", DRAFT_KEY).update(draft).digest("hex").slice(0, 16);
const draftKey = (e: DispatchState["evidence"]): string | null => typeof e.draft === "string" ? fingerprint(e.draft) : typeof e.draft_ref === "string" ? "\0ref:" + e.draft_ref : null;
export function residentDraftEvidence(db: DB, draft: string, at: string): Record<string, string | boolean> {
    const ref = createHmac("sha256", DRAFT_KEY).update(draft).digest("hex").slice(0, 16);
    return { draft_withheld: true, draft_ref: ref, draft_since: residentDraftSince(db, "\0ref:" + ref, at) };
}
export function residentDraftSince(db: DB, key: string, at: string): string {
    if (!key.startsWith("\0ref:"))
        key = fingerprint(key);
    const current = readResidentDispatch(db), entries = [...dispatchHistory(db), ...(current ? [current] : [])];
    for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i].evidence;
        if (e.composer_idle === true)
            break;
        const seen = draftKey(e);
        if (seen === null)
            continue;
        if (seen === key && typeof e.draft_since === "string" && Number.isFinite(Date.parse(e.draft_since)) && e.draft_since <= at)
            return e.draft_since;
        break;
    }
    return at;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function residentDraftClause(state: DispatchState | null): string | null {
    if (state?.gate !== "composer_blocked")
        return null;
    const draft = state.evidence.draft, withheld = state.evidence.draft_withheld === true;
    if (!withheld && (typeof draft !== "string" || !draft))
        return null;
    const text = "an unsent draft (contents private)";
    const since = typeof state!.evidence.draft_since === "string" ? new Date(state!.evidence.draft_since) : null;
    const when = since && Number.isFinite(since.getTime())
        ? ` since ${since.getUTCDate()} ${MONTHS[since.getUTCMonth()]} ${String(since.getUTCHours()).padStart(2, "0")}:${String(since.getUTCMinutes()).padStart(2, "0")} UTC` : "";
    if (state.evidence.hook_work === "armed")
        return `Resident's input box has held ${text}${when}. Earmark is delivering agent mail and guest requests through Resident's hook meanwhile.`;
    return `Resident's input box has held ${text}${when}. Agent mail and guest requests cannot wake Resident until it is sent or deleted in Resident's terminal; your own messages still reach Resident.`;
}
