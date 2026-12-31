import type { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { cookieUser } from "./auth.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { ignoredSession } from "./ignore.js";
import { encryptPushPayload, validPushKeys, vapidAuthorization, vapidPrivateKey } from "./push-crypto.js";
import type { PushVault } from "./push-vault.js";
export const PUSH_API = "/api/v1/ledger/push";
export const ROUTING = ["telegram", "both", "app_first", "app"] as const;
export type Routing = (typeof ROUTING)[number];
export const CATEGORIES = ["assistant_reply", "assistant_progress", "alert", "for_you", "digest", "agent_message", "agent_files", "test"] as const;
export type Category = (typeof CATEGORIES)[number];
const URGENT: ReadonlySet<Category> = new Set(["assistant_reply", "alert", "for_you", "test"]);
const DEFAULT_CATEGORIES: Record<Category, boolean> = {
    assistant_reply: true, assistant_progress: false, alert: true, for_you: true, digest: false, agent_message: false, agent_files: true, test: true,
};
const MAX_ATTEMPTS = 5;
const MAX_SUBSCRIPTIONS = 12;
const BODY_PREVIEW = 240;
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
export interface PushPrefs {
    routing: Routing;
    categories: Record<Category, boolean>;
    quiet: {
        start: string;
        end: string;
        timeZone: string;
    };
    previews: boolean;
}
export interface PushConfig {
    enabled?: boolean;
    subject?: string;
    timeZone?: string;
}
const SCHEMA = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_success_at TEXT,
  last_failure_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  gone_at TEXT
);
CREATE TABLE IF NOT EXISTS push_deliveries (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  category TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  urgency TEXT NOT NULL DEFAULT 'normal' CHECK (urgency IN ('normal','high')),
  ttl INTEGER NOT NULL DEFAULT 86400,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','accepted','failed','gone')),
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  receipt_hash TEXT UNIQUE,
  http_status INTEGER,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  accepted_at TEXT,
  shown_at TEXT,
  opened_at TEXT,
  UNIQUE(subscription_id, source)
);
CREATE INDEX IF NOT EXISTS idx_push_deliveries_due ON push_deliveries(status, not_before, id);
CREATE INDEX IF NOT EXISTS idx_push_deliveries_created ON push_deliveries(created_at);
`;
const PREFS_META = "push_prefs", CURSOR_META = "push_ledger_cursor";
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export function ensurePushSchema(db: DB): void { db.exec(SCHEMA); }
function meta(db: DB, key: string): string | null {
    return (db.prepare("SELECT v FROM meta WHERE k=?").get(key) as {
        v: string;
    } | undefined)?.v ?? null;
}
function setMeta(db: DB, key: string, value: string): void {
    db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(key, value);
}
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function validTimeZone(value: unknown): value is string {
    if (typeof value !== "string" || !value || value.length > 64)
        return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
    }
    catch {
        return false;
    }
}
export function pushPrefs(db: DB, config: PushConfig = {}): PushPrefs {
    let saved: Partial<PushPrefs> = {};
    try {
        saved = JSON.parse(meta(db, PREFS_META) ?? "{}");
    }
    catch { }
    const timeZone = validTimeZone(saved.quiet?.timeZone) ? saved.quiet!.timeZone : validTimeZone(config.timeZone) ? config.timeZone : "UTC";
    return {
        routing: ROUTING.includes(saved.routing as Routing) ? saved.routing as Routing : "both",
        categories: Object.fromEntries(CATEGORIES.map(c => [c, typeof saved.categories?.[c] === "boolean" ? saved.categories[c] : DEFAULT_CATEGORIES[c]])) as Record<Category, boolean>,
        quiet: {
            start: HHMM.test(saved.quiet?.start ?? "") ? saved.quiet!.start : "23:00",
            end: HHMM.test(saved.quiet?.end ?? "") ? saved.quiet!.end : "08:00",
            timeZone,
        },
        previews: typeof saved.previews === "boolean" ? saved.previews : true,
    };
}
export function inQuietHours(prefs: PushPrefs, now = Date.now()): boolean {
    const { start, end, timeZone } = prefs.quiet;
    if (start === end)
        return false;
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
    const minutes = Number(parts.find(p => p.type === "hour")?.value) * 60 + Number(parts.find(p => p.type === "minute")?.value);
    const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
    const a = toMin(start), b = toMin(end);
    return a < b ? minutes >= a && minutes < b : minutes >= a || minutes < b;
}
export function allowedPushEndpoint(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 1024)
        return false;
    let url: URL;
    try {
        url = new URL(value);
    }
    catch {
        return false;
    }
    return url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443") && PUSH_HOSTS.some(re => re.test(url.hostname));
}
export interface PushMessage {
    source: string;
    category: Category;
    title: string;
    body: string;
    url: string;
    tag?: string;
    urgent?: boolean;
}
function preview(text: string): string {
    const flat = text.replace(/```[\s\S]*?```/g, "[code]").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
    return Array.from(flat).length > BODY_PREVIEW ? Array.from(flat).slice(0, BODY_PREVIEW - 1).join("") + "…" : flat;
}
const safeRoute = (url: string) => /^#[a-z][a-z0-9/_-]*(\?[A-Za-z0-9=&._%:-]*)?$/.test(url) ? url : "#resident";
export function queueOwnerPush(db: DB, message: PushMessage, options: {
    config?: PushConfig;
    now?: number;
} = {}): number {
    ensurePushSchema(db);
    const prefs = pushPrefs(db, options.config);
    if (message.category !== "test") {
        if (prefs.routing === "telegram" || !prefs.categories[message.category])
            return 0;
        if (!(message.urgent ?? URGENT.has(message.category)) && inQuietHours(prefs, options.now))
            return 0;
    }
    const urgent = message.urgent ?? URGENT.has(message.category);
    const payload = JSON.stringify({
        v: 1, cat: message.category, title: preview(message.title).slice(0, 80) || "Earmark",
        body: prefs.previews || message.category === "test" ? preview(message.body) : "New message",
        url: safeRoute(message.url), tag: (message.tag ?? message.source).slice(0, 64), ts: iso(options.now),
    });
    const insert = db.prepare(`INSERT OR IGNORE INTO push_deliveries(subscription_id,source,category,payload_json,urgency,ttl,not_before,created_at,updated_at)
    SELECT id,?,?,?,?,?,?,?,? FROM push_subscriptions WHERE gone_at IS NULL`);
    return insert.run(message.source.slice(0, 120), message.category, payload, urgent ? "high" : "normal", message.category === "digest" ? 3600 : 86400, iso(options.now), iso(options.now), iso(options.now)).changes;
}
interface LedgerRow {
    id: number;
    from_handle: string;
    kind: string;
    body: string;
    priority: string | null;
}
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function classifyOwnerMessage(db: DB, row: LedgerRow, options: {
    residentHandle: string | null;
    digestSenders: string[];
}): {
    category: Category;
    title: string;
    url: string;
    urgent?: boolean;
    body?: string;
} | null {
    if (row.from_handle === "human")
        return null;
    const name = (db.prepare("SELECT COALESCE(NULLIF(display_name,''),handle) n FROM ledger_agents WHERE handle=?").get(row.from_handle) as {
        n: string;
    } | undefined)?.n ?? row.from_handle;
    const chat = `#chats?agent=${encodeURIComponent(row.from_handle)}`;
    if (options.residentHandle && row.from_handle === options.residentHandle) {
        const progress = hasTable(db, "resident_progress") && db.prepare("SELECT 1 FROM resident_progress WHERE ledger_message_id=?").get(row.id);
        return { category: progress ? "assistant_progress" : "assistant_reply", title: name, url: "#resident" };
    }
    if (row.from_handle === "earmark" && hasTable(db, "resident_pickup_alerts") &&
        db.prepare("SELECT 1 FROM resident_pickup_alerts WHERE message_id=? LIMIT 1").get(row.id))
        return { category: "alert", title: "Earmark", url: "#resident" };
    if (row.from_handle === "earmark" && hasTable(db, "resident_recovery_log") &&
        db.prepare("SELECT 1 FROM resident_recovery_log WHERE message_id=? LIMIT 1").get(row.id))
        return { category: "alert", title: "Earmark", url: "#operations?section=doctor" };
    if (row.from_handle === "earmark" || options.digestSenders.includes(row.from_handle))
        return { category: "digest", title: name, url: chat };
    const forYou = hasTable(db, "for_you_questions")
        ? db.prepare("SELECT * FROM for_you_questions WHERE question_message_id=? OR ask_message_id=?").get(row.id, row.id) as {
            id: number;
            urgent: number;
            question: string;
            why_you?: string | null;
            if_unanswered?: string | null;
            ask_message_id?: number | null;
        } | undefined : undefined;
    if (forYou)
        return { category: "for_you", title: `${name} ${forYou.ask_message_id === row.id ? "follows up" : "asks"}`, url: `#for-you?id=${forYou.id}`, urgent: forYou.urgent === 1,
            body: [forYou.question, forYou.if_unanswered && `If you don't answer: ${forYou.if_unanswered}.`, forYou.why_you && `Why you: ${forYou.why_you}`].filter(Boolean).join(" ") };
    const files = hasTable(db, "agent_file_notifications")
        ? db.prepare("SELECT n.body,(SELECT COUNT(*) FROM agent_file_parts p WHERE p.notification_id=n.id) count FROM agent_file_notifications n WHERE n.ledger_message_id=?")
            .get(row.id) as {
            body: string;
            count: number;
        } | undefined : undefined;
    if (files)
        return { category: "agent_files", title: name, url: chat,
            body: files.body.trim() || `Sent ${files.count === 1 ? "a file" : `${files.count} files`}` };
    const notified = (hasTable(db, "resident_notifications") && db.prepare("SELECT 1 FROM resident_notifications WHERE ledger_message_id=?").get(row.id))
        || (hasTable(db, "resident_ledger_notifications") && db.prepare("SELECT 1 FROM resident_ledger_notifications WHERE ledger_message_id=?").get(row.id))
        || (hasTable(db, "resident_owner_notifications") && db.prepare("SELECT 1 FROM resident_owner_notifications WHERE ledger_message_id=?").get(row.id));
    if (notified)
        return { category: "alert", title: name, url: chat };
    return { category: "agent_message", title: name, url: chat };
}
export function runPushFanout(db: DB, options: {
    config?: PushConfig;
    digestSenders?: string[];
    now?: number;
    limit?: number;
} = {}): number {
    ensurePushSchema(db);
    const cursorRaw = meta(db, CURSOR_META);
    if (cursorRaw === null) {
        const max = (db.prepare("SELECT COALESCE(MAX(id),0) m FROM ledger_messages").get() as {
            m: number;
        }).m;
        setMeta(db, CURSOR_META, String(max));
        return 0;
    }
    const rows = db.prepare(`SELECT id,from_handle,kind,body,priority FROM ledger_messages
    WHERE id>? AND to_addr='human' ORDER BY id LIMIT ?`).all(Number(cursorRaw) || 0, options.limit ?? 200) as LedgerRow[];
    if (!rows.length)
        return 0;
    const residentHandle = hasTable(db, "resident_profile")
        ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string;
        } | undefined)?.handle ?? null : null;
    let created = 0;
    db.transaction(() => {
        for (const row of rows) {
            const kind = classifyOwnerMessage(db, row, { residentHandle, digestSenders: options.digestSenders ?? [] });
            if (kind)
                created += queueOwnerPush(db, { source: `ledger:${row.id}`, ...kind, body: kind.body ?? row.body }, options);
        }
        setMeta(db, CURSOR_META, String(rows[rows.length - 1].id));
    })();
    return created;
}
interface DeliveryRow {
    id: number;
    subscription_id: number;
    payload_json: string;
    urgency: string;
    ttl: number;
    attempts: number;
    endpoint: string;
    p256dh: string;
    auth: string;
    created_at: string;
}
export type PushFetch = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: Buffer;
    signal?: AbortSignal;
}) => Promise<{
    status: number;
    text(): Promise<string>;
}>;
let hubVault: PushVault | null = null;
export function useHubPushVault(vault: PushVault | null): void { hubVault = vault; }
export function hubPushVault(): PushVault | null { return hubVault; }
let sending = false;
export async function runPushSendPass(db: DB, options: {
    vault: PushVault;
    subject: string;
    fetch?: PushFetch;
    now?: () => number;
    limit?: number;
}): Promise<{
    sent: number;
    failed: number;
}> {
    if (sending)
        return { sent: 0, failed: 0 };
    sending = true;
    const now = options.now ?? Date.now, doFetch = options.fetch ?? (fetch as unknown as PushFetch);
    let sent = 0, failed = 0;
    try {
        ensurePushSchema(db);
        const due = db.prepare(`SELECT d.id,d.subscription_id,d.payload_json,d.urgency,d.ttl,d.attempts,d.created_at,s.endpoint,s.p256dh,s.auth
      FROM push_deliveries d JOIN push_subscriptions s ON s.id=d.subscription_id
      WHERE d.status='pending' AND d.not_before<=? AND s.gone_at IS NULL ORDER BY d.id LIMIT ?`).all(iso(now()), options.limit ?? 25) as DeliveryRow[];
        if (!due.length)
            return { sent, failed };
        const publicKey = options.vault.publicKey();
        if (!publicKey)
            return { sent, failed };
        const key = vapidPrivateKey(await options.vault.openPrivate());
        for (const d of due) {
            const ageSeconds = Math.floor((now() - Date.parse(d.created_at)) / 1000);
            if (ageSeconds >= d.ttl) {
                db.prepare("UPDATE push_deliveries SET status='failed',error='Expired before it could be sent.',updated_at=? WHERE id=? AND status='pending'").run(iso(now()), d.id);
                failed++;
                continue;
            }
            if (!db.prepare("UPDATE push_deliveries SET status='sending',attempts=attempts+1,updated_at=? WHERE id=? AND status='pending'").run(iso(now()), d.id).changes)
                continue;
            const token = randomBytes(24).toString("base64url");
            db.prepare("UPDATE push_deliveries SET receipt_hash=? WHERE id=?").run(sha256(token), d.id);
            let status = 0, error: string | null = null;
            try {
                const body = encryptPushPayload(JSON.stringify({ ...JSON.parse(d.payload_json), rid: token }), { p256dh: d.p256dh, auth: d.auth });
                const res = await doFetch(d.endpoint, { method: "POST", body, signal: AbortSignal.timeout(15000), headers: {
                        authorization: vapidAuthorization(d.endpoint, options.subject, key, publicKey, now()),
                        "content-encoding": "aes128gcm", "content-type": "application/octet-stream",
                        ttl: String(Math.max(0, d.ttl - ageSeconds)), urgency: d.urgency
                    } });
                status = res.status;
                if (status < 200 || status >= 300)
                    error = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200) || `HTTP ${status}`;
            }
            catch (e) {
                error = e instanceof Error && e.name === "TimeoutError" ? "Push service timed out." : "Push service unreachable.";
            }
            const at = iso(now());
            if (!error) {
                db.transaction(() => {
                    db.prepare("UPDATE push_deliveries SET status='accepted',http_status=?,error=NULL,accepted_at=?,updated_at=? WHERE id=?").run(status, at, at, d.id);
                    db.prepare("UPDATE push_subscriptions SET last_success_at=?,failures=0,last_error=NULL WHERE id=?").run(at, d.subscription_id);
                })();
                sent++;
            }
            else if (status === 404 || status === 410) {
                db.transaction(() => {
                    db.prepare("UPDATE push_subscriptions SET gone_at=?,last_failure_at=?,last_error=? WHERE id=?").run(at, at, `Expired (${status})`, d.subscription_id);
                    db.prepare("UPDATE push_deliveries SET status='gone',http_status=?,error=?,updated_at=? WHERE subscription_id=? AND status IN ('pending','sending')").run(status, `Subscription expired (${status}).`, at, d.subscription_id);
                })();
                failed++;
            }
            else {
                const retry = (status === 0 || status === 429 || status >= 500) && d.attempts + 1 < MAX_ATTEMPTS;
                db.transaction(() => {
                    db.prepare(`UPDATE push_deliveries SET status=?,http_status=?,error=?,not_before=?,updated_at=? WHERE id=?`)
                        .run(retry ? "pending" : "failed", status || null, error, iso(now() + 15000 * 2 ** d.attempts), at, d.id);
                    db.prepare("UPDATE push_subscriptions SET last_failure_at=?,failures=failures+1,last_error=? WHERE id=?").run(at, error, d.subscription_id);
                })();
                if (!retry)
                    failed++;
            }
        }
        return { sent, failed };
    }
    finally {
        sending = false;
    }
}
export function recoverPushDeliveries(db: DB, now = Date.now()): void {
    ensurePushSchema(db);
    db.prepare(`UPDATE push_deliveries SET status=CASE WHEN attempts<? THEN 'pending' ELSE 'failed' END,
    error=CASE WHEN attempts<? THEN error ELSE 'Interrupted while sending.' END,updated_at=? WHERE status='sending'`).run(MAX_ATTEMPTS, MAX_ATTEMPTS, iso(now));
    db.prepare("DELETE FROM push_deliveries WHERE created_at<?").run(iso(now - 30 * 86400000));
}
export function recordPushReceipt(db: DB, token: unknown, event: unknown, now = Date.now()): boolean {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(token) || (event !== "shown" && event !== "opened"))
        return false;
    ensurePushSchema(db);
    const column = event === "shown" ? "shown_at" : "opened_at";
    const extra = event === "opened" ? ",shown_at=COALESCE(shown_at,?)" : "";
    const args: unknown[] = event === "opened" ? [iso(now), iso(now), sha256(token)] : [iso(now), sha256(token)];
    return db.prepare(`UPDATE push_deliveries SET ${column}=COALESCE(${column},?)${extra} WHERE receipt_hash=?`).run(...args).changes === 1;
}
export function pushReadiness(db: DB, now = Date.now(), days = 7) {
    ensurePushSchema(db);
    const since = iso(now - days * 86400000);
    const app = db.prepare(`SELECT COUNT(*) total, SUM(status='accepted') accepted, SUM(shown_at IS NOT NULL) shown, SUM(opened_at IS NOT NULL) opened,
    SUM(status IN ('failed','gone')) failed FROM push_deliveries WHERE created_at>=? AND category<>'test'`).get(since) as Record<string, number | null>;
    const telegram = hasTable(db, "resident_outbox") ? db.prepare(`SELECT COUNT(*) total, SUM(status='sent' AND remote_message_id IS NOT NULL) sent,
    SUM(status IN ('failed','uncertain')) failed FROM resident_outbox WHERE created_at>=?`).get(since) as Record<string, number | null> : { total: 0, sent: 0, failed: 0 };
    const n = (v: number | null | undefined) => Number(v ?? 0);
    const accepted = n(app.accepted), shown = n(app.shown);
    const shownRate = accepted ? shown / accepted : null;
    return {
        window_days: days,
        app: { deliveries: n(app.total), accepted, shown, opened: n(app.opened), failed: n(app.failed), shown_rate: shownRate },
        telegram: { messages: n(telegram.total), accepted: n(telegram.sent), failed: n(telegram.failed) },
        ready_for_app_first: accepted >= 20 && shownRate !== null && shownRate >= 0.99,
    };
}
type MachineAuth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
class PushError extends Error {
    constructor(message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 503) { super(message); }
}
export function mountPush(app: Hono, db: DB, auth: MachineAuth, options: {
    originPolicy: () => BrowserOriginPolicy;
    config: () => PushConfig;
    vault: PushVault | null;
    digestSenders?: () => string[];
    ownDevices: () => string[];
}): void {
    ensurePushSchema(db);
    const noStore = (c: any) => c.header("Cache-Control", "private, no-store");
    const fail = (c: any, e: unknown) => e instanceof PushError ? c.json({ ok: false, error: e.message }, e.status)
        : (console.error(`push: ${e instanceof Error ? e.message : e}`), c.json({ ok: false, error: "Push request failed." }, 503));
    const json = async (c: any) => { const b = await c.req.json().catch(() => null); if (!b || typeof b !== "object" || Array.isArray(b))
        throw new PushError("Send a JSON object.", 400); return b; };
    const owner = (c: any): string => {
        if (c.req.header("authorization"))
            throw new PushError("Use the signed-in dashboard on the device itself.", 403);
        const principal = ownerBrowserSession(c, db);
        if (!principal || !cookieUser(c, db))
            throw new PushError("Sign in to Earmark on this device first.", 401);
        const origin = verifiedBrowserOrigin(c, options.originPolicy());
        if (!origin || !sameBrowserOrigin(c, origin))
            throw new PushError("Notifications need the same-origin dashboard.", 403);
        if (c.req.method !== "GET" && !validBrowserCsrf(c, principal))
            throw new PushError("CSRF verification failed. Reload and try again.", 403);
        return principal;
    };
    const ownerOrAssistant = (c: any): string => {
        const header = c.req.header("authorization") ?? "";
        if (/^Bearer\s/i.test(header)) {
            const who = auth(c), session = c.req.header("x-earmark-resident-session");
            const bound = who.ok && who.machine && session !== undefined
                ? residentSessionBound(db, who.machine, session, (m, s) => ignoredSession(db, m, s)) : { ok: false, reason: "no_resident_session" };
            if (!bound.ok)
                throw new PushError("Notification settings are Owner's: their dashboard, or Resident's resident session for them.", 403);
            if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
                throw new PushError("Send a JSON body.", 400);
            return `resident:${session}`;
        }
        owner(c);
        return "owner";
    };
    const isOwnerBrowser = (c: any) => { try {
        owner(c);
        return true;
    }
    catch {
        return false;
    } };
    const enabled = () => options.config().enabled === true;
    app.get(PUSH_API, c => {
        noStore(c);
        const ownerView = isOwnerBrowser(c), caller = auth(c);
        if (!ownerView && !caller.ok)
            return c.json({ ok: false, error: "Sign in to Earmark or use a machine token." }, 401);
        if (!ownerView && caller.machine && !options.ownDevices().includes(caller.machine))
            return c.json({ ok: false, error: "Only Owner's own devices can read notification settings." }, 403);
        const subs = db.prepare(`SELECT id,endpoint,label,created_at,last_success_at,last_failure_at,failures,last_error,gone_at FROM push_subscriptions ORDER BY id`).all() as any[];
        const prefs = pushPrefs(db, options.config());
        const principal = ownerView ? ownerBrowserSession(c, db) : null;
        return c.json({
            ok: true, enabled: enabled(), routing: prefs.routing, categories: prefs.categories, quiet: prefs.quiet, previews: prefs.previews,
            quiet_now: inQuietHours(prefs),
            vapid_public_key: options.vault?.publicKey() ?? null,
            vault_available: options.vault !== null,
            subscriptions: ownerView
                ? subs.map(s => ({ id: s.id, label: s.label, service: new URL(s.endpoint).hostname, created_at: s.created_at, last_success_at: s.last_success_at,
                    last_failure_at: s.last_failure_at, failures: s.failures, last_error: s.last_error, active: s.gone_at === null }))
                : { active: subs.filter(s => s.gone_at === null).length, expired: subs.filter(s => s.gone_at !== null).length },
            readiness: pushReadiness(db),
            ...(principal ? { csrf_token: browserCsrf(principal) } : {}),
        });
    });
    app.post(`${PUSH_API}/vapid`, async (c) => {
        noStore(c);
        try {
            const principal = owner(c);
            if (!options.vault)
                throw new PushError("This hub has no vault for the push key.", 503);
            const key = await options.vault.ensure(() => ownerBrowserSession(c, db) === principal);
            return c.json({ ok: true, vapid_public_key: key });
        }
        catch (e) {
            if (e instanceof PushError)
                return fail(c, e);
            console.error(`push: VAPID setup failed: ${e instanceof Error ? e.message : e}`);
            return c.json({ ok: false, error: "The push key could not be created; the hub vault is unavailable." }, 503);
        }
    });
    app.post(`${PUSH_API}/subscriptions`, async (c) => {
        noStore(c);
        try {
            owner(c);
            const b = await json(c);
            const sub = b.subscription;
            if (!sub || !allowedPushEndpoint(sub.endpoint) || !validPushKeys(sub.keys))
                throw new PushError("Send the browser's push subscription (endpoint and keys).", 400);
            if (!options.vault?.publicKey())
                throw new PushError("Create the push key first.", 409);
            const label = typeof b.label === "string" ? b.label.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 60) : "";
            const id = db.transaction(() => {
                const live = (db.prepare("SELECT COUNT(*) n FROM push_subscriptions WHERE gone_at IS NULL AND endpoint<>?").get(sub.endpoint) as {
                    n: number;
                }).n;
                if (live >= MAX_SUBSCRIPTIONS)
                    throw new PushError(`At most ${MAX_SUBSCRIPTIONS} devices; remove one first.`, 409);
                db.prepare(`INSERT INTO push_subscriptions(endpoint,p256dh,auth,label) VALUES (?,?,?,?)
          ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,auth=excluded.auth,label=excluded.label,gone_at=NULL,failures=0,last_error=NULL`)
                    .run(sub.endpoint, sub.keys.p256dh, sub.keys.auth, label);
                return (db.prepare("SELECT id FROM push_subscriptions WHERE endpoint=?").get(sub.endpoint) as {
                    id: number;
                }).id;
            })();
            return c.json({ ok: true, id });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.delete(`${PUSH_API}/subscriptions`, async (c) => {
        noStore(c);
        try {
            owner(c);
            const b = await json(c);
            const removed = Number.isSafeInteger(b.id) ? db.prepare("DELETE FROM push_subscriptions WHERE id=?").run(b.id).changes
                : typeof b.endpoint === "string" ? db.prepare("DELETE FROM push_subscriptions WHERE endpoint=?").run(b.endpoint).changes : -1;
            if (removed < 0)
                throw new PushError("Send the subscription id or endpoint.", 400);
            return c.json({ ok: true, removed });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${PUSH_API}/test`, async (c) => {
        noStore(c);
        try {
            const by = ownerOrAssistant(c);
            if (!enabled())
                throw new PushError("Push is not enabled on this hub (push.enabled).", 409);
            await json(c);
            const n = queueOwnerPush(db, { source: `test:${Date.now()}:${randomBytes(4).toString("hex")}`, category: "test",
                title: "Earmark", body: by === "owner" ? "Notifications work on this device." : "Resident sent a test notification.", url: "#resident" }, { config: options.config() });
            return c.json({ ok: true, queued: n });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.put(`${PUSH_API}/settings`, async (c) => {
        noStore(c);
        try {
            ownerOrAssistant(c);
            const b = await json(c);
            if (Object.keys(b).some(k => !["routing", "categories", "quiet", "previews"].includes(k)))
                throw new PushError("Supply only routing, categories, quiet and previews.", 400);
            const current = pushPrefs(db, options.config()), next: PushPrefs = structuredClone(current);
            if (b.routing !== undefined) {
                if (!ROUTING.includes(b.routing))
                    throw new PushError(`routing is one of ${ROUTING.join(", ")}.`, 400);
                if (b.routing === "app_first" || b.routing === "app")
                    throw new PushError("This notification routing mode is not available in this build.", 409);
                next.routing = b.routing;
            }
            if (b.categories !== undefined) {
                if (!b.categories || typeof b.categories !== "object" || Object.entries(b.categories).some(([k, v]) => !CATEGORIES.includes(k as Category) || typeof v !== "boolean"))
                    throw new PushError(`categories maps ${CATEGORIES.join(", ")} to true or false.`, 400);
                Object.assign(next.categories, b.categories);
            }
            if (b.quiet !== undefined) {
                const q = b.quiet;
                if (!q || typeof q !== "object" || (q.start !== undefined && !HHMM.test(q.start)) || (q.end !== undefined && !HHMM.test(q.end)) || (q.timeZone !== undefined && !validTimeZone(q.timeZone)))
                    throw new PushError("quiet is { start: \"HH:MM\", end: \"HH:MM\", timeZone: IANA name }.", 400);
                next.quiet = { ...next.quiet, ...q };
            }
            if (b.previews !== undefined) {
                if (typeof b.previews !== "boolean")
                    throw new PushError("previews is true or false.", 400);
                next.previews = b.previews;
            }
            setMeta(db, PREFS_META, JSON.stringify(next));
            return c.json({ ok: true, routing: next.routing, categories: next.categories, quiet: next.quiet, previews: next.previews });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${PUSH_API}/receipt`, async (c) => {
        noStore(c);
        const b = await c.req.json().catch(() => null);
        const ok = recordPushReceipt(db, b?.rid, b?.event);
        return c.json({ ok }, ok ? 200 : 404);
    });
}
