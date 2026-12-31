import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withinHours } from "./job-hours.js";
export interface UpdateQuiet {
    locks: string[];
    windows: {
        start: string;
        end: string;
    }[];
    hourMinutes: {
        start: number;
        end: number;
    }[];
    zone: string;
    maxWaitMinutes: number;
}
export const MAX_QUIET_WAIT_MINUTES = 180;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
export function parseUpdateQuiet(input: unknown): UpdateQuiet | null | string {
    if (input === undefined || input === null)
        return null;
    const bad = "updateQuiet: {locks?, windows?, hourMinutes?, zone, maxWaitMinutes?}.";
    if (typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !["locks", "windows", "hourMinutes", "zone", "maxWaitMinutes"].includes(k)))
        return bad;
    const v = input as Record<string, unknown>;
    const locks = v.locks ?? [], windows = v.windows ?? [], hourMinutes = v.hourMinutes ?? [];
    if (!Array.isArray(locks) || locks.length > 8 || locks.some(l => typeof l !== "string" || !/^(~\/|\/)[^\0]{1,300}$/.test(l)))
        return "updateQuiet.locks: absolute or ~/ file paths.";
    if (!Array.isArray(windows) || windows.length > 12 || windows.some(w => !w || typeof w !== "object" || !CLOCK.test(w.start) || !CLOCK.test(w.end) || w.start === w.end))
        return 'updateQuiet.windows: [{start:"HH:MM", end:"HH:MM"}].';
    if (!Array.isArray(hourMinutes) || hourMinutes.length > 12 || hourMinutes.some(m => !m || typeof m !== "object" || !Number.isInteger(m.start) || !Number.isInteger(m.end) || m.start < 0 || m.end > 60 || m.start >= m.end))
        return "updateQuiet.hourMinutes: [{start, end}], minutes 0–60, start before end.";
    if (typeof v.zone !== "string" || v.zone.length > 64)
        return "updateQuiet.zone: an IANA time zone such as UTC.";
    try {
        new Intl.DateTimeFormat("en-GB", { timeZone: v.zone });
    }
    catch {
        return "updateQuiet.zone: an IANA time zone such as UTC.";
    }
    const maxWaitMinutes = v.maxWaitMinutes ?? MAX_QUIET_WAIT_MINUTES;
    if (!Number.isInteger(maxWaitMinutes) || (maxWaitMinutes as number) < 1 || (maxWaitMinutes as number) > MAX_QUIET_WAIT_MINUTES)
        return `updateQuiet.maxWaitMinutes: 1–${MAX_QUIET_WAIT_MINUTES}.`;
    return { locks: locks as string[], windows: windows as UpdateQuiet["windows"], hourMinutes: hourMinutes as UpdateQuiet["hourMinutes"],
        zone: v.zone, maxWaitMinutes: maxWaitMinutes as number };
}
const expand = (file: string) => file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
const lockPresent = (file: string): boolean => {
    try {
        fs.lstatSync(expand(file));
        return true;
    }
    catch (error) {
        if ((error as {
            code?: string;
        }).code === "ENOENT")
            return false;
        throw error;
    }
};
export function phoneBusy(quiet: UpdateQuiet, at = new Date(), exists: (file: string) => boolean = lockPresent): string | null {
    for (const lock of quiet.locks) {
        let held: boolean;
        try {
            held = exists(lock);
        }
        catch (error) {
            return `${path.basename(lock)} could not be checked (${(error as {
                code?: string;
            }).code ?? "error"})`;
        }
        if (held)
            return `${path.basename(lock)} is held`;
    }
    for (const w of quiet.windows)
        if (withinHours({ start: w.start, end: w.end, zone: quiet.zone, log: null }, at))
            return `posting window ${w.start}–${w.end}`;
    const minute = Number(new Intl.DateTimeFormat("en-GB", { timeZone: quiet.zone, minute: "2-digit" }).format(at));
    for (const m of quiet.hourMinutes)
        if (minute >= m.start && minute < m.end)
            return `minutes :${String(m.start).padStart(2, "0")}–:${String(m.end).padStart(2, "0")}`;
    return null;
}
export async function waitForQuiet(quiet: UpdateQuiet | null, options: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    exists?: (file: string) => boolean;
    onDefer?: (reason: string) => void;
    pollMs?: number;
} = {}): Promise<void> {
    if (!quiet)
        return;
    const now = options.now ?? Date.now, sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const until = now() + quiet.maxWaitMinutes * 60000;
    let last: string | null = null;
    for (;;) {
        const reason = phoneBusy(quiet, new Date(now()), options.exists);
        if (!reason)
            return;
        if (reason !== last) {
            last = reason;
            options.onDefer?.(reason);
        }
        if (now() >= until)
            throw new Error(`Not installed: the phone stayed busy for ${quiet.maxWaitMinutes} minutes (${reason}). Queue the update again later.`);
        await sleep(Math.min(options.pollMs ?? 60000, Math.max(1, until - now())));
    }
}
