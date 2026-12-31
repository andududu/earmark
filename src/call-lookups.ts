import type { DB } from "./db.js";
import { ResidentStore } from "./resident-store.js";
import { credentialShaped } from "./wiki-upkeep.js";
export const LOOKUP_ROWS = 6, LOOKUP_ROW_CHARS = 300, LOOKUP_BYTES = 2048, LOOKUP_WIKI_MS = 600, LOOKUP_WIKI_CHARS = 1500;
export const LOOKUPS_PER_TURN = 4, LOOKUP_TURN_BYTES = 6144;
export const LOOKUP_TOOLS = [
    { type: "function", function: { name: "resident_chat", description: "the owner's own chat with resident (both directions, last 7 days), newest first; optional words to match.",
            parameters: { type: "object", properties: { query: { type: "string" } } } } },
    { type: "function", function: { name: "with_owner", description: "Recent direct messages between the owner and an agent (both directions, last 7 days). Optional agent handle and words to match.",
            parameters: { type: "object", properties: { agent: { type: "string" }, query: { type: "string" } } } } },
    { type: "function", function: { name: "recent_calls", description: "the owner's recent calls: when, how long, which voice, how many pieces, fallbacks and interruptions. No audio or words.",
            parameters: { type: "object", properties: {} } } },
];
export const WIKI_TOOLS = [
    { type: "function", function: { name: "wiki_search", description: "Search the shared Earmark wiki and agents' pages by words; returns paths and titles.",
            parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
    { type: "function", function: { name: "wiki_read", description: "Read the start of one wiki page by its path (from wiki_search).",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
];
export interface WikiReader {
    list(query: string, prefix: string, archive: boolean, offset: number, limit: number, space: string): Promise<{
        pages?: {
            path: string;
            title?: string;
        }[];
    } | {
        path: string;
        title?: string;
    }[]>;
    read(path: string): Promise<{
        path: string;
        title?: string;
        body?: string;
        content?: string;
    }>;
}
export type LookupResult = {
    content: string;
    rows: number;
    truncated: boolean;
};
const SECRETISH = (s: string) => credentialShaped(s) || /xi-api-key|password\s*[:=]/i.test(s);
const clip = (s: unknown, n = LOOKUP_ROW_CHARS) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const safe = (s: unknown, n = LOOKUP_ROW_CHARS) => SECRETISH(String(s ?? "")) ? "(withheld)" : clip(s, n);
const like = (q: string) => `%${q.replace(/[\\%_]/g, c => "\\" + c)}%`;
const DENIED_HANDLE = /external-contact|^guest[:-]/i;
const WIKI_ALLOWED = (p: string) => (p.startsWith("Shared/") || p.startsWith("Agents/")) && !/(?:^|\/)Private(?:\/|$)/i.test(p) && !p.includes("..");
function done(items: unknown[], extra: Record<string, unknown> = {}): LookupResult {
    let list = items.slice(0, LOOKUP_ROWS), truncated = items.length > LOOKUP_ROWS;
    const render = () => JSON.stringify({ ...extra, results: list, ...(truncated ? { truncated: true } : {}) });
    let content = render();
    while (Buffer.byteLength(content) > LOOKUP_BYTES && list.length > 1) {
        list = list.slice(0, -1);
        truncated = true;
        content = render();
    }
    while (Buffer.byteLength(content) > LOOKUP_BYTES && list.length === 1) {
        const item = { ...(list[0] as Record<string, unknown>) }, key = ["start", "text", "title"].find(k => typeof item[k] === "string" && (item[k] as string).length > 0);
        truncated = true;
        if (!key) {
            list = [];
            content = render();
            break;
        }
        item[key] = (item[key] as string).slice(0, Math.floor((item[key] as string).length * 0.8));
        list = [item];
        content = render();
    }
    return { content, rows: list.length, truncated };
}
function internalAgent(db: DB, handle: string): boolean {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(handle) || DENIED_HANDLE.test(handle) || handle === "human")
        return false;
    try {
        return !!db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND external=0").get(handle);
    }
    catch {
        return false;
    }
}
export function isLookupTool(name: string) { return name === "with_siteowner" || LOOKUP_TOOLS.some(t => t.function.name === name) || WIKI_TOOLS.some(t => t.function.name === name); }
export async function runCallLookup(db: DB, name: string, args: Record<string, unknown>, wiki?: WikiReader): Promise<LookupResult> {
    const rows = (sql: string, ...p: unknown[]) => { try {
        return db.prepare(sql).all(...p) as Record<string, unknown>[];
    }
    catch {
        return [];
    } };
    const profile = new ResidentStore(db).getProfile();
    const resident = profile.handle || "resident";
    const q = clip(args.query, 80);
    if (name === "resident_chat") {
        const found = rows(`SELECT from_handle h, body b, ts t FROM ledger_messages
      WHERE ((from_handle='human' AND to_addr=?) OR (from_handle=? AND to_addr='human')) AND ts >= datetime('now','-7 day')
      ${q ? "AND body LIKE ? ESCAPE '\\'" : ""} ORDER BY id DESC LIMIT ?`, resident, resident, ...(q ? [like(q)] : []), LOOKUP_ROWS + 1);
        return done(found.map(r => ({ from: r.h === "human" ? "Owner" : safe(profile.name || "Resident", 64), text: safe(r.b), at: r.t })));
    }
    if ((name === "with_owner" || name === "with_siteowner")) {
        const agent = clip(args.agent, 64).toLowerCase();
        if (agent && !internalAgent(db, agent))
            return done([], { note: "No such internal agent." });
        const found = rows(`SELECT m.from_handle h, m.to_addr a, m.body b, m.ts t FROM ledger_messages m
      JOIN ledger_agents g ON g.handle = CASE WHEN m.from_handle='human' THEN m.to_addr ELSE m.from_handle END AND g.external=0
      WHERE ((m.from_handle='human' AND m.to_addr NOT IN (?, 'human')) OR (m.to_addr='human' AND m.from_handle NOT IN (?, 'human')))
      AND m.ts >= datetime('now','-7 day') ${agent ? "AND (m.from_handle=? OR m.to_addr=?)" : ""} ${q ? "AND m.body LIKE ? ESCAPE '\\'" : ""}
      ORDER BY m.id DESC LIMIT ?`, resident, resident, ...(agent ? [agent, agent] : []), ...(q ? [like(q)] : []), (LOOKUP_ROWS + 1) * 3);
        const visible = found.filter(r => !DENIED_HANDLE.test(String(r.h)) && !DENIED_HANDLE.test(String(r.a)));
        return done(visible.map(r => ({ from: r.h === "human" ? "Owner" : safe(r.h, 64), to: r.a === "human" ? "Owner" : safe(r.a, 64), text: safe(r.b), at: r.t })));
    }
    if (name === "recent_calls") {
        const calls = rows("SELECT call_id, started_at, updated_at, events FROM call_recordings ORDER BY started_at DESC LIMIT 5");
        return done(calls.map(c => {
            const pieces = rows(`SELECT provider, fallback_reason f, outcome o FROM resident_speech_audio WHERE requested_at BETWEEN ? AND ?`, c.started_at, c.updated_at);
            return { started: new Date(Number(c.started_at)).toISOString(), minutes: Math.round((Number(c.updated_at) - Number(c.started_at)) / 6000) / 10,
                pieces: pieces.length, fallbacks: pieces.filter(p => p.f).length, interrupted: pieces.filter(p => p.o === "cancelled").length,
                voices: [...new Set(pieces.map(p => String(p.provider ?? "elevenlabs")))] };
        }));
    }
    if ((name === "wiki_search" || name === "wiki_read") && !wiki)
        return done([], { note: "The wiki is not available here." });
    const timed = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("too_slow")), LOOKUP_WIKI_MS).unref?.())]);
    if (name === "wiki_search") {
        if (!q)
            return done([]);
        try {
            const listed = await timed(wiki!.list(q, "", false, 0, 20, "all"));
            const pages = (Array.isArray(listed) ? listed : listed.pages ?? []).filter(p => typeof p.path === "string" && WIKI_ALLOWED(p.path) && !SECRETISH(p.path));
            return done(pages.map(p => ({ path: p.path, title: safe(p.title ?? "", 120) })));
        }
        catch (e) {
            return done([], { note: (e as Error).message === "too_slow" ? "The wiki was too slow; ask the resident." : "The wiki could not be searched." });
        }
    }
    if (name === "wiki_read") {
        const p = clip(args.path, 200);
        if (!WIKI_ALLOWED(p) || SECRETISH(p))
            return done([], { note: "That page is not readable here." });
        try {
            const page = await timed(wiki!.read(p));
            const body = String(page.body ?? page.content ?? "");
            if (typeof page.path !== "string" || !WIKI_ALLOWED(page.path) || SECRETISH(page.path))
                return done([], { note: "That page is not readable here." });
            return done([{ path: safe(page.path, 200), title: safe(page.title ?? "", 120), start: SECRETISH(body) ? "(withheld)" : clip(body, LOOKUP_WIKI_CHARS) }]);
        }
        catch (e) {
            return done([], { note: (e as Error).message === "too_slow" ? "The wiki was too slow; ask the resident." : "No such page." });
        }
    }
    return done([]);
}
