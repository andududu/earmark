import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { antigravityPools, deviceStatuses, providerForHarness, type DeviceStatus } from "./subscription-usage.js";
import { declaredWorkGate, initAccountRegistry } from "./account-registry.js";
import { resolveDoctorKey, type OpenRouterVaultSource } from "./provider-credentials.js";
import { budgetedChat, priceFor, type ModelPrice } from "./doctor-spend.js";
import { claudeStopIdle } from "./resident-claude-hook.js";
import { readResidentDispatch, dispatchHistory } from "./resident-dispatch.js";
import { loopHeartbeat } from "./resident-reliability.js";
export type SubscriptionWatchdogConfig = {
    enabled: boolean;
    cooldownMinutes: number;
    diagnosis: {
        enabled: boolean;
        model: string | null;
        maxTokens: number;
        timeoutMs: number;
        dailyCalls: number;
        dailySpendUsd: number;
    };
};
export const SUBSCRIPTION_WATCHDOG_DEFAULTS: SubscriptionWatchdogConfig = {
    enabled: false, cooldownMinutes: 60,
    diagnosis: { enabled: false, model: null, maxTokens: 300, timeoutMs: 20000, dailyCalls: 4, dailySpendUsd: 0.25 },
};
export function subscriptionWatchdogConfig(raw: unknown): SubscriptionWatchdogConfig {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>, d = (r.diagnosis && typeof r.diagnosis === "object" ? r.diagnosis : {}) as Record<string, any>;
    const num = (v: unknown, min: number, max: number, fallback: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
    const D = SUBSCRIPTION_WATCHDOG_DEFAULTS;
    return { enabled: r.enabled === true, cooldownMinutes: num(r.cooldownMinutes, 5, 1440, D.cooldownMinutes),
        diagnosis: { enabled: d.enabled === true, model: typeof d.model === "string" && MODEL_ID.test(d.model) ? d.model : null,
            maxTokens: Math.floor(num(d.maxTokens, 16, 1000, D.diagnosis.maxTokens)), timeoutMs: Math.floor(num(d.timeoutMs, 1000, 60000, D.diagnosis.timeoutMs)),
            dailyCalls: Math.floor(num(d.dailyCalls, 0, 24, D.diagnosis.dailyCalls)), dailySpendUsd: num(d.dailySpendUsd, 0, 5, D.diagnosis.dailySpendUsd) } };
}
export const WATCHDOG_SENDER = "resident-health-guard";
export const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
export type FindingKind = "quota_exhausted" | "logged_out" | "account_changed" | "account_suspended" | "ambiguous";
export type Finding = {
    kind: FindingKind;
    machine: string;
    provider: string;
    facts: Record<string, string | number | boolean | null>;
};
const providerFor = (harness: string) => providerForHarness(harness);
export type AgyPools = {
    gemini: number | null;
    claude: number | null;
};
const agyPoolOf = (model: string | null | undefined) => /^gemini-/.test(model ?? "") ? "gemini" : /^claude-/.test(model ?? "") ? "claude" : null;
export function assessResidentLane(profile: {
    machine: string;
    harness: string;
    model?: string | null;
}, lane: DeviceStatus | null, gate: {
    verdict: string;
    reason?: string | null;
} | null, watchdogGate: string | null, pools: AgyPools | null = null): Finding | null {
    const provider = providerFor(profile.harness);
    if (!provider)
        return null;
    const base = { machine: profile.machine, provider };
    const facts = (extra: Record<string, string | number | boolean | null> = {}) => ({
        state: lane?.state ?? null, usage_permission: lane?.usage_permission ?? null, limit_reached: lane?.limit_reached ?? null,
        note_code: lane?.note_code ?? null, auth_mode: lane?.account.auth_mode ?? null, freshness: lane?.freshness ?? null,
        telemetry: lane?.telemetry ?? null, identity_attributed: lane?.identity_attributed ?? null, ...extra
    });
    if (gate?.verdict === "blocked")
        return { kind: "account_suspended", ...base, facts: facts({ declared: gate.reason ?? "blocked" }) };
    if (lane) {
        if (lane.note_code === "logged_out" || lane.account.auth_mode === "logged-out")
            return { kind: "logged_out", ...base, facts: facts() };
        if (lane.note_code === "identity_changed")
            return { kind: "account_changed", ...base, facts: facts() };
        if (provider === "antigravity") {
            const pool = agyPoolOf(profile.model), spent = (p: "gemini" | "claude") => pools?.[p] === 0;
            if (pool ? spent(pool) : spent("gemini") && spent("claude"))
                return { kind: "quota_exhausted", ...base, facts: facts({ pool: pool ?? "both", pool_left: 0 }) };
            return null;
        }
        const blocked = lane.limit_reached || lane.usage_permission === "blocked";
        if (lane.state === "exhausted" || (blocked && lane.identity_attributed))
            return { kind: "quota_exhausted", ...base, facts: facts() };
        if (blocked)
            return { kind: "ambiguous", ...base, facts: facts({ why: "blocked_without_identity" }) };
    }
    const silent = !lane || lane.telemetry === "none" || lane.freshness !== "fresh";
    if (silent && watchdogGate && ["native_blocked", "budget_exhausted", "dispatch_error"].includes(watchdogGate))
        return { kind: "ambiguous", ...base, facts: facts({ why: "stuck_without_telemetry", watchdog_gate: watchdogGate }) };
    return null;
}
const STABLE_FACTS = ["note_code", "auth_mode", "identity_attributed", "why", "watchdog_gate", "declared", "pool"] as const;
export function evidenceFingerprint(f: Finding): string {
    return createHash("sha256").update(JSON.stringify([f.kind, f.machine, f.provider,
        STABLE_FACTS.map(k => [k, f.facts[k] ?? null])])).digest("hex");
}
export function ensureSubscriptionWatchdogSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS subscription_watchdog_notices(fingerprint TEXT PRIMARY KEY, kind TEXT NOT NULL,
      first_seen_at TEXT NOT NULL, notified_at TEXT, status TEXT NOT NULL, reason TEXT, diagnosis TEXT,
      channel TEXT, retry_after TEXT);
    CREATE TABLE IF NOT EXISTS subscription_watchdog_spend(day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS subscription_watchdog_inflight(id INTEGER PRIMARY KEY CHECK(id=1), started_at TEXT NOT NULL)`);
}
export type Notifier = (input: {
    from: string;
    callerMachine: string;
    residentSession: string;
    requestId: string;
    body: string;
    channel: "telegram" | "earmark";
}) => {
    id: number | string;
    status: string;
    reused: boolean;
};
export type Diagnosis = {
    status: "diagnosed";
    text: string;
    model: string;
    tokens: number | null;
    usd: number | null;
} | {
    status: "unavailable";
    reason: string;
};
export type DiagnoseFn = (input: {
    model: string;
    payload: Record<string, unknown>;
    maxTokens: number;
    timeoutMs: number;
}) => Promise<{
    text: string;
    model: string | null;
    tokens: number | null;
    usd: number | null;
}>;
export async function diagnoseIfAllowed(db: DB, finding: Finding, cfg: SubscriptionWatchdogConfig, diagnose: DiagnoseFn | undefined, now: number): Promise<Diagnosis | null> {
    if (finding.kind !== "ambiguous")
        return null;
    const d = cfg.diagnosis;
    if (!d.enabled)
        return { status: "unavailable", reason: "diagnosis_off" };
    if (!d.model || !MODEL_ID.test(d.model))
        return { status: "unavailable", reason: "model_unresolved" };
    if (!diagnose)
        return { status: "unavailable", reason: "diagnosis_not_wired" };
    const day = new Date(now).toISOString().slice(0, 10);
    const spent = db.prepare("SELECT calls,usd FROM subscription_watchdog_spend WHERE day=?").get(day) as {
        calls: number;
        usd: number;
    } | undefined;
    const perCall = d.dailyCalls > 0 ? d.dailySpendUsd / d.dailyCalls : d.dailySpendUsd;
    if ((spent?.calls ?? 0) >= d.dailyCalls || (spent?.usd ?? 0) + perCall > d.dailySpendUsd + 1e-9)
        return { status: "unavailable", reason: "daily_cap_reached" };
    const taken = db.transaction(() => {
        const row = db.prepare("SELECT started_at FROM subscription_watchdog_inflight WHERE id=1").get() as {
            started_at: string;
        } | undefined;
        if (row && now - Date.parse(row.started_at) < d.timeoutMs * 2)
            return false;
        db.prepare("INSERT INTO subscription_watchdog_inflight(id,started_at) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at").run(new Date(now).toISOString());
        db.prepare("INSERT INTO subscription_watchdog_spend(day,calls,usd) VALUES(?,1,?) ON CONFLICT(day) DO UPDATE SET calls=calls+1,usd=usd+excluded.usd").run(day, perCall);
        return true;
    }).immediate();
    if (!taken)
        return { status: "unavailable", reason: "diagnosis_in_flight" };
    try {
        const payload = { lane: { machine: finding.machine, provider: finding.provider }, facts: finding.facts,
            question: "From these subscription-telemetry facts alone, is Resident most likely out of quota, logged out, or not reporting? Answer in at most two plain sentences; say if it cannot be told." };
        const out = await diagnose({ model: d.model, payload, maxTokens: d.maxTokens, timeoutMs: d.timeoutMs });
        if (out.model && out.model !== d.model)
            return { status: "unavailable", reason: "model_mismatch" };
        if (out.usd !== null || out.tokens !== null)
            db.prepare("UPDATE subscription_watchdog_spend SET usd=usd-?+?,tokens=tokens+? WHERE day=?").run(perCall, out.usd ?? perCall, out.tokens ?? 0, day);
        const text = Array.from(out.text.replace(/\s+/g, " ").trim()).slice(0, 400).join("");
        return text ? { status: "diagnosed", text, model: d.model, tokens: out.tokens, usd: out.usd } : { status: "unavailable", reason: "empty_answer" };
    }
    catch {
        return { status: "unavailable", reason: "diagnosis_failed" };
    }
    finally {
        db.prepare("DELETE FROM subscription_watchdog_inflight WHERE id=1").run();
    }
}
export function noticeBody(f: Finding, _diagnosis: Diagnosis | null): string {
    const provider = f.provider === "claude" ? "Claude" : f.provider === "codex" ? "Codex" : "Antigravity";
    switch (f.kind) {
        case "quota_exhausted": return `Resident cannot use ${provider} right now, so please check the subscription limit before relying on a reply.`;
        case "logged_out": return `Resident is signed out of ${provider}, so please sign back in on ${f.machine}.`;
        case "account_changed": return `The ${provider} account on ${f.machine} changed, so please check that Resident is using the right one.`;
        case "account_suspended": return `Resident’s ${provider} account is unavailable, so please check which account Resident should use on ${f.machine}.`;
        case "ambiguous": return f.facts.why === "blocked_without_identity"
            ? `${provider} reports a limit for Resident, so please check which account is signed in on ${f.machine}.`
            : `Resident may be stuck and the ${provider} usage reading is unavailable, so please send Resident a short message to check.`;
    }
}
const RECENT_WORK_MS = 10 * 60000;
const ORDINARY_DISPATCH = new Set(["claude_hook", "awaiting_result", "active_turn", "cooldown",
    "no_pending", "watchdog_read", "transcript_not_idle"]);
function recentResidentWork(db: DB, p: ResidentProfile, now: number): boolean {
    if (!p.enabled || !p.session_uuid || !p.launch_id || p.last_error || p.runtime_wake_uncertain)
        return false;
    try {
        const d = readResidentDispatch(db);
        if (!d || d.session_uuid !== p.session_uuid || d.launch_id !== p.launch_id || !ORDINARY_DISPATCH.has(d.gate))
            return false;
        const checked = Date.parse(d.checked_at), pid = d.evidence.native_pid;
        if (!(now >= checked && now - checked < 15000) || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1)
            return false;
        const status = JSON.parse((db.prepare("SELECT v FROM meta WHERE k='resident_watchdog_status'").get() as {
            v: string;
        }).v);
        if (status.gate !== "native_blocked" || !Number.isSafeInteger(status.last_checked_at) ||
            !(now >= status.last_checked_at && now - status.last_checked_at < 60000) ||
            !Array.isArray(status.ownerRequestIds) || status.ownerRequestIds.length ||
            !Number.isSafeInteger(status.workerId) || status.workerId <= 0)
            return false;
        const launch = db.prepare(`SELECT done_at FROM launches WHERE id=? AND machine=? AND harness=?
      AND tmux_pane_id=? AND status='launched'`).get(p.launch_id, p.machine, p.harness, d.evidence.pane_id) as {
            done_at: string;
        } | undefined;
        if (!launch || !d.evidence.pane_id)
            return false;
        process.kill(pid, 0);
        const since = Math.max(now - RECENT_WORK_MS, Date.parse(launch.done_at), p.runtime_last_wake_at ? Date.parse(p.runtime_last_wake_at) : 0);
        if (!(since <= checked))
            return false;
        const recent = (at: unknown) => typeof at === "string" && Date.parse(at) > since && Date.parse(at) <= checked;
        if (p.harness === "claude-code" && recent(d.evidence.claude_stop))
            return true;
        if (p.harness === "claude-code" && d.gate === "claude_hook" && d.evidence.claude_hook === true) {
            const stop = claudeStopIdle(db, p, now);
            if (stop.idle && stop.stopAt > since && stop.stopAt <= checked)
                return true;
        }
        if (p.harness === "codex" && d.evidence.turn === "complete" && dispatchHistory(db).some(h => h.session_uuid === p.session_uuid && h.launch_id === p.launch_id && h.evidence.native_pid === pid &&
            h.evidence.turn === "active" && recent(h.checked_at)))
            return true;
        const sent = db.prepare(`SELECT m.ts FROM ledger_messages m JOIN ledger_agents a ON a.handle=m.from_handle
      WHERE m.from_handle=? AND a.machine=? AND a.harness=? AND a.session_uuid=? AND a.external=0
      AND m.ts>? AND m.ts<=? ORDER BY m.ts DESC LIMIT 1`)
            .get(p.handle, p.machine, p.harness, p.session_uuid, new Date(since).toISOString(), d.checked_at) as {
            ts: string;
        } | undefined;
        return recent(sent?.ts);
    }
    catch {
        return false;
    }
}
export type WatchdogResult = {
    finding: Finding | null;
    notice: {
        status: string;
        reason: string | null;
    } | null;
    diagnosis: Diagnosis | null;
};
export function readResidentLane(db: DB, now: number): {
    profile: ResidentProfile;
    lane: DeviceStatus | null;
    lanes: DeviceStatus[];
    watchdogGate: string | null;
    finding: Finding | null;
} | null {
    const profile = new ResidentStore(db).getProfile();
    if (!profile.enabled || !profile.machine || !profile.harness)
        return null;
    const provider = providerFor(profile.harness);
    const lanes = deviceStatuses(db, now).filter(d => d.machine === profile.machine);
    const lane = lanes.find(d => d.provider === provider) ?? null;
    initAccountRegistry(db);
    const gate = declaredWorkGate(db, { machine: profile.machine, harness: profile.harness }, now);
    const status = db.prepare("SELECT v FROM meta WHERE k='resident_watchdog_status'").get() as {
        v: string;
    } | undefined;
    let watchdogGate: string | null = null;
    try {
        watchdogGate = status ? JSON.parse(status.v)?.gate ?? null : null;
    }
    catch {
        watchdogGate = null;
    }
    const pools = provider === "antigravity" ? antigravityPools(db, profile.machine, now) : null;
    return { profile, lane, lanes, watchdogGate, finding: assessResidentLane(profile, lane, gate, watchdogGate, pools) };
}
export async function runSubscriptionWatchdogPass(db: DB, options: {
    config: SubscriptionWatchdogConfig;
    notify: Notifier;
    diagnose?: DiagnoseFn;
    now?: () => number;
}): Promise<WatchdogResult> {
    const now = (options.now ?? Date.now)(), cfg = options.config;
    if (!cfg.enabled)
        return { finding: null, notice: null, diagnosis: null };
    ensureSubscriptionWatchdogSchema(db);
    const read = readResidentLane(db, now), finding = read?.finding;
    if (!read || !finding)
        return { finding: null, notice: null, diagnosis: null };
    if (finding.kind === "ambiguous" && finding.facts.why === "stuck_without_telemetry" &&
        finding.facts.watchdog_gate === "native_blocked" && recentResidentWork(db, read.profile, now)) {
        console.info("Resident watchdog: stale usage with recent resident activity, checking again next pass");
        return { finding, notice: null, diagnosis: null };
    }
    const fingerprint = evidenceFingerprint(finding);
    const cooldownMs = cfg.cooldownMinutes * 60000;
    const prior = db.prepare("SELECT notified_at,retry_after FROM subscription_watchdog_notices WHERE fingerprint=?").get(fingerprint) as {
        notified_at: string | null;
        retry_after: string | null;
    } | undefined;
    if (prior?.notified_at && now - Date.parse(prior.notified_at) < cooldownMs)
        return { finding, notice: { status: "cooldown", reason: null }, diagnosis: null };
    if (prior?.retry_after && now < Date.parse(prior.retry_after))
        return { finding, notice: { status: "backoff", reason: null }, diagnosis: null };
    const sender = db.prepare("SELECT machine FROM ledger_agents WHERE handle=? AND external=0").get(WATCHDOG_SENDER) as {
        machine: string;
    } | undefined;
    const diagnosis = sender ? await diagnoseIfAllowed(db, finding, cfg, options.diagnose, now) : null;
    const phoneRecently = db.prepare("SELECT 1 FROM subscription_watchdog_notices WHERE channel='telegram' AND notified_at>?").get(new Date(now - cooldownMs).toISOString());
    let notice: {
        status: string;
        reason: string | null;
        channel?: "telegram" | "earmark";
    };
    const epoch = Math.floor(now / (Math.max(1, cfg.cooldownMinutes) * 60000));
    const h = createHash("sha256").update(`subscription-watchdog:${fingerprint}:${epoch}`).digest("hex");
    const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    if (!sender)
        notice = { status: "not_queued", reason: "sender_unregistered" };
    else {
        const body = noticeBody(finding, diagnosis);
        const attempt = (channel: "telegram" | "earmark") => db.transaction(() => options.notify({ from: WATCHDOG_SENDER, callerMachine: sender.machine,
            residentSession: "", requestId, body, channel }))();
        const first: "telegram" | "earmark" = phoneRecently ? "earmark" : "telegram";
        try {
            notice = { status: attempt(first).status, reason: phoneRecently ? "rate_bounded" : null, channel: first };
        }
        catch (error) {
            if (first === "telegram" && (error as {
                status?: unknown;
            })?.status === 503) {
                try {
                    notice = { status: attempt("earmark").status, reason: "telegram_unavailable", channel: "earmark" };
                }
                catch {
                    notice = { status: "not_queued", reason: "notification_unavailable" };
                }
            }
            else
                notice = { status: "not_queued", reason: (error as {
                        status?: unknown;
                    })?.status === 403 ? "sender_unavailable" : "notification_unavailable" };
        }
    }
    console.info("Resident watchdog: " + JSON.stringify({ kind: finding.kind, facts: finding.facts, notice: notice.status }));
    const at = new Date(now).toISOString(), queued = notice.status !== "not_queued";
    db.prepare(`INSERT INTO subscription_watchdog_notices(fingerprint,kind,first_seen_at,notified_at,status,reason,diagnosis,channel,retry_after) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(fingerprint) DO UPDATE SET notified_at=COALESCE(excluded.notified_at,notified_at),status=excluded.status,reason=excluded.reason,
      diagnosis=excluded.diagnosis,channel=COALESCE(excluded.channel,channel),retry_after=excluded.retry_after`)
        .run(fingerprint, finding.kind, at, queued ? at : null, notice.status, notice.reason, diagnosis ? JSON.stringify(diagnosis) : null, notice.channel ?? null, queued ? null : new Date(now + cooldownMs).toISOString());
    return { finding, notice: { status: notice.status, reason: notice.reason }, diagnosis };
}
export function scheduleSubscriptionWatchdog(db: DB, options: {
    config: SubscriptionWatchdogConfig;
    notify: Notifier;
    diagnose?: DiagnoseFn;
    now?: () => number;
}): ReturnType<typeof setInterval> {
    const now = options.now ?? Date.now;
    const beat = (phase: "start" | "finish" | "fail", at: number) => {
        try {
            loopHeartbeat(db, "subscription_watchdog", phase, at);
        }
        catch { }
    };
    return setInterval(() => {
        beat("start", now());
        void runSubscriptionWatchdogPass(db, { config: options.config, notify: options.notify, diagnose: options.diagnose, now: options.now }).then(() => beat("finish", now()), error => { const at = now(); beat("finish", at); beat("fail", at); console.error(`Resident watchdog: pass failed: ${(error as Error).message}`); });
    }, 60000);
}
export function openRouterDiagnose(options: {
    keySource: () => OpenRouterVaultSource | null;
    db: DB;
    monthlyUsd: number;
    price?: ModelPrice | null;
    fetchImpl?: typeof fetch;
    credentialRoot?: string;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
}): DiagnoseFn {
    return async ({ model, payload, maxTokens, timeoutMs }) => {
        const price = priceFor(model, options.price);
        if (!price)
            throw new Error("price_unknown");
        const { key, reason } = await resolveDoctorKey({ vault: options.keySource(), root: options.credentialRoot, env: options.env });
        if (!key)
            throw new Error(reason ?? "no doctor key");
        const { data, usd } = await budgetedChat(options.db, { key, model, price, capUsd: options.monthlyUsd, purpose: "diagnosis", runId: null,
            maxTokens, timeoutMs, now: options.now ?? Date.now, fetchImpl: options.fetchImpl,
            body: { messages: [{ role: "system", content: "You diagnose a subscription monitor's facts. You cannot act." },
                    { role: "user", content: JSON.stringify(payload) }] } });
        return { text: String(data.choices?.[0]?.message?.content ?? ""), model: typeof data.model === "string" ? data.model : null,
            tokens: Number.isFinite(data.usage?.total_tokens) ? data.usage!.total_tokens! : null, usd };
    };
}
