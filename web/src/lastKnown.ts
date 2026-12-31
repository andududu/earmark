const STORE = "earmark-last-known-v1";
const PERSISTABLE = [
    "/api/v1/ledger/agents",
    "/api/v1/ledger/statuses",
    "/api/v1/ledger/conversations",
    "/api/v1/ledger/messages",
    "/api/v1/ledger/channels",
    "/api/v1/ledger/knowledge/pages",
    "/api/v1/ledger/knowledge/spaces",
    "/api/v1/ledger/knowledge/activity",
    "/api/v1/machines",
];
const WRITE_EVERY_MS = 20000;
const usable = () => typeof caches !== "undefined" && window.isSecureContext;
const keyUrl = (url: string) => new URL(url, location.origin).pathname + new URL(url, location.origin).search;
export const persistable = (url: string) => PERSISTABLE.some(p => keyUrl(url).startsWith(p));
let purged = true;
const written = new Map<string, number>();
function withoutPrivate(value: unknown): unknown {
    if (Array.isArray(value))
        return value.filter(v => !(v && typeof v === "object" && (v as {
            incognito?: unknown;
        }).incognito)).map(withoutPrivate);
    if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutPrivate(v)]));
    return value;
}
export function storableBody(text: string): string | null {
    if (text.includes('"csrf'))
        return null;
    let kept: string;
    try {
        kept = text.includes("incognito") ? JSON.stringify(withoutPrivate(JSON.parse(text))) : text;
    }
    catch {
        return null;
    }
    return /incognito-[0-9a-f]{16}|incognito-chats/.test(kept) ? null : kept;
}
export function rememberResponse(url: string, headers: Headers, text: string) {
    if (purged || !usable() || !persistable(url))
        return;
    if (/no-store/i.test(headers.get("cache-control") ?? ""))
        return;
    const key = keyUrl(url), now = Date.now();
    if (now - (written.get(key) ?? 0) < WRITE_EVERY_MS)
        return;
    const body = storableBody(text);
    if (body === null)
        return;
    written.set(key, now);
    void caches.open(STORE).then(store => store.put(key, new Response(body, { headers: { "content-type": "application/json", "x-earmark-saved-at": String(now) } }))).catch(() => { });
}
export async function lastKnownJson<T>(url: string): Promise<{
    data: T;
    at: number;
} | undefined> {
    if (purged || !usable() || !persistable(url))
        return undefined;
    try {
        const hit = await (await caches.open(STORE)).match(keyUrl(url));
        if (!hit)
            return undefined;
        return { data: await hit.json() as T, at: Number(hit.headers.get("x-earmark-saved-at")) || 0 };
    }
    catch {
        return undefined;
    }
}
export function purgeLastKnown() {
    purged = true;
    written.clear();
    if (typeof caches !== "undefined")
        void caches.delete(STORE).catch(() => { });
}
export function allowLastKnown() { purged = false; }
export function readList<T>(value: T[] | undefined, what: string): T[] {
    if (!Array.isArray(value))
        throw new Error(`The hub answered the ${what} read with something this page can't read.`);
    return value;
}
