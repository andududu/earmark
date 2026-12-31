import type { DB } from "./db.js";
import { anyInstantWithin, anyUnreadableInstant, instantOf } from "./instants.js";
import { fleetMachines } from "./machines.js";
import type { AccountResolution, Agreement, AgreementReason, BindingCheck, BindingVerdict, DeclaredState, DeclaredStatus, WorkGate, } from "./account-registry.js";
export const PROVIDERS = ["claude", "codex", "antigravity"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const AUTH_MODES = ["subscription", "api-key", "third-party", "logged-out", "unknown"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];
export const SOURCES = ["cli-status", "statusline-capture", "session-log"] as const;
export type Source = (typeof SOURCES)[number];
export const NOTE_CODES = [
    "cli_unavailable",
    "cli_rejected",
    "capture_inactive",
    "capture_stale",
    "parse_failed",
    "unsupported",
    "logged_out",
    "identity_changed",
] as const;
export type NoteCode = (typeof NOTE_CODES)[number];
export type WindowReason = "no_reading" | "reset_passed" | "secondary_null" | "unsupported" | "stale" | "account_changed" | "capture_inactive" | "unattributed";
export type WindowState = "ok" | "warning" | "exhausted" | "unknown";
export type UsagePermission = "allowed" | "blocked" | "unavailable";
export type Freshness = "fresh" | "stale" | "unknown";
export interface ReportWindow {
    bucket_id: string;
    label: string | null;
    used_percent: number | null;
    window_minutes: number | null;
    resets_at: string | null;
    declared_epoch?: number | null;
    observed_at: string | null;
    note_code: NoteCode | null;
}
export interface SubscriptionReport {
    provider: Provider;
    observed_at: string;
    source: Source;
    auth_mode: AuthMode;
    account_alias: string | null;
    account_alias_kind: "sign_in_alias" | "account_id" | null;
    account_scope: string | null;
    plan: string | null;
    windows: ReportWindow[];
    credits: {
        has_credits: boolean;
        unlimited: boolean;
        balance: number | null;
    } | null;
    limit_reached: boolean;
    usage_permission: UsagePermission | null;
    declared_epoch: number | null;
    note_code: NoteCode | null;
    period_end?: string | null;
    login_expires_at?: string | null;
    reset_credits?: ResetCreditsReport | null;
    account_label?: string | null;
    agent_account_label?: string | null;
    agent_account_alias?: string | null;
}
export interface ResetCreditsReport {
    available_count: number | null;
    next_expiry_at: string | null;
    observed_at: string;
    declared_epoch: number | null;
}
export interface SubscriptionPolicy {
    freshMs: number;
    staleAlertMs: number;
    warnPercent: number;
    exhaustedPercent: number;
    cooldownMs: number;
    deliveryDeadlineMs: number;
    machineOnlineMs: number;
}
export const DEFAULT_POLICY: SubscriptionPolicy = {
    freshMs: 30 * 60000,
    staleAlertMs: 2 * 60 * 60000,
    warnPercent: 80,
    exhaustedPercent: 100,
    cooldownMs: 15 * 60000,
    deliveryDeadlineMs: 6 * 60 * 60000,
    machineOnlineMs: 10 * 60000,
};
const ALIAS_MAX = 320;
const BUCKET_MAX = 64;
const LABEL_MAX = 80;
const PLAN_MAX = 40;
const BALANCE_LIMIT = 1e12;
const WINDOWS_MAX = 12;
const REPORTS_MAX = 8;
const RESET_COUNT_MAX = 10000;
export const NO_WINDOW = "no-reset";
export const RESET_JITTER_MS = 5 * 60000;
export function sameWindowInstance(a: string | null, b: string | null): boolean {
    const x = a ?? NO_WINDOW, y = b ?? NO_WINDOW;
    if (x === y)
        return true;
    if (x === NO_WINDOW || y === NO_WINDOW)
        return false;
    const dx = Date.parse(x), dy = Date.parse(y);
    return Number.isFinite(dx) && Number.isFinite(dy) && Math.abs(dx - dy) <= RESET_JITTER_MS;
}
export const LIVE_FIGURE_SOURCES: readonly Source[] = ["statusline-capture", "cli-status"];
export const MANUAL_RESET_MIN_DROP = 10;
export function acceptedDrop(input: {
    stored: number;
    next: number;
    source: Source;
    storedCredits: {
        available_count: number;
        next_expiry_at: string | null;
        observed_at: string;
    } | null;
    credits: {
        available_count: number | null;
        observed_at: string;
    } | null | undefined;
}): "credit_spent" | "live_drop" | null {
    const { stored, next, source, storedCredits: was, credits: now } = input;
    if (!(next < stored))
        return null;
    if (was && now && now.available_count !== null && now.observed_at > was.observed_at && now.available_count < was.available_count
        && (was.next_expiry_at === null || was.next_expiry_at > now.observed_at))
        return "credit_spent";
    if (LIVE_FIGURE_SOURCES.includes(source) && stored - next >= MANUAL_RESET_MIN_DROP && next <= stored / 2)
        return "live_drop";
    return null;
}
export const SUBSCRIPTION_USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS subscription_usage_devices (
  machine TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_alias TEXT,
  account_alias_kind TEXT,
  account_scope TEXT,
  account_fingerprint TEXT NOT NULL,
  plan TEXT,
  auth_mode TEXT NOT NULL,
  identity_source TEXT NOT NULL,
  identity_observed_at TEXT NOT NULL,
  account_changed_at TEXT,
  credits_json TEXT,
  limit_reached INTEGER NOT NULL DEFAULT 0,
  usage_permission TEXT,
  declared_epoch INTEGER,
  note_code TEXT,
  reported_at TEXT NOT NULL,
  PRIMARY KEY (machine, provider)
);
CREATE TABLE IF NOT EXISTS subscription_usage_windows (
  machine TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_fingerprint TEXT NOT NULL,
  bucket_id TEXT NOT NULL,
  label TEXT,
  used_percent REAL,
  window_minutes INTEGER,
  resets_at TEXT,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  declared_epoch INTEGER,
  note_code TEXT,
  PRIMARY KEY (machine, provider, account_fingerprint, bucket_id)
);
CREATE TABLE IF NOT EXISTS subscription_usage_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL UNIQUE,
  machine TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_fingerprint TEXT NOT NULL,
  account_alias TEXT,
  bucket_id TEXT,
  window_instance TEXT,
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  used_percent REAL,
  resets_at TEXT,
  raised_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  delivered_at TEXT,
  delivered_message_id INTEGER,
  note_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_subscription_usage_alerts_open
  ON subscription_usage_alerts(state, delivered_at, raised_at);
CREATE TABLE IF NOT EXISTS subscription_usage_sightings (
  provider TEXT NOT NULL,
  account_fingerprint TEXT NOT NULL,
  account_alias TEXT NOT NULL,
  plan TEXT,
  machine TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (provider, account_fingerprint, machine)
);
CREATE TABLE IF NOT EXISTS subscription_usage_reset_credits (
  machine TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_fingerprint TEXT NOT NULL,
  available_count INTEGER NOT NULL,
  next_expiry_at TEXT,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  declared_epoch INTEGER,
  PRIMARY KEY (machine, provider, account_fingerprint)
);
`;
const started = new WeakSet<object>();
export function initSubscriptionUsage(db: DB): void {
    if (started.has(db as unknown as object))
        return;
    db.exec(SUBSCRIPTION_USAGE_SCHEMA);
    for (const [table, column, type] of [
        ["subscription_usage_devices", "declared_epoch", "INTEGER"],
        ["subscription_usage_windows", "declared_epoch", "INTEGER"],
        ["subscription_usage_devices", "account_alias_kind", "TEXT"],
        ["subscription_usage_devices", "known_account_fingerprint", "TEXT"],
        ["subscription_usage_devices", "observed_period_end", "TEXT"],
        ["subscription_usage_devices", "observed_login_expires_at", "TEXT"],
        ["subscription_usage_devices", "account_label", "TEXT"],
        ["subscription_usage_devices", "agent_account_label", "TEXT"],
        ["subscription_usage_devices", "agent_account_alias", "TEXT"],
    ] as const) {
        try {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
        catch {
        }
    }
    db.exec(`INSERT OR IGNORE INTO subscription_usage_sightings
    (provider, account_fingerprint, account_alias, plan, machine, first_seen_at, last_seen_at)
    SELECT provider, account_fingerprint, account_alias, plan, machine,
           COALESCE(account_changed_at, identity_observed_at), reported_at
      FROM subscription_usage_devices WHERE account_alias IS NOT NULL`);
    started.add(db as unknown as object);
}
const ok = (v: unknown, max: number): string | null => typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\r\n\t]/.test(v) ? v.trim() : null;
function iso(v: unknown): string | null {
    if (typeof v !== "string" || v.length > 40)
        return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function percent(v: unknown): number | null {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1000)
        return null;
    return Math.round(v * 100) / 100;
}
function minutes(v: unknown): number | null {
    return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 525600 ? v : null;
}
function balance(v: unknown): number | null {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && v.length <= 32 ? Number(v) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > BALANCE_LIMIT)
        return null;
    return Math.round(n * 100) / 100;
}
const note = (v: unknown): NoteCode | null => typeof v === "string" && (NOTE_CODES as readonly string[]).includes(v) ? (v as NoteCode) : null;
export function normalizeReport(raw: unknown, now: number): SubscriptionReport | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const r = raw as Record<string, unknown>;
    const provider = typeof r.provider === "string" && (PROVIDERS as readonly string[]).includes(r.provider)
        ? (r.provider as Provider) : null;
    const observed_at = iso(r.observed_at);
    const source = typeof r.source === "string" && (SOURCES as readonly string[]).includes(r.source)
        ? (r.source as Source) : null;
    const auth_mode = typeof r.auth_mode === "string" && (AUTH_MODES as readonly string[]).includes(r.auth_mode)
        ? (r.auth_mode as AuthMode) : null;
    if (!provider || !observed_at || !source || !auth_mode)
        return null;
    if (Date.parse(observed_at) > now + 5 * 60000)
        return null;
    const rawWindows = Array.isArray(r.windows) ? r.windows : [];
    if (rawWindows.length > WINDOWS_MAX)
        return null;
    const seen = new Set<string>();
    const windows: ReportWindow[] = [];
    for (const w of rawWindows) {
        if (!w || typeof w !== "object" || Array.isArray(w))
            return null;
        const row = w as Record<string, unknown>;
        const bucket_id = ok(row.bucket_id, BUCKET_MAX);
        if (!bucket_id || !/^[A-Za-z0-9._:-]+$/.test(bucket_id) || seen.has(bucket_id))
            return null;
        seen.add(bucket_id);
        const measured = iso(row.observed_at);
        if (measured && Date.parse(measured) > now + 5 * 60000)
            return null;
        const epoch = !Object.prototype.hasOwnProperty.call(row, "declared_epoch")
            ? undefined
            : Number.isSafeInteger(row.declared_epoch) && (row.declared_epoch as number) >= 1
                ? (row.declared_epoch as number)
                : null;
        windows.push({
            bucket_id,
            label: ok(row.label, LABEL_MAX),
            used_percent: percent(row.used_percent),
            window_minutes: minutes(row.window_minutes),
            resets_at: iso(row.resets_at),
            declared_epoch: epoch,
            observed_at: measured,
            note_code: note(row.note_code),
        });
    }
    let credits: SubscriptionReport["credits"] = null;
    if (r.credits && typeof r.credits === "object" && !Array.isArray(r.credits)) {
        const c = r.credits as Record<string, unknown>;
        credits = { has_credits: c.has_credits === true, unlimited: c.unlimited === true, balance: balance(c.balance) };
    }
    return {
        provider,
        observed_at,
        source,
        auth_mode,
        account_alias: ok(r.account_alias, ALIAS_MAX),
        account_alias_kind: r.account_alias_kind === "sign_in_alias" || r.account_alias_kind === "account_id"
            ? r.account_alias_kind
            : ok(r.account_alias, ALIAS_MAX) ? "sign_in_alias" : null,
        account_scope: ok(r.account_scope, ALIAS_MAX),
        plan: ok(r.plan, PLAN_MAX),
        windows,
        credits,
        limit_reached: r.limit_reached === true,
        usage_permission: r.usage_permission === "allowed" || r.usage_permission === "blocked" || r.usage_permission === "unavailable"
            ? r.usage_permission
            : null,
        declared_epoch: Number.isSafeInteger(r.declared_epoch) && (r.declared_epoch as number) >= 0 ? (r.declared_epoch as number) : null,
        note_code: note(r.note_code),
        period_end: calendarDay(r.period_end),
        login_expires_at: iso(r.login_expires_at),
        reset_credits: resetCredits(r.reset_credits, now),
        account_label: accountName(r.account_label),
        agent_account_label: accountName(r.agent_account_label),
        agent_account_alias: accountName(r.agent_account_label) ? ok(r.agent_account_alias, ALIAS_MAX) : null,
    };
}
export function agentAccountAliases(db: DB): Map<string, string> {
    initSubscriptionUsage(db);
    const rows = db.prepare(`SELECT machine, provider, agent_account_alias FROM subscription_usage_devices
    WHERE agent_account_alias IS NOT NULL AND agent_account_label IS NOT NULL`).all() as Array<{
        machine: string;
        provider: string;
        agent_account_alias: string;
    }>;
    return new Map(rows.map((r) => [`${r.machine}:${r.provider}`, r.agent_account_alias]));
}
export function accountName(v: unknown): string | null {
    if (typeof v !== "string")
        return null;
    const name = v.trim();
    return name && name.length <= 60 && !/[@\x00-\x1f\x7f]/.test(name) ? name : null;
}
function resetCredits(v: unknown, now: number): ResetCreditsReport | null {
    if (!v || typeof v !== "object" || Array.isArray(v))
        return null;
    const r = v as Record<string, unknown>;
    const observed_at = iso(r.observed_at);
    if (!observed_at || Date.parse(observed_at) > now + 5 * 60000)
        return null;
    const n = r.available_count;
    const available_count = typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= RESET_COUNT_MAX ? n : null;
    return {
        available_count,
        next_expiry_at: available_count ? iso(r.next_expiry_at) : null,
        observed_at,
        declared_epoch: Number.isSafeInteger(r.declared_epoch) && (r.declared_epoch as number) >= 1 ? (r.declared_epoch as number) : null,
    };
}
function calendarDay(v: unknown): string | null {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v))
        return null;
    const d = new Date(v + "T00:00:00Z");
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}
export function accountFingerprint(r: Pick<SubscriptionReport, "provider" | "account_alias" | "account_scope" | "auth_mode">): string {
    const alias = r.account_alias?.toLowerCase();
    if (!alias)
        return `${r.provider}:unnamed:${r.auth_mode}`;
    return `${r.provider}:${alias}${r.account_scope ? `/${r.account_scope.toLowerCase()}` : ""}`;
}
interface DeviceRow {
    machine: string;
    provider: Provider;
    account_alias: string | null;
    account_alias_kind: "sign_in_alias" | "account_id" | null;
    account_scope: string | null;
    account_fingerprint: string;
    known_account_fingerprint: string | null;
    plan: string | null;
    auth_mode: AuthMode;
    identity_source: Source;
    identity_observed_at: string;
    account_changed_at: string | null;
    credits_json: string | null;
    limit_reached: number;
    usage_permission: UsagePermission | null;
    declared_epoch: number | null;
    note_code: NoteCode | null;
    reported_at: string;
    observed_period_end: string | null;
    observed_login_expires_at: string | null;
    account_label: string | null;
    agent_account_label: string | null;
    agent_account_alias: string | null;
}
interface WindowRow {
    bucket_id: string;
    label: string | null;
    used_percent: number | null;
    window_minutes: number | null;
    resets_at: string | null;
    observed_at: string;
    source: Source;
    declared_epoch: number | null;
    note_code: NoteCode | null;
}
export interface AcceptResult {
    accepted: number;
    superseded: number;
    rejected: number;
}
export function acceptReports(db: DB, machine: string, raw: unknown[], now = Date.now()): AcceptResult {
    initSubscriptionUsage(db);
    const out: AcceptResult = { accepted: 0, superseded: 0, rejected: 0 };
    if (!Array.isArray(raw) || raw.length > REPORTS_MAX)
        return { accepted: 0, superseded: 0, rejected: Array.isArray(raw) ? raw.length : 1 };
    const reports: SubscriptionReport[] = [];
    for (const item of raw) {
        const r = normalizeReport(item, now);
        if (r)
            reports.push(r);
        else
            out.rejected += 1;
    }
    reports.sort((a, b) => (a.observed_at < b.observed_at ? 1 : a.observed_at > b.observed_at ? -1 : 0));
    const drops: string[] = [];
    db.transaction(() => {
        const settled = new Set<string>();
        for (const r of reports) {
            if (settled.has(r.provider)) {
                out.superseded += 1;
                continue;
            }
            const prev = db
                .prepare("SELECT * FROM subscription_usage_devices WHERE machine=? AND provider=?")
                .get(machine, r.provider) as DeviceRow | undefined;
            if (prev && r.observed_at <= prev.reported_at) {
                out.superseded += 1;
                continue;
            }
            settled.add(r.provider);
            const fingerprint = accountFingerprint(r);
            const known = r.account_alias ? fingerprint : null;
            const lastKnown = !prev ? null : prev.known_account_fingerprint ?? (prev.account_alias ? prev.account_fingerprint : null);
            const changed_at = !prev ? null
                : known === null ? prev.account_changed_at
                    : lastKnown === null ? null
                        : known !== lastKnown ? r.observed_at : prev.account_changed_at;
            db.prepare(`INSERT INTO subscription_usage_devices (machine, provider, account_alias, account_alias_kind, account_scope, account_fingerprint, plan,
           auth_mode, identity_source, identity_observed_at, account_changed_at, credits_json, limit_reached, usage_permission,
           declared_epoch, note_code, reported_at, known_account_fingerprint, observed_period_end, observed_login_expires_at,
           account_label, agent_account_label, agent_account_alias)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(machine, provider) DO UPDATE SET
           account_alias=excluded.account_alias, account_alias_kind=excluded.account_alias_kind,
           account_scope=excluded.account_scope,
           account_fingerprint=excluded.account_fingerprint, plan=excluded.plan, auth_mode=excluded.auth_mode,
           identity_source=excluded.identity_source, identity_observed_at=excluded.identity_observed_at,
           account_changed_at=excluded.account_changed_at, credits_json=excluded.credits_json,
           limit_reached=excluded.limit_reached, usage_permission=excluded.usage_permission,
           declared_epoch=excluded.declared_epoch, note_code=excluded.note_code, reported_at=excluded.reported_at,
           known_account_fingerprint=excluded.known_account_fingerprint, observed_period_end=excluded.observed_period_end,
           observed_login_expires_at=excluded.observed_login_expires_at,
           account_label=excluded.account_label, agent_account_label=excluded.agent_account_label,
           agent_account_alias=excluded.agent_account_alias`).run(machine, r.provider, r.account_alias, r.account_alias_kind, r.account_scope, fingerprint, r.plan, r.auth_mode, r.source, r.observed_at, changed_at, r.credits ? JSON.stringify(r.credits) : null, r.limit_reached ? 1 : 0, r.usage_permission, r.declared_epoch, r.note_code, r.observed_at, known ?? lastKnown, r.period_end ?? null, r.login_expires_at ?? null, r.account_label ?? null, r.agent_account_label ?? null, r.agent_account_alias ?? null);
            if (known)
                db.prepare(`INSERT INTO subscription_usage_sightings (provider, account_fingerprint, account_alias, plan, machine, first_seen_at, last_seen_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(provider, account_fingerprint, machine) DO UPDATE SET
           account_alias=excluded.account_alias, plan=COALESCE(excluded.plan, plan),
           last_seen_at=MAX(last_seen_at, excluded.last_seen_at)`).run(r.provider, fingerprint, r.account_alias, r.plan, machine, r.observed_at, r.observed_at);
            const rc = r.reset_credits;
            const storedCredits = known ? db.prepare("SELECT available_count, next_expiry_at, observed_at FROM subscription_usage_reset_credits WHERE machine=? AND provider=? AND account_fingerprint=?").get(machine, r.provider, fingerprint) as {
                available_count: number;
                next_expiry_at: string | null;
                observed_at: string;
            } | undefined : undefined;
            if (known && rc && rc.available_count !== null)
                db.prepare(`INSERT INTO subscription_usage_reset_credits (machine, provider, account_fingerprint, available_count, next_expiry_at,
           observed_at, source, declared_epoch) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(machine, provider, account_fingerprint) DO UPDATE SET
           available_count=excluded.available_count, next_expiry_at=excluded.next_expiry_at, observed_at=excluded.observed_at,
           source=excluded.source, declared_epoch=excluded.declared_epoch
         WHERE excluded.observed_at > subscription_usage_reset_credits.observed_at`).run(machine, r.provider, fingerprint, rc.available_count, rc.next_expiry_at, rc.observed_at, r.source, rc.declared_epoch);
            for (const w of r.windows) {
                const measuredAt = w.observed_at ?? r.observed_at;
                const stored = db
                    .prepare("SELECT * FROM subscription_usage_windows WHERE machine=? AND provider=? AND account_fingerprint=? AND bucket_id=?")
                    .get(machine, r.provider, fingerprint, w.bucket_id) as WindowRow | undefined;
                if (stored && measuredAt <= stored.observed_at)
                    continue;
                const sameInstance = stored && sameWindowInstance(stored.resets_at, w.resets_at);
                let used_percent = w.used_percent;
                if (sameInstance && stored.used_percent !== null && w.used_percent !== null && w.used_percent < stored.used_percent) {
                    const why = acceptedDrop({ stored: stored.used_percent, next: w.used_percent, source: r.source, storedCredits: storedCredits ?? null, credits: rc });
                    if (why)
                        drops.push(`${machine} ${r.provider} ${w.bucket_id}: ${stored.used_percent}% -> ${w.used_percent}% accepted (${why === "credit_spent"
                            ? `reset credits ${storedCredits!.available_count} -> ${rc!.available_count}`
                            : `${r.source} fell to at most half by ${MANUAL_RESET_MIN_DROP}+ points`}), same reset ${w.resets_at ?? "none"}`);
                    else
                        used_percent = stored.used_percent;
                }
                db.prepare(`INSERT INTO subscription_usage_windows (machine, provider, account_fingerprint, bucket_id, label, used_percent,
             window_minutes, resets_at, observed_at, source, declared_epoch, note_code)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(machine, provider, account_fingerprint, bucket_id) DO UPDATE SET
             label=excluded.label, used_percent=excluded.used_percent, window_minutes=excluded.window_minutes,
             resets_at=excluded.resets_at, observed_at=excluded.observed_at, source=excluded.source,
             declared_epoch=excluded.declared_epoch, note_code=excluded.note_code`).run(machine, r.provider, fingerprint, w.bucket_id, w.label, used_percent, w.window_minutes, w.resets_at, measuredAt, r.source, w.declared_epoch === undefined ? r.declared_epoch : w.declared_epoch, w.note_code);
            }
            out.accepted += 1;
        }
    })();
    for (const line of drops)
        console.log(`earmark: subscription usage: ${line}`);
    return out;
}
export interface AccountSighting {
    provider: Provider;
    account_fingerprint: string;
    alias: string;
    plan: string | null;
    machine: string;
    first_seen_at: string;
    last_seen_at: string;
    current: boolean;
}
export function accountSightings(db: DB, opts: {
    machine?: string;
} = {}): AccountSighting[] {
    initSubscriptionUsage(db);
    const rows = db.prepare(`SELECT s.provider, s.account_fingerprint, s.account_alias AS alias, s.plan, s.machine, s.first_seen_at, s.last_seen_at,
            CASE WHEN d.account_fingerprint = s.account_fingerprint THEN 1 ELSE 0 END AS current
       FROM subscription_usage_sightings s
       LEFT JOIN subscription_usage_devices d ON d.machine = s.machine AND d.provider = s.provider
      WHERE (? IS NULL OR s.machine = ?)
      ORDER BY s.last_seen_at DESC`).all(opts.machine ?? null, opts.machine ?? null) as Array<Omit<AccountSighting, "current"> & {
        current: number;
    }>;
    return rows.map((r) => ({ ...r, current: r.current === 1 }));
}
export interface WindowStatus {
    bucket_id: string;
    label: string | null;
    used_percent: number | null;
    window_minutes: number | null;
    resets_at: string | null;
    state: WindowState;
    reason: WindowReason | null;
    observed_at: string;
    age_seconds: number;
    stale: boolean;
    source: Source;
    declared_epoch: number | null;
}
export interface AccountRegistry {
    resolveAccountRef(query: {
        machine: string;
        harness: string;
        provider: string;
        observedAlias: string | null;
    }): AccountResolution;
    declaredWorkGate(lane: {
        machine: string;
        harness: string;
    }): WorkGate;
    bindingStillCurrent?(lane: {
        machine: string;
        harness: string;
    }, measured: {
        accountRef: string | null;
        epoch: number;
    }): BindingCheck;
}
export const HARNESS: Record<Provider, string> = { claude: "claude-code", codex: "codex", antigravity: "antigravity" };
export const REGISTRY_VENDOR: Record<Provider, string> = { claude: "anthropic", codex: "openai", antigravity: "google" };
export interface DeviceStatus {
    machine: string;
    provider: Provider;
    account_fingerprint: string | null;
    account: {
        alias: string | null;
        scope: string | null;
        plan: string | null;
        auth_mode: AuthMode;
        identity_source: Source | null;
        identity_observed_at: string | null;
        changed_at: string | null;
        previous_alias?: string | null;
        observed_period_end: string | null;
        login_expires_at: string | null;
        label: string | null;
        agent_label: string | null;
        ref: string | null;
        association_id: number | null;
        declared_epoch: number | null;
        declared_state: DeclaredState | null;
        declared_status: DeclaredStatus | null;
        observed_account_ref: string | null;
        agreement: Agreement | null;
        agreement_reason: AgreementReason | null;
        mismatch: boolean;
        declared_alias_available: false;
    };
    state: WindowState;
    freshness: Freshness;
    observed_at: string | null;
    age_seconds: number | null;
    quota_observed_at: string | null;
    quota_age_seconds: number | null;
    identity_attributed: boolean;
    declared_work_gate: WorkGate["verdict"] | null;
    reported_epoch: number | null;
    epoch_state: BindingVerdict | "unstamped" | "undeclared" | "unknown";
    usage_permission: UsagePermission | null;
    telemetry: "reporting" | "none";
    machine_online: boolean;
    note_code: NoteCode | null;
    limit_reached: boolean;
    credits: {
        has_credits: boolean;
        unlimited: boolean;
        balance: number | null;
    } | null;
    reset_credits: ResetCreditsStatus | null;
    windows: WindowStatus[];
    model_windows: WindowStatus[];
    state_basis: "complete" | "partial";
    unknown_buckets: Array<{
        bucket_id: string;
        reason: WindowReason | null;
    }>;
}
export interface ResetCreditsStatus {
    available_count: number;
    next_expiry_at: string | null;
    observed_at: string;
    age_seconds: number;
    stale: boolean;
    source: Source;
    declared_epoch: number | null;
    machine: string;
}
export function resetCreditsFor(db: DB, provider: Provider, fingerprint: string, now: number, policy = DEFAULT_POLICY): ResetCreditsStatus | null {
    initSubscriptionUsage(db);
    const row = db.prepare(`SELECT machine, available_count, next_expiry_at, observed_at, source, declared_epoch FROM subscription_usage_reset_credits
      WHERE provider=? AND account_fingerprint=? ORDER BY observed_at DESC, available_count ASC, machine ASC LIMIT 1`).get(provider, fingerprint) as {
        machine: string;
        available_count: number;
        next_expiry_at: string | null;
        observed_at: string;
        source: Source;
        declared_epoch: number | null;
    } | undefined;
    if (!row)
        return null;
    const t = Date.parse(row.observed_at);
    return {
        available_count: row.available_count,
        next_expiry_at: row.next_expiry_at && Date.parse(row.next_expiry_at) > now ? row.next_expiry_at : null,
        observed_at: row.observed_at,
        age_seconds: Math.max(0, Math.round((now - t) / 1000)),
        stale: now - t > policy.freshMs,
        source: row.source,
        declared_epoch: row.declared_epoch,
        machine: row.machine,
    };
}
export const isModelBucket = (bucketId: string) => bucketId.startsWith("model:");
const SEVERITY: Record<WindowState, number> = { exhausted: 3, warning: 2, unknown: 1, ok: 0 };
const IGNORED_FOR_SUMMARY: WindowReason[] = ["secondary_null"];
export function windowStatus(w: WindowRow, now: number, policy: SubscriptionPolicy): WindowStatus {
    const age = Math.max(0, Math.round((now - Date.parse(w.observed_at)) / 1000));
    const stale = now - Date.parse(w.observed_at) > policy.freshMs;
    const base = {
        bucket_id: w.bucket_id,
        label: w.label,
        used_percent: w.used_percent,
        window_minutes: w.window_minutes,
        resets_at: w.resets_at,
        observed_at: w.observed_at,
        age_seconds: age,
        stale,
        source: w.source,
        declared_epoch: w.declared_epoch ?? null,
    };
    if (w.resets_at && Date.parse(w.resets_at) <= now)
        return { ...base, state: "unknown", reason: "reset_passed" };
    if (w.used_percent === null) {
        const reason: WindowReason = w.note_code === "capture_inactive" ? "capture_inactive"
            : w.note_code === "unsupported" ? "unsupported"
                : w.note_code !== null ? "no_reading"
                    : w.bucket_id === "secondary" ? "secondary_null"
                        : "no_reading";
        return { ...base, state: "unknown", reason };
    }
    if (w.used_percent >= policy.exhaustedPercent)
        return { ...base, state: "exhausted", reason: stale ? "stale" : null };
    if (w.used_percent >= policy.warnPercent)
        return { ...base, state: "warning", reason: stale ? "stale" : null };
    if (stale)
        return { ...base, state: "unknown", reason: "stale" };
    return { ...base, state: "ok", reason: null };
}
export interface DeclaredBlock {
    ref: string | null;
    association_id: number | null;
    declared_epoch: number | null;
    declared_state: DeclaredState | null;
    declared_status: DeclaredStatus | null;
    observed_account_ref: string | null;
    agreement: Agreement | null;
    agreement_reason: AgreementReason | null;
    mismatch: boolean;
    declared_alias_available: false;
}
const NO_DECLARATION: DeclaredBlock = {
    ref: null, association_id: null, declared_epoch: null, declared_state: null, declared_status: null,
    observed_account_ref: null, agreement: null, agreement_reason: null, mismatch: false,
    declared_alias_available: false,
};
function declared(registry: AccountRegistry | undefined, query: Parameters<AccountRegistry["resolveAccountRef"]>[0]): DeclaredBlock {
    if (!registry)
        return NO_DECLARATION;
    let answer: AccountResolution;
    try {
        answer = registry.resolveAccountRef(query);
    }
    catch {
        return NO_DECLARATION;
    }
    if (!answer || typeof answer !== "object")
        return NO_DECLARATION;
    const agreement = answer.agreement === "agreed" || answer.agreement === "mismatch" || answer.agreement === "unknown"
        ? answer.agreement : null;
    const d = answer.declared && typeof answer.declared === "object" ? answer.declared : null;
    const epoch = d && Number.isSafeInteger(d.epoch) ? d.epoch : null;
    return {
        ref: d ? ok(d.accountRef, 200) : null,
        association_id: d && Number.isSafeInteger(d.associationId) ? d.associationId : null,
        declared_epoch: epoch,
        declared_state: d?.declaredState ?? null,
        declared_status: d?.status ?? null,
        observed_account_ref: ok(answer.observedAccountRef, 200),
        agreement,
        agreement_reason: typeof answer.reason === "string" ? answer.reason as AgreementReason : null,
        mismatch: agreement === "mismatch",
        declared_alias_available: false,
    };
}
function declaredGate(registry: AccountRegistry, lane: {
    machine: string;
    harness: string;
}): WorkGate["verdict"] {
    try {
        const gate = registry.declaredWorkGate(lane);
        return gate?.verdict === "blocked" || gate?.verdict === "no_declared_obstacle" ? gate.verdict : "unknown";
    }
    catch {
        return "unknown";
    }
}
function epochState(stamps: Array<{
    declared_epoch: number | null;
}>, lane: {
    machine: string;
    harness: string;
}, registry: AccountRegistry | undefined, declared: {
    declared_epoch: number | null;
    ref: string | null;
}): DeviceStatus["epoch_state"] {
    if (!registry)
        return "unknown";
    if (declared.declared_epoch === null || declared.ref === null)
        return "undeclared";
    if (!stamps.length || stamps.some((w) => w.declared_epoch === null))
        return "unstamped";
    if (typeof registry.bindingStillCurrent !== "function")
        return stamps.every((w) => w.declared_epoch === declared.declared_epoch) ? "current" : "superseded";
    const order: BindingVerdict[] = ["unissued", "mixed", "withdrawn", "superseded", "current"];
    let worst: BindingVerdict = "current";
    for (const w of stamps) {
        let check: BindingCheck;
        try {
            check = registry.bindingStillCurrent(lane, { accountRef: null, epoch: w.declared_epoch! });
        }
        catch {
            return "unissued";
        }
        const verdict = (order as string[]).includes(check?.verdict) ? check.verdict : "unissued";
        if (order.indexOf(verdict) < order.indexOf(worst))
            worst = verdict;
    }
    return worst;
}
export function deviceStatuses(db: DB, now = Date.now(), policy = DEFAULT_POLICY, registry?: AccountRegistry): DeviceStatus[] {
    initSubscriptionUsage(db);
    const machines = fleetMachines(db, now);
    const devices = db.prepare("SELECT * FROM subscription_usage_devices").all() as DeviceRow[];
    const byKey = new Map(devices.map((d) => [`${d.machine}:${d.provider}`, d]));
    const names = [...new Set([...machines.map((m) => m.name), ...devices.map((d) => d.machine)])];
    const online = new Map(machines.map((m) => [m.name, m.online]));
    const out: DeviceStatus[] = [];
    for (const machine of names)
        for (const provider of PROVIDERS) {
            const d = byKey.get(`${machine}:${provider}`);
            const machine_online = online.get(machine) ?? false;
            const workGate = registry ? declaredGate(registry, { machine, harness: HARNESS[provider] }) : null;
            if (!d) {
                const declaredNone = declared(registry, { machine, harness: HARNESS[provider], provider: REGISTRY_VENDOR[provider], observedAlias: null });
                out.push({
                    machine,
                    provider,
                    account_fingerprint: null,
                    account: { alias: null, scope: null, plan: null, auth_mode: "unknown", identity_source: null,
                        identity_observed_at: null, changed_at: null, observed_period_end: null, login_expires_at: null, label: null, agent_label: null, ...declaredNone },
                    state: "unknown",
                    freshness: "unknown",
                    observed_at: null,
                    age_seconds: null,
                    quota_observed_at: null,
                    quota_age_seconds: null,
                    identity_attributed: false,
                    usage_permission: null,
                    declared_work_gate: workGate,
                    reported_epoch: null,
                    epoch_state: epochState([], { machine, harness: HARNESS[provider] }, registry, { declared_epoch: declaredNone.declared_epoch, ref: declaredNone.ref }),
                    telemetry: "none",
                    machine_online,
                    note_code: null,
                    limit_reached: false,
                    credits: null,
                    reset_credits: null,
                    windows: [],
                    model_windows: [],
                    state_basis: "complete",
                    unknown_buckets: [],
                });
                continue;
            }
            const rows = db
                .prepare(`SELECT bucket_id,label,used_percent,window_minutes,resets_at,observed_at,source,declared_epoch,note_code
             FROM subscription_usage_windows WHERE machine=? AND provider=? AND account_fingerprint=? ORDER BY bucket_id`)
                .all(machine, provider, d.account_fingerprint) as WindowRow[];
            const declaredNow = declared(registry, { machine, harness: HARNESS[provider], provider: REGISTRY_VENDOR[provider],
                observedAlias: d.account_alias_kind === "sign_in_alias" ? d.account_alias : null });
            const identity_attributed = d.account_alias !== null;
            const statuses = rows
                .map((w) => windowStatus(w, now, policy))
                .map((w): WindowStatus => identity_attributed ? w : { ...w, state: "unknown", reason: "unattributed" });
            const windows = statuses.filter((w) => !isModelBucket(w.bucket_id));
            const model_windows = statuses.filter((w) => isModelBucket(w.bucket_id));
            const age = Math.max(0, Math.round((now - Date.parse(d.reported_at)) / 1000));
            const provenance = windows.filter((w) => w.used_percent !== null
                || (w.state === "unknown" && w.reason !== null && IGNORED_FOR_SUMMARY.includes(w.reason)));
            const measured = windows.filter((w) => w.used_percent !== null).map((w) => w.observed_at).sort();
            const quota_observed_at = measured.length ? measured[measured.length - 1]! : null;
            const quota_age = quota_observed_at === null ? null : Math.max(0, Math.round((now - Date.parse(quota_observed_at)) / 1000));
            const freshness: Freshness = quota_observed_at === null || !identity_attributed
                ? "unknown"
                : now - Date.parse(quota_observed_at) <= policy.freshMs ? "fresh" : "stale";
            const counted = windows.filter((w) => !(w.state === "unknown" && w.reason && IGNORED_FOR_SUMMARY.includes(w.reason)));
            let state: WindowState = counted.length
                ? counted.reduce<WindowState>((worst, w) => (SEVERITY[w.state] > SEVERITY[worst] ? w.state : worst), "ok")
                : "unknown";
            if (d.limit_reached)
                state = identity_attributed ? "exhausted" : "unknown";
            if (d.usage_permission === "blocked")
                state = identity_attributed ? "exhausted" : "unknown";
            out.push({
                machine,
                provider,
                account_fingerprint: d.account_fingerprint,
                account: {
                    alias: d.account_alias,
                    scope: d.account_scope,
                    plan: d.plan,
                    auth_mode: d.auth_mode,
                    identity_source: d.identity_source,
                    identity_observed_at: d.identity_observed_at,
                    changed_at: d.account_changed_at,
                    previous_alias: d.account_changed_at ? (db.prepare(`SELECT account_alias FROM subscription_usage_sightings WHERE machine=? AND provider=? AND account_fingerprint<>?
               AND last_seen_at<=? ORDER BY last_seen_at DESC LIMIT 1`).get(machine, provider, d.account_fingerprint, d.account_changed_at) as {
                        account_alias: string;
                    } | undefined)?.account_alias ?? null : null,
                    observed_period_end: d.observed_period_end ?? null,
                    login_expires_at: d.observed_login_expires_at ?? null,
                    label: d.account_label ?? null,
                    agent_label: d.agent_account_label ?? null,
                    ...declaredNow,
                },
                state,
                freshness,
                observed_at: d.reported_at,
                age_seconds: age,
                quota_observed_at,
                quota_age_seconds: quota_age,
                identity_attributed,
                usage_permission: d.usage_permission,
                declared_work_gate: workGate,
                reported_epoch: provenance.length
                    ? (provenance.every((w) => w.declared_epoch === provenance[0]!.declared_epoch) ? provenance[0]!.declared_epoch : null)
                    : d.declared_epoch,
                epoch_state: epochState(provenance, { machine, harness: HARNESS[provider] }, registry, { declared_epoch: declaredNow.declared_epoch, ref: declaredNow.ref }),
                telemetry: "reporting",
                machine_online,
                note_code: d.note_code,
                limit_reached: d.limit_reached === 1,
                credits: d.credits_json ? safeCredits(d.credits_json) : null,
                reset_credits: identity_attributed && d.auth_mode !== "logged-out"
                    ? resetCreditsFor(db, provider, d.account_fingerprint, now, policy) : null,
                windows,
                model_windows,
                state_basis: counted.length === windows.length ? "complete" : "partial",
                unknown_buckets: windows.filter((w) => w.state === "unknown").map((w) => ({ bucket_id: w.bucket_id, reason: w.reason })),
            });
        }
    return out.sort((a, b) => a.machine.localeCompare(b.machine) || a.provider.localeCompare(b.provider));
}
function safeCredits(json: string): DeviceStatus["credits"] {
    try {
        const c = JSON.parse(json);
        return { has_credits: c.has_credits === true, unlimited: c.unlimited === true, balance: balance(c.balance) };
    }
    catch {
        return null;
    }
}
export function compactStatus(devices: DeviceStatus[]): Array<{
    machine: string;
    provider: Provider;
    state: WindowState;
    freshness: Freshness;
    telemetry: "reporting" | "none";
    worst_used_percent: number | null;
    next_reset_at: string | null;
}> {
    return devices.map((d) => {
        const known = d.windows.filter((w) => w.used_percent !== null && w.reason !== "reset_passed");
        const resets = d.windows.map((w) => w.resets_at).filter((r): r is string => !!r && Date.parse(r) > 0).sort();
        return {
            machine: d.machine,
            provider: d.provider,
            state: d.state,
            freshness: d.freshness,
            telemetry: d.telemetry,
            worst_used_percent: known.length ? Math.max(...known.map((w) => w.used_percent!)) : null,
            next_reset_at: resets[0] ?? null,
        };
    });
}
export const ALERT_KINDS = ["threshold", "exhausted", "stale", "account_changed"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export interface AlertCandidate {
    scope_key: string;
    machine: string;
    provider: Provider;
    account_fingerprint: string;
    account_alias: string | null;
    bucket_id: string | null;
    window_instance: string | null;
    kind: AlertKind;
    used_percent: number | null;
    resets_at: string | null;
    note_code: NoteCode | null;
}
export type RepliedSince = (machine: string, provider: Provider, since: number, until: number) => boolean;
function staleWarranted(d: DeviceStatus, devices: DeviceStatus[], now: number, policy: SubscriptionPolicy, repliedSince?: RepliedSince): boolean {
    const quietSince = d.quota_observed_at ? Date.parse(d.quota_observed_at) : NaN;
    const knownElsewhere = d.identity_attributed && d.account_fingerprint !== null && devices.some((o) => o !== d
        && o.identity_attributed && o.provider === d.provider
        && o.account_fingerprint === d.account_fingerprint && o.quota_observed_at !== null
        && Date.parse(o.quota_observed_at) > quietSince && now - Date.parse(o.quota_observed_at) <= policy.staleAlertMs);
    return !knownElsewhere && (!repliedSince || repliedSince(d.machine, d.provider, quietSince + policy.staleAlertMs, d.observed_at ? Date.parse(d.observed_at) : NaN));
}
const SWITCH_NEWS_MS = 2 * 60 * 60000;
export function alertCandidates(devices: DeviceStatus[], now: number, policy = DEFAULT_POLICY, repliedSince?: RepliedSince): AlertCandidate[] {
    const out: AlertCandidate[] = [];
    for (const d of devices) {
        const fp = d.account_fingerprint ?? `${d.provider}:unnamed:${d.account.auth_mode}`;
        const base = { machine: d.machine, provider: d.provider, account_fingerprint: fp, account_alias: d.account.alias };
        if (d.account.changed_at) {
            const noneYet = !d.windows.some((w) => w.used_percent !== null);
            if (noneYet && d.account.alias && now - Date.parse(d.account.changed_at) <= SWITCH_NEWS_MS)
                out.push({
                    ...base,
                    scope_key: `${d.machine}|${d.provider}|${fp}|-|${d.account.changed_at}|account_changed`,
                    bucket_id: null,
                    window_instance: d.account.changed_at,
                    kind: "account_changed",
                    used_percent: null,
                    resets_at: null,
                    note_code: null,
                });
        }
        if (d.telemetry === "reporting" && d.machine_online && d.quota_observed_at
            && now - Date.parse(d.quota_observed_at) > policy.staleAlertMs
            && staleWarranted(d, devices, now, policy, repliedSince))
            out.push({
                ...base,
                scope_key: `${d.machine}|${d.provider}|${fp}|-|${d.quota_observed_at}|stale`,
                bucket_id: null,
                window_instance: d.quota_observed_at,
                kind: "stale",
                used_percent: null,
                resets_at: null,
                note_code: d.note_code,
            });
        for (const w of d.windows) {
            if (w.state !== "exhausted" && w.state !== "warning")
                continue;
            if (!d.identity_attributed)
                continue;
            const instance = w.resets_at ?? NO_WINDOW;
            const kind: AlertKind = w.state === "exhausted" ? "exhausted" : "threshold";
            out.push({
                ...base,
                scope_key: `${d.machine}|${d.provider}|${fp}|${w.bucket_id}|${instance}|${kind}`,
                bucket_id: w.bucket_id,
                window_instance: instance,
                kind,
                used_percent: w.used_percent,
                resets_at: w.resets_at,
                note_code: null,
            });
        }
    }
    return out;
}
export interface AlertRow extends AlertCandidate {
    id: number;
    state: "open" | "cleared" | "expired" | "obsolete";
    raised_at: string;
    last_seen_at: string;
    delivered_at: string | null;
    delivered_message_id: number | null;
}
export function recordAlerts(db: DB, candidates: AlertCandidate[], now = Date.now()): AlertRow[] {
    initSubscriptionUsage(db);
    const at = new Date(now).toISOString();
    const created: AlertRow[] = [];
    db.transaction(() => {
        for (const c of candidates) {
            const sibling = c.bucket_id === null ? undefined : (db.prepare(`SELECT id, window_instance FROM subscription_usage_alerts
          WHERE machine=? AND provider=? AND account_fingerprint=? AND bucket_id=? AND kind=? AND scope_key<>?`)
                .all(c.machine, c.provider, c.account_fingerprint, c.bucket_id, c.kind, c.scope_key) as Array<{
                id: number;
                window_instance: string | null;
            }>)
                .find((row) => sameWindowInstance(row.window_instance, c.window_instance));
            if (sibling) {
                db.prepare(`UPDATE subscription_usage_alerts SET last_seen_at=?,
             used_percent=CASE WHEN ? IS NOT NULL AND (used_percent IS NULL OR ? > used_percent) THEN ? ELSE used_percent END
           WHERE id=?`).run(at, c.used_percent, c.used_percent, c.used_percent, sibling.id);
                continue;
            }
            const existing = db.prepare("SELECT 1 FROM subscription_usage_alerts WHERE scope_key=?").get(c.scope_key);
            db
                .prepare(`INSERT INTO subscription_usage_alerts (scope_key, machine, provider, account_fingerprint, account_alias, bucket_id,
             window_instance, kind, state, used_percent, resets_at, raised_at, last_seen_at, note_code)
           VALUES (?,?,?,?,?,?,?,?,'open',?,?,?,?,?)
           ON CONFLICT(scope_key) DO UPDATE SET
             last_seen_at=excluded.last_seen_at,
             used_percent=CASE WHEN excluded.used_percent IS NOT NULL
               AND (subscription_usage_alerts.used_percent IS NULL OR excluded.used_percent > subscription_usage_alerts.used_percent)
               THEN excluded.used_percent ELSE subscription_usage_alerts.used_percent END`)
                .run(c.scope_key, c.machine, c.provider, c.account_fingerprint, c.account_alias, c.bucket_id, c.window_instance, c.kind, c.used_percent, c.resets_at, at, at, c.note_code);
            if (!existing) {
                const row = db.prepare("SELECT * FROM subscription_usage_alerts WHERE scope_key=?").get(c.scope_key) as any;
                if (row)
                    created.push(toAlertRow(row));
            }
        }
    })();
    return created;
}
function toAlertRow(row: any): AlertRow {
    return {
        id: row.id,
        scope_key: row.scope_key,
        machine: row.machine,
        provider: row.provider,
        account_fingerprint: row.account_fingerprint,
        account_alias: row.account_alias,
        bucket_id: row.bucket_id,
        window_instance: row.window_instance,
        kind: row.kind,
        state: row.state,
        used_percent: row.used_percent,
        resets_at: row.resets_at,
        raised_at: row.raised_at,
        last_seen_at: row.last_seen_at,
        delivered_at: row.delivered_at,
        delivered_message_id: row.delivered_message_id,
        note_code: row.note_code,
    };
}
export function listAlerts(db: DB, opts: {
    state?: "open" | "all";
    limit?: number;
} = {}): AlertRow[] {
    initSubscriptionUsage(db);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = (opts.state === "all"
        ? db.prepare("SELECT * FROM subscription_usage_alerts ORDER BY id DESC LIMIT ?").all(limit)
        : db.prepare("SELECT * FROM subscription_usage_alerts WHERE state='open' ORDER BY id DESC LIMIT ?").all(limit)) as any[];
    return rows.map(toAlertRow);
}
export function alertBody(a: AlertRow): string {
    const who = `${a.machine}/${a.provider}`;
    const pct = a.used_percent === null ? null : `${Math.round(a.used_percent)}%`;
    switch (a.kind) {
        case "exhausted":
            return `subscription exhausted: ${who} window ${a.bucket_id}${pct ? ` at ${pct}` : ""}${a.resets_at ? `, resets ${a.resets_at}` : ", no reset time reported"}. New work should not be routed here until it resets.`;
        case "threshold":
            return `subscription window high: ${who} window ${a.bucket_id}${pct ? ` at ${pct}` : ""}${a.resets_at ? `, resets ${a.resets_at}` : ", no reset time reported"}.`;
        case "stale":
            return `subscription telemetry quiet: ${who} has sent no reading since ${a.window_instance}. Its usage is unknown, not zero${a.note_code ? ` (${a.note_code})` : ""}.`;
        case "account_changed":
            return `subscription account changed: ${who} switched to another account at ${a.window_instance}. Earlier usage readings there no longer apply; the new account's usage shows after its next ${a.provider === "claude" ? "Claude" : "Codex"} reply there.`;
    }
}
function stillTrue(a: AlertRow, live: Map<string, DeviceStatus>, now: number, policy: SubscriptionPolicy, repliedSince?: RepliedSince): boolean {
    const d = live.get(`${a.machine}:${a.provider}`);
    if (!d || d.telemetry === "none")
        return false;
    if (a.account_fingerprint !== d.account_fingerprint)
        return false;
    switch (a.kind) {
        case "exhausted":
        case "threshold": {
            const w = d.windows.find((x) => x.bucket_id === a.bucket_id);
            if (!w)
                return false;
            if (!sameWindowInstance(w.resets_at, a.window_instance === NO_WINDOW ? null : a.window_instance))
                return false;
            if (w.state !== "exhausted" && w.state !== "warning")
                return false;
            return a.kind === "exhausted" ? w.state === "exhausted" : true;
        }
        case "stale":
            return d.quota_observed_at === a.window_instance
                && d.quota_observed_at !== null
                && now - Date.parse(d.quota_observed_at) > policy.staleAlertMs
                && staleWarranted(d, [...live.values()], now, policy, repliedSince);
        case "account_changed":
            return d.account.changed_at === a.window_instance && !!d.account.alias && now - Date.parse(a.window_instance!) <= SWITCH_NEWS_MS
                && !d.windows.some((w) => w.used_percent !== null && w.state !== "unknown");
    }
}
export function pendingDeliveries(db: DB, now = Date.now(), policy = DEFAULT_POLICY, registry?: AccountRegistry, replied?: RepliedSince): AlertRow[] {
    initSubscriptionUsage(db);
    const live = new Map(deviceStatuses(db, now, policy, registry).map((d) => [`${d.machine}:${d.provider}`, d]));
    const rows = (db
        .prepare("SELECT * FROM subscription_usage_alerts WHERE state='open' AND delivered_at IS NULL ORDER BY id")
        .all() as any[]).map(toAlertRow);
    const out: AlertRow[] = [];
    const lastPerDevice = new Map<string, number>();
    for (const r of db
        .prepare("SELECT machine, provider, MAX(delivered_at) last FROM subscription_usage_alerts WHERE delivered_at IS NOT NULL GROUP BY machine, provider")
        .all() as Array<{
        machine: string;
        provider: string;
        last: string;
    }>)
        lastPerDevice.set(`${r.machine}:${r.provider}`, Date.parse(r.last));
    for (const r of rows) {
        if (now - Date.parse(r.raised_at) > policy.deliveryDeadlineMs) {
            db.prepare("UPDATE subscription_usage_alerts SET state='expired' WHERE id=?").run(r.id);
            continue;
        }
        if (!stillTrue(r, live, now, policy, replied)) {
            db.prepare("UPDATE subscription_usage_alerts SET state='obsolete' WHERE id=?").run(r.id);
            continue;
        }
        const key = `${r.machine}:${r.provider}`;
        const last = lastPerDevice.get(key);
        if (last !== undefined && now - last < policy.cooldownMs)
            continue;
        out.push(r);
        lastPerDevice.set(key, now);
    }
    return out;
}
export function deliverAlerts(db: DB, post: (body: string, alert: AlertRow) => number | null, now = Date.now(), policy = DEFAULT_POLICY, registry?: AccountRegistry, replied?: RepliedSince): AlertRow[] {
    const at = new Date(now).toISOString();
    const sent: AlertRow[] = [];
    for (const a of pendingDeliveries(db, now, policy, registry, replied)) {
        let id: number | null | undefined;
        try {
            id = db.transaction(() => {
                const fresh = db.prepare("SELECT delivered_at FROM subscription_usage_alerts WHERE id=? AND state='open'")
                    .get(a.id) as {
                    delivered_at: string | null;
                } | undefined;
                if (!fresh || fresh.delivered_at !== null)
                    return null;
                const messageId = post(alertBody(a), a);
                if (messageId === null)
                    return null;
                db.prepare("UPDATE subscription_usage_alerts SET delivered_at=?, delivered_message_id=? WHERE id=? AND delivered_at IS NULL")
                    .run(at, messageId, a.id);
                return messageId;
            })();
        }
        catch {
            continue;
        }
        if (id === null || id === undefined)
            continue;
        sent.push({ ...a, delivered_at: at, delivered_message_id: id });
    }
    return sent;
}

export function residentAlertHandle(db: DB): string {
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
            return "";
        const row = db.prepare("SELECT handle FROM resident_profile WHERE id='resident' AND enabled=1 AND session_uuid IS NOT NULL").get() as {
            handle?: unknown;
        } | undefined;
        return typeof row?.handle === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(row.handle) ? row.handle : "";
    }
    catch {
        return "";
    }
}
export function alertAddress(kind: AlertKind, resident = ""): string {
    return kind === "stale" ? resident : "all";
}
export function antigravityPools(db: DB, machine: string, now = Date.now()): {
    gemini: number | null;
    claude: number | null;
} {
    const pools: {
        gemini: number | null;
        claude: number | null;
    } = { gemini: null, claude: null };
    try {
        const rows = db.prepare(`SELECT w.label,w.used_percent,w.resets_at FROM subscription_usage_windows w JOIN subscription_usage_devices d
      ON d.machine=w.machine AND d.provider=w.provider AND d.account_fingerprint=w.account_fingerprint
      WHERE w.machine=? COLLATE NOCASE AND w.provider='antigravity'`).all(machine) as Array<{
            label: string | null;
            used_percent: number | null;
            resets_at: string | null;
        }>;
        for (const w of rows) {
            const pool = /^Gemini\b/i.test(w.label ?? "") ? "gemini" : /^Claude\b/i.test(w.label ?? "") ? "claude" : null;
            if (!pool || w.used_percent === null || !Number.isFinite(w.used_percent) || (w.resets_at !== null && !(Date.parse(w.resets_at) > now)))
                continue;
            const left = Math.max(0, Math.round((100 - w.used_percent) * 10) / 10);
            pools[pool] = Math.min(pools[pool] ?? 100, left);
        }
    }
    catch { }
    return pools;
}
export function mentionAlertOperator(db: DB, messageId: number, handle: string): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_mentions'").get()) {
        console.info(`[subscription-alert] 80% warning #${messageId} posted to #general; no mentions table, so no one is mentioned`);
        return;
    }
    db.prepare("INSERT OR IGNORE INTO ledger_mentions(message_id,handle) VALUES (?,?)").run(messageId, handle);
    console.info(`[subscription-alert] 80% warning #${messageId} posted to #general; wakes no worker, mentions @${handle}`);
}
export function postAlertToLedger(db: DB, body: string, to = "all"): number {
    db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen)
     VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and subscription alerts', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run();
    return Number(db.prepare("INSERT INTO ledger_messages (from_handle, to_addr, kind, body) VALUES ('earmark',?,'note',?)")
        .run(to, body).lastInsertRowid);
}
const PROVIDER_HARNESS: Record<string, string> = { claude: "claude-code", codex: "codex", antigravity: "antigravity" };
export function repliedSince(db: DB, machine: string, provider: Provider, since: number, until: number): boolean {
    const harness = PROVIDER_HARNESS[provider];
    if (!harness || !Number.isFinite(since) || !Number.isFinite(until))
        return true;
    try {
        const sessions = db.prepare(`SELECT s.id, s.last_at FROM sessions s JOIN machines m ON m.id=s.machine_id
      WHERE m.name=? AND s.harness=? AND s.last_at IS NOT NULL`).all(machine, harness) as {
            id: string;
            last_at: unknown;
        }[];
        if (anyUnreadableInstant(sessions.map(r => r.last_at)))
            return true;
        const active = sessions.filter(r => instantOf(r.last_at) > since);
        if (!active.length)
            return false;
        const eventTimes = db.prepare("SELECT ts FROM events WHERE session_id=? AND harness=?");
        for (const r of active) {
            const values = (eventTimes.all(r.id, harness) as {
                ts: unknown;
            }[]).map(e => e.ts);
            if (anyInstantWithin(values, since, until) || anyUnreadableInstant(values))
                return true;
        }
        return false;
    }
    catch {
        return true;
    }
}
export function runSubscriptionUsageAlertPass(db: DB, opts: {
    now?: number;
    policy?: SubscriptionPolicy;
    registry?: AccountRegistry;
    post?: (body: string, a: AlertRow) => number | null;
} = {}): {
    raised: AlertRow[];
    delivered: AlertRow[];
} {
    const now = opts.now ?? Date.now();
    const policy = opts.policy ?? DEFAULT_POLICY;
    const replied: RepliedSince = (machine, provider, since, until) => repliedSince(db, machine, provider, since, until);
    const raised = recordAlerts(db, alertCandidates(deviceStatuses(db, now, policy, opts.registry), now, policy, replied), now);
    const delivered = deliverAlerts(db, opts.post ?? ((body, a) => {
        const resident = residentAlertHandle(db);
        const recipient = alertAddress(a.kind, resident);
        if (!recipient)
            return null;
        const id = postAlertToLedger(db, body, recipient);
        if (resident && a.kind === "threshold")
            mentionAlertOperator(db, id, resident);
        return id;
    }), now, policy, opts.registry, replied);
    return { raised, delivered };
}
export type RouteIneligibility = "no_telemetry" | "machine_offline" | "not_subscription" | "stale_reading" | "window_pressure" | "status_unknown";
export interface RouteDecision {
    machine: string;
    provider: Provider;
    eligible: boolean;
    reason: RouteIneligibility | null;
    worst_used_percent: number | null;
    observed_at: string | null;
    partial: boolean;
}
export const UNMEASURED_TARGET_REASONS: RouteIneligibility[] = ["no_telemetry", "status_unknown"];
export function routingEligibility(devices: DeviceStatus[]): RouteDecision[] {
    return devices.map((d) => {
        const known = d.windows.filter((w) => w.used_percent !== null && w.reason !== "reset_passed");
        const worst = known.length ? Math.max(...known.map((w) => w.used_percent!)) : null;
        const base = { machine: d.machine, provider: d.provider, worst_used_percent: worst, observed_at: d.observed_at,
            partial: d.state_basis === "partial" };
        const no = (reason: RouteIneligibility): RouteDecision => ({ ...base, eligible: false, reason });
        if (d.telemetry === "none")
            return no("no_telemetry");
        if (!d.machine_online)
            return no("machine_offline");
        if (d.account.auth_mode !== "subscription")
            return no("not_subscription");
        if (d.freshness === "unknown")
            return no("status_unknown");
        if (d.freshness !== "fresh")
            return no("stale_reading");
        if (d.usage_permission === "unavailable")
            return no("status_unknown");
        if (d.state === "exhausted" || d.state === "warning")
            return no("window_pressure");
        if (d.state !== "ok")
            return no("status_unknown");
        return { ...base, eligible: true, reason: null };
    });
}
export function routableDevices(devices: DeviceStatus[]): RouteDecision[] {
    return routingEligibility(devices)
        .filter((d) => d.eligible)
        .sort((a, b) => (a.worst_used_percent ?? 0) - (b.worst_used_percent ?? 0));
}
export function targetEligibility(devices: DeviceStatus[], target: {
    handle?: string;
    machine: string;
    harness: string;
}): {
    eligible: boolean;
    reason: RouteIneligibility;
    partial?: boolean;
} | null {
    const provider = (Object.keys(HARNESS) as Provider[]).find((p) => HARNESS[p] === target.harness);
    if (!provider)
        return null;
    const decision = routingEligibility(devices).find((d) => d.machine === target.machine && d.provider === provider);
    if (!decision || decision.eligible)
        return null;
    return { eligible: false, reason: decision.reason!, ...(decision.partial ? { partial: true } : {}) };
}
export const AVAILABILITY_REASONS = [
    "declaration_unknown",
    "declared_blocked",
    "epoch_stale",
    "unsupported_harness",
    "no_telemetry",
    "account_mismatch",
    "machine_offline",
    "not_subscription",
    "stale_reading",
    "window_pressure",
    "status_unknown",
] as const;
export type AvailabilityReason = (typeof AVAILABILITY_REASONS)[number];
export interface CandidateTarget {
    handle: string;
    machine: string;
    machineId: number | string | null;
    harness: string;
}
export interface SubscriptionAvailability {
    eligible: boolean;
    reason: AvailabilityReason | null;
    partial?: boolean;
    observedAt: string | null;
    accountMismatch?: boolean;
}
export function providerForHarness(harness: string): Provider | null {
    const hit = (Object.keys(HARNESS) as Provider[]).find((p) => HARNESS[p] === harness);
    return hit ?? null;
}
export function subscriptionAvailabilityForTarget(devices: DeviceStatus[], target: CandidateTarget): SubscriptionAvailability {
    const provider = providerForHarness(target.harness);
    if (!provider)
        return { eligible: false, reason: "unsupported_harness", observedAt: null };
    const device = devices.find((d) => d.machine === target.machine && d.provider === provider);
    if (!device || device.telemetry === "none")
        return { eligible: false, reason: "no_telemetry", observedAt: null };
    const observedAt = device.quota_observed_at;
    const partial = device.state_basis === "partial";
    const answer = (v: SubscriptionAvailability): SubscriptionAvailability => (partial ? { ...v, partial: true } : v);
    if (device.account.mismatch)
        return answer({ eligible: false, reason: "account_mismatch", observedAt, accountMismatch: true });
    const gate = device.declared_work_gate;
    if (gate === "blocked")
        return answer({ eligible: false, reason: "declared_blocked", observedAt });
    if (gate !== "no_declared_obstacle")
        return answer({ eligible: false, reason: "declaration_unknown", observedAt });
    if (device.account.agreement !== "agreed")
        return answer({ eligible: false, reason: "declaration_unknown", observedAt });
    const decision = routingEligibility([device])[0];
    if (!decision || !decision.eligible)
        return answer({ eligible: false, reason: (decision?.reason as AvailabilityReason) ?? "status_unknown", observedAt });
    if (device.epoch_state !== "current")
        return answer({ eligible: false, reason: "epoch_stale", observedAt });
    return answer({ eligible: true, reason: null, observedAt });
}
