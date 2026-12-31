import { NO_WINDOW, providerForHarness, subscriptionAvailabilityForTarget, type DeviceStatus, type SubscriptionAvailability, type WindowStatus } from "./subscription-usage.js";
export type RoutingAvailability = Omit<SubscriptionAvailability, "reason"> & {
    reason: SubscriptionAvailability["reason"] | "pool_scope_unknown";
};
export function sharedAvailabilityForTarget(devices: DeviceStatus[], lane: {
    machine: string;
    harness: string;
}): RoutingAvailability {
    const own = subscriptionAvailabilityForTarget(devices, { handle: "", machine: lane.machine, machineId: null, harness: lane.harness });
    if (!own.eligible)
        return own;
    const provider = providerForHarness(lane.harness);
    const target = devices.find(d => d.machine === lane.machine && d.provider === provider);
    const ref = known(target);
    if (!target || !ref)
        return { eligible: false, reason: "declaration_unknown", observedAt: own.observedAt };
    const pressured = (w: WindowStatus) => w.reason !== "reset_passed" && (w.state === "exhausted" || w.state === "warning");
    const refuse = (reason: RoutingAvailability["reason"]): RoutingAvailability => ({ eligible: false, reason, observedAt: own.observedAt, ...(own.partial ? { partial: true } : {}) });
    for (const peer of devices) {
        if (peer === target || peer.provider !== provider || signedIn(peer) !== ref)
            continue;
        const blocked = peer.limit_reached || peer.usage_permission === "blocked";
        const shared = blocked || peer.windows.some(w => {
            if (!pressured(w))
                return false;
            const mine = target.windows.find(t => t.bucket_id === w.bucket_id);
            return !mine || sameInstance(mine, w);
        });
        if (!shared)
            continue;
        const a = target.account.scope, b = peer.account.scope;
        if (a && b && a !== b)
            continue;
        return refuse(a && b ? "window_pressure" : "pool_scope_unknown");
    }
    return own;
}
function sameInstance(a: WindowStatus, b: WindowStatus): boolean {
    if ((a.resets_at ?? NO_WINDOW) === (b.resets_at ?? NO_WINDOW) || !a.resets_at || !b.resets_at)
        return true;
    const ta = Date.parse(a.resets_at), tb = Date.parse(b.resets_at);
    if (!Number.isFinite(ta) || !Number.isFinite(tb))
        return true;
    if (!a.window_minutes || !b.window_minutes || a.window_minutes !== b.window_minutes || a.window_minutes <= 0)
        return true;
    return Math.abs(ta - tb) < a.window_minutes * 60000 / 2;
}
function signedIn(d: DeviceStatus): string | null {
    if (!d.identity_attributed || !d.account.alias)
        return null;
    return d.account.observed_account_ref ?? (d.account.agreement === "agreed" ? d.account.ref : null);
}
function known(d: DeviceStatus | undefined): string | null {
    return d && d.account.agreement === "agreed" && d.identity_attributed && d.account.alias && d.account.ref ? d.account.ref : null;
}
export function routingBinding(devices: DeviceStatus[], lane: {
    machine: string;
    harness: string;
}): {
    accountRef: string | null;
    epoch: number | null;
    accountFingerprint: string | null;
} {
    const none = { accountRef: null, epoch: null, accountFingerprint: null };
    const provider = providerForHarness(lane.harness);
    const d = devices.find(x => x.machine === lane.machine && x.provider === provider);
    const ref = known(d);
    if (!d || !ref || d.account.declared_epoch === null || d.epoch_state !== "current" || !d.account_fingerprint)
        return none;
    return { accountRef: ref, epoch: d.account.declared_epoch, accountFingerprint: d.account_fingerprint };
}
