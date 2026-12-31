import Database from "better-sqlite3";
import fs from "node:fs";
import { DB_PATH } from "./config.js";
import { SPEECH_LEASE_KEY } from "./resident-speech-lease-state.js";
const LEASE_RENEW_MS = 120000;
export const OVERRIDE_ENV = "EARMARK_RESTART_OVERRIDE_REASON";
export type LeaseGuard = {
    live: boolean;
    reason: string;
};
export function leaseGuard(dbPath: string = DB_PATH, now = Date.now()): LeaseGuard {
    try {
        fs.statSync(dbPath);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return { live: false, reason: "no database here, so no call lease" };
        return { live: true, reason: `the database could not be checked (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
    }
    let raw: string | undefined;
    try {
        const db = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get())
                return { live: false, reason: "no lease store" };
            raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(SPEECH_LEASE_KEY) as {
                v: string;
            } | undefined)?.v;
        }
        finally {
            db.close();
        }
    }
    catch (error) {
        return { live: true, reason: `the call lease could not be read (${(error as Error).message})` };
    }
    if (raw === undefined)
        return { live: false, reason: "no call lease has ever existed" };
    let l: any;
    try {
        l = JSON.parse(raw);
    }
    catch {
        return { live: true, reason: "the call lease is unreadable (bad JSON)" };
    }
    if (!Number.isSafeInteger(l?.expiresAt))
        return { live: true, reason: "the call lease is unreadable (no expiry)" };
    if (l.released)
        return { live: false, reason: "the call lease was released" };
    if (l.expiresAt <= now)
        return { live: false, reason: `the call lease expired ${secs(now - l.expiresAt)} ago` };
    const renewed = Math.max(0, now - (l.expiresAt - LEASE_RENEW_MS));
    return { live: true, reason: `a call lease is open (last renewed ${secs(renewed)} ago, expires in ${secs(l.expiresAt - now)}, generation ${l.generation})` };
}
const secs = (ms: number) => ms < 90000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)} min`;
export function restartGuard(override: string | undefined, dbPath?: string, now?: number): {
    code: number;
    lines: string[];
} {
    const g = leaseGuard(dbPath, now);
    if (!g.live)
        return { code: 0, lines: [`restart guard: clear (${g.reason})`] };
    const why = (override ?? "").trim();
    if (why)
        return { code: 0, lines: [`restart guard: OVERRIDDEN with reason "${why.slice(0, 200)}" while ${g.reason}`] };
    return { code: 3, lines: [
            `restart guard: refusing to restart the hub: ${g.reason}.`,
            `Wait for the call to end, or override with an explicit reason (--override-reason "..." or ${OVERRIDE_ENV}).`,
        ] };
}
