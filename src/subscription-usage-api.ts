import type { Hono } from "hono";
import type { DB } from "./db.js";
import { HARNESS, PROVIDERS, REGISTRY_VENDOR, acceptReports, agentAccountAliases, accountSightings, compactStatus, deviceStatuses, initSubscriptionUsage, listAlerts, runSubscriptionUsageAlertPass, type AccountRegistry, type DeviceStatus, type SubscriptionPolicy, } from "./subscription-usage.js";
import { declaredAccounts, loginNotExpected, ownerAlertConfig } from "./subscription-owner-alerts.js";
import { machinePlatforms, subscriptionRunbook } from "./subscription-runbook.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export function laneEpochsFor(registry: AccountRegistry | undefined, machine: string): Array<{
    provider: (typeof PROVIDERS)[number];
    harness: string;
    epoch: number | null;
}> {
    return PROVIDERS.map((provider) => {
        let epoch: number | null = null;
        try {
            const resolved = registry?.resolveAccountRef({ machine, harness: HARNESS[provider],
                provider: REGISTRY_VENDOR[provider], observedAlias: null });
            const declared = resolved?.declared;
            epoch = declared && Number.isSafeInteger(declared.epoch) ? declared.epoch : null;
        }
        catch {
            epoch = null;
        }
        return { provider, harness: HARNESS[provider], epoch };
    });
}
const BODY_MAX = 64 * 1024;
async function boundedBody(c: any): Promise<string | null> {
    const declared = Number(c.req.header("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > BODY_MAX)
        return null;
    const stream = c.req.raw.body as ReadableStream<Uint8Array> | null;
    if (!stream)
        return "";
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            total += value.byteLength;
            if (total > BODY_MAX) {
                try {
                    await reader.cancel();
                }
                catch {
                }
                return null;
            }
            chunks.push(Buffer.from(value));
        }
    }
    catch {
        return null;
    }
    return Buffer.concat(chunks).toString("utf8");
}
export function mountSubscriptionUsage(app: Hono, db: DB, auth: Auth, opts: {
    policy?: SubscriptionPolicy;
    registry?: AccountRegistry;
    subscriptionAlerts?: Record<string, unknown>;
} = {}): void {
    initSubscriptionUsage(db);
    const policy = opts.policy;
    const registry = opts.registry;
    const alertPolicy = ownerAlertConfig(opts.subscriptionAlerts);
    const redact = (d: DeviceStatus): DeviceStatus => ({
        ...d,
        account_fingerprint: null,
        reset_credits: null,
        account: { ...d.account, alias: null, scope: null, label: null, agent_label: null, identity_source: null, identity_observed_at: null,
            changed_at: null, previous_alias: null, ref: null, association_id: null, declared_epoch: null, declared_state: null,
            declared_status: null, observed_account_ref: null, agreement: null, agreement_reason: null, mismatch: false },
    });
    app.post("/api/v1/ledger/subscription-usage/report", async (c) => {
        const before = auth(c);
        if (!before.ok || !before.machine)
            return c.json({ error: "subscription-usage: machine token required" }, 401);
        const raw = await boundedBody(c);
        if (raw === null)
            return c.json({ error: "subscription-usage: report body too large" }, 413);
        let body: any;
        try {
            body = JSON.parse(raw);
        }
        catch {
            return c.json({ error: "subscription-usage: JSON body required" }, 400);
        }
        const a = auth(c);
        if (!a.ok || !a.machine || a.machine !== before.machine)
            return c.json({ error: "subscription-usage: machine token required" }, 401);
        const reports = Array.isArray(body?.reports) ? body.reports : null;
        if (!reports)
            return c.json({ error: "subscription-usage: reports[] required" }, 400);
        const result = acceptReports(db, a.machine, reports);
        if (result.accepted === 0 && result.rejected > 0 && result.superseded === 0)
            return c.json({ error: "subscription-usage: no valid report in batch", ...result }, 400);
        const pass = runSubscriptionUsageAlertPass(db, { policy, registry });
        return c.json({ machine: a.machine, ...result, raised: pass.raised.length, delivered: pass.delivered.length });
    });
    app.get("/api/v1/ledger/subscription-usage", (c) => {
        const a = auth(c);
        if (!a.ok)
            return c.json({ error: "subscription-usage: bearer machine token or basic auth required" }, 401);
        const now = Date.now();
        const all = deviceStatuses(db, now, policy, registry);
        const aliases = a.machine ? null : agentAccountAliases(db);
        const devices = a.machine ? all.map((d) => (d.machine === a.machine ? d : redact(d)))
            : all.map((d) => ({ ...d, account: { ...d.account, agent_alias: aliases!.get(`${d.machine}:${d.provider}`) ?? null } }));
        const alerts = listAlerts(db, { state: "open", limit: 50 }).filter((x) => !a.machine || x.machine === a.machine);
        const sightings = accountSightings(db, a.machine ? { machine: a.machine } : {});
        return c.json({
            now: new Date(now).toISOString(),
            scope: a.machine ? { view: "machine", machine: a.machine } : { view: "operator", machine: null },
            devices: devices.map(d => loginNotExpected(alertPolicy, d) ? { ...d, login_not_expected: true } : d),
            compact: compactStatus(devices),
            alerts,
            sightings,
        });
    });
    app.get("/api/v1/ledger/subscription-usage/context", (c) => {
        const a = auth(c);
        if (!a.ok || !a.machine)
            return c.json({ error: "subscription-usage: machine token required" }, 401);
        return c.json({ machine: a.machine, lanes: laneEpochsFor(registry, a.machine) });
    });
    app.get("/api/v1/ledger/subscription-usage/runbook", (c) => {
        const a = auth(c);
        if (!a.ok)
            return c.json({ error: "subscription-usage: bearer machine token or basic auth required" }, 401);
        const all = deviceStatuses(db, Date.now(), policy, registry);
        const devices = a.machine ? all.map((d) => (d.machine === a.machine ? d : redact(d))) : all;
        const accounts = a.machine ? [] : declaredAccounts(db);
        return c.json(subscriptionRunbook(devices, accounts, machinePlatforms(db), { operator: !a.machine }));
    });
    app.get("/api/v1/ledger/subscription-usage/alerts", (c) => {
        const a = auth(c);
        if (!a.ok)
            return c.json({ error: "subscription-usage: bearer machine token or basic auth required" }, 401);
        const state = c.req.query("state") === "all" ? "all" : "open";
        const limit = Number(c.req.query("limit") ?? 50);
        const rows = listAlerts(db, { state, limit: Number.isFinite(limit) ? limit : 50 });
        return c.json({ alerts: rows.filter((x) => !a.machine || x.machine === a.machine), state });
    });
}
