import type { ResidentStatus } from "./api";
import type { DeviceHealth } from "./opsApi";
import type { PushStatus } from "./pushClient";
export type Tone = "ok" | "warn" | "danger" | "muted";
export interface Row {
    key: string;
    label: string;
    value: string;
    detail?: string;
    tone: Tone;
    href: string;
}
export function assistantRow(s: ResidentStatus): Row {
    const p = s.profile;
    if (!p.enabled)
        return { key: "assistant", label: p.name || "Resident", value: "Paused", tone: "muted", href: "#resident" };
    if (p.last_error)
        return { key: "assistant", label: p.name, value: "Needs a look", detail: p.last_error, tone: "danger", href: "#resident" };
    const stuck = s.outbox.failed + s.outbox.uncertain;
    if (stuck)
        return { key: "assistant", label: p.name, value: s.pending_requests ? `${s.pending_requests} waiting` : "Idle",
            detail: `${stuck} Telegram ${stuck === 1 ? "delivery needs" : "deliveries need"} a look`, tone: "warn", href: "#resident" };
    return { key: "assistant", label: p.name, value: s.pending_requests ? `${s.pending_requests} waiting` : "Idle", tone: s.pending_requests ? "warn" : "ok", href: "#resident" };
}
export function devicesRow(devices: DeviceHealth[]): Row {
    const offline = devices.filter(d => !d.online), failing = devices.filter(d => d.online && (d.check?.failed ?? 0) > 0), behind = devices.filter(d => d.online && d.drift.state !== "current" && d.drift.state !== "unknown");
    const names = (list: DeviceHealth[]) => list.map(d => d.machine).join(", ");
    if (!devices.length)
        return { key: "devices", label: "Devices", value: "None reporting", tone: "muted", href: "#operations?section=devices" };
    if (offline.length)
        return { key: "devices", label: "Devices", value: `${offline.length} offline`, detail: names(offline), tone: "danger", href: "#operations?section=devices" };
    if (failing.length)
        return { key: "devices", label: "Devices", value: `${failing.length} failing checks`, detail: names(failing), tone: "warn", href: "#operations?section=devices" };
    if (behind.length)
        return { key: "devices", label: "Devices", value: `${devices.length} online`, detail: `Update pending: ${names(behind)}`, tone: "warn", href: "#operations?section=devices" };
    return { key: "devices", label: "Devices", value: `${devices.length} online`, tone: "ok", href: "#operations?section=devices" };
}
export function pushRow(s: PushStatus): Row {
    const active = s.subscriptions.filter(d => d.active), failing = active.filter(d => d.failures > 0);
    const href = "#settings/account";
    if (!s.enabled)
        return { key: "push", label: "Notifications", value: "Telegram only", detail: "App notifications are not enabled on this hub", tone: "muted", href };
    if (!active.length)
        return { key: "push", label: "Notifications", value: "No devices", detail: "Turn them on in Settings", tone: "warn", href };
    if (failing.length)
        return { key: "push", label: "Notifications", value: `${failing.length} failing`, detail: failing.map(d => d.label || d.service).join(", "), tone: "danger", href };
    const last = active.map(d => d.last_success_at).filter(Boolean).sort().pop();
    return { key: "push", label: "Notifications", value: `${active.length} ${active.length === 1 ? "device" : "devices"}`,
        detail: last ? `Last delivered ${new Date(last).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : undefined, tone: "ok", href };
}
export type Read<T> = {
    state: "ok";
    v: T;
} | {
    state: "missing";
} | {
    state: "failed";
    stale?: T;
};
type ForYouList = {
    questions?: {
        urgent: boolean;
    }[];
    open?: number;
};
export function forYouRow(list: ForYouList): Row {
    const listed = list.questions ?? [], urgent = listed.filter(q => q.urgent).length;
    const count = typeof list.open === "number" ? list.open : listed.length;
    return { key: "for-you", label: "For you", value: count ? `${count} open` : "Nothing waiting",
        detail: urgent ? `${urgent} urgent` : undefined, tone: urgent ? "danger" : count ? "warn" : "ok", href: "#for-you" };
}
const missing = (key: string, label: string, href: string): Row => ({ key, label, value: "Not on this hub", tone: "muted", href });
const failed = (key: string, label: string, href: string): Row => ({ key, label, value: "Couldn't load", tone: "danger", href });
const safely = (build: () => Row, fallback: Row): Row => { try {
    return build();
}
catch {
    return fallback;
} };
export function statusRows(r: {
    assistant: Read<ResidentStatus>;
    forYou: Read<ForYouList>;
    devices: Read<{
        devices: DeviceHealth[];
    }>;
    push: Read<PushStatus>;
}): {
    rows: Row[];
    loaded: number;
    failed: number;
} {
    const rows: Row[] = [];
    const assistant = r.assistant;
    rows.push(assistant.state === "ok" ? safely(() => assistantRow(assistant.v), failed("assistant", "Resident", "#resident")) : r.assistant.state === "missing" ? missing("assistant", "Resident", "#resident") : failed("assistant", "Resident", "#resident"));
    const fy = r.forYou;
    if (fy.state === "ok")
        rows.push(safely(() => forYouRow(fy.v), failed("for-you", "For you", "#for-you")));
    else if (r.forYou.state === "failed")
        rows.push(failed("for-you", "For you", "#for-you"));
    const dHref = "#operations?section=devices";
    const dev = r.devices;
    if (dev.state === "ok")
        rows.push(safely(() => devicesRow(dev.v.devices), failed("devices", "Devices", dHref)));
    else if (dev.state === "missing")
        rows.push(missing("devices", "Devices", dHref));
    else {
        const stale = dev.stale;
        rows.push(stale ? safely(() => {
            const last = devicesRow(stale.devices);
            return { ...last, value: "Couldn't refresh", detail: `Last read: ${last.value}${last.detail ? `, ${last.detail}` : ""}`, tone: "warn" };
        }, failed("devices", "Devices", dHref)) : failed("devices", "Devices", dHref));
    }
    const push = r.push;
    rows.push(push.state === "ok" ? safely(() => pushRow(push.v), failed("push", "Notifications", "#settings/account")) : r.push.state === "missing" ? missing("push", "Notifications", "#settings/account") : failed("push", "Notifications", "#settings/account"));
    const all = [r.assistant, r.forYou, r.devices, r.push];
    return { rows, loaded: all.filter(x => x.state === "ok").length, failed: all.filter(x => x.state === "failed").length };
}
