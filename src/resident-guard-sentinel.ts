import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readResidentHealthGuard } from "./resident-health-guard.js";
import { notificationProofStatus } from "./resident-notifications.js";
const SENDER = "resident-health-guard";
export function guardDeliveryStatus(directory: string, now = Date.now()): {
    status: string;
    checked_at: number | null;
    epoch: string;
    producer_sha256: string | null;
    alerts: {
        request_id: string;
        status: string;
    }[];
    issues: {
        stage: string;
        dispatch_id: string | null;
        alert_due: boolean;
        channel: string;
    }[];
} {
    let epoch = "not_observed";
    try {
        const file = path.join(directory, "delivery.json"), s = fs.lstatSync(file);
        epoch = String(s.mtimeMs);
        if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o077) || s.size > 2000000)
            throw Error();
        const v = JSON.parse(fs.readFileSync(file, "utf8"));
        if (v.schema !== 1 || !Number.isSafeInteger(v.last_checked_at) || v.last_checked_at < 0 || v.last_checked_at * 1000 > now + 5000 ||
            !v.alerts || Array.isArray(v.alerts) || Object.keys(v.alerts).length > 256)
            throw Error();
        const alerts = Object.values(v.alerts).map((a: any) => {
            if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(a.request_id) || !["reserved", "pending", "sending", "sent", "available", "uncertain", "failed", "route_unavailable"].includes(a.status))
                throw Error();
            return { request_id: a.request_id, status: a.status };
        });
        const issues = (v.issues ?? []).map((i: any) => {
            if (!["native_dispatch_unavailable", "native_turn_observation_unconfirmed", "waiting_for_idle_native_turn", "native_USER_unconfirmed", "handling_unconfirmed", "reply_delivery_unconfirmed", "daemon_or_sender_unavailable"].includes(i.stage) || typeof i.alert_due !== "boolean")
                throw Error();
            return { stage: i.stage, dispatch_id: /^[a-f0-9-]{36}$/.test(i.dispatch_id ?? "") ? i.dispatch_id : null, alert_due: i.alert_due, channel: i.channel === "earmark" ? "earmark" : "telegram" };
        });
        return { status: now - v.last_checked_at * 1000 > 60000 ? "stale" : "observed", checked_at: v.last_checked_at * 1000, epoch: String(v.last_checked_at), producer_sha256: typeof v.producer_sha256 === "string" && /^[a-f0-9]{64}$/.test(v.producer_sha256) ? v.producer_sha256 : null, alerts, issues };
    }
    catch {
        return { status: "unknown", checked_at: null, epoch, producer_sha256: null, alerts: [], issues: [] };
    }
}
function publish(file: string, value: unknown): void {
    const dir = path.dirname(file), temp = file + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(value));
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    const d = fs.openSync(dir, "r");
    try {
        fs.fsyncSync(d);
    }
    finally {
        fs.closeSync(d);
    }
}
export function pruneSentinelHistory(store: any, now: number, keep = 32): number {
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(keep) || keep < 0 || keep > 128)
        return 0;
    const eligible = (Object.entries(store.alerts) as [
        string,
        any
    ][]).filter(([key, a]) => key !== store.incident?.key &&
        ["sent", "available"].includes(a.status) && Number.isSafeInteger(a.incident_resolved_at) && a.incident_resolved_at >= 0 && a.incident_resolved_at <= now)
        .sort((a, b) => b[1].incident_resolved_at - a[1].incident_resolved_at || (b[1].last_attempt_at ?? 0) - (a[1].last_attempt_at ?? 0) || a[0].localeCompare(b[0]));
    const needed = Math.max(0, Object.keys(store.alerts).length - 255);
    const retained = Math.max(0, Math.min(keep, eligible.length - needed));
    const removed = eligible.filter(([, a], i) => i >= retained || now - a.incident_resolved_at > 30 * 86400000);
    for (const [key] of removed)
        delete store.alerts[key];
    if (removed.length)
        store.retention = { removed_total: Math.min(Number.MAX_SAFE_INTEGER, (Number.isSafeInteger(store.retention?.removed_total) ? store.retention.removed_total : 0) + removed.length), last_pruned_at: now, policy: "confirmed_resolved_only" };
    return removed.length;
}
export function controllerSentinel(options: {
    directory: string;
    hub: string;
    token: string;
    now?: () => number;
    health?: typeof readResidentHealthGuard;
    request?: typeof fetch;
    channel?: () => "telegram" | "earmark";
    independent?: (payload: unknown) => Promise<Record<string, unknown>>;
}): () => Promise<void> {
    const clock = options.now ?? Date.now, started = clock();
    let busy = false, next = 0;
    return async () => {
        const now = clock();
        if (busy || now < next)
            return;
        next = now + 5000;
        busy = true;
        try {
            const health = (options.health ?? readResidentHealthGuard)({ directory: options.directory, now });
            const checked = Date.parse(health.last_checked_at ?? ""), delivery = guardDeliveryStatus(options.directory, now);
            const httpLive = Number.isFinite(checked) && checked <= now && now - checked <= 60000;
            const stale = health.installed && now - started >= 60000 && (!httpLive || delivery.status !== "observed");
            if (!fs.existsSync(options.directory))
                return;
            const stat = fs.lstatSync(options.directory);
            if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077))
                return;
            const file = path.join(options.directory, "sentinel.json");
            let store: any = { schema: 1, alerts: {} };
            if (fs.existsSync(file)) {
                const st = fs.lstatSync(file);
                if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid?.() || (st.mode & 0o077) || st.size > 2000000)
                    return;
                const saved = JSON.parse(fs.readFileSync(file, "utf8"));
                store = saved.schema === 1 ? saved : saved.key ? { schema: 1, alerts: { [saved.key]: saved } } : null;
                if (!store?.alerts || Array.isArray(store.alerts) || Object.keys(store.alerts).length > 256)
                    return;
            }
            for (const state of Object.values(store.alerts) as any[]) {
                if (typeof state.key !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(state.request_id) ||
                    typeof state.body !== "string" || state.body.length > 3500 || !["reserved", "pending", "sending", "sent", "available", "uncertain", "failed"].includes(state.status) ||
                    !(state.notice_id === null || Number.isSafeInteger(state.notice_id) && state.notice_id > 0 || typeof state.notice_id === "string" && /^ledger-[1-9]\d*$/.test(state.notice_id)))
                    return;
            }
            let changed = false;
            if (store.incident === undefined) {
                const latest = (Object.values(store.alerts) as any[]).sort((a, b) => (b.last_attempt_at ?? 0) - (a.last_attempt_at ?? 0))[0];
                store.incident = { key: latest?.key ?? null, healthy_since: null, last_healthy_at: null };
                changed = true;
            }
            const incident = store.incident;
            if (incident && incident.last_healthy_at === undefined) {
                incident.last_healthy_at = null;
                changed = true;
            }
            if (!incident || typeof incident !== "object" || Array.isArray(incident) ||
                !(incident.key === null || typeof incident.key === "string" && store.alerts[incident.key]) ||
                !(incident.healthy_since === null || Number.isSafeInteger(incident.healthy_since) && incident.healthy_since >= 0) ||
                !(incident.last_healthy_at === null || Number.isSafeInteger(incident.last_healthy_at) && incident.last_healthy_at >= 0))
                return;
            const unresolvedConfirmed = (Object.values(store.alerts) as any[]).some(a => ["sent", "available"].includes(a.status) && !Number.isSafeInteger(a.incident_resolved_at));
            if (httpLive && delivery.status === "observed" && (incident.key !== null || unresolvedConfirmed)) {
                if (incident.healthy_since === null || incident.healthy_since > now || incident.last_healthy_at === null ||
                    incident.last_healthy_at > now || now - incident.last_healthy_at > 30000)
                    incident.healthy_since = now;
                incident.last_healthy_at = now;
                changed = true;
                if (now - incident.healthy_since >= 30000) {
                    for (const a of Object.values(store.alerts) as any[])
                        if (["sent", "available"].includes(a.status) && !Number.isSafeInteger(a.incident_resolved_at))
                            a.incident_resolved_at = now;
                    incident.key = null;
                    incident.healthy_since = null;
                    incident.last_healthy_at = null;
                }
            }
            else if (incident.healthy_since !== null || incident.last_healthy_at !== null) {
                incident.healthy_since = null;
                incident.last_healthy_at = null;
                changed = true;
            }
            if (pruneSentinelHistory(store, now))
                changed = true;
            const capacity = Object.keys(store.alerts).length >= 256;
            if (store.capacity_exhausted !== capacity) {
                store.capacity_exhausted = capacity;
                if (capacity)
                    store.capacity_report = { request_id: randomUUID() };
                changed = true;
            }
            if (stale && incident.key === null && !capacity) {
                const key = "guard-incident:" + randomUUID();
                const digest = createHash("sha256").update("earmark-guard-stale:" + key).digest("hex");
                const detail = "Earmark reliability: an independent-guard heartbeat failure was recorded. Recovery may have progressed. No native session or action was restarted or replayed; inspect current delivery status.";
                const channel = options.channel?.() ?? "telegram";
                store.alerts[key] = { key, request_id: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
                    body: channel === "telegram" ? "⚠️ Resident’s reliability checks need attention." : detail, detail,
                    notice_id: null, status: "reserved", channel };
                incident.key = key;
                changed = true;
            }
            if (changed)
                publish(file, store);
            const fault = capacity ? store.capacity_report : stale && incident.key !== null ? store.alerts[incident.key] : null;
            if (fault) {
                if (!fault.recovery_report) {
                    const digest = createHash("sha256").update("earmark-engineering-v1:" + fault.request_id).digest("hex");
                    fault.recovery_report = { payload: { request_id: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
                            reason: capacity ? "incident_capacity" : "guard_unavailable", incident_key: capacity ? "sentinel-capacity:" + fault.request_id : incident.key,
                            metrics: { observed_at: now, incident_count: Object.keys(store.alerts).length } }, status: "reserved", last_attempt_at: 0 };
                    publish(file, store);
                }
                const report = fault.recovery_report;
                if (report.status !== "ledger_recorded" && now - report.last_attempt_at >= 60000) {
                    report.last_attempt_at = now;
                    publish(file, store);
                    try {
                        const response = await (options.request ?? fetch)(options.hub + "/api/v1/ledger/resident/runtime/recovery-report", { method: "POST", headers: { authorization: "Bearer " + options.token, "content-type": "application/json" }, body: JSON.stringify(report.payload), redirect: "error", signal: AbortSignal.timeout(4000) });
                        const result = await response.json() as any;
                        if (response.ok && result.request_id === report.payload.request_id && result.status === "ledger_recorded" && Number.isSafeInteger(result.ledger_message_id) && result.ledger_message_id > 0) {
                            report.status = "ledger_recorded";
                            report.ledger_message_id = result.ledger_message_id;
                        }
                    }
                    catch { }
                    publish(file, store);
                }
            }
            const pending = (Object.values(store.alerts) as any[]).filter(s => !["sent", "available", "failed"].includes(s.status)).sort((a, b) => (a.last_attempt_at ?? 0) - (b.last_attempt_at ?? 0));
            const state = pending[0];
            if (!state)
                return;
            const request = async (route: string, body?: unknown) => {
                const r = await (options.request ?? fetch)(options.hub + "/api/v1/ledger/resident" + route, { method: body ? "POST" : "GET",
                    headers: { authorization: "Bearer " + options.token, "content-type": "application/json" },
                    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(4000), redirect: "error" });
                if (!r.ok)
                    throw Error("guard_notice_unavailable");
                return await r.json() as any;
            };
            const status = notificationProofStatus;
            const payload = { request_id: state.request_id, body: state.body, delivery_channel: state.channel ?? "telegram" };
            state.last_attempt_at = now;
            publish(file, store);
            if (state.status === "uncertain") {
                if (state.notice_id !== null) {
                    const r = await request("/notify/" + state.notice_id);
                    if (r.id !== state.notice_id)
                        throw Error("notification_identity_changed");
                    const proof = status(r);
                    if (["sent", "available", "failed"].includes(proof)) {
                        state.status = proof;
                        publish(file, store);
                    }
                }
                return;
            }
            try {
                if (state.notice_id === null) {
                    const r = await request("/notify", { from: SENDER, ...payload });
                    if (!(Number.isSafeInteger(r.id) && r.id > 0 || typeof r.id === "string" && /^ledger-[1-9]\d*$/.test(r.id)))
                        throw Error("notice_protocol");
                    state.notice_id = r.id;
                    state.status = status(r);
                    publish(file, store);
                }
                const r = await request("/notify/" + state.notice_id);
                if (r.id !== state.notice_id)
                    throw Error("notification_identity_changed");
                state.status = status(r);
                publish(file, store);
            }
            catch { }
            if (options.independent && !["sent", "available", "uncertain", "failed"].includes(state.status)) {
                const r = await options.independent(payload);
                if (state.notice_id !== null && r.id !== state.notice_id)
                    throw Error("notification_identity_changed");
                state.notice_id = r.id;
                state.status = status(r);
                publish(file, store);
            }
        }
        catch { }
        finally {
            busy = false;
        }
    };
}
