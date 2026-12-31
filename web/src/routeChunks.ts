import { lazy } from "react";
import { normalizeHash, primaryView, settingsSection, forYouRoute, guestRoute, meetingsRoute, statusRoute, homeView } from "./homeRoute";
const loaders = {
    chats: () => import("./pages/ChatWorkspace"),
    messages: () => import("./pages/Messages"),
    wiki: () => import("./pages/Knowledge"),
    operations: () => import("./pages/Operations"),
    stats: () => import("./pages/Stats"),
    settings: () => import("./pages/Settings"),
    status: () => import("./pages/PhoneStatus"),
    forYou: () => import("./pages/ForYouPage"),
    guest: () => import("./pages/GuestChat"),
    meetings: () => import("./pages/Meetings"),
} as const;
export type RouteChunk = keyof typeof loaders;
const started = new Map<RouteChunk, Promise<unknown>>();
export function prefetchChunk(name: RouteChunk): Promise<unknown> {
    let p = started.get(name);
    if (!p) {
        p = loaders[name]().catch(e => { started.delete(name); throw e; });
        started.set(name, p);
    }
    return p;
}
function chunkFor(hash: string): RouteChunk | null {
    const route = normalizeHash(hash);
    if (settingsSection(route))
        return "settings";
    if (statusRoute(route))
        return "status";
    if (forYouRoute(route))
        return "forYou";
    if (guestRoute(route))
        return "guest";
    if (meetingsRoute(route))
        return "meetings";
    const view = primaryView(route);
    if (view === "Wiki")
        return "wiki";
    if (view === "Operations")
        return "operations";
    if (view === "Stats")
        return "stats";
    const home = homeView(route);
    return home === "terminals" ? "chats" : home === "messages" ? "messages" : null;
}
export function prefetchHref(href: string | null | undefined) {
    const name = href ? chunkFor(href) : null;
    if (name)
        void prefetchChunk(name).catch(() => { });
}
const saveData = () => !!(navigator as Navigator & {
    connection?: {
        saveData?: boolean;
    };
}).connection?.saveData;
const idle = (fn: () => void) => ("requestIdleCallback" in window ? window.requestIdleCallback(fn, { timeout: 3000 }) : setTimeout(fn, 1200));
let idleStarted = false;
export function prefetchIdle(order: RouteChunk[] = ["chats", "forYou", "messages", "wiki", "operations", "stats", "settings"]) {
    if (idleStarted || saveData())
        return;
    idleStarted = true;
    const queue = [...order];
    const next = () => { const name = queue.shift(); if (name)
        idle(() => void prefetchChunk(name).catch(() => { }).finally(next)); };
    setTimeout(next, 1500);
}
export const prefetchHandlers = (href: string, warm?: () => void) => {
    const go = () => { prefetchHref(href); warm?.(); };
    return { onPointerEnter: go, onTouchStart: go, onFocus: go };
};
function reloadOnce(error: unknown): never {
    let last = 0;
    try {
        last = Number(sessionStorage.getItem("earmark.chunkReload")) || 0;
    }
    catch { }
    if (Date.now() - last > 60000) {
        try {
            sessionStorage.setItem("earmark.chunkReload", String(Date.now()));
        }
        catch { }
        window.location.reload();
    }
    throw error;
}
const load = <M,>(name: RouteChunk): Promise<M> => (prefetchChunk(name) as Promise<M>).catch(reloadOnce);
export const LazyChats = lazy(() => load<typeof import("./pages/ChatWorkspace")>("chats"));
export const LazyMessages = lazy(() => load<typeof import("./pages/Messages")>("messages"));
export const LazyKnowledge = lazy(() => load<typeof import("./pages/Knowledge")>("wiki"));
export const LazyOperations = lazy(() => load<typeof import("./pages/Operations")>("operations"));
export const LazyStats = lazy(() => load<typeof import("./pages/Stats")>("stats"));
export const LazySettings = lazy(() => load<typeof import("./pages/Settings")>("settings"));
export const LazyPhoneStatus = lazy(() => load<typeof import("./pages/PhoneStatus")>("status"));
export const LazyForYouPage = lazy(() => load<typeof import("./pages/ForYouPage")>("forYou"));
export const LazyGuestChat = lazy(() => load<typeof import("./pages/GuestChat")>("guest"));
export const LazyMeetings = lazy(() => load<typeof import("./pages/Meetings")>("meetings"));
