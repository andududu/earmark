import type { DB } from "./db.js";
export const CHECKIN_TURN_GRACE_MS = 10 * 60000;
export const UNANSWERED_CHECKIN_MS = 60 * 60000;
export const RESTART_GREETING_MS = 15 * 60000;
export const RESTART_GREETING = "Hey, we are back, continue your work.";
const has = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const JD = (ms: string) => `(${ms})/86400000.0+2440587.5`;
export function lastRealWork(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): number | null {
    const asks = has(db, "fleet_checkin_asks") ? `AND NOT EXISTS (SELECT 1 FROM fleet_checkin_asks k WHERE lower(k.session_uuid)=lower(:uuid)
      AND julianday(e.ts) BETWEEN ${JD("k.asked_at")} AND ${JD(`CASE WHEN k.replied_at IS NOT NULL THEN MAX(k.replied_at, k.asked_at)+${CHECKIN_TURN_GRACE_MS} ELSE k.asked_at+${UNANSWERED_CHECKIN_MS + CHECKIN_TURN_GRACE_MS} END`)})` : "";
    const greetings = `AND NOT EXISTS (SELECT 1 FROM launches l WHERE lower(l.machine)=lower(:machine) AND l.harness=:harness
      AND lower(l.resume_uuid)=lower(:uuid) AND l.prompt=:greeting
      AND julianday(e.ts) BETWEEN julianday(l.created_at) AND julianday(l.created_at)+${RESTART_GREETING_MS / 86400000})`;
    const row = db.prepare(`SELECT MAX(e.ts) ts FROM events e WHERE e.session_id IN (
      SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE lower(m.name)=lower(:machine) AND s.harness=:harness AND lower(s.session_uuid)=lower(:uuid))
    ${asks} ${greetings}`).get({ machine: target.machine, harness: target.harness, uuid: target.session_uuid, greeting: RESTART_GREETING }) as {
        ts: string | null;
    } | undefined;
    const ms = row?.ts ? Date.parse(row.ts) : NaN;
    return Number.isFinite(ms) ? ms : null;
}
