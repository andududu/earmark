const CACHE_PREFIX = "earmark-";
const SHELL = "earmark-shell-v3";
const RECEIPTS = "earmark-receipts-v1";
const PAGE_OWNED = ["earmark-last-known-v1"];
const RECEIPT_URL = "/api/v1/ledger/push/receipt";
const BADGE_URL = "/api/v1/ledger/for-you?state=open&limit=1";
self.addEventListener("install", event => {
    event.waitUntil(caches.open(SHELL).then(cache => cache.addAll(["/", "/manifest.webmanifest", "/favicon.svg"])).catch(() => { }));
    self.skipWaiting();
});
self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        for (const key of await caches.keys())
            if (key.startsWith(CACHE_PREFIX) && key !== SHELL && key !== RECEIPTS && !PAGE_OWNED.includes(key))
                await caches.delete(key);
        await self.clients.claim();
        await flushReceipts();
    })());
});
self.addEventListener("fetch", event => {
    const req = event.request;
    if (req.method !== "GET")
        return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin || url.pathname.startsWith("/api/"))
        return;
    if (req.mode === "navigate") {
        const fresh = (async () => {
            const res = await fetch(req);
            if (await keepShell(res.clone()))
                await announceShell();
            return res;
        })();
        event.respondWith((async () => {
            const cached = await caches.match("/");
            if (cached) {
                event.waitUntil(fresh.catch(() => { }));
                return cached;
            }
            try {
                return await fresh;
            }
            catch {
                return new Response("Earmark is offline. Connect Tailscale and try again.", { status: 503, headers: { "content-type": "text/plain" } });
            }
        })());
        return;
    }
    if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
        event.respondWith((async () => {
            const hit = await caches.match(req);
            if (hit)
                return hit;
            const res = await fetch(req);
            if (res.ok) {
                const cache = await caches.open(SHELL);
                await cache.put(req, res.clone());
                const keys = await cache.keys();
                if (keys.length > 120)
                    await Promise.all(keys.slice(0, keys.length - 100).filter(k => new URL(k.url).pathname.startsWith("/assets/")).map(k => cache.delete(k)));
            }
            return res;
        })());
    }
});
async function syncBadge() {
    const nav = self.navigator;
    if (!nav.setAppBadge)
        return;
    let open = 0;
    try {
        const res = await fetch(BADGE_URL, { cache: "no-store" });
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
async function keepShell(res) {
    if (!res.ok || !(res.headers.get("content-type") || "").includes("text/html"))
        return false;
    const cache = await caches.open(SHELL);
    const old = await cache.match("/");
    const text = await res.text();
    await cache.put("/", new Response(text, { headers: { "content-type": "text/html" } }));
    return !!old && (await old.text()) !== text;
}
let shellNews = null;
const NEWS_MS = 15000;
const entryOf = html => (/<meta name="earmark-build" content="([^"]+)"/.exec(html) || [])[1] || null;
async function announceShell(client) {
    const cached = await (await caches.open(SHELL)).match("/");
    shellNews = { at: Date.now(), entry: cached ? entryOf(await cached.text()) : null };
    const targets = client ? [client] : await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of targets)
        c.postMessage({ type: "earmark:shell-updated", entry: shellNews.entry });
}
async function sendReceipt(rid, kind) {
    try {
        const res = await fetch(RECEIPT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rid, event: kind }), credentials: "omit" });
        if (res.ok || res.status === 404)
            return true;
    }
    catch { }
    return false;
}
async function receipt(rid, kind) {
    if (!rid)
        return;
    if (await sendReceipt(rid, kind))
        return;
    const cache = await caches.open(RECEIPTS);
    await cache.put(`/receipt-queue/${encodeURIComponent(rid)}/${kind}`, new Response(""));
}
async function flushReceipts() {
    const cache = await caches.open(RECEIPTS);
    for (const req of await cache.keys()) {
        const [, , rid, kind] = new URL(req.url).pathname.split("/");
        if (await sendReceipt(decodeURIComponent(rid), kind))
            await cache.delete(req);
    }
}
self.addEventListener("push", event => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    }
    catch {
        data = { body: event.data ? event.data.text() : "" };
    }
    event.waitUntil((async () => {
        await self.registration.showNotification(data.title || "Earmark", {
            body: data.body || "",
            tag: data.tag || undefined,
            icon: "/favicon.svg",
            badge: "/favicon.svg",
            timestamp: Date.parse(data.ts) || Date.now(),
            data: { url: data.url || "#resident", rid: data.rid || null },
        });
        await syncBadge();
        await receipt(data.rid, "shown");
        await flushReceipts();
    })());
});
self.addEventListener("notificationclick", event => {
    event.notification.close();
    const { url, rid } = event.notification.data || {};
    const hash = typeof url === "string" && url.startsWith("#") ? url : "#resident";
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const existing = windows.find(w => new URL(w.url).origin === self.location.origin);
        if (existing) {
            await existing.focus();
            existing.postMessage({ type: "earmark:navigate", hash });
        }
        else
            await self.clients.openWindow("/" + hash);
        await syncBadge();
        await receipt(rid, "opened");
    })());
});
self.addEventListener("message", event => {
    if (event.data && event.data.type === "earmark:flush-receipts")
        event.waitUntil(flushReceipts());
    if (event.data && event.data.type === "earmark:sync-badge")
        event.waitUntil(syncBadge());
    if (event.data && event.data.type === "earmark:hello" && shellNews && Date.now() - shellNews.at < NEWS_MS && event.source)
        event.source.postMessage({ type: "earmark:shell-updated", entry: shellNews.entry });
    if (event.data && event.data.type === "earmark:check-shell")
        event.waitUntil((async () => {
            try {
                if (await keepShell(await fetch("/", { cache: "no-store" })))
                    await announceShell();
            }
            catch { }
            const cached = await (await caches.open(SHELL)).match("/");
            if (event.source)
                event.source.postMessage({ type: "earmark:shell-updated", entry: cached ? entryOf(await cached.text()) : null });
        })());
});
