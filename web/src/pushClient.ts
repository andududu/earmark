import { ownerRequest, SettingsError } from "./settingsApi";
export type PushCategory = "assistant_reply" | "assistant_progress" | "alert" | "for_you" | "digest" | "agent_message" | "agent_files" | "test";
export interface PushStatus {
    enabled: boolean;
    routing: "telegram" | "both" | "app_first" | "app";
    categories: Record<PushCategory, boolean>;
    quiet: {
        start: string;
        end: string;
        timeZone: string;
    };
    quiet_now: boolean;
    previews: boolean;
    vapid_public_key: string | null;
    vault_available: boolean;
    subscriptions: {
        id: number;
        label: string;
        service: string;
        created_at: string;
        last_success_at: string | null;
        failures: number;
        last_error: string | null;
        active: boolean;
    }[];
    readiness: {
        window_days: number;
        app: {
            accepted: number;
            shown: number;
            opened: number;
            failed: number;
            shown_rate: number | null;
        };
        telegram: {
            accepted: number;
            failed: number;
        };
        ready_for_app_first: boolean;
    };
    csrf_token: string;
}
const BASE = "/api/v1/ledger/push";
const request = <T>(path: string, method = "GET", body?: unknown, csrf?: string) => ownerRequest<T>(path, method, body, csrf, BASE);
export function isPushStatus(s: unknown): s is PushStatus {
    const v = s as PushStatus | null;
    return !!v && typeof v === "object" && typeof v.enabled === "boolean" && typeof v.routing === "string"
        && !!v.categories && typeof v.categories === "object" && !!v.quiet && typeof v.quiet.start === "string"
        && typeof v.quiet.end === "string" && typeof v.quiet.timeZone === "string" && Array.isArray(v.subscriptions)
        && typeof v.csrf_token === "string";
}
export const pushApi = {
    status: async () => {
        const s = await request<unknown>("");
        if (!isPushStatus(s))
            throw new SettingsError(503, { error: "Notification status is unavailable on this hub." });
        return s;
    },
    vapid: (csrf: string) => request<{
        vapid_public_key: string;
    }>("/vapid", "POST", {}, csrf),
    subscribe: (subscription: PushSubscriptionJSON, label: string, csrf: string) => request<{
        id: number;
    }>("/subscriptions", "POST", { subscription, label }, csrf),
    unsubscribe: (endpoint: string, csrf: string) => request<{
        removed: number;
    }>("/subscriptions", "DELETE", { endpoint }, csrf),
    test: (csrf: string) => request<{
        queued: number;
    }>("/test", "POST", {}, csrf),
};
export async function syncAppBadge(nav: {
    setAppBadge?: (n: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
} = navigator, get: typeof fetch = fetch): Promise<void> {
    if (!nav.setAppBadge || !nav.clearAppBadge)
        return;
    let open = 0;
    try {
        const res = await get("/api/v1/ledger/for-you?state=open&limit=1", { cache: "no-store" });
        const body = res.ok ? await res.json() : null;
        if (body && Number.isSafeInteger(body.open) && body.open > 0)
            open = body.open;
    }
    catch { }
    try {
        await (open > 0 ? nav.setAppBadge(open) : nav.clearAppBadge());
    }
    catch { }
}
export function registerServiceWorker(): void {
    if (!("serviceWorker" in navigator) || !window.isSecureContext)
        return;
    navigator.serviceWorker.addEventListener("message", event => {
        const data = event.data as {
            type?: string;
            hash?: string;
        } | null;
        if (data?.type === "earmark:navigate" && typeof data.hash === "string" && data.hash.startsWith("#"))
            window.location.hash = data.hash;
    });
    const sync = () => { if (document.visibilityState === "visible")
        void syncAppBadge(); };
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("hashchange", sync);
    sync();
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("/sw.js", { scope: "/" })
            .then(reg => reg.active?.postMessage({ type: "earmark:flush-receipts" }))
            .catch(() => { });
    }, { once: true });
}
export const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || (navigator as {
    standalone?: boolean;
}).standalone === true;
export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export function pushSupport(): {
    ok: true;
} | {
    ok: false;
    reason: string;
} {
    if (!window.isSecureContext || !("serviceWorker" in navigator))
        return { ok: false, reason: "Open Earmark from its https address." };
    if (isIos() && !isStandalone())
        return { ok: false, reason: "On iPhone: Share → Add to Home Screen, then open Earmark from the Home Screen." };
    if (!("PushManager" in window) || !("Notification" in window))
        return { ok: false, reason: "This browser has no web notifications." };
    return { ok: true };
}
const toKey = (b64: string) => {
    const raw = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
};
export function deviceLabel(): string {
    const ua = navigator.userAgent;
    const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ? "iPad"
        : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Browser";
    return isStandalone() ? `${device} (app)` : `${device} (browser)`;
}
export async function currentSubscription(): Promise<PushSubscription | null> {
    if (!("serviceWorker" in navigator))
        return null;
    const reg = await navigator.serviceWorker.getRegistration("/");
    return reg ? reg.pushManager.getSubscription() : null;
}
export async function enablePush(csrf: string): Promise<void> {
    const permission = await Notification.requestPermission();
    if (permission !== "granted")
        throw new Error(permission === "denied" ? "Notifications are blocked. Allow them in Settings → Notifications → Earmark." : "Notifications were not allowed.");
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    const { vapid_public_key } = await pushApi.vapid(csrf);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options.applicationServerKey) {
        const current = new Uint8Array(sub.options.applicationServerKey);
        const wanted = toKey(vapid_public_key);
        if (current.length !== wanted.length || current.some((v, i) => v !== wanted[i])) {
            await sub.unsubscribe();
            sub = null;
        }
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toKey(vapid_public_key) });
    await pushApi.subscribe(sub.toJSON(), deviceLabel(), csrf);
}
export async function disablePush(csrf: string): Promise<void> {
    const sub = await currentSubscription();
    if (!sub)
        return;
    await pushApi.unsubscribe(sub.endpoint, csrf);
    await sub.unsubscribe();
}
