import type { IconName } from "./components/Icon";
export const PRIMARY_VIEWS = ["Map", "Chats", "Channels", "Wiki", "Operations", "Stats"] as const;
export const SURFACE_VIEWS: readonly PrimaryView[] = ["Wiki", "Operations", "Stats"];
export const OPS_SECTIONS = [
    ["devices", "Devices", "", "laptop"],
    ["jobs", "Scheduled jobs", "", "clock"],
    ["subscriptions", "Subscriptions", "", "pulse"],
    ["doctor", "Doctor", "", "alert"],
    ["guide", "Agent guide", "", "doc"],
] as const satisfies readonly (readonly [
    string,
    string,
    string,
    IconName
])[];
export const STATS_SECTIONS = [
    ["overview", "Overview", "", "chart"],
    ["agents", "Agents", "", "users"],
    ["models", "Models", "", "box"],
    ["devices", "Devices", "", "laptop"],
    ["projects", "Projects", "", "folder"],
] as const satisfies readonly (readonly [
    string,
    string,
    string,
    IconName
])[];
export const SETTINGS_SECTIONS = [
    ["account", "Account", "", "user"],
    ["keys", "Keys", "", "key"],
    ["voice", "Voice", "", "speaker"],
    ["logins", "Logins", "", "box"],
    ["guidelines", "Guidelines", "", "doc"],
    ["guests", "Guests", "", "users"],
    ["privacy", "Privacy", "", "eye"],
    ["data", "Data", "", "folder"],
] as const satisfies readonly (readonly [
    string,
    string,
    string,
    IconName
])[];
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number][0];
export type OwnerNavItem = {
    key: string;
    title: string;
    icon: IconName;
    href: string;
};
export const OWNER_NAV_GROUPS: readonly {
    label: string;
    items: readonly OwnerNavItem[];
}[] = [
    { label: "Settings", items: SETTINGS_SECTIONS.map(([key, title, , icon]) => ({ key: `settings:${key}`, title, icon, href: `#settings/${key}` })) },
    { label: "Operations", items: [...OPS_SECTIONS.map(([key, title, , icon]) => ({ key: `ops:${key}`, title, icon, href: `#operations?section=${key}` })),
            { key: "stats", title: "Stats", icon: "chart", href: "#stats" }] },
];
const SETTINGS_ALIASES: Record<string, SettingsSection> = { connections: "keys", access: "guests" };
export const settingsHref = (section: SettingsSection = "account") => `#settings/${section}`;
function settingsTarget(section: string | null): string {
    if (section === "operations")
        return "#map";
    const key = SETTINGS_ALIASES[section ?? ""] ?? section;
    return settingsHref(SETTINGS_SECTIONS.find(([candidate]) => candidate === key)?.[0]);
}
export function settingsSection(hash: string): SettingsSection | null {
    const match = /^#settings\/([a-z]+)$/.exec(normalizeHash(hash));
    return (match?.[1] as SettingsSection | undefined) ?? null;
}
export type PrimaryView = (typeof PRIMARY_VIEWS)[number];
export const statusRoute = (hash: string) => normalizeHash(hash) === "#status";
let resident = "";
export const residentHandle = () => resident;
const residentListeners = new Set<() => void>();
export function subscribeResidentHandle(listener: () => void) {
    residentListeners.add(listener);
    return () => { residentListeners.delete(listener); };
}
const validHandle = (handle: unknown): handle is string =>
    typeof handle === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(handle);
export function setResidentHandle(handle: unknown): boolean {
    return validHandle(handle) && publishResident(handle);
}
function publishResident(handle: string): boolean {
    if (handle === resident)
        return false;
    resident = handle;
    for (const listener of residentListeners)
        listener();
    return true;
}
let activeLookup: symbol | null = null;
export function resetResidentRouting(): void {
    activeLookup = null;
    publishResident("");
}
export function beginResidentLookup() {
    const ticket = Symbol();
    activeLookup = ticket;
    publishResident("");
    return (profile: unknown): "ready" | "invalid" | "stale" => {
        if (activeLookup !== ticket)
            return "stale";
        activeLookup = null;
        const p = profile as { handle?: unknown; cwd?: unknown } | null;
        if (!p || typeof p !== "object" || Array.isArray(p) ||
            typeof p.cwd !== "string" || !p.cwd.startsWith("/") || p.cwd.includes("\0") ||
            !validHandle(p.handle) || ["human", "earmark", "all"].includes(p.handle)) {
            publishResident("");
            return "invalid";
        }
        setResidentHandle(p.handle);
        return "ready";
    };
}
// Keep the role in links and history. Resolve it only for the current view.
export function navigationHash(hash: string): string {
    return resolveHash(hash, "");
}
export function normalizeHash(hash: string): string {
    return resolveHash(hash, resident);
}
function resolveHash(hash: string, currentHandle: string): string {
    const [raw, query = ""] = hash.replace(/^#/, "").split("?", 2);
    const page = raw.toLowerCase(), params = new URLSearchParams(query);
    if (params.get("owner"))
        return settingsTarget(params.get("owner"));
    params.delete("owner");
    if (page === "settings" || page.startsWith("settings/"))
        return settingsTarget(page.split("/")[1] || params.get("section"));
    const forYouId = page === "for-you" ? params.get("id") : ["", "home", "map"].includes(page) ? params.get("for-you") : null;
    if (page === "for-you" && !params.get("id") && params.get("tab") === "updates") {
        const update = params.get("update") ?? "";
        return forYouHref(undefined, "updates", /^[1-9]\d{0,9}$/.test(update) ? Number(update) : undefined);
    }
    if (page === "for-you" || forYouId !== null)
        return forYouHref(/^[1-9]\d{0,9}$/.test(forYouId ?? "") ? Number(forYouId) : undefined);
    if (page === "status")
        return "#status";
    if (page === "meetings" || page === "meeting")
        return meetingsHref(params.get("id"), params.get("panel") === "1");
    if (page === "guest") {
        const handle = (params.get("handle") ?? "").toLowerCase();
        return `#guest${GUEST_HANDLE.test(handle) ? `?handle=${handle}` : ""}`;
    }
    let target: string;
    if (page === "resident") {
        if (!currentHandle) {
            params.delete("agent");
            return "#resident" + (params.size ? "?" + params.toString() : "");
        }
        target = "chats";
        params.set("agent", currentHandle);
    }
    else if (["chats", "chat", "terminals"].includes(page))
        target = "chats";
    else if (["channels", "messages"].includes(page))
        target = "channels";
    else if (["wiki", "knowledge"].includes(page))
        target = "wiki";
    else if (["operations", "ops", "fleet", "jobs"].includes(page)) {
        target = "operations";
        const section = page === "jobs" ? "jobs" : params.get("section");
        if (section === "checkin" || section === "goals")
            return "#map";
        if (OPS_SECTIONS.some(([key]) => key === section))
            params.set("section", section!);
        else
            params.delete("section");
    }
    else if (page === "stats") {
        target = "stats";
        const section = params.get("section");
        for (const key of [...params.keys()])
            if (key !== "section")
                params.delete(key);
        if (!STATS_SECTIONS.some(([key]) => key === section))
            params.delete("section");
    }
    else if (["", "home", "map"].includes(page)) {
        const view = params.get("view");
        target = view === "chats" || view === "terminals" ? "chats" : view === "messages" ? "channels" : "map";
    }
    else
        return "#map";
    params.delete("view");
    const suffix = params.toString();
    return `#${target}${suffix ? `?${suffix}` : ""}`;
}
export function primaryView(hash: string): PrimaryView {
    const page = normalizeHash(hash).split("?")[0].slice(1);
    return PRIMARY_VIEWS.find(view => view.toLowerCase() === page) || "Map";
}
export function homeView(hash: string): "map" | "terminals" | "messages" {
    const view = primaryView(hash);
    return view === "Chats" ? "terminals" : view === "Channels" ? "messages" : "map";
}
export const chatHref = (handle: string) => `#chats?agent=${encodeURIComponent(handle)}`;
export const chatMessageHref = (handle: string, id: number) => `${chatHref(handle)}&message=${id}`;
export function chatMessageTarget(hash: string, handle: string): number | null {
    if (primaryView(hash) !== "Chats")
        return null;
    const params = new URLSearchParams(normalizeHash(hash).split("?")[1] ?? ""), id = Number(params.get("message"));
    return params.get("agent") === handle && Number.isSafeInteger(id) && id > 0 ? id : null;
}
export const terminalHref = chatHref;
export const messagesHref = (channel?: string) => `#channels${channel ? `?channel=${encodeURIComponent(channel)}` : ""}`;
export const messageHref = (id: number) => `#channels?message=${id}`;
export const assistantCallRoute = (hash: string) => {
    const route = normalizeHash(hash), params = new URLSearchParams(route.split("?")[1]);
    return !!resident && primaryView(route) === "Chats" && params.get("agent") === resident && params.get("call") === "1";
};
const MEETING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const meetingsHref = (id?: string | null, panel = false) => {
    const valid = !!id && MEETING_ID.test(id.toLowerCase());
    return `#meetings${valid ? `?id=${id!.toLowerCase()}${panel ? "&panel=1" : ""}` : ""}`;
};
export function meetingsRoute(hash: string): {
    id: string | null;
    panel: boolean;
} | null {
    const [page, query = ""] = normalizeHash(hash).replace(/^#/, "").split("?");
    if (page !== "meetings")
        return null;
    const params = new URLSearchParams(query);
    return { id: params.get("id"), panel: params.get("panel") === "1" };
}
const GUEST_HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
export function guestRoute(hash: string): {
    handle: string | null;
} | null {
    const [page, query = ""] = normalizeHash(hash).replace(/^#/, "").split("?");
    if (page !== "guest")
        return null;
    return { handle: new URLSearchParams(query).get("handle") };
}
export const guestHref = (handle: string) => `#guest?handle=${encodeURIComponent(handle)}`;
export function forYouRoute(hash: string): {
    id: number | null;
    tab?: "updates";
    update?: number;
} | null {
    const [page, query = ""] = normalizeHash(hash).replace(/^#/, "").split("?");
    if (page !== "for-you")
        return null;
    const id = new URLSearchParams(query).get("id");
    if (!id && new URLSearchParams(query).get("tab") === "updates") {
        const update = Number(new URLSearchParams(query).get("update"));
        return { id: null, tab: "updates", ...(Number.isSafeInteger(update) && update > 0 ? { update } : {}) };
    }
    return { id: id ? Number(id) : null };
}
export const forYouHref = (id?: number, tab?: "updates", update?: number) => `#for-you${id ? `?id=${id}` : tab === "updates" ? `?tab=updates${update ? `&update=${update}` : ""}` : ""}`;
