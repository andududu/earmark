import type { ChatEntry } from "../../src/agent-chat";
import type { LedgerAgent, LedgerMessage, OwnerWake } from "./api";
import type { ChatRow } from "./components/AgentChatMessage";
export type Preloaded = {
    entries: ChatEntry[];
    before: number | null;
    mail: LedgerMessage[] | null;
    at: number;
    complete?: boolean;
    rows?: ChatRow[];
    wakes?: OwnerWake[] | null;
    scroll?: {
        top: number;
        pinned: boolean;
    };
};
export const PRELOAD = { hoverDelay: 200, viewDelay: 600, warmDelay: 1000, warm: 24, maxAge: 30 * 60000, fresh: 5 * 60000, size: 40, concurrent: 3, timeout: 10000 };
const cache = new Map<string, Preloaded>();
const keyOf = (agent: Pick<LedgerAgent, "handle" | "session_uuid">) => `${agent.handle}:${agent.session_uuid ?? ""}`;
const cacheable = (agent: LedgerAgent) => !agent.incognito && !!agent.session_uuid;
export function preloaded(agent: LedgerAgent, now = Date.now()): Preloaded | undefined {
    if (!cacheable(agent))
        return undefined;
    const key = keyOf(agent), hit = cache.get(key);
    if (!hit)
        return undefined;
    if (now - hit.at > PRELOAD.maxAge) {
        cache.delete(key);
        return undefined;
    }
    cache.delete(key);
    cache.set(key, hit);
    return hit;
}
export const preloadKeys = () => [...cache.keys()];
export function remember(agent: LedgerAgent, patch: Partial<Omit<Preloaded, "at">>, now = Date.now()) {
    if (!cacheable(agent))
        return;
    const key = keyOf(agent), old = cache.get(key);
    cache.delete(key);
    const content = Object.keys(patch).some(field => field !== "scroll");
    const stale = "mail" in patch && !("rows" in patch) ? { rows: undefined } : {};
    cache.set(key, { entries: [], before: null, mail: null, ...old, ...stale, ...(content ? { complete: false } : {}), ...patch, at: content || !old ? now : old.at });
    while (cache.size > PRELOAD.size)
        cache.delete(cache.keys().next().value!);
}
export function forgetPreloads() { cache.clear(); }
export const conversationMailUrl = (handle: string) => `/api/v1/ledger/messages?${new URLSearchParams({ peer: handle, participant: "human", view: "conversation" })}`;
type Socket = Pick<WebSocket, "close"> & {
    onmessage: ((e: {
        data: string;
    }) => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
};
export type PreloadDeps = {
    socket: (url: string) => Socket;
    fetch: typeof fetch;
    running: (agent: LedgerAgent) => boolean;
    wakeable?: (agent: LedgerAgent) => boolean;
};
export const ownerWakesUrl = (handle: string) => `/api/v1/ledger/agents/${encodeURIComponent(handle)}/owner-wakes`;
export function preloadChat(agent: LedgerAgent, deps: PreloadDeps, done: () => void = () => { }): () => void {
    if (!cacheable(agent)) {
        done();
        return () => { };
    }
    let finished = false, socket: Socket | null = null, pendingParts = 0;
    const controller = new AbortController();
    const timer = setTimeout(() => abort(), PRELOAD.timeout);
    const part = () => { if (--pendingParts <= 0) {
        if (!finished)
            remember(agent, { complete: true });
        finish();
    } };
    const finish = () => { if (finished)
        return; finished = true; clearTimeout(timer); try {
        socket?.close();
    }
    catch { } socket = null; done(); };
    const abort = () => { if (finished)
        return; controller.abort(); finish(); };
    pendingParts++;
    deps.fetch(conversationMailUrl(agent.handle), { credentials: "same-origin", cache: "no-store", signal: controller.signal })
        .then(r => r.ok ? r.json() as Promise<LedgerMessage[]> : null)
        .then(mail => { if (!finished && Array.isArray(mail))
        remember(agent, { mail }); })
        .catch(() => { })
        .finally(part);
    if (deps.wakeable?.(agent)) {
        pendingParts++;
        deps.fetch(ownerWakesUrl(agent.handle), { credentials: "same-origin", cache: "no-store", signal: controller.signal })
            .then(r => r.ok ? r.json() as Promise<{
            wakes?: OwnerWake[];
        }> : null)
            .then(body => { if (!finished && Array.isArray(body?.wakes))
            remember(agent, { wakes: body!.wakes }); })
            .catch(() => { })
            .finally(part);
    }
    if (deps.running(agent)) {
        pendingParts++;
        const url = new URL(`/api/v1/chats/agent/${encodeURIComponent(agent.handle)}`, location.href);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        try {
            const ws = socket = deps.socket(url.toString());
            let counted = false;
            const settle = () => { if (!counted) {
                counted = true;
                part();
            } };
            ws.onmessage = e => {
                let msg: any;
                try {
                    msg = JSON.parse(e.data);
                }
                catch {
                    return;
                }
                if (counted)
                    return;
                if (msg?.type === "ready" && msg.history) {
                    try {
                        ws.close();
                    }
                    catch { }
                    settle();
                    return;
                }
                if (msg?.type !== "chat-page" || msg.older || !Array.isArray(msg.page?.entries))
                    return;
                if (!finished)
                    remember(agent, { entries: msg.page.entries, before: msg.page.before ?? null });
                try {
                    ws.close();
                }
                catch { }
                settle();
            };
            ws.onclose = settle;
            ws.onerror = settle;
        }
        catch {
            part();
        }
    }
    return abort;
}
export function preloadQueue(start: (agent: LedgerAgent, done: () => void) => () => void, limit = PRELOAD.concurrent) {
    const running = new Map<string, () => void>(), waiting = new Map<string, LedgerAgent>();
    const pump = () => {
        for (const [key, agent] of waiting) {
            if (running.size >= limit)
                return;
            waiting.delete(key);
            let ended = false;
            const stop = start(agent, () => { ended = true; running.delete(key); pump(); });
            if (!ended)
                running.set(key, stop);
        }
    };
    return {
        want(agent: LedgerAgent) {
            const key = keyOf(agent);
            const hit = preloaded(agent);
            if (running.has(key) || waiting.has(key) || (hit?.complete && Date.now() - hit.at < PRELOAD.fresh))
                return;
            waiting.set(key, agent);
            pump();
        },
        drop(agent: LedgerAgent) {
            const key = keyOf(agent);
            waiting.delete(key);
            const stop = running.get(key);
            if (stop) {
                running.delete(key);
                stop();
            }
        },
        clear() { waiting.clear(); for (const stop of running.values())
            stop(); running.clear(); },
    };
}
export function warmCandidates(lists: (LedgerAgent | null | undefined)[][], skip: (handle: string) => boolean, limit = PRELOAD.warm): LedgerAgent[] {
    const out = new Map<string, LedgerAgent>();
    for (const list of lists)
        for (const agent of list) {
            if (out.size >= limit)
                return [...out.values()];
            if (agent && !agent.incognito && agent.session_uuid && !skip(agent.handle) && !out.has(agent.handle))
                out.set(agent.handle, agent);
        }
    return [...out.values()];
}
