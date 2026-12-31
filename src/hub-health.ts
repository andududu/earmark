import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.js";
import { EARMARK_DIR } from "./config.js";
import { newestBackupSet } from "./backup.js";
import { localPcmFormat, localVoiceConfig, localVoiceLastUsed } from "./resident-call-audio-local.js";
import { localSttConfig } from "./call-stt-local.js";
import { deviceHealth } from "./device-tasks.js";
import type { Ancestor } from "./device-drift.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
export const HUB_HEALTH_EVERY_MS = 15 * 60000;
export const HUB_HEALTH_FIRST_MS = 10 * 60000;
export const BACKUP_MAX_AGE_MS = 30 * 3600000;
export const MINI_COPY_MAX_AGE_MS = 3 * 3600000;
export const REALERT_MS = 24 * 3600000;
const PROBE_MS = 5000;
const VOICE_GRACE_MS = 20 * 60000;
const BUILD_GRACE_MS = 6 * 3600000;
export const HEALTH_NOTE_PREFIX = "Hub health";
export interface HealthCheck {
    key: string;
    title: string;
    ok: boolean;
    detail: string;
    graceMs: number;
}
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export interface HubHealthOptions {
    alertTo: string | null;
    backupDirectory?: string;
    replicaStatePath?: string;
    audio?: {
        local?: unknown;
        stt?: {
            local?: unknown;
        };
    } | null;
    devices?: {
        supported: string;
        hubMachine: string | null;
        ancestor: Ancestor;
    } | null;
    fetcher?: Fetcher;
    voiceLastUsed?: number;
    now?: number;
    log?: (line: string) => void;
}
export function ensureHubHealthSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS hub_health_state(
    key TEXT PRIMARY KEY, failing_since INTEGER NOT NULL, last_alert_at INTEGER, last_detail TEXT NOT NULL)`);
}
const hours = (ms: number) => ms >= 48 * 3600000 ? `${Math.round(ms / 86400000)} days` : `${Math.max(1, Math.round(ms / 3600000))} h`;
export function backupCheck(directory: string | undefined, now: number): HealthCheck {
    const newest = newestBackupSet(directory);
    const age = newest ? now - newest.at : Infinity;
    return { key: "backup", title: "daily backup", graceMs: 0, ok: age <= BACKUP_MAX_AGE_MS,
        detail: newest ? `the newest complete set is ${hours(age)} old (${newest.stem}); the hub log says why: grep 'backup failed'`
            : "there is no complete backup set; the hub log says why: grep 'backup failed'" };
}
export function backupCopyCheck(statePath: string, now: number): HealthCheck | null {
    let raw: string;
    try {
        raw = fs.readFileSync(statePath, "utf8");
    }
    catch {
        return null;
    }
    let s: {
        ok?: unknown;
        error?: unknown;
        last_success?: unknown;
        last_attempt?: unknown;
    };
    try {
        s = JSON.parse(raw);
    }
    catch {
        return { key: "replica-copy", title: "hourly backup copy to the backup worker", graceMs: 0, ok: false, detail: `${statePath} is not valid JSON` };
    }
    const stamp = (v: unknown) => typeof v === "string" && /^\d{8}T\d{6}Z$/.test(v)
        ? Date.parse(`${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}T${v.slice(9, 11)}:${v.slice(11, 13)}:${v.slice(13, 15)}Z`) : NaN;
    const last = stamp(s.last_success);
    const ok = Number.isFinite(last) && now - last <= MINI_COPY_MAX_AGE_MS;
    const why = s.ok === false && typeof s.error === "string" ? `; the last try failed at step ${s.error}` : "";
    return { key: "replica-copy", title: "hourly backup copy to the backup worker", graceMs: 0, ok,
        detail: (Number.isFinite(last) ? `last good copy ${hours(now - last)} ago` : "no good copy recorded") + why +
            "; see journalctl --user -u earmark-hub-backup" };
}
export const VOICE_CALL_QUIET_MS = 2 * 60000;
export async function voiceChecks(audio: HubHealthOptions["audio"], fetcher: Fetcher, now = Date.now(), lastUsed: number = localVoiceLastUsed(), log: (line: string) => void = () => { }): Promise<HealthCheck[]> {
    const out: HealthCheck[] = [];
    const tts = localVoiceConfig(audio?.local);
    if (tts && now - lastUsed < VOICE_CALL_QUIET_MS)
        log("earmark hub-health: voice-tts not probed: a call used the local voice in the last 2 min");
    else if (tts) {
        let detail = "", ok = false;
        try {
            const res = await fetcher(tts.url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(PROBE_MS),
                headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Health check.", ...(tts.voice ? { voice: tts.voice } : {}) }) });
            const bytes = res.ok ? (await res.arrayBuffer()).byteLength : 0;
            ok = res.ok && localPcmFormat(res.headers) !== null && bytes > 0;
            detail = ok ? "" : res.ok ? `it answered without audio (${res.headers.get("content-type") ?? "no content type"}, ${bytes} bytes)` : `it answered HTTP ${res.status}`;
        }
        catch (e) {
            detail = `no answer: ${e instanceof Error ? e.message : String(e)}`;
        }
        out.push({ key: "voice-tts", title: "local call voice", graceMs: VOICE_GRACE_MS, ok,
            detail: `${tts.url}: ${detail}; calls speak with ElevenLabs instead while it is down` });
    }
    const stt = localSttConfig(audio?.stt?.local);
    if (stt) {
        let detail = "", ok = false;
        try {
            const res = await fetcher(stt.healthUrl, { redirect: "error", signal: AbortSignal.timeout(PROBE_MS) });
            ok = res.ok;
            detail = ok ? "" : `it answered HTTP ${res.status}`;
        }
        catch (e) {
            detail = `no answer: ${e instanceof Error ? e.message : String(e)}`;
        }
        out.push({ key: "voice-stt", title: "local call transcription", graceMs: VOICE_GRACE_MS, ok,
            detail: `${stt.healthUrl}: ${detail}; calls transcribe with ElevenLabs instead while it is down` });
    }
    return out;
}
export function buildChecks(db: DB, devices: NonNullable<HubHealthOptions["devices"]>, now: number): HealthCheck[] {
    return deviceHealth(db, { ...devices, now }).filter(d => d.online).map(d => {
        const stale = d.drift.state === "behind" || d.drift.state === "restart_required";
        return { key: `build:${d.machine}`, title: `${d.machine} build`, graceMs: BUILD_GRACE_MS, ok: !stale,
            detail: `${d.machine} ${d.drift.state === "behind" ? "runs an older build" : "needs a restart to run its checkout"} (running ${d.drift.running ?? "unknown"}, hub ${d.drift.supported}); ` +
                (d.drift.update_available ? "an update task would fix it" : d.drift.restart_available ? "a restart task would fix it" : "it cannot update itself: look at the device") };
    });
}
export function judgeHealth(db: DB, checks: HealthCheck[], to: string | null, now: number, log: (line: string) => void = () => { }): number[] {
    ensureHubHealthSchema(db);
    const sent: number[] = [];
    const get = db.prepare("SELECT failing_since,last_alert_at FROM hub_health_state WHERE key=?");
    for (const c of checks) {
        if (c.ok) {
            if (db.prepare("DELETE FROM hub_health_state WHERE key=?").run(c.key).changes)
                log(`earmark hub-health: ${c.key} is green again`);
            continue;
        }
        const row = get.get(c.key) as {
            failing_since: number;
            last_alert_at: number | null;
        } | undefined;
        const since = row?.failing_since ?? now;
        if (!row)
            db.prepare("INSERT INTO hub_health_state(key,failing_since,last_detail) VALUES (?,?,?)").run(c.key, now, c.detail);
        else
            db.prepare("UPDATE hub_health_state SET last_detail=? WHERE key=?").run(c.detail, c.key);
        if (now - since < c.graceMs) {
            log(`earmark hub-health: ${c.key} failing for ${Math.round((now - since) / 60000)} min, within its grace: ${c.detail}`);
            continue;
        }
        if (row?.last_alert_at != null && now - row.last_alert_at < REALERT_MS)
            continue;
        if (!to) {
            log(`earmark hub-health: ${c.key} failing, no alert address set: ${c.detail}`);
            continue;
        }
        const body = `${HEALTH_NOTE_PREFIX}: the ${c.title} is failing: ${c.detail}. Failing since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")} UTC. ` +
            "Next reminder in a day if it is still failing; nothing is sent when it recovers.";
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'attention')")
            .run(to, body).lastInsertRowid);
        recordMessage(db, id, []);
        queuePlatformWake(db, id, to);
        db.prepare("UPDATE hub_health_state SET last_alert_at=? WHERE key=?").run(now, c.key);
        log(`earmark hub-health: ${c.key} failing, sent to @${to} as ledger ${id}: ${c.detail}`);
        sent.push(id);
    }
    return sent;
}
export async function runHubHealthPass(db: DB, options: HubHealthOptions): Promise<number[]> {
    const now = options.now ?? Date.now(), log = options.log ?? (line => console.log(line));
    const checks: HealthCheck[] = [backupCheck(options.backupDirectory, now)];
    const replica = backupCopyCheck(options.replicaStatePath ?? path.join(EARMARK_DIR, "hub-backup", "state.json"), now);
    if (replica)
        checks.push(replica);
    checks.push(...await voiceChecks(options.audio, options.fetcher ?? fetch, now, options.voiceLastUsed ?? localVoiceLastUsed(), log));
    if (options.devices) {
        try {
            checks.push(...buildChecks(db, options.devices, now));
        }
        catch (e) {
            log(`earmark hub-health: device builds not checked: ${e instanceof Error ? e.message : e}`);
        }
    }
    return judgeHealth(db, checks, options.alertTo, now, log);
}
export function scheduleHubHealth(db: DB, options: () => HubHealthOptions): () => void {
    const run = () => runHubHealthPass(db, options()).catch(e => console.error("earmark hub-health: pass failed:", e instanceof Error ? e.message : e));
    const first = setTimeout(run, HUB_HEALTH_FIRST_MS);
    const every = setInterval(run, HUB_HEALTH_EVERY_MS);
    return () => { clearTimeout(first); clearInterval(every); };
}
