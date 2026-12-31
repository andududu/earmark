import type { DB } from "./db.js";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
import { UNREAD_WORKER } from "./resident-wake-work.js";
export const BACKSTOP_WAKE_MS = 10 * 60000;
export const BACKSTOP_ALERT_MS = 25 * 60000;
export const BACKSTOP_QUIET_SENDERS = ["human", "earmark", "fleet-checkin", "resident-health-guard", "device-jobs"];
export type BackstopMail = {
    id: number;
    from: string;
    ts: string;
};
export type BackstopState = {
    woke?: Record<string, number>;
    alerted?: Record<string, number>;
};
export type BackstopStep = {
    wake: BackstopMail[] | null;
    alert: BackstopMail[] | null;
    state: BackstopState;
};
type Resident = {
    handle: string;
    session_uuid: string;
    enabled: number;
};
export function unreadResidentMail(db: DB, limit = 50, since?: string): BackstopMail[] {
    const p = db.prepare("SELECT handle,session_uuid,enabled FROM resident_profile WHERE id='resident'").get() as Resident | undefined;
    if (!p?.session_uuid || !p.handle || !p.enabled)
        return [];
    const consumer = `session:${p.session_uuid}`;
    const quiet = [...BACKSTOP_QUIET_SENDERS, p.handle];
    const floor = since ? (db.prepare("SELECT id FROM ledger_messages WHERE ts>=? ORDER BY ts LIMIT 1").get(since) as {
        id: number;
    } | undefined)?.id : 0;
    if (floor === undefined)
        return [];
    return db.prepare(`SELECT m.id,m.from_handle AS "from",m.ts FROM ledger_messages m JOIN ledger_agents a ON a.handle=m.from_handle
    WHERE m.id IN (SELECT id FROM ledger_messages WHERE to_addr=? AND id>=? UNION SELECT message_id FROM ledger_mentions WHERE handle=? AND message_id>=?)
      ${since ? "AND m.ts>=?" : ""} AND ${resultAddressSql(db)} AND a.external=0 AND m.from_handle NOT IN (${quiet.map(() => "?").join(",")})
      AND COALESCE(m.topic,'message')!='status' AND ${UNREAD_WORKER}
    ORDER BY m.id LIMIT ?`).all(p.handle, floor, p.handle, floor, ...(since ? [since] : []), ...resultAddressParams(p.handle), ...quiet, consumer, consumer, consumer, p.handle, consumer, limit) as BackstopMail[];
}
export function residentBackstopStep(unread: BackstopMail[], state: BackstopState, now: number): BackstopStep {
    const woke = { ...state.woke }, alerted = { ...state.alerted }, open = new Set(unread.map(m => String(m.id)));
    for (const id of Object.keys(woke))
        if (!open.has(id))
            delete woke[id];
    for (const id of Object.keys(alerted))
        if (!open.has(id))
            delete alerted[id];
    const due = unread.filter(m => !woke[m.id] && now - Date.parse(m.ts) > BACKSTOP_WAKE_MS);
    const late = unread.filter(m => woke[m.id] && !alerted[m.id] && now - woke[m.id] >= BACKSTOP_ALERT_MS);
    for (const m of due)
        woke[m.id] = now;
    if (late.length)
        for (const m of unread)
            alerted[m.id] = now;
    return { wake: due.length ? due : null, alert: late.length ? late : null, state: { woke, alerted } };
}
const displayClock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });
const ids = (mail: BackstopMail[]) => mail.map(m => m.id).join(", ");
const minutes = (mail: BackstopMail[], now: number) => Math.round((now - Math.min(...mail.map(m => Date.parse(m.ts)))) / 60000);
export function backstopWakeBody(mail: BackstopMail[], now: number): string {
    return `Health check: ${mail.length} message${mail.length === 1 ? "" : "s"} to you from other agents ha${mail.length === 1 ? "s" : "ve"} been unread for ` +
        `${minutes(mail, now)} min (${ids(mail)}; oldest from ${displayClock(mail[0].ts)} UTC). Read your inbox and handle them.`;
}
export function backstopAlertBody(mail: BackstopMail[], now: number): string {
    return `Earmark health check: Resident hasn't read ${mail.length} message${mail.length === 1 ? "" : "s"} from other agents for ${minutes(mail, now)} min, ` +
        `and a wake didn't help. If it stays stuck: Operations → Doctor → Recovery → Revive Resident.`;
}
