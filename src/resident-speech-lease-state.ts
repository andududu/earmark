import type { DB } from "./db.js";
export const SPEECH_LEASE_KEY = "resident_speech_lease:v1";
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export function speechModeBusy(db: DB, now = Date.now()): boolean {
    let raw: string | undefined;
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get())
            return false;
        raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(SPEECH_LEASE_KEY) as {
            v: string;
        } | undefined)?.v;
    }
    catch {
        return true;
    }
    if (raw === undefined)
        return false;
    try {
        const l = JSON.parse(raw);
        if (!uuid(l?.clientInstanceId) || !Number.isSafeInteger(l?.expiresAt) ||
            !Number.isSafeInteger(l?.generation) || l.generation < 1)
            return true;
        return !l.released && l.expiresAt > now;
    }
    catch {
        return true;
    }
}
