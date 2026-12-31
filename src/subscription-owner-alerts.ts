import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { initAccountRegistry } from "./account-registry.js";
import type { ResidentNotificationInput } from "./resident-notifications.js";
import { DEFAULT_POLICY, PROVIDERS, deviceStatuses, initSubscriptionUsage, sameWindowInstance, type AccountRegistry, type DeviceStatus, type Provider, type SubscriptionPolicy, } from "./subscription-usage.js";
export const OWNER_ALERT_SENDER = "subscription-watch";
const SENDER_NAME = "Subscription watch";
const SENDER_PURPOSE = "hub sender for subscription alerts to Owner (exhaustion, sign-out, switch, renewal)";
type LoginException = {
    machine: string;
    provider: Provider;
    reason: string;
};
function validLoginException(entry: unknown): entry is LoginException {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
        return false;
    const row = entry as Record<string, unknown>;
    return Object.keys(row).length === 3 && typeof row.machine === "string" &&
        /^[a-z0-9][a-z0-9._-]{0,63}$/.test(row.machine) && PROVIDERS.some(p => p === row.provider) &&
        typeof row.reason === "string" && row.reason.trim().length > 0 && row.reason.length <= 240;
}
export function loginNotExpected(config: Pick<OwnerAlertConfig, "loginNotExpected">, d: Pick<DeviceStatus, "machine" | "provider">): boolean {
    return Array.isArray(config.loginNotExpected) && config.loginNotExpected.some(entry => validLoginException(entry) && entry.machine === d.machine && entry.provider === d.provider);
}
export type OwnerAlertConfig = {
    loginNotExpected?: LoginException[];
    enabled: boolean;
    cooldownMinutes: number;
    confirmMinutes: number;
    expiryWarnDays: number;
    dailyTelegram: number;
    loginWarnDays: number;
};
export const OWNER_ALERT_DEFAULTS: OwnerAlertConfig = {
    enabled: false, cooldownMinutes: 360, confirmMinutes: 15, expiryWarnDays: 3, dailyTelegram: 8, loginWarnDays: 2,
};
export function ownerAlertConfig(raw: unknown): OwnerAlertConfig {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>, D = OWNER_ALERT_DEFAULTS;
    const num = (v: unknown, min: number, max: number, fallback: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : fallback;
    const exceptions = Array.isArray(r.loginNotExpected) ? r.loginNotExpected.filter(validLoginException) : [];
    return { ...(exceptions.length ? { loginNotExpected: exceptions } : {}),
        enabled: r.enabled === true, cooldownMinutes: num(r.cooldownMinutes, 15, 2880, D.cooldownMinutes),
        confirmMinutes: num(r.confirmMinutes, 0, 120, D.confirmMinutes), expiryWarnDays: num(r.expiryWarnDays, 0, 30, D.expiryWarnDays),
        dailyTelegram: num(r.dailyTelegram, 0, 48, D.dailyTelegram), loginWarnDays: num(r.loginWarnDays, 0, 14, D.loginWarnDays) };
}
export type OwnerAlertKind = "exhausted" | "logged_out" | "account_changed" | "login_expiring" | "expiry_soon" | "period_end_passed";
const ORDER: OwnerAlertKind[] = ["exhausted", "logged_out", "account_changed", "login_expiring", "expiry_soon", "period_end_passed"];
export interface OwnerFinding {
    kind: OwnerAlertKind;
    subject: string;
    instance: string;
    confirm: boolean;
    line: string;
}
export interface DeclaredAccount {
    account_ref: string;
    provider: string;
    plan: string | null;
    declared_state: string;
    declared_period_end: string | null;
    machines: string[];
}
const SWITCH_RECENT_MS = 2 * 60 * 60000;
const DAY_MS = 86400000;
const PROVIDER_NAME: Record<Provider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const list = (items: string[]) => items.length <= 1 ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
const utc = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}, ${d.toISOString().slice(11, 16)} UTC`;
};
const day = (date: string) => new Date(date + "T00:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const windowName = (minutes: number | null, bucket: string) => minutes === null ? `${bucket} window` : minutes % 10080 === 0 ? "weekly window" : minutes % 1440 === 0 ? "daily window"
    : `${Math.round(minutes / 60)}-hour window`;
const planOf = (provider: Provider, plan: string | null) => plan ? `${PROVIDER_NAME[provider]} (${plan})` : PROVIDER_NAME[provider];
export function declaredAccounts(db: DB): DeclaredAccount[] {
    initAccountRegistry(db);
    const rows = db.prepare("SELECT account_ref,provider,plan,declared_state,declared_period_end FROM registry_accounts ORDER BY id").all() as Omit<DeclaredAccount, "machines">[];
    const lanes = db.prepare("SELECT account_ref,machine FROM account_associations ORDER BY machine").all() as Array<{
        account_ref: string;
        machine: string;
    }>;
    return rows.map(r => ({ ...r, machines: [...new Set(lanes.filter(l => l.account_ref === r.account_ref).map(l => l.machine))] }));
}
export function ownerFindings(devices: DeviceStatus[], _accounts: DeclaredAccount[], signedInBefore: Map<string, string | null>, now: number, cfg: Pick<OwnerAlertConfig, "expiryWarnDays"> & Partial<Pick<OwnerAlertConfig, "loginWarnDays" | "loginNotExpected">>): OwnerFinding[] {
    const out: OwnerFinding[] = [];
    const reporting = devices.filter(d => d.telemetry === "reporting");
    const spent = new Map<string, DeviceStatus[]>();
    for (const d of reporting) {
        if (!d.identity_attributed || !d.account_fingerprint)
            continue;
        if (d.state !== "exhausted")
            continue;
        const key = `${d.provider}|${d.account_fingerprint}`;
        spent.set(key, [...(spent.get(key) ?? []), d]);
    }
    for (const [key, group] of spent) {
        const d = group[0], machines = group.map(x => x.machine).sort();
        const windows = group.flatMap(x => x.windows).filter(w => w.state === "exhausted");
        const latest = windows.filter(w => w.resets_at).sort((a, b) => Date.parse(b.resets_at!) - Date.parse(a.resets_at!))[0];
        const what = latest ? `its ${windowName(latest.window_minutes, latest.bucket_id)} is used up and resets ${utc(latest.resets_at!)}`
            : windows.length ? "a usage window is used up and no reset time was reported"
                : d.usage_permission === "blocked" ? "the provider says its included usage is spent"
                    : "the provider says it has hit its limit";
        out.push({ kind: "exhausted", subject: `exhausted:${hash(key)}`, instance: latest?.resets_at ?? (windows.length ? "no-reset" : "blocked"),
            confirm: false,
            line: `${planOf(d.provider, d.account.plan)} is spent on ${list(machines)}: ${what}. Agents using it there must wait for the provider’s usage window to reset.` });
    }
    for (const d of reporting) {
        if (!d.machine_online)
            continue;
        const lane = `${d.machine}:${d.provider}`, before = signedInBefore.get(lane) ?? null;
        if (d.account.auth_mode === "logged-out" && before && !loginNotExpected(cfg, d))
            out.push({ kind: "logged_out", subject: `logged_out:${lane}`, instance: hash(before), confirm: true,
                line: `${PROVIDER_NAME[d.provider]} on ${d.machine} is signed out. Agents there can't use it until it is signed in again (${d.provider === "claude" ? "claude auth login" : d.provider === "codex" ? "codex login" : "start agy and sign in"} on ${d.machine}).` });
        const changed = d.account.changed_at ? Date.parse(d.account.changed_at) : NaN;
        if (Number.isFinite(changed) && now - changed >= 0 && now - changed <= SWITCH_RECENT_MS && d.account.auth_mode !== "logged-out")
            out.push({ kind: "account_changed", subject: `account_changed:${lane}`, instance: d.account.changed_at!, confirm: true,
                line: `${PROVIDER_NAME[d.provider]} on ${d.machine} switched to another account at ${utc(d.account.changed_at!)}.` });
        const lapses = d.account.login_expires_at ? Date.parse(d.account.login_expires_at) : NaN;
        const loginWarnMs = (cfg.loginWarnDays ?? OWNER_ALERT_DEFAULTS.loginWarnDays) * DAY_MS;
        if (d.account.auth_mode === "subscription" && Number.isFinite(lapses) && lapses > now && lapses - now <= loginWarnMs)
            out.push({ kind: "login_expiring", subject: `login:${lane}`, instance: d.account.login_expires_at!.slice(0, 10), confirm: false,
                line: `${PROVIDER_NAME[d.provider]}'s stored sign-in on ${d.machine} lapses ${utc(d.account.login_expires_at!)}. It normally renews itself while agents use it; if it doesn't, run ${d.provider === "claude" ? "claude auth login" : "codex login"} on ${d.machine} before then.` });
    }
    const today = Date.parse(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z");
    const dated = (subject: string, name: string, end: string, machines: string[]) => {
        const days = Math.round((Date.parse(end + "T00:00:00Z") - today) / DAY_MS);
        const on = machines.length ? ` It is used on ${list(machines)}.` : "";
        if (days >= 0 && days <= cfg.expiryWarnDays)
            out.push({ kind: "expiry_soon", subject, instance: end, confirm: false,
                line: `${name} renews ${days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`} (${day(end)}, as the provider reports it).${on}` });
    };
    const observed = new Map<string, DeviceStatus[]>();
    for (const d of reporting) {
        if (!d.account.observed_period_end || !d.account_fingerprint)
            continue;
        const key = `${d.provider}|${d.account_fingerprint}|${d.account.observed_period_end}`;
        observed.set(key, [...(observed.get(key) ?? []), d]);
    }
    for (const [key, group] of observed)
        dated(`expiry:observed:${hash(key)}`, planOf(group[0].provider, group[0].account.plan), group[0].account.observed_period_end!, group.map(d => d.machine).sort());
    return out.sort((x, y) => ORDER.indexOf(x.kind) - ORDER.indexOf(y.kind) || x.subject.localeCompare(y.subject));
}
export function ensureOwnerAlertSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS subscription_owner_notices (
    subject TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    instance TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    resolved_at TEXT,
    notified_instance TEXT,
    notified_at TEXT,
    channel TEXT
  )`);
    db.exec(`CREATE TABLE IF NOT EXISTS subscription_owner_sends (
    id INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    channel TEXT,
    status TEXT NOT NULL,
    reason TEXT,
    subjects TEXT NOT NULL,
    notification_id TEXT,
    created_at TEXT NOT NULL
  )`);
}
export function ensureOwnerAlertSender(db: DB, machine: string): boolean {
    const row = db.prepare("SELECT machine,harness,session_uuid,external FROM ledger_agents WHERE handle=?").get(OWNER_ALERT_SENDER) as {
        machine: string | null;
        harness: string | null;
        session_uuid: string | null;
        external: number;
    } | undefined;
    if (row && (row.harness || row.session_uuid || row.external))
        return false;
    if (row && row.machine === machine)
        return true;
    if (db.prepare("SELECT 1 FROM ledger_agents WHERE display_name=? COLLATE NOCASE AND handle<>?").get(SENDER_NAME, OWNER_ALERT_SENDER))
        return false;
    db.prepare(`INSERT INTO ledger_agents(handle,machine,harness,session_uuid,purpose,display_name,external,last_seen)
      VALUES(?,?,NULL,NULL,?,?,0,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(handle) DO UPDATE SET machine=excluded.machine,purpose=excluded.purpose,display_name=excluded.display_name`)
        .run(OWNER_ALERT_SENDER, machine, SENDER_PURPOSE, SENDER_NAME);
    return true;
}
const sameInstance = (kind: string, a: string | null, b: string) => a !== null && (a === b || (kind === "exhausted" && sameWindowInstance(a, b)));
const uuidOf = (seed: string) => {
    const h = createHash("sha256").update(seed).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
export type OwnerNotify = (input: ResidentNotificationInput) => {
    id: number | string;
    status: string;
};
export interface OwnerAlertPassResult {
    findings: OwnerFinding[];
    due: OwnerFinding[];
    sent: {
        channel: "telegram" | "earmark";
        status: string;
        request_id: string;
    } | null;
    reason: string | null;
}
export function runOwnerAlertPass(db: DB, options: {
    machine: string;
    notify: OwnerNotify;
    config: OwnerAlertConfig;
    now?: number;
    policy?: SubscriptionPolicy;
    registry?: AccountRegistry;
}): OwnerAlertPassResult {
    const now = options.now ?? Date.now(), cfg = options.config, at = new Date(now).toISOString();
    initSubscriptionUsage(db);
    ensureOwnerAlertSchema(db);
    const devices = deviceStatuses(db, now, options.policy ?? DEFAULT_POLICY, options.registry);
    const before = new Map((db.prepare("SELECT machine,provider,known_account_fingerprint k FROM subscription_usage_devices").all() as Array<{
        machine: string;
        provider: string;
        k: string | null;
    }>).map(r => [`${r.machine}:${r.provider}`, r.k]));
    const findings = ownerFindings(devices, declaredAccounts(db), before, now, cfg);
    type Row = {
        subject: string;
        kind: string;
        instance: string;
        first_seen_at: string;
        resolved_at: string | null;
        notified_instance: string | null;
        notified_at: string | null;
    };
    const rows = new Map((db.prepare("SELECT * FROM subscription_owner_notices").all() as Row[]).map(r => [r.subject, r]));
    const due: OwnerFinding[] = [], occurrence = new Map<string, string>();
    db.transaction(() => {
        const live = new Set(findings.map(f => f.subject));
        for (const r of rows.values())
            if (!live.has(r.subject) && !r.resolved_at)
                db.prepare("UPDATE subscription_owner_notices SET resolved_at=?,notified_instance=NULL WHERE subject=?").run(at, r.subject);
        for (const f of findings) {
            const r = rows.get(f.subject);
            const fresh = !r || r.resolved_at !== null || r.kind !== f.kind || !sameInstance(f.kind, r.instance, f.instance);
            if (fresh)
                db.prepare(`INSERT INTO subscription_owner_notices(subject,kind,instance,first_seen_at,last_seen_at)
          VALUES(?,?,?,?,?) ON CONFLICT(subject) DO UPDATE SET kind=excluded.kind,instance=excluded.instance,
          first_seen_at=excluded.first_seen_at,last_seen_at=excluded.last_seen_at,resolved_at=NULL`)
                    .run(f.subject, f.kind, f.instance, at, at);
            else
                db.prepare("UPDATE subscription_owner_notices SET last_seen_at=? WHERE subject=?").run(at, f.subject);
            const firstSeen = fresh ? at : r!.first_seen_at;
            const notifiedInstance = r && !r.resolved_at && r.kind === f.kind ? r.notified_instance : null;
            if (sameInstance(f.kind, notifiedInstance, f.instance))
                continue;
            if (f.confirm && now - Date.parse(firstSeen) < cfg.confirmMinutes * 60000)
                continue;
            if (r?.notified_at && now - Date.parse(r.notified_at) < cfg.cooldownMinutes * 60000)
                continue;
            due.push(f);
            occurrence.set(f.subject, firstSeen);
        }
    })();
    if (!due.length)
        return { findings, due, sent: null, reason: null };
    const failed = db.prepare("SELECT created_at FROM subscription_owner_sends WHERE status='not_queued' ORDER BY id DESC LIMIT 1").get() as {
        created_at: string;
    } | undefined;
    const lastOk = db.prepare("SELECT created_at FROM subscription_owner_sends WHERE status<>'not_queued' ORDER BY id DESC LIMIT 1").get() as {
        created_at: string;
    } | undefined;
    if (failed && (!lastOk || lastOk.created_at < failed.created_at) && now - Date.parse(failed.created_at) < 15 * 60000)
        return { findings, due, sent: null, reason: "backoff" };
    const body = ["Subscription check:", ...due.map(f => `• ${f.line}`),
        "Which account is signed in where, and the swap steps: Earmark → Operations → Subscriptions, or ask Resident."].join("\n").slice(0, 3500);
    const requestId = uuidOf(`subscription-owner:${due.map(f => `${f.subject}=${f.instance}@${occurrence.get(f.subject)}`).join("|")}`);
    const phoneToday = (db.prepare("SELECT COUNT(*) n FROM subscription_owner_sends WHERE channel='telegram' AND status<>'not_queued' AND created_at>?")
        .get(new Date(now - DAY_MS).toISOString()) as {
        n: number;
    }).n;
    const first: "telegram" | "earmark" = phoneToday >= cfg.dailyTelegram ? "earmark" : "telegram";
    let sent: OwnerAlertPassResult["sent"] = null, reason: string | null = first === "earmark" ? "daily_phone_budget" : null;
    const attempt = (channel: "telegram" | "earmark") => db.transaction(() => {
        if (!ensureOwnerAlertSender(db, options.machine))
            throw Object.assign(new Error("sender_unavailable"), { status: 403 });
        const notice = options.notify({ from: OWNER_ALERT_SENDER, requestId, body, channel, callerMachine: options.machine, residentSession: null });
        for (const f of due)
            db.prepare("UPDATE subscription_owner_notices SET notified_instance=?,notified_at=?,channel=? WHERE subject=?")
                .run(f.instance, at, channel, f.subject);
        db.prepare(`INSERT INTO subscription_owner_sends(request_id,channel,status,reason,subjects,notification_id,created_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET channel=excluded.channel,status=excluded.status,reason=excluded.reason,
        notification_id=excluded.notification_id,created_at=excluded.created_at`)
            .run(requestId, channel, notice.status, reason, due.map(f => f.subject).join(","), String(notice.id), at);
        return { channel, status: notice.status, request_id: requestId };
    })();
    try {
        sent = attempt(first);
    }
    catch (error) {
        const status = (error as {
            status?: unknown;
        })?.status;
        if (first === "telegram" && status === 503) {
            reason = "telegram_unavailable";
            try {
                sent = attempt("earmark");
            }
            catch {
                sent = null;
                reason = "notification_unavailable";
            }
        }
        else
            reason = status === 403 ? "sender_unavailable" : "notification_unavailable";
    }
    if (!sent)
        db.prepare(`INSERT INTO subscription_owner_sends(request_id,channel,status,reason,subjects,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,created_at=excluded.created_at`)
            .run(requestId, null, "not_queued", reason, due.map(f => f.subject).join(","), at);
    return { findings, due, sent, reason };
}
