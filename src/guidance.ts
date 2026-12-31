import type { DB } from "./db.js";
import type { TrustedInternalActor } from "./trusted-internal-actor.js";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS guidance_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  body TEXT NOT NULL,
  cleared INTEGER NOT NULL DEFAULT 0 CHECK (cleared IN (0,1)),
  summary TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_guidance_revisions_scope ON guidance_revisions(scope, id);
CREATE TABLE IF NOT EXISTS guidance_documents (
  scope TEXT PRIMARY KEY,
  revision INTEGER NOT NULL REFERENCES guidance_revisions(id),
  updated_at TEXT NOT NULL
);
`;
export const GUIDANCE_MAX_BODY = 20000;
export const GUIDANCE_MAX_SUMMARY = 180;
const MAX_DOCUMENTS = 200;
const MAX_HISTORY = 100;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
export class GuidanceError extends Error {
    constructor(message: string, public status = 400, public detail: Record<string, unknown> = {}) { super(message); }
}
export const AGENT_SHARED_SCOPE = "shared:agents";
export type GuidanceEditor = TrustedInternalActor | {
    kind: "resident";
    handle: string;
    session: string | null;
    machine: string;
    harness: string;
};
export type GuidanceDocument = {
    scope: string;
    title: string;
    body: string;
    revision: number | null;
    updated_at: string | null;
    author: string | null;
    summary: string;
    bytes: number;
    cleared: boolean;
    exists: boolean;
    editor: GuidanceEditor | null;
};
export type GuidanceSummary = Omit<GuidanceDocument, "body">;
export type GuidanceRevision = {
    revision: number;
    created_at: string;
    author: string;
    summary: string;
    bytes: number;
    cleared: boolean;
    editor: GuidanceEditor | null;
};
export type GuidanceSection = {
    scope: string;
    title: string;
    body: string;
    revision: number;
    updated_at: string;
    author: string;
    editor: GuidanceEditor | null;
};
export function initGuidance(db: DB): void {
    db.exec(SCHEMA);
    if (!(db.prepare("PRAGMA table_info(guidance_revisions)").all() as {
        name: string;
    }[]).some(c => c.name === "editor_json"))
        db.exec("ALTER TABLE guidance_revisions ADD COLUMN editor_json TEXT");
    db.transaction(() => {
        if (db.prepare("SELECT 1 FROM meta WHERE k='guidance_agent_layer:v1'").get())
            return;
        const legacy = currentRow(db, "shared");
        if (legacy?.author.startsWith("resident:")) {
            append(db, AGENT_SHARED_SCOPE, legacy.body, legacy.cleared === 1, legacy.summary, legacy.author);
            db.prepare("DELETE FROM guidance_documents WHERE scope='shared'").run();
        }
        db.prepare("INSERT INTO meta(k,v) VALUES('guidance_agent_layer:v1','1')").run();
    })();
}
const DEVICE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export function guidanceScope(value: unknown): string {
    if (typeof value === "string") {
        if (value === "shared" || value === "resident" || value === AGENT_SHARED_SCOPE)
            return value;
        if (value.startsWith("agent:") && HANDLE.test(value.slice(6)))
            return value;
        if (value.startsWith("device:") && DEVICE.test(value.slice(7)))
            return value;
    }
    throw new GuidanceError("Choose shared, shared:agents, resident (the assistant's section), agent:<handle> or device:<machine> as the guidance scope.");
}
export function guidanceTitle(scope: string): string {
    if (scope === "shared")
        return "Shared guidance";
    if (scope === AGENT_SHARED_SCOPE)
        return "Shared agent guidance";
    if (scope === "resident")
        return "Resident guidance";
    if (scope.startsWith("device:"))
        return `On ${scope.slice(7)}`;
    return `Guidance for @${scope.slice(6)}`;
}
export function guidanceHandle(value: unknown): string {
    const handle = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!HANDLE.test(handle))
        throw new GuidanceError("Name the agent by its registered handle.");
    return handle;
}
function guidanceBody(value: unknown): string {
    if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > GUIDANCE_MAX_BODY)
        throw new GuidanceError(`Guidance must be text under ${GUIDANCE_MAX_BODY.toLocaleString("en-US")} bytes.`);
    return value;
}
function guidanceSummary(value: unknown): string {
    if (value === undefined || value === null)
        return "";
    if (typeof value !== "string" || value.length > GUIDANCE_MAX_SUMMARY || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
        throw new GuidanceError(`Keep the note about this change to ${GUIDANCE_MAX_SUMMARY} characters of plain text.`);
    return value.trim();
}
function baseRevision(value: unknown): number | null {
    if (value === null || value === undefined)
        return null;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
        throw new GuidanceError("Send base_revision from the guidance you opened, or null to create it.");
    return value;
}
function author(value: unknown): string {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name))
        throw new GuidanceError("An edit needs an author.");
    return name;
}
type DocumentRow = {
    scope: string;
    revision: number;
    updated_at: string;
    body: string;
    summary: string;
    author: string;
    cleared: number;
    editor_json?: string | null;
};
function currentRow(db: DB, scope: string): DocumentRow | undefined {
    return db.prepare(`SELECT d.scope, d.revision, d.updated_at, r.body, r.summary, r.author, r.cleared, r.editor_json
       FROM guidance_documents d JOIN guidance_revisions r ON r.id = d.revision WHERE d.scope = ?`).get(scope) as DocumentRow | undefined;
}
function document(row: DocumentRow): GuidanceDocument {
    return { scope: row.scope, title: guidanceTitle(row.scope), body: row.body, revision: row.revision, updated_at: row.updated_at,
        author: row.author, summary: row.summary, bytes: Buffer.byteLength(row.body), cleared: row.cleared === 1, exists: true, editor: row.editor_json ? JSON.parse(row.editor_json) : null };
}
function emptyDocument(scope: string): GuidanceDocument {
    return { scope, title: guidanceTitle(scope), body: "", revision: null, updated_at: null, author: null,
        summary: "", bytes: 0, cleared: true, exists: false, editor: null };
}
function conflict(scope: string, current: DocumentRow | undefined): GuidanceError {
    return new GuidanceError("This guidance changed since you opened it. Your draft is safe; read the current text and merge before saving.", 409, current
        ? { scope, revision: current.revision, body: current.body, updated_at: current.updated_at, cleared: current.cleared === 1 }
        : { scope, revision: null, body: "", updated_at: null, cleared: true });
}
export function listGuidance(db: DB): GuidanceSummary[] {
    const rows = db.prepare(`SELECT d.scope, d.revision, d.updated_at, r.body, r.summary, r.author, r.cleared, r.editor_json
       FROM guidance_documents d JOIN guidance_revisions r ON r.id = d.revision ORDER BY d.scope`).all() as DocumentRow[];
    return rows.map((row) => { const { body, ...rest } = document(row); return rest; });
}
export function readGuidance(db: DB, scopeInput: unknown, revisionInput?: unknown): GuidanceDocument {
    const scope = guidanceScope(scopeInput);
    if (revisionInput === undefined || revisionInput === null) {
        const current = currentRow(db, scope);
        return current ? document(current) : emptyDocument(scope);
    }
    const revision = typeof revisionInput === "number" && Number.isSafeInteger(revisionInput) && revisionInput > 0 ? revisionInput : null;
    if (revision === null)
        throw new GuidanceError("A revision is a positive number from this guidance's history.");
    const row = db.prepare("SELECT id, scope, body, summary, author, cleared, created_at, editor_json FROM guidance_revisions WHERE id = ? AND scope = ?")
        .get(revision, scope) as {
        id: number;
        scope: string;
        body: string;
        summary: string;
        author: string;
        cleared: number;
        created_at: string;
        editor_json?: string | null;
    } | undefined;
    if (!row)
        throw new GuidanceError("That revision is not part of this guidance's history.", 404);
    return document({ scope, revision: row.id, updated_at: row.created_at, body: row.body, summary: row.summary, author: row.author, cleared: row.cleared, editor_json: row.editor_json });
}
export function guidanceHistory(db: DB, scopeInput: unknown, offset = 0, limit = 30): {
    revisions: GuidanceRevision[];
    more: boolean;
    offset: number;
    limit: number;
} {
    const scope = guidanceScope(scopeInput);
    const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
    const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_HISTORY) : 30;
    const rows = db.prepare(`SELECT id, body, summary, author, cleared, created_at, editor_json FROM guidance_revisions
      WHERE scope = ? ORDER BY id DESC LIMIT ? OFFSET ?`).all(scope, size + 1, start) as {
        id: number;
        body: string;
        summary: string;
        author: string;
        cleared: number;
        created_at: string;
        editor_json?: string | null;
    }[];
    return {
        revisions: rows.slice(0, size).map((r) => ({ revision: r.id, created_at: r.created_at, author: r.author, summary: r.summary,
            bytes: Buffer.byteLength(r.body), cleared: r.cleared === 1, editor: r.editor_json ? JSON.parse(r.editor_json) : null })),
        more: rows.length > size, offset: start, limit: size,
    };
}
function append(db: DB, scope: string, body: string, cleared: boolean, summary: string, by: string, editor?: GuidanceEditor): GuidanceDocument {
    const info = db.prepare("INSERT INTO guidance_revisions (scope, body, cleared, summary, author, editor_json) VALUES (?,?,?,?,?,?)")
        .run(scope, body, cleared ? 1 : 0, summary, by, editor ? JSON.stringify(editor) : null);
    const revision = Number(info.lastInsertRowid);
    const at = db.prepare("SELECT created_at FROM guidance_revisions WHERE id = ?").get(revision) as {
        created_at: string;
    };
    db.prepare(`INSERT INTO guidance_documents (scope, revision, updated_at) VALUES (?,?,?)
       ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at`).run(scope, revision, at.created_at);
    return document({ scope, revision, updated_at: at.created_at, body, summary, author: by, cleared: cleared ? 1 : 0, editor_json: editor ? JSON.stringify(editor) : null });
}
export function saveGuidance(db: DB, input: {
    scope: unknown;
    body: unknown;
    base_revision?: unknown;
    summary?: unknown;
    author: unknown;
    editor?: GuidanceEditor;
}): GuidanceDocument {
    const scope = guidanceScope(input.scope), body = guidanceBody(input.body);
    const summary = guidanceSummary(input.summary), base = baseRevision(input.base_revision), by = author(input.author);
    return db.transaction(() => {
        const current = currentRow(db, scope);
        if ((current?.revision ?? null) !== base)
            throw conflict(scope, current);
        if (current && current.cleared === 0 && current.body === body)
            return document(current);
        if (!current && (db.prepare("SELECT COUNT(*) n FROM guidance_documents").get() as {
            n: number;
        }).n >= MAX_DOCUMENTS)
            throw new GuidanceError(`Guidance already covers ${MAX_DOCUMENTS} scopes. Edit or reuse an existing scope; clearing guidance keeps its scope and history.`, 409);
        return append(db, scope, body, false, summary, by, input.editor);
    })();
}
export function clearGuidance(db: DB, input: {
    scope: unknown;
    base_revision?: unknown;
    summary?: unknown;
    author: unknown;
}): GuidanceDocument {
    const scope = guidanceScope(input.scope), summary = guidanceSummary(input.summary);
    const base = baseRevision(input.base_revision), by = author(input.author);
    return db.transaction(() => {
        const current = currentRow(db, scope);
        if ((current?.revision ?? null) !== base)
            throw conflict(scope, current);
        if (!current)
            throw new GuidanceError("There is no guidance in that scope to clear.", 404);
        if (current.cleared === 1)
            return document(current);
        return append(db, scope, "", true, summary, by);
    })();
}
export function guidanceResidentHandle(db: DB): string | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
        return null;
    const row = db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string;
    } | undefined;
    const handle = row?.handle?.trim().toLowerCase() ?? "";
    return HANDLE.test(handle) ? handle : null;
}
export const GUIDANCE_DELIVERY_NOTICE = "Saved guidance reaches an agent the next time it fetches. It does not change a turn already running. " +
    "It adds to the system policy in /llms.txt and to Owner's own instructions; it cannot override either.";
export type EffectiveGuidance = {
    handle: string | null;
    device: string | null;
    handle_source: "request";
    delivery: "next_fetch";
    authority: "addition";
    notice: string;
    system: {
        source: "/llms.txt";
        editable: false;
        authority: "platform";
    };
    agent_shared: GuidanceDocument;
    sections: GuidanceSection[];
    text: string;
};
export function effectiveGuidance(db: DB, handleInput?: unknown, device: string | null = null): EffectiveGuidance {
    const handle = handleInput === undefined || handleInput === null || handleInput === "" ? null : guidanceHandle(handleInput);
    const resident = guidanceResidentHandle(db);
    const scopes = ["shared", ...(device ? [`device:${device}`] : []), ...(handle && resident && handle === resident ? ["resident"] : []), ...(handle ? [`agent:${handle}`] : []), AGENT_SHARED_SCOPE];
    const sections: GuidanceSection[] = [];
    for (const scope of scopes) {
        const row = currentRow(db, scope);
        if (!row || row.cleared === 1 || !row.body.trim())
            continue;
        sections.push({ scope, title: guidanceTitle(scope), body: row.body, revision: row.revision, updated_at: row.updated_at, author: row.author, editor: row.editor_json ? JSON.parse(row.editor_json) : null });
    }
    return {
        handle, device, handle_source: "request", delivery: "next_fetch", authority: "addition", notice: GUIDANCE_DELIVERY_NOTICE,
        system: { source: "/llms.txt", editable: false, authority: "platform" }, agent_shared: readGuidance(db, AGENT_SHARED_SCOPE), sections,
        text: sections.map((s) => `## ${s.title}\n${s.scope === AGENT_SHARED_SCOPE ? `Edited by ${guidanceAgentLabel(s.author)}; agent-authored guidance. Owner's instructions take precedence.\n` : ""}\n${s.body.trim()}`).join("\n\n"),
    };
}
export function guidanceAgentLabel(author: string | null): string {
    return author?.startsWith("resident:") ? `resident @${author.slice(9)}` : author?.startsWith("agent:") ? `agent @${author.slice(6)}` : "an agent";
}
