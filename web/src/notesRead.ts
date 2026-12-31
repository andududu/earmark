import { api, type KnowledgeChange, type KnowledgePage } from "./api";
export type NoteRow = {
    path: string;
    title: string;
    author_name: string;
    author_handle: string | null;
    updated_at: string;
    summary: string;
    owner_name: string | null;
    owner_handle: string | null;
};
export type NotesScope = string;
type Stored = {
    version: 1;
    origin: string;
    lists: Record<NotesScope, {
        at: number;
        rows: NoteRow[];
    }>;
};
export const NOTES_SHOWN = 30;
const KEY = "earmark.notes.lastKnown";
const KEEP_LISTS = 6;
const FRESH_MS = 60000;
let memory: Stored | null = null;
const origin = () => { try {
    return location.origin;
}
catch {
    return "";
} };
function load(): Stored {
    if (memory && memory.origin === origin())
        return memory;
    try {
        const stored = JSON.parse(localStorage.getItem(KEY) || "null");
        if (stored?.version === 1 && stored.origin === origin() && stored.lists && typeof stored.lists === "object")
            return memory = stored;
    }
    catch { }
    return memory = { version: 1, origin: origin(), lists: {} };
}
function save(next: Stored) {
    memory = next;
    try {
        localStorage.setItem(KEY, JSON.stringify(next));
    }
    catch { }
}
export function forgetNotes() { memory = null; pages.clear(); try {
    localStorage.removeItem(KEY);
}
catch { } }
export function cachedNotes(scope: NotesScope): {
    at: number;
    rows: NoteRow[];
} | null {
    const hit = load().lists[scope];
    return hit && Array.isArray(hit.rows) ? hit : null;
}
function row(c: KnowledgeChange): NoteRow {
    const own = (c.summary || "").trim(), summary = (own && own !== `Update ${c.path}` ? own : "") || c.excerpt || "";
    return { path: c.path, title: c.title, author_name: c.author_name, author_handle: c.author_handle, updated_at: c.updated_at,
        summary: summary.length > 200 ? `${summary.slice(0, 199)}…` : summary, owner_name: c.owner_name, owner_handle: c.owner_handle };
}
const matches = (scope: NotesScope, c: KnowledgeChange) => scope === "all" ? true : scope === "you" ? c.author_handle === "human"
    : scope.startsWith("agent:") && c.author_handle === scope.slice(6);
const inflight = new Map<NotesScope, Promise<NoteRow[]>>();
export function readNotes(scope: NotesScope): Promise<NoteRow[]> {
    const running = inflight.get(scope);
    if (running)
        return running;
    const read = (async () => {
        const data = await api.knowledgeActivity({ space: "all", latest: "1", limit: scope === "all" ? "40" : "200" });
        if (!Array.isArray(data?.entries))
            throw new Error("The hub answered the notes read with something this page can't read.");
        const rows = data.entries.filter((c) => c.change !== "deleted" && matches(scope, c)).slice(0, NOTES_SHOWN).map(row);
        const stored = load(), lists = { ...stored.lists, [scope]: { at: Date.now(), rows } };
        const kept = Object.entries(lists).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP_LISTS);
        save({ ...stored, lists: Object.fromEntries(kept) });
        return rows;
    })();
    inflight.set(scope, read);
    const done = () => { inflight.delete(scope); };
    read.then(done, done);
    return read;
}
export function preloadNotes(): void {
    const hit = cachedNotes("all");
    if (hit && Date.now() - hit.at < FRESH_MS)
        return;
    void readNotes("all").catch(() => { });
}
export function rememberSavedNote(note: NoteRow) {
    const stored = load(), lists = { ...stored.lists };
    for (const scope of ["all", "you"]) {
        const hit = lists[scope];
        lists[scope] = { at: hit?.at ?? 0, rows: [note, ...(hit?.rows ?? []).filter((r) => r.path !== note.path)].slice(0, NOTES_SHOWN) };
    }
    save({ ...stored, lists });
}
const PAGES_KEPT = 20;
const pages = new Map<string, KnowledgePage>();
export function cachedNotePage(path: string): KnowledgePage | null { return pages.get(path) ?? null; }
export function rememberNotePage(page: KnowledgePage) {
    pages.delete(page.path);
    pages.set(page.path, page);
    while (pages.size > PAGES_KEPT)
        pages.delete(pages.keys().next().value as string);
}
const pageReads = new Map<string, Promise<KnowledgePage>>();
export function readNotePage(path: string): Promise<KnowledgePage> {
    const running = pageReads.get(path);
    if (running)
        return running;
    const read = api.knowledgePage(path).then((page) => { rememberNotePage(page); return page; });
    pageReads.set(path, read);
    const done = () => { pageReads.delete(path); };
    read.then(done, done);
    return read;
}
