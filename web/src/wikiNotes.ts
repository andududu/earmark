import { api, ApiError, type KnowledgePage } from "./api";
import { ownerRequest } from "./settingsApi";
const AUTOFORMAT = "/api/v1/wiki/";
type Status = {
    csrf_token: string;
    available?: boolean;
    enabled?: boolean;
};
type Formatted = {
    body: string;
    fixed: number;
    added: number;
    removed: number;
    kept?: number;
    unchanged: boolean;
    added_words?: string[];
    removed_words?: string[];
    fixes?: [
        string,
        string
    ][];
};
let status: Promise<Status> | null = null;
const readStatus = (fresh = false) => {
    if (fresh || !status)
        status = ownerRequest<Status>("autoformat", "GET", undefined, undefined, AUTOFORMAT).catch((e) => { status = null; throw e; });
    return status;
};
export async function autoformatAvailable(): Promise<boolean> {
    try {
        const s = await readStatus();
        return s.available !== false && s.enabled !== false;
    }
    catch {
        return false;
    }
}
const quoteList = (words: unknown) => Array.isArray(words) ? words.filter((w): w is string => typeof w === "string").map((w) => `“${w}”`).join(", ") : "";
export function formatNote(r: {
    fixed?: number;
    added?: number;
    removed?: number;
    kept?: number;
    added_words?: unknown;
    removed_words?: unknown;
    fixes?: unknown;
}): string {
    const parts: string[] = [];
    const fixes = Array.isArray(r.fixes) ? r.fixes.filter((f): f is [
        string,
        string
    ] => Array.isArray(f) && typeof f[0] === "string" && typeof f[1] === "string") : [];
    if (r.fixed)
        parts.push(`${r.fixed} ${r.fixed === 1 ? "typo" : "typos"} fixed${fixes.length ? ` (${fixes.map(([a, b]) => `${a} → ${b}`).join(", ")}${r.fixed > fixes.length ? ", …" : ""})` : ""}`);
    if (r.added)
        parts.push(`${r.added} ${r.added === 1 ? "word" : "words"} added${quoteList(r.added_words) ? `: ${quoteList(r.added_words)}${r.added > (r.added_words as unknown[]).length ? ", …" : ""}` : ""}`);
    if (r.removed)
        parts.push(`${r.removed} ${r.removed === 1 ? "word" : "words"} removed${quoteList(r.removed_words) ? `: ${quoteList(r.removed_words)}${r.removed > (r.removed_words as unknown[]).length ? ", …" : ""}` : ""}`);
    if (r.kept)
        parts.push(`kept ${r.kept} ${r.kept === 1 ? "spot" : "spots"} as you wrote ${r.kept === 1 ? "it" : "them"}`);
    return parts.join(" · ");
}
export class AutoformatCancelled extends Error {
    constructor() { super("Cancelled."); }
}
export async function autoformatText(body: string, signal?: AbortSignal): Promise<{
    body: string | null;
    note: string;
}> {
    const run = async (fresh: boolean) => ownerRequest<Formatted>("autoformat", "POST", { body }, (await readStatus(fresh)).csrf_token, AUTOFORMAT, signal);
    let result: Formatted;
    try {
        try {
            result = await run(false);
        }
        catch (e) {
            if ((e as {
                status?: number;
            }).status !== 403)
                throw e;
            result = await run(true);
        }
    }
    catch (e) {
        if (signal?.aborted)
            throw new AutoformatCancelled();
        const detail = (e as {
            detail?: Record<string, unknown>;
        }).detail ?? {};
        const changes = detail.reason ? formatNote({ added: Array.isArray(detail.added_words) ? detail.added_words.length : 0, removed: Array.isArray(detail.removed_words) ? detail.removed_words.length : 0,
            added_words: detail.added_words, removed_words: detail.removed_words }) : "";
        throw new Error(`${(e as Error).message || "Autoformat failed. Your text is unchanged."}${changes ? ` (${changes})` : ""}`);
    }
    if (result.unchanged || result.body === body)
        return { body: null, note: result.kept ? `No changes · ${formatNote({ kept: result.kept })}.` : "Already well formatted." };
    const changes = formatNote(result);
    return { body: result.body, note: `Formatted${changes ? ` · ${changes}` : ""}. Check it, then save.` };
}
export const NOTES_FOLDER = "Shared/Notes/";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
export function noteName(title: string, body: string, now = new Date()): string {
    const line = title.trim() || body.split(/\r?\n/).find((l) => /[\p{L}\p{N}]/u.test(l)) || "";
    const words = line.normalize("NFC").replace(/\]\([^)]*\)/g, " ").replace(/https?:\/\/\S+/g, " ")
        .replace(/[^\p{L}\p{N}'’ -]+/gu, " ").replace(/(^|\s)[-'’]+|[-'’]+(?=\s|$)/g, " ").replace(/\s+/g, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(words))
        return `${now.getDate()} ${MONTHS[now.getMonth()]} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
    if (words.length <= 60)
        return words;
    const cut = words.slice(0, 61), space = cut.lastIndexOf(" ");
    return (space > 20 ? cut.slice(0, space) : words.slice(0, 60)).trim();
}
export const notePathCandidate = (name: string, n: number) => `${NOTES_FOLDER}${name}${n > 1 ? `-${n}` : ""}.md`;
export function noteBody(title: string, body: string): string {
    const t = title.trim(), text = body.replace(/^\s+/, "");
    if (!t || /^#\s/.test(text))
        return body;
    return `# ${t}\n\n${body.trim() ? `${text.replace(/\s+$/, "")}\n` : ""}`;
}
export async function saveNewNote(title: string, body: string, summary = "", save: typeof api.saveKnowledge = api.saveKnowledge, now = new Date()): Promise<KnowledgePage> {
    const name = noteName(title, body, now), text = noteBody(title, body);
    for (let n = 1; n <= 50; n++) {
        try {
            return await save({ path: notePathCandidate(name, n), body: text, base_version: null, summary: summary || `New note: ${name}` });
        }
        catch (e) {
            if (!(e instanceof ApiError && e.status === 409))
                throw e;
        }
    }
    throw new Error("Fifty notes already have this name. Give this one a different title.");
}
const HANDOFF = "earmark.notes.handoff";
export function handOffNote(title: string, body: string) {
    try {
        sessionStorage.setItem(HANDOFF, JSON.stringify({ title, body }));
    }
    catch { }
}
export function takeHandOff(): {
    title: string;
    body: string;
} | null {
    try {
        const raw = sessionStorage.getItem(HANDOFF);
        sessionStorage.removeItem(HANDOFF);
        const v = JSON.parse(raw || "null");
        return v && typeof v.title === "string" && typeof v.body === "string" ? v : null;
    }
    catch {
        return null;
    }
}
export function handOffEdit(path: string, body: string, base_version: string) {
    try {
        sessionStorage.setItem(`earmark.knowledge.draft:${path}`, JSON.stringify({ path, body, base_version, summary: "" }));
    }
    catch { }
}
