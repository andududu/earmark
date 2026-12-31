import type { DB } from "./db.js";
import { ResidentStore } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { isResidentOwnerRequest, ensureResidentReadState, settledGuestRequest } from "./resident-wake-work.js";
import { unreadResidentMail } from "./resident-backstop.js";
import { alertOwner } from "./resident-recovery.js";
import { recordMessage } from "./team-space.js";
import { readResidentDispatch } from "./resident-dispatch.js";
import { residentDraftClause } from "./resident-pickup.js";
export const ASSISTANT_DEAF_FIRST_MS = 10 * 60000;
export const ASSISTANT_DEAF_SITE_OWNER_MS = 60 * 60000;
export const ASSISTANT_DEAF_REALERT_MS = 60 * 60000;
export const FIRST_HANDLE = "maintenance";
const SITE_OWNER_KEY = "resident_deaf_siteowner_alert";
const FIRST_KEY = "resident_deaf_first_alert";
const UNREAD_SCAN = 500;
const LOOKBACK_MS = 48 * 60 * 60000;
type Episode = {
    at: number;
    ended: number | null;
    session: string | null;
};
const read = (db: DB, key: string): Episode | null => {
    try {
        const v = JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(key) as {
            v: string;
        } | undefined)?.v ?? "null");
        return v && typeof v.at === "number" ? { at: v.at, ended: typeof v.ended === "number" ? v.ended : null,
            session: typeof v.session === "string" ? v.session : null } : null;
    }
    catch {
        return null;
    }
};
const write = (db: DB, key: string, v: Episode) => db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(key, JSON.stringify(v));
export type DeafWaiting = {
    oldest: number;
    mail: number;
    requests: number;
    first: string;
};
export function residentDeafWaiting(db: DB, now = Date.now()): DeafWaiting | null {
    const store = new ResidentStore(db), p = store.getProfile();
    if (!p.enabled || !p.session_uuid)
        return null;
    let oldest = Infinity, mail = 0, requests = 0, first = "";
    try {
        for (const m of unreadResidentMail(db, UNREAD_SCAN, new Date(now - LOOKBACK_MS).toISOString())) {
            const t = Date.parse(m.ts);
            if (!Number.isFinite(t) || t < now - LOOKBACK_MS)
                continue;
            mail++;
            if (t < oldest) {
                oldest = t;
                first = `agent mail from ${m.from}`;
            }
        }
    }
    catch { }
    ensureResidentReadState(db);
    const seen = db.prepare("SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?");
    for (const r of store.pendingRequests(1000)) {
        if (isResidentOwnerRequest(r, p) || seen.get(r.id, p.session_uuid, residentRequestRevision(r)))
            continue;
        if (settledGuestRequest(db, r, now, p.handle))
            continue;
        const t = Date.parse(r.created_at);
        if (!Number.isFinite(t))
            continue;
        requests++;
        if (t < oldest) {
            oldest = t;
            first = r.guest_access_token_id != null ? "a guest request" : "a request";
        }
    }
    return Number.isFinite(oldest) ? { oldest, mail, requests, first } : null;
}
const hhmm = (t: number) => { const d = new Date(t); return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`; };
const duration = (ms: number) => { const m = Math.floor(ms / 60000); return m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
export function residentDeafBody(w: DeafWaiting, now: number, reason: string): string {
    const parts = [w.mail && `${w.mail} agent message${w.mail === 1 ? "" : "s"}`, w.requests && `${w.requests} guest or other request${w.requests === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    return `⚠️ Resident has not received ${parts} for ${duration(now - w.oldest)} (oldest: ${w.first}, since ${hhmm(w.oldest)}). ${reason}`;
}
export function residentDeafPass(db: DB, now = Date.now()): {
    first: number | null;
    siteowner: {
        message_id: number | null;
        outbox_id: number | null;
    } | null;
} {
    const p = new ResidentStore(db).getProfile(), result = { first: null as number | null, siteowner: null as ReturnType<typeof alertOwner> | null };
    const w = residentDeafWaiting(db, now), age = w ? now - w.oldest : 0;
    for (const key of [FIRST_KEY, SITE_OWNER_KEY]) {
        const e = read(db, key);
        if (e && e.ended === null && (age < ASSISTANT_DEAF_FIRST_MS || e.session !== p.session_uuid))
            write(db, key, { ...e, ended: now });
    }
    if (!w || age < ASSISTANT_DEAF_FIRST_MS)
        return result;
    const state = readResidentDispatch(db);
    const gate = state && state.session_uuid === p.session_uuid ? state : null;
    const reason = residentDraftClause(gate) ?? "Check the resident terminal and runtime status for the delivery block.";
    const body = residentDeafBody(w, now, reason);
    const due = (key: string) => { const e = read(db, key); return !(e && e.session === p.session_uuid && (e.ended === null || now - e.at < ASSISTANT_DEAF_REALERT_MS)); };
    const ledger = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_messages'").get();
    if (ledger && due(FIRST_KEY))
        db.transaction(() => {
            const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority,ts)
      VALUES ('earmark',?,'note',?,'message','attention',?)`).run(FIRST_HANDLE, body, new Date(now).toISOString()).lastInsertRowid);
            recordMessage(db, id, []);
            write(db, FIRST_KEY, { at: now, ended: null, session: p.session_uuid });
            result.first = id;
        })();
    if (age >= ASSISTANT_DEAF_SITE_OWNER_MS && due(SITE_OWNER_KEY))
        result.siteowner = db.transaction(() => {
            const sent = alertOwner(db, p, body, now, "if_unseen");
            write(db, SITE_OWNER_KEY, { at: now, ended: null, session: p.session_uuid });
            return sent;
        })();
    return result;
}
