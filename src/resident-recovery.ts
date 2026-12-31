import { ensureForYouUpdatesSchema, updateFingerprint } from "./for-you-updates.js";
import { holdForTelegram } from "./telegram-escalation.js";
import { admitUrgentTelegram, URGENT_CAP_REASON, URGENT_CAP_SUFFIX } from "./urgent-telegram-budget.js";
import type { Hono } from "hono";
import { readRestartWatch, readUpdateState } from "./resident-update-restart.js";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { DB } from "./db.js";
import { harnessLabel } from "./harness-versions.js";
import { RESIDENT_MOVE_REQUESTER } from "./launch-defaults.js";
import { basicUser, cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { isResidentOwnerRequest, ensureResidentReadState } from "./resident-wake-work.js";
import { recordMessage } from "./team-space.js";
export const RECOVERY_KEY = "resident_recovery:v1";
export const RECOVERY_MANUAL_KEY = "resident_recovery_manual:v1";
export const RECOVERY_KILLER = "resident:recovery";
export const STUCK_MS = 10 * 60000;
export const ACTION_SPACING_MS = 10 * 60000;
const PICKUP_MS = 3 * 60000;
export type RecoveryStep = "interrupt" | "kill" | "resume" | "alert" | "owner_revive";
export interface RecoveryEntry {
    id: number;
    at: number;
    step: RecoveryStep;
    reason: string;
    request_id: number | null;
    session_uuid: string | null;
    launch_id: number | null;
    message_id: number | null;
}
export function ensureRecoverySchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_recovery_log(
    id INTEGER PRIMARY KEY,at INTEGER NOT NULL,
    step TEXT NOT NULL CHECK (step IN ('interrupt','kill','resume','alert','owner_revive')),
    reason TEXT NOT NULL,request_id INTEGER,session_uuid TEXT,launch_id INTEGER,message_id INTEGER)`);
}
export function recordRecovery(db: DB, entry: Omit<RecoveryEntry, "id" | "message_id"> & {
    message_id?: number | null;
}): number {
    ensureRecoverySchema(db);
    return Number(db.prepare("INSERT INTO resident_recovery_log(at,step,reason,request_id,session_uuid,launch_id,message_id) VALUES (?,?,?,?,?,?,?)")
        .run(entry.at, entry.step, entry.reason.slice(0, 300), entry.request_id, entry.session_uuid, entry.launch_id, entry.message_id ?? null).lastInsertRowid);
}
export function recentRecovery(db: DB, limit = 30): RecoveryEntry[] {
    ensureRecoverySchema(db);
    return db.prepare("SELECT * FROM resident_recovery_log ORDER BY id DESC LIMIT ?").all(limit) as RecoveryEntry[];
}
export function readResidentRecovery(db: DB): {
    enabled: boolean;
    updatedAt: number;
} | null {
    const raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(RECOVERY_KEY) as {
        v: string;
    } | undefined)?.v;
    try {
        return raw ? JSON.parse(raw) : null;
    }
    catch {
        return null;
    }
}
export const recoveryEnabled = (db: DB) => readResidentRecovery(db)?.enabled === true;
export function readManualRevive(db: DB): {
    requestedAt: number;
    id: string;
} | null {
    const raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(RECOVERY_MANUAL_KEY) as {
        v: string;
    } | undefined)?.v;
    try {
        const v = raw ? JSON.parse(raw) : null;
        return v && Number.isSafeInteger(v.requestedAt) ? v : null;
    }
    catch {
        return null;
    }
}
export const clearManualRevive = (db: DB) => db.prepare("DELETE FROM meta WHERE k=?").run(RECOVERY_MANUAL_KEY);
export const RECOVERY_IDLE_RESTART_KEY = "resident_recovery_idle_restart:v1";
export function readIdleRestart(db: DB): {
    requestedAt: number;
    id: string;
    reason: string;
} | null {
    const raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(RECOVERY_IDLE_RESTART_KEY) as {
        v: string;
    } | undefined)?.v;
    try {
        const v = raw ? JSON.parse(raw) : null;
        return v && Number.isSafeInteger(v.requestedAt) && typeof v.reason === "string" ? v : null;
    }
    catch {
        return null;
    }
}
export const clearIdleRestart = (db: DB) => db.prepare("DELETE FROM meta WHERE k=?").run(RECOVERY_IDLE_RESTART_KEY);
export const NOT_RECOVERY_KILL = `COALESCE(requested_by,'') NOT IN ('${RECOVERY_KILLER}','${RESIDENT_MOVE_REQUESTER}')`;
export function recoveryKillPending(db: DB, p: ResidentProfile): boolean {
    return Boolean(p.session_uuid && db.prepare(`SELECT 1 FROM kills WHERE machine=? AND session_uuid=? AND requested_by=?
    AND status IN ('pending','claimed') LIMIT 1`).get(p.machine, p.session_uuid, RECOVERY_KILLER));
}
export function oldestUnreadOwnerRequest(db: DB, p: ResidentProfile): {
    id: number;
    createdAt: number;
} | null {
    ensureResidentReadState(db);
    const read = db.prepare("SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?");
    for (const r of new ResidentStore(db).pendingRequests(1000))
        if (isResidentOwnerRequest(r, p) && !read.get(r.id, p.session_uuid, residentRequestRevision(r)))
            return { id: r.id, createdAt: Date.parse(r.created_at) };
    return null;
}
export const LIMIT_ERROR = /usage limit reached|you['’]?ve hit your (?:usage )?limit|limit reached ∙ resets|rate limit reached|please run \/login|invalid api key|oauth token (?:has )?expired|token could not be refreshed|not logged in/i;
export const INTERRUPT_KEY: Record<string, string> = { "claude-code": "Escape", codex: "Escape" };
export function backgroundWorkOnScreen(screen: string): boolean {
    const rows = screen.split("\n").filter(r => r.trim()).slice(-8).join("\n");
    return /\bstill running\b|(?:^|· )\d+ (?:shells?|monitors?)\b|\d+ background terminals? running/m.test(rows);
}
export function limitErrorOnScreen(screen: string): boolean {
    return LIMIT_ERROR.test(screen.split("\n").filter(r => r.trim()).slice(-15).join("\n"));
}
export function accountChangedAfter(db: DB, machine: string, harness: string, startedAt: number): boolean {
    const provider = harness === "claude-code" ? "claude" : harness === "codex" ? "codex" : null;
    if (!provider || !Number.isFinite(startedAt))
        return false;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subscription_usage_devices'").get())
        return false;
    const row = db.prepare("SELECT account_changed_at FROM subscription_usage_devices WHERE machine=? AND provider=?").get(machine, provider) as {
        account_changed_at: string | null;
    } | undefined;
    const at = row?.account_changed_at ? Date.parse(row.account_changed_at) : NaN;
    return Number.isFinite(at) && at > startedAt;
}
export function transcriptAgeMs(file: string, now = Date.now()): number {
    try {
        return Math.max(0, now - fs.statSync(file).mtimeMs);
    }
    catch {
        return 0;
    }
}
export function processStartedAt(pid: number): number {
    try {
        const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 3000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).trim();
        const at = Date.parse(text + " UTC");
        return Number.isFinite(at) && at > 0 ? at : NaN;
    }
    catch {
        return NaN;
    }
}
export interface RecoveryFacts {
    now: number;
    alive: boolean;
    unread: {
        id: number;
        createdAt: number;
    } | null;
    transcriptIdleMs: number;
    working: boolean;
    composerEmpty: boolean;
    composerUnknown?: boolean;
    backgroundWork?: boolean;
    limitError: boolean;
    accountChanged: boolean;
    manual: boolean;
}
export type RecoveryAction = {
    step: "interrupt" | "kill" | "resume" | "alert";
    reason: string;
    requestId: number | null;
    idle?: true;
    accountSwitch?: true;
} | null;
export function recoveryDecision(f: RecoveryFacts, log: RecoveryEntry[]): RecoveryAction {
    const requestId = f.unread?.id ?? null;
    if (f.manual)
        return f.alive ? { step: "kill", reason: "Owner asked to revive Resident", requestId } : { step: "resume", reason: "Owner asked to revive Resident", requestId };
    const last = log[0];
    if (!f.alive) {
        if (last?.step === "kill")
            return { step: "resume", reason: last.reason, requestId };
        const hour = log.filter(e => f.now - e.at < 60 * 60000);
        if (hour.some(e => e.step === "alert"))
            return null;
        if (hour.filter(e => e.step === "resume").length >= 3)
            return { step: "alert", reason: "Resident keeps exiting: three resumes within an hour", requestId };
        if (last && f.now - last.at < ACTION_SPACING_MS)
            return null;
        return { step: "resume", reason: "Resident's session is not running", requestId };
    }
    if (last && f.now - last.at < ACTION_SPACING_MS)
        return null;
    const late = !!f.unread && f.now - f.unread.createdAt >= PICKUP_MS;
    if (!late)
        return null;
    const episode = log.filter(e => e.request_id === requestId);
    if (episode.some(e => e.step === "alert"))
        return null;
    const recoveries = episode.filter(e => e.step === "interrupt" || e.step === "kill" || e.step === "resume");
    if (recoveries.length >= 2)
        return { step: "alert", reason: "two recoveries didn't get Resident to read the request", requestId };
    if (f.limitError && f.accountChanged && f.composerEmpty) {
        return { step: "kill", reason: "a limit or login error after the account changed: restart to load the new login", requestId, accountSwitch: true };
    }
    if (f.transcriptIdleMs < STUCK_MS)
        return null;
    if (!f.composerEmpty) {
        if (f.composerUnknown && !f.working)
            return { step: "alert", reason: "Resident is idle but Earmark can't read its screen, so it can't wake it", requestId };
        return null;
    }
    if (f.working && !episode.some(e => e.step === "interrupt"))
        return { step: "interrupt", reason: "no transcript progress for 10 minutes with Owner's request unread", requestId };
    if (episode.some(e => e.step === "interrupt"))
        return { step: "kill", reason: "still no progress 10 minutes after the interrupt", requestId };
    if (!f.working && f.backgroundWork)
        return { step: "alert", reason: "Resident is idle and hasn't picked up Owner's request, but it has background work running, so Earmark won't restart it", requestId };
    if (!f.working)
        return { step: "kill", reason: "Resident is idle but didn't pick up Owner's request: restarting it on the same conversation", requestId, idle: true };
    return null;
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LAUNCH_LIMIT_ERROR = new RegExp(`^(?:${["claude-code", "codex", "antigravity"].map(h => escapeRe(harnessLabel(h))).join("|")}) on \\S+ is (out of quota|signed out); the pane shows "([^"\\n]{1,200})"\\.`);
export function launchLimitFailure(error: string | null | undefined): {
    kind: "quota" | "signed_out";
    line: string;
} | null {
    const m = LAUNCH_LIMIT_ERROR.exec(error ?? "");
    return m ? { kind: m[1] === "out of quota" ? "quota" : "signed_out", line: m[2] } : null;
}
export function alertAssistantLimitOnce(db: DB, p: ResidentProfile, launch: {
    id: number;
    error?: string | null;
}, now: number): {
    message_id: number | null;
} | null {
    const hit = launchLimitFailure(launch.error);
    if (!hit)
        return null;
    const key = `resident_limit_alert:${launch.id}`;
    const what = hit.kind === "quota" ? "is out of usage" : "is signed out";
    const body = `⚠️ Resident is stopped: its ${p.harness === "claude-code" ? "Claude" : p.harness === "codex" ? "Codex" : "Antigravity"} login on ${p.machine} ${what}. `
        + `The screen says "${hit.line}". ` + (hit.kind === "quota"
        ? "The assistant continues automatically after that reset. To restore service sooner, move the assistant to another login or engine."
        : "The assistant needs a fresh sign-in on that device.");
    const sent = db.transaction(() => {
        if (db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES (?,?)").run(key, new Date(now).toISOString()).changes === 0)
            return null;
        return alertOwner(db, p, body, now, "if_unseen");
    })();
    if (!sent)
        return null;
    console.error(`earmark resident-limit: launch ${launch.id} ${hit.kind}: alerted Owner (message ${sent.message_id ?? "none"})`);
    return { message_id: sent.message_id };
}
export function alertOwner(db: DB, p: ResidentProfile, body: string, now: number, telegram: "now" | "if_unseen" | "never" = "now"): {
    message_id: number | null;
    outbox_id: number | null;
} {
    const at = new Date(now).toISOString();
    const ledger = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_messages'").get();
    const message_id = ledger ? Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority,ts)
    VALUES ('earmark','human','note',?,'message','attention',?)`).run(body, at).lastInsertRowid) : null;
    if (message_id !== null)
        recordMessage(db, message_id, []);
    const configured = Boolean(p.telegram_enabled && p.telegram_chat_id);
    if (telegram === "if_unseen" && configured) {
        ensureForYouUpdatesSchema(db);
        const title = Array.from(body.replace(/^⚠️\s*/, "").split(/(?<=[.!?])\s/)[0]).slice(0, 120).join("");
        db.transaction(() => {
            const admitted = admitUrgentTelegram(db, p.machine, "earmark", now, { systemRecovery: true });
            const update = Number(db.prepare(`INSERT INTO for_you_updates(sender,machine,session_uuid,title,body,category,urgent,fingerprint,created_at,urgent_reason)
        VALUES ('earmark',?,NULL,?,?,'assistant-health',?,?,?,?)`).run(p.machine, title, body + (admitted ? "" : URGENT_CAP_SUFFIX), admitted ? 1 : 0, updateFingerprint(title, `${body}\n${at}`), now, admitted ? null : URGENT_CAP_REASON).lastInsertRowid);
            if (admitted)
                holdForTelegram(db, p, update, body, now);
        }).immediate();
        return { message_id, outbox_id: null };
    }
    const outbox_id = telegram === "now" && configured ? Number(db.prepare(`INSERT INTO resident_outbox
    (request_id,part_index,kind,body,chat_id,reply_to_message_id,not_before,created_at,updated_at)
    VALUES (NULL,0,'text',?,?,NULL,?,?,?)`).run(body, p.telegram_chat_id, at, at, at).lastInsertRowid) : null;
    return { message_id, outbox_id };
}
const bearerPresent = (c: any): boolean => /^Bearer\s+\S/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any): boolean => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
function ownerWrite(c: any, db: DB, policy: () => BrowserOriginPolicy, what = "revive Resident"): Response | null {
    if (bearerPresent(c))
        return c.json({ error: `Only Owner can ${what} from here. Device and guest tokens cannot.` }, 403);
    if (hasSessionCookie(c)) {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Your session ended. Sign in again." }, 401);
        const origin = verifiedBrowserOrigin(c, policy());
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return c.json({ error: "Use the signed-in Earmark page (same origin, JSON and its CSRF token)." }, 403);
        return cookieUser(c, db) ? null : c.json({ error: "Sign in again." }, 401);
    }
    if (!basicUser(c, db))
        return c.json({ error: `Sign in to ${what}.` }, 401);
    if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
        return c.json({ error: "Send a JSON body." }, 400);
    return null;
}
const UPDATE_RESTART_REASON = /^Claude Code .* is installed: restarting/;
export function restartReadBack(db: DB) {
    const w = readRestartWatch(db), idle = readIdleRestart(db), update = readUpdateState(db);
    const short = (i: {
        version: string;
        sha256: string;
    } | null | undefined) => i && typeof i.sha256 === "string" ? { version: String(i.version), sha: i.sha256.slice(0, 12) } : null;
    ensureRecoverySchema(db);
    const last = db.prepare(`SELECT at,reason FROM resident_recovery_log WHERE step='kill' AND (reason LIKE 'Restarting while idle%' OR reason LIKE 'Claude Code %')
    ORDER BY id DESC LIMIT 1`).get() as {
        at: number;
        reason: string;
    } | undefined;
    const lastRestart = last && (last.reason.startsWith("Restarting while idle") || UPDATE_RESTART_REASON.test(last.reason))
        ? { at: last.at, kind: last.reason.startsWith("Restarting while idle") ? "idle" as const : "update" as const, reason: last.reason } : null;
    const hold = (h: any) => h && typeof h.reason === "string" ? { reason: h.reason, since: h.since, count: h.count, oldest_id: h.oldest_id, missing: h.missing } : null;
    return {
        idle_held_by: idle && w.idle?.request_id === idle.id ? hold(w.idle) : null,
        update_held_by: update?.state === "held" && w.update?.installed_sha256 === update.installed_sha256 ? hold(w.update) : null,
        running: short(w.images?.running), installed: short(w.images?.installed), images_at: w.images?.at ?? null,
        update_state: update?.state ?? null, last_restart: lastRestart,
    };
}
export function mountResidentRecovery(app: Hono, db: DB, options: {
    operator: (c: any) => boolean;
    owner: (c: any) => boolean;
    originPolicy?: () => BrowserOriginPolicy;
    profile: () => ResidentProfile;
}): void {
    ensureRecoverySchema(db);
    const base = "/api/v1/ledger/resident/recovery";
    const status = () => ({ enabled: recoveryEnabled(db), manual_pending: readManualRevive(db), idle_restart_pending: readIdleRestart(db), log: recentRecovery(db), update: readUpdateState(db),
        restart: restartReadBack(db),
        semantics: "Off by default. Stuck turn: one interrupt. Dead or still wedged: stop that pane and resume the same conversation. " +
            "Limit error after an account switch: restart. Two failed recoveries: one alert to Owner. Never with progress or a draft; one action per 10 minutes." });
    const policy = options.originPolicy ?? (() => ({ hosts: [] } as unknown as BrowserOriginPolicy));
    app.get(base, c => {
        if (!options.operator(c) && !options.owner(c))
            return c.json({ error: "Hub operator or Owner only." }, 403);
        const principal = !bearerPresent(c) && hasSessionCookie(c) ? ownerBrowserSession(c, db) : null;
        c.header("Cache-Control", "no-store");
        return c.json({ ...status(), csrf_token: principal && verifiedBrowserOrigin(c, policy()) ? browserCsrf(principal) : null });
    });
    app.patch(base, async (c) => {
        if (!options.operator(c) || c.req.header("x-earmark-resident-session"))
            return c.json({ error: "Hub operator access required." }, 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b.enabled !== "boolean" || Object.keys(b).length !== 1)
            return c.json({ error: "Supply {enabled: true|false}." }, 400);
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(RECOVERY_KEY, JSON.stringify({ enabled: b.enabled, updatedAt: Date.now() }));
        return c.json(status());
    });
    const plannedRestartWrite = (c: any) => bearerPresent(c)
        ? (!options.operator(c) || c.req.header("x-earmark-resident-session") ? c.json({ error: "Hub operator access required." }, 403) : null)
        : ownerWrite(c, db, policy, "restart Resident");
    app.post(base + "/restart-when-idle", async (c) => {
        const refused = plannedRestartWrite(c);
        if (refused)
            return refused;
        const b = await c.req.json().catch(() => ({}));
        const reason = typeof b?.reason === "string" && b.reason.trim() && b.reason.length <= 200 ? b.reason.trim() : "a planned restart while Resident is idle";
        const p = options.profile();
        if (!p.session_uuid)
            return c.json({ error: "Resident has no saved conversation to restart." }, 409);
        if (!p.enabled)
            return c.json({ error: "Resident is paused. Resume it first." }, 409);
        if (!recoveryEnabled(db))
            return c.json({ error: "Turn recovery on first: it resumes Resident after the stop." }, 409);
        const existing = readIdleRestart(db);
        if (existing)
            return c.json({ ok: true, already: true, ...existing });
        const v = { requestedAt: Date.now(), id: randomUUID(), reason };
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?)").run(RECOVERY_IDLE_RESTART_KEY, JSON.stringify(v));
        return c.json({ ok: true, ...v });
    });
    app.delete(base + "/restart-when-idle", c => {
        const refused = plannedRestartWrite(c);
        if (refused)
            return refused;
        clearIdleRestart(db);
        c.header("Cache-Control", "no-store");
        return c.json(status());
    });
    app.post(base + "/revive", async (c) => {
        const refused = ownerWrite(c, db, policy);
        if (refused)
            return refused;
        const p = options.profile();
        if (!p.session_uuid)
            return c.json({ error: "Resident has no saved conversation to revive." }, 409);
        if (!p.enabled)
            return c.json({ error: "Resident is paused. Resume it first." }, 409);
        const existing = readManualRevive(db);
        if (existing)
            return c.json({ ok: true, already: true, ...existing });
        const v = { requestedAt: Date.now(), id: randomUUID() };
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?)").run(RECOVERY_MANUAL_KEY, JSON.stringify(v));
        recordRecovery(db, { at: v.requestedAt, step: "owner_revive", reason: "Owner asked to revive Resident", request_id: null, session_uuid: p.session_uuid, launch_id: p.launch_id });
        return c.json({ ok: true, ...v });
    });
}
