import fs from "node:fs";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { inspectNativeExecutable, type NativeExecutable } from "./native-runtime-acceptance.js";
import { resolveLoginBin } from "./harness-versions.js";
import { readResidentClaudeWake } from "./resident-claude-wake.js";
import { readResidentClaudeSteer } from "./resident-claude-steer.js";
import { repinSubject } from "./resident-claude-repin.js";
import { ACTION_SPACING_MS, type RecoveryEntry } from "./resident-recovery.js";
export const UPDATE_KEY = "resident_claude_update:v1";
export const QUIET_MS = 2 * 60000;
export interface UpdateState {
    installed: string;
    installed_sha256: string;
    running_sha256: string;
    running?: string;
    state: "held" | "restarting" | "done";
    at: number;
    announced?: boolean;
}
export type RestartHoldReason = "not_idle" | "transcript_quiet" | "unsettled_pending" | "background" | "action_spacing" | "not_qualified" | "update_in_progress";
export interface RestartHold {
    reason: RestartHoldReason;
    count?: number;
    oldest_id?: number | null;
    missing?: ("wake" | "steer")[];
}
export interface HeldRestart extends RestartHold {
    since: number;
    at: number;
}
export interface ClaudeImage {
    version: string;
    sha256: string;
}
export interface RestartWatch {
    idle?: HeldRestart & {
        request_id: string;
    };
    update?: HeldRestart & {
        installed_sha256: string;
    };
    images?: {
        running: ClaudeImage | null;
        installed: ClaudeImage | null;
        at: number;
    };
}
export const RESTART_WATCH_KEY = "resident_restart_watch:v1";
export function readRestartWatch(db: DB): RestartWatch {
    try {
        const v = JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(RESTART_WATCH_KEY) as {
            v: string;
        } | undefined)?.v ?? "{}");
        return v && typeof v === "object" ? v : {};
    }
    catch {
        return {};
    }
}
function writeRestartWatch(db: DB, w: RestartWatch): void {
    db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(RESTART_WATCH_KEY, JSON.stringify(w));
}
export const holdLabel = (h: RestartHold): string => h.reason === "unsettled_pending" ? `unsettled_pending (${h.count ?? 0}, oldest #${h.oldest_id ?? "?"})`
    : h.reason === "not_qualified" ? `not_qualified (${h.missing?.length ? `no PASSED record: ${h.missing.join(", ")}` : "no wake or steer switch on"})` : h.reason;
const sameHold = (a: RestartHold | undefined, b: RestartHold) => !!a && a.reason === b.reason && a.count === b.count && a.oldest_id === b.oldest_id &&
    (a.missing ?? []).join() === (b.missing ?? []).join();
export function noteRestartHold(db: DB, kind: "idle" | "update", hold: (RestartHold & {
    request_id?: string;
    installed_sha256?: string;
}) | null, now: number, log: (line: string) => void = line => console.error(line)): void {
    const w = readRestartWatch(db), prior = w[kind] as (HeldRestart & {
        request_id?: string;
        installed_sha256?: string;
    }) | undefined;
    const subject = (h: {
        request_id?: string;
        installed_sha256?: string;
    } | undefined) => h?.request_id ?? h?.installed_sha256;
    if (!hold) {
        if (!prior)
            return;
        delete w[kind];
        writeRestartWatch(db, w);
        log(`earmark resident-restart: ${kind} restart no longer held (was ${holdLabel(prior)})`);
        return;
    }
    const sameSubject = prior && subject(prior) === subject(hold);
    if (sameSubject && sameHold(prior, hold))
        return;
    const reasonChanged = !sameSubject || prior!.reason !== hold.reason;
    const next = { ...hold, since: reasonChanged ? now : prior!.since, at: now };
    (w as any)[kind] = next;
    writeRestartWatch(db, w);
    if (reasonChanged)
        log(`earmark resident-restart: held: ${kind} restart: ${holdLabel(hold)}`);
}
export function noteClaudeImages(db: DB, running: NativeExecutable | null, installed: NativeExecutable | null, now: number): void {
    const image = (e: NativeExecutable | null): ClaudeImage | null => e ? { version: versionOf(e), sha256: e.sha256 } : null;
    const w = readRestartWatch(db), next = { running: image(running), installed: image(installed) };
    if (w.images && JSON.stringify([w.images.running, w.images.installed]) === JSON.stringify([next.running, next.installed]))
        return;
    w.images = { ...next, at: now };
    writeRestartWatch(db, w);
}
export function restartGuardHold(f: {
    idle: boolean;
    quietMs: number;
    unsettled: () => {
        count: number;
        oldest_id: number | null;
    };
    background: boolean;
    now: number;
    last?: RecoveryEntry;
}): RestartHold | null {
    if (!f.idle)
        return { reason: "not_idle" };
    if (f.quietMs < QUIET_MS)
        return { reason: "transcript_quiet" };
    const unsettled = f.unsettled();
    if (unsettled.count > 0)
        return { reason: "unsettled_pending", count: unsettled.count, oldest_id: unsettled.oldest_id };
    if (f.background)
        return { reason: "background" };
    if (f.last && f.now - f.last.at < ACTION_SPACING_MS)
        return { reason: "action_spacing" };
    return null;
}
export function readUpdateState(db: DB): UpdateState | null {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(UPDATE_KEY) as {
            v: string;
        } | undefined)?.v ?? "null");
    }
    catch {
        return null;
    }
}
export function writeUpdateState(db: DB, state: UpdateState): void {
    db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(UPDATE_KEY, JSON.stringify(state));
}
let installedCache: {
    at: number;
    key: string;
    executable: NativeExecutable | null;
} | null = null;
export function installedClaudeExecutable(now = Date.now(), resolve: (name: string) => string | null = resolveLoginBin): NativeExecutable | null {
    try {
        if (installedCache && now - installedCache.at < 10 * 60000)
            return installedCache.executable;
        const bin = resolve("claude");
        if (!bin) {
            installedCache = { at: now, key: "", executable: null };
            return null;
        }
        const real = fs.realpathSync(bin), stat = fs.statSync(real);
        const key = `${real}:${stat.size}:${stat.mtimeMs}`;
        const executable = installedCache?.key === key ? installedCache.executable : inspectNativeExecutable(real);
        installedCache = { at: now, key, executable };
        return executable;
    }
    catch {
        return null;
    }
}
const same = (a: NativeExecutable, b: NativeExecutable) => a.realpath === b.realpath && a.sha256 === b.sha256 && a.size === b.size;
export const versionOf = (e: NativeExecutable) => e.realpath.split("/").pop() ?? "a new version";
export type UpdateDecision = {
    action: "restart";
} | {
    action: "held";
    hold: RestartHold;
} | null;
export function updateRestartDecision(db: DB, p: ResidentProfile, f: {
    running: NativeExecutable | null;
    installed: NativeExecutable | null;
    idle: boolean;
    quietMs: number;
    unsettled: () => {
        count: number;
        oldest_id: number | null;
    };
    background: boolean;
    now: number;
    log: RecoveryEntry[];
}): UpdateDecision {
    if (p.harness !== "claude-code" || !f.running || !f.installed || same(f.running, f.installed))
        return null;
    const prior = readUpdateState(db);
    const forThis = prior && prior.installed_sha256 === f.installed.sha256 ? prior : null;
    if (forThis && forThis.state !== "held")
        return null;
    const held = (hold: RestartHold): UpdateDecision => {
        if (!forThis)
            writeUpdateState(db, { installed: versionOf(f.installed!), installed_sha256: f.installed!.sha256, running: versionOf(f.running!), running_sha256: f.running!.sha256, state: "held", at: f.now });
        return { action: "held", hold };
    };
    const names = ["wake", "steer"] as const;
    const switches = [readResidentClaudeWake, readResidentClaudeSteer].map((read, i) => { try {
        return { name: names[i], c: read(db) };
    }
    catch {
        return { name: names[i], c: null };
    } })
        .filter(s => s.c?.enabled && s.c.machine === p.machine && s.c.sessionUuid === p.session_uuid);
    const missing = switches.filter(s => repinSubject(db, s.c!.subject, f.installed!) === null).map(s => s.name);
    if (!switches.length || missing.length)
        return held({ reason: "not_qualified", missing });
    const hold = restartGuardHold({ idle: f.idle, quietMs: f.quietMs, unsettled: f.unsettled, background: f.background, now: f.now, last: f.log[0] });
    return hold ? held(hold) : { action: "restart" };
}
export function announceUpdateRestart(db: DB, p: ResidentProfile, running: NativeExecutable | null, now: number, tell: (body: string) => void): boolean {
    const s = readUpdateState(db);
    if (!s || s.state !== "restarting" || s.announced || !running || running.sha256 !== s.installed_sha256)
        return false;
    writeUpdateState(db, { ...s, state: "done", announced: true, at: now });
    try {
        tell(`Resident restarted to load Claude Code ${s.installed} while it was idle. Wakes and follow-ups carried over.`);
    }
    catch { }
    return true;
}
