import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { currentHarnessQuota, modelFamily, quotaNoticeFamily } from "./harness-versions.js";
import { currentGoogleQuota } from "./antigravity-launch.js";
import type { Pane } from "./tmux-runtime.js";
export const LIMIT_CAP_MS = 6 * 3600000;
const MINUTE = 60000;
export function providerReset(text: string, now: number): number | null {
    const at = /(?:resets?\s+(?!in\s)(?:at\s+)?|try again at\s+)(.+)$/i.exec(text)?.[1];
    if (!at) {
        const relative = /(?:try again|resets?) in\s+((?:\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*(?:,\s*|and\s+)?)+)[.!]?\s*$/i.exec(text)?.[1];
        if (!relative)
            return null;
        let ms = 0;
        for (const m of relative.matchAll(/(\d+)\s*(h(?:ours?|rs?)?|m(?:inutes?|ins?)?|s(?:econds?|ecs?)?)(?![a-z])/gi))
            ms += Number(m[1]) * ({ h: 3600000, m: MINUTE, s: 1000 }[m[2][0].toLowerCase()] ?? 0);
        return ms > 0 && ms <= 14 * 86400000 ? now + ms : null;
    }
    const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)\b/i.exec(at)?.[0];
    if (iso) {
        const [year, month, day] = iso.slice(0, 10).split("-").map(Number), calendar = new Date(Date.UTC(year, month - 1, day));
        if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() + 1 !== month || calendar.getUTCDate() !== day)
            return null;
        const value = Date.parse(iso);
        return value > now ? value : null;
    }
    const zone = /\(([^)]+)\)/.exec(at)?.[1] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    let fmt: Intl.DateTimeFormat;
    try {
        fmt = new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" });
    }
    catch {
        return null;
    }
    const parts = (t: number) => Object.fromEntries(fmt.formatToParts(t).filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
    const local = parts(now);
    const m = /^(?:(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\([^)]+\))?[.!]?$/i.exec(at.trim());
    if (!m)
        return null;
    let hour = Number(m[4]), minute = Number(m[5] ?? 0);
    if (minute > 59 || (m[6] ? hour < 1 || hour > 12 : hour > 23))
        return null;
    if (m[6])
        hour = hour % 12 + (m[6].toLowerCase() === "pm" ? 12 : 0);
    const month = m[1] ? ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[1].slice(0, 3).toLowerCase()) + 1 : local.month;
    const day = m[2] ? Number(m[2]) : local.day, year = m[3] ? Number(m[3]) : local.year;
    const wallTime = (y: number, mo: number, d: number) => {
        const wanted = Date.UTC(y, mo - 1, d, hour, minute);
        let value = wanted;
        for (let i = 0; i < 4; i++) {
            const p = parts(value);
            value += wanted - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
        }
        const p = parts(value);
        if (!(p.year === y && p.month === mo && p.day === d && p.hour === hour && p.minute === minute))
            return NaN;
        if ([value - 3600000, value + 3600000].some(t => { const q = parts(t); return q.year === y && q.month === mo && q.day === d && q.hour === hour && q.minute === minute; }))
            return NaN;
        return value;
    };
    let value = wallTime(year, month, day);
    if (value <= now && !m[1]) {
        const next = new Date(Date.UTC(year, month - 1, day + 1));
        value = wallTime(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
    }
    if (value <= now && m[1] && !m[3]) {
        const next = wallTime(year + 1, month, day);
        if (next - now <= 14 * 86400000)
            value = next;
    }
    return Number.isFinite(value) && value > now ? value : null;
}
export function limitPaneKey(pane: Pane): string {
    return [pane.harness, pane.session_uuid, pane.id, pane.pid, pane.process_pid ?? "", pane.launch_id, pane.created_at].join("|");
}
export function limitTranscriptStamp(file: string): string {
    const s = fs.statSync(file);
    return [s.dev, s.ino, s.size, s.mtimeMs].join(":");
}
export type LimitPool = "gemini" | "claude" | null;
export const agyPool = (model: string | null | undefined): LimitPool => model?.startsWith("gemini-") ? "gemini" : model?.startsWith("claude-") ? "claude" : null;
type Hold = {
    key: string;
    episode: string;
    session_uuid: string;
    harness: string;
    since: number;
    next: number;
    reset: number | null;
    attempts: number;
    hash: string;
    stamp: string;
    stableSince: number;
    attemptedStamp?: string;
    notified?: boolean;
    pool?: LimitPool;
    poolNotified?: boolean;
    fable?: {
        model: string;
    };
    fableNotified?: boolean;
};
export type LimitDecision = {
    held: boolean;
    due: boolean;
    capped: boolean;
    episode?: string;
};
export class ProviderLimitHolds {
    private rows: Hold[] = [];
    constructor(private file: string | null) {
        if (file)
            try {
                const rows = JSON.parse(fs.readFileSync(file, "utf8"));
                if (Array.isArray(rows))
                    this.rows = rows.filter(r => r && typeof r.key === "string" && typeof r.episode === "string" &&
                        typeof r.hash === "string" && typeof r.stamp === "string" && typeof r.session_uuid === "string" &&
                        Number.isFinite(r.since) && Number.isFinite(r.next) && Number.isFinite(r.stableSince) && Number.isInteger(r.attempts) && r.attempts >= 0 &&
                        (r.reset === null || Number.isFinite(r.reset))).slice(-1000);
            }
            catch { }
    }
    private save() {
        if (!this.file)
            return;
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file + ".next", JSON.stringify(this.rows), { mode: 0o600 });
        fs.renameSync(this.file + ".next", this.file);
    }
    has(pane: Pane): boolean { return this.rows.some(r => r.key === limitPaneKey(pane)); }
    observe(pane: Pane, screen: string, stamp: string, idle: boolean, now: number, model?: string | null): LimitDecision {
        const key = limitPaneKey(pane), quota = pane.harness === "antigravity" ? currentGoogleQuota(screen) : currentHarnessQuota(screen, model);
        let row = this.rows.find(r => r.key === key);
        if (!quota) {
            if (row && idle) {
                this.rows = this.rows.filter(r => r !== row);
                this.save();
                row = undefined;
            }
            return { held: !!row, due: false, capped: !!row && row.reset === null && now - row.since >= LIMIT_CAP_MS, episode: row?.episode };
        }
        const hash = createHash("sha256").update(quota).digest("hex");
        if (!row) {
            const reset = providerReset(quota, now);
            row = { key, episode: randomUUID(), session_uuid: pane.session_uuid, harness: pane.harness, since: now, next: reset ?? now + MINUTE,
                reset, attempts: 0, hash, stamp, stableSince: now, ...(pane.harness === "antigravity" ? { pool: agyPool(model) } : {}),
                ...(pane.harness === "claude-code" && model && quotaNoticeFamily(quota) === "fable" && modelFamily(model) === "fable" ? { fable: { model } } : {}) };
            this.rows.push(row);
            this.rows = this.rows.slice(-1000);
            this.save();
        }
        else {
            if (hash !== row.hash) {
                const reset = providerReset(quota, now);
                if (reset !== null && reset !== row.reset) {
                    row.reset = reset;
                    row.next = reset;
                    row.attempts = 0;
                }
                else if (row.reset !== null && row.attempts && stamp !== row.attemptedStamp) {
                    row.reset = reset;
                    row.next = reset ?? now + MINUTE;
                    row.attempts = 0;
                    row.since = now;
                }
            }
            if (row.stamp !== stamp || row.hash !== hash) {
                row.stableSince = now;
                row.stamp = stamp;
                row.hash = hash;
                this.save();
            }
        }
        const capped = row.reset === null && now - row.since >= LIMIT_CAP_MS;
        return { held: true, due: !capped && now >= row.next && !(row.reset !== null && row.attempts > 0), capped, episode: row.episode };
    }
    stable(pane: Pane, stamp: string, now: number, ms: number): boolean {
        const row = this.rows.find(r => r.key === limitPaneKey(pane));
        return !!row && row.stamp === stamp && now - row.stableSince >= ms;
    }
    attempt(pane: Pane, now: number) {
        const row = this.rows.find(r => r.key === limitPaneKey(pane));
        if (!row)
            throw new Error("No provider-limit hold");
        row.attemptedStamp = row.stamp;
        row.attempts++;
        row.next = now + Math.min(30, 2 ** Math.min(row.attempts, 5)) * MINUTE;
        this.save();
    }
    notification(pane: Pane) {
        const row = this.rows.find(r => r.key === limitPaneKey(pane));
        return row && !row.notified ? { episode: row.episode, session_uuid: row.session_uuid, harness: row.harness, since: row.since } : null;
    }
    poolNotification(pane: Pane) {
        const row = this.rows.find(r => r.key === limitPaneKey(pane));
        return row?.pool === "gemini" && !row.poolNotified ? { episode: row.episode, session_uuid: row.session_uuid, harness: row.harness, pool: row.pool } : null;
    }
    fableNotification(pane: Pane) {
        const row = this.rows.find(r => r.key === limitPaneKey(pane));
        return row?.fable && !row.fableNotified ? { episode: row.episode, session_uuid: row.session_uuid, harness: row.harness, family: "fable", model: row.fable.model } : null;
    }
    dialogNotification(pane: Pane, notice: string, model: string) {
        const key = limitPaneKey(pane), hash = createHash("sha256").update(key + "\n" + notice).digest("hex");
        if (this.dialogs.get(key) === hash)
            return null;
        const episode = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
        return { episode, session_uuid: pane.session_uuid, harness: pane.harness, family: "fable", model, dialog: true, hash };
    }
    dialogNotified(pane: Pane, hash: string) {
        if (this.dialogs.size > 500)
            this.dialogs.clear();
        this.dialogs.set(limitPaneKey(pane), hash);
    }
    private dialogs = new Map<string, string>();
    signInNotification(pane: Pane, notice: string) {
        const key = limitPaneKey(pane), hash = createHash("sha256").update(key + "\nsign-in\n" + notice).digest("hex");
        if (this.signIns.get(key) === hash)
            return null;
        const episode = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
        return { episode, session_uuid: pane.session_uuid, harness: pane.harness, launch_id: pane.launch_id ?? null, hash };
    }
    signInNotified(pane: Pane, hash: string) {
        if (this.signIns.size > 500)
            this.signIns.clear();
        this.signIns.set(limitPaneKey(pane), hash);
    }
    private signIns = new Map<string, string>();
    fableNotified(pane: Pane) { const row = this.rows.find(r => r.key === limitPaneKey(pane)); if (row) {
        row.fableNotified = true;
        this.save();
    } }
    poolNotified(pane: Pane) { const row = this.rows.find(r => r.key === limitPaneKey(pane)); if (row) {
        row.poolNotified = true;
        this.save();
    } }
    notified(pane: Pane) { const row = this.rows.find(r => r.key === limitPaneKey(pane)); if (row) {
        row.notified = true;
        this.save();
    } }
    retain(keys: Set<string>) { const rows = this.rows.filter(r => keys.has(r.key)); if (rows.length !== this.rows.length) {
        this.rows = rows;
        this.save();
    } }
}
