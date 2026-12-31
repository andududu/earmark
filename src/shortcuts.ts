import type { Hono } from "hono";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { agentOnMachine } from "./for-you.js";
import { credentialShaped } from "./wiki-upkeep.js";
import { ensureShortcutPreviewsSchema, shortcutPreviewMeta } from "./shortcut-previews.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import { ignoredSession } from "./ignore.js";
type Row = Record<string, any>;
export const SHORTCUTS_API = "/api/v1/ledger/shortcuts";
export const SHORTCUT_LIMITS = { active: 50, agentPerDay: 10, url: 2000, title: 80 } as const;
const DAY_MS = 86400000;
export function ensureShortcutsSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS shortcuts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    pinned_by_kind TEXT NOT NULL CHECK (pinned_by_kind IN ('owner','agent')),
    pinned_by_handle TEXT NOT NULL,
    pinned_by_session TEXT,
    machine TEXT,
    created_at TEXT NOT NULL,
    unpinned_at TEXT,
    unpinned_by_kind TEXT,
    unpinned_by_handle TEXT);
  CREATE INDEX IF NOT EXISTS idx_shortcuts_active ON shortcuts(unpinned_at, url);
  CREATE INDEX IF NOT EXISTS idx_shortcuts_agent ON shortcuts(pinned_by_kind, machine, pinned_by_handle, created_at);`);
    ensureShortcutPreviewsSchema(db);
    const columns = db.prepare("PRAGMA table_info(shortcuts)").all() as {
        name: string;
    }[];
    if (!columns.some(c => c.name === "pinned_to_top_at"))
        db.exec("ALTER TABLE shortcuts ADD COLUMN pinned_to_top_at TEXT");
    if (!columns.some(c => c.name === "credential"))
        db.exec("ALTER TABLE shortcuts ADD COLUMN credential INTEGER NOT NULL DEFAULT 0");
}
const log = (outcome: string, detail: Record<string, unknown>) => console.error(`earmark shortcuts: ${outcome} ${Object.entries(detail).filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v.length > 120 ? v.slice(0, 120) + "…" : v) : v}`).join(" ")}`.trimEnd());
const SECRET_SUFFIX = /^(?:.*[_.-])?(?:token|key|apikey|secret|password|passwd|pwd|pass|sig|signature|auth|authorization|credential|credentials|jwt)$/i;
const SECRET_EXACT = /^(?:session|sessionid|session_id|sid|code)$/i;
const SECRET_PARAM = { test: (name: string) => SECRET_SUFFIX.test(name) || SECRET_EXACT.test(name) };
const HEX_RUN = /\b[0-9a-f]{7,64}\b/gi;
function paramNames(query: string): string[] {
    const names: string[] = [];
    for (const part of query.replace(/^[?#]/, "").split(/[&;]/)) {
        const name = part.split("=")[0];
        try {
            names.push(decodeURIComponent(name.replace(/\+/g, " ")));
        }
        catch {
            names.push(name);
        }
    }
    return names.filter(Boolean);
}
export type ShortcutCheck = {
    url: string;
    title: string;
    credential?: true;
} | {
    error: string;
    reason: string;
};
export function checkShortcut(rawUrl: unknown, rawTitle: unknown, allowCredential = false): ShortcutCheck {
    if (typeof rawUrl !== "string" || !rawUrl.trim())
        return { error: "Send url: an http(s) link or a dashboard route like #wiki?path=…", reason: "missing_url" };
    const url = rawUrl.trim();
    if (url.length > SHORTCUT_LIMITS.url)
        return { error: `A link is at most ${SHORTCUT_LIMITS.url} characters.`, reason: "url_too_long" };
    if (/[\s\u0000-\u001f\u007f]/.test(url))
        return { error: "A link has no spaces or control characters.", reason: "url_whitespace" };
    let label: string;
    const queries: string[] = [];
    if (url.startsWith("#")) {
        if (!/^#[a-z][a-z0-9-]*(?:[?/].*)?$/i.test(url))
            return { error: "A dashboard route looks like #live or #wiki?path=…", reason: "bad_route" };
        const q = url.indexOf("?");
        if (q >= 0)
            queries.push(url.slice(q));
        label = url.slice(1);
    }
    else {
        let parsed: URL;
        try {
            parsed = new URL(url);
        }
        catch {
            return { error: "That is not a link. Send an http(s) URL or a dashboard route like #live.", reason: "unparseable" };
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
            return { error: "Only http and https links can be pinned.", reason: "bad_scheme" };
        if (parsed.username || parsed.password || /^[a-z]+:\/\/[^/?#]*@/i.test(url))
            return { error: "Not pinned: the link carries a login (user:pass@). Pin it without one.", reason: "userinfo" };
        queries.push(parsed.search, parsed.hash);
        const hashQuery = parsed.hash.indexOf("?");
        if (hashQuery >= 0)
            queries.push(parsed.hash.slice(hashQuery));
        label = parsed.host + (parsed.pathname === "/" ? "" : parsed.pathname);
    }
    const secretParam = queries.flatMap(paramNames).find(n => SECRET_PARAM.test(n));
    const carries = !!secretParam || credentialShaped(url.replace(HEX_RUN, "x"));
    if (carries && !allowCredential)
        return secretParam
            ? { error: `Not pinned: the link carries a credential (${secretParam}=). Only Owner, or Resident for them, can pin a link with a key.`, reason: "credential_param" }
            : { error: "Not pinned: the link looks like it carries a credential. Only Owner, or Resident for them, can pin a link with a key.", reason: "credential_shaped" };
    let title: string;
    if (rawTitle === undefined || rawTitle === null || (typeof rawTitle === "string" && !rawTitle.trim())) {
        try {
            label = decodeURIComponent(label);
        }
        catch { }
        title = label.length > SHORTCUT_LIMITS.title ? label.slice(0, SHORTCUT_LIMITS.title - 1) + "…" : label;
    }
    else {
        if (typeof rawTitle !== "string")
            return { error: "title is text.", reason: "bad_title" };
        title = rawTitle.replace(/\s+/g, " ").trim();
        if (title.length > SHORTCUT_LIMITS.title)
            return { error: `A title is at most ${SHORTCUT_LIMITS.title} characters.`, reason: "title_too_long" };
        if (credentialShaped(title))
            return { error: "Not pinned: the title looks like it carries a credential.", reason: "credential_title" };
    }
    return carries ? { url, title, credential: true } : { url, title };
}
export function publicShortcut(r: Row, ownerView = false) {
    const hidden = !!r.credential && !ownerView;
    return {
        id: r.id as number, url: (hidden ? null : r.url) as string, title: r.title as string,
        ...(r.credential ? { credential: true as const } : {}),
        pinned_by: { kind: r.pinned_by_kind as "owner" | "agent", handle: r.pinned_by_kind === "owner" ? "human" : r.pinned_by_handle as string,
            name: r.pinned_by_kind === "owner" ? "Owner" : (r.display_name || r.pinned_by_handle) as string, machine: r.machine as string | null },
        created_at: r.created_at as string,
        pinned_to_top_at: (r.pinned_to_top_at ?? null) as string | null,
        ...(r.unpinned_at ? { unpinned_at: r.unpinned_at as string } : {}),
    };
}
export type Shortcut = ReturnType<typeof publicShortcut>;
const SELECT = `SELECT s.*, a.display_name FROM shortcuts s LEFT JOIN ledger_agents a ON s.pinned_by_kind='agent' AND a.handle=s.pinned_by_handle`;
export const ACTIVE_ORDER = "s.pinned_to_top_at IS NULL, s.pinned_to_top_at DESC, s.id DESC";
export function activeShortcuts(db: DB, ownerView = false): Shortcut[] {
    return (db.prepare(`${SELECT} WHERE s.unpinned_at IS NULL ORDER BY ${ACTIVE_ORDER}`).all() as Row[]).map(r => ({ ...publicShortcut(r, ownerView), preview: shortcutPreviewMeta(db, r.id) }));
}
export type Pinner = {
    kind: "owner";
} | {
    kind: "agent";
    handle: string;
    machine: string;
    session: string | null;
};
export class ShortcutError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 409 | 429, message: string, readonly reason: string) { super(message); }
}
export function pinShortcut(db: DB, by: Pinner, input: {
    url: unknown;
    title?: unknown;
}, now = Date.now(), options: {
    allowCredential?: boolean;
} = {}): {
    shortcut: Shortcut;
    created: boolean;
} {
    const checked = checkShortcut(input.url, input.title, by.kind === "owner" || options.allowCredential === true);
    if ("error" in checked)
        throw new ShortcutError(400, checked.error, checked.reason);
    return db.transaction(() => {
        const existing = db.prepare(`${SELECT} WHERE s.unpinned_at IS NULL AND s.url=? ORDER BY s.id LIMIT 1`).get(checked.url) as Row | undefined;
        if (existing)
            return { shortcut: publicShortcut(existing, by.kind === "owner"), created: false };
        const active = (db.prepare("SELECT COUNT(*) n FROM shortcuts WHERE unpinned_at IS NULL").get() as Row).n as number;
        if (active >= SHORTCUT_LIMITS.active)
            throw new ShortcutError(409, `There are already ${SHORTCUT_LIMITS.active} shortcuts. Unpin one first.`, "full");
        if (by.kind === "agent") {
            const since = new Date(now - DAY_MS).toISOString();
            const today = (db.prepare("SELECT COUNT(*) n FROM shortcuts WHERE pinned_by_kind='agent' AND machine=? AND pinned_by_handle=? AND created_at>?")
                .get(by.machine, by.handle, since) as Row).n as number;
            if (today >= SHORTCUT_LIMITS.agentPerDay)
                throw new ShortcutError(429, `You have pinned ${SHORTCUT_LIMITS.agentPerDay} links in the last 24 hours; that is the limit.`, "agent_daily_limit");
        }
        const id = Number(db.prepare(`INSERT INTO shortcuts(url,title,pinned_by_kind,pinned_by_handle,pinned_by_session,machine,created_at,credential) VALUES (?,?,?,?,?,?,?,?)`)
            .run(checked.url, checked.title, by.kind, by.kind === "owner" ? "human" : by.handle, by.kind === "agent" ? by.session : null, by.kind === "agent" ? by.machine : null, new Date(now).toISOString(), checked.credential ? 1 : 0).lastInsertRowid);
        return { shortcut: publicShortcut(db.prepare(`${SELECT} WHERE s.id=?`).get(id) as Row, by.kind === "owner"), created: true };
    })();
}
export function unpinShortcut(db: DB, by: Pinner, id: number, now = Date.now()): {
    shortcut: Shortcut;
    changed: boolean;
} {
    return db.transaction(() => {
        const row = db.prepare(`${SELECT} WHERE s.id=?`).get(id) as Row | undefined;
        if (!row)
            throw new ShortcutError(404, "No such shortcut.", "not_found");
        if (by.kind === "agent" && (row.pinned_by_kind !== "agent" || row.machine !== by.machine || row.pinned_by_handle !== by.handle))
            throw new ShortcutError(403, "You can unpin only shortcuts you pinned. Ask Owner to unpin this one.", "not_yours");
        if (row.unpinned_at)
            return { shortcut: publicShortcut(row, by.kind === "owner"), changed: false };
        db.prepare("UPDATE shortcuts SET unpinned_at=?, unpinned_by_kind=?, unpinned_by_handle=? WHERE id=?")
            .run(new Date(now).toISOString(), by.kind, by.kind === "owner" ? "human" : by.handle, id);
        db.prepare("DELETE FROM shortcut_previews WHERE shortcut_id=?").run(id);
        return { shortcut: publicShortcut(db.prepare(`${SELECT} WHERE s.id=?`).get(id) as Row, by.kind === "owner"), changed: true };
    })();
}
export function setShortcutTop(db: DB, id: number, pinned: boolean, now = Date.now()): {
    shortcut: Shortcut;
    changed: boolean;
} {
    return db.transaction(() => {
        const row = db.prepare(`${SELECT} WHERE s.id=?`).get(id) as Row | undefined;
        if (!row)
            throw new ShortcutError(404, "No such shortcut.", "not_found");
        if (row.unpinned_at)
            throw new ShortcutError(409, "That shortcut was removed.", "removed");
        if (Boolean(row.pinned_to_top_at) === pinned)
            return { shortcut: publicShortcut(row, true), changed: false };
        db.prepare("UPDATE shortcuts SET pinned_to_top_at=? WHERE id=?").run(pinned ? new Date(now).toISOString() : null, id);
        return { shortcut: publicShortcut(db.prepare(`${SELECT} WHERE s.id=?`).get(id) as Row, true), changed: true };
    })();
}
const bearerPresent = (c: any): boolean => /^Bearer\s+\S/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any): boolean => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
export function mountShortcuts(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
    sha256: (s: string) => string;
    ownDevices: () => string[];
}): void {
    ensureShortcutsSchema(db);
    const machine = (c: any): string | null | "foreign" => {
        const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
        const hit = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(options.sha256(token)) as Row | undefined;
        if (!hit)
            return null;
        return options.ownDevices().includes(hit.name) ? hit.name : "foreign";
    };
    const csrf = (c: any) => {
        const principal = cookieUser(c, db) ? ownerBrowserSession(c, db) : null;
        return principal && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(principal) : null;
    };
    const ownerRefusal = (c: any): {
        status: 400 | 401 | 403;
        error: string;
        reason: string;
    } | null => {
        if (hasSessionCookie(c)) {
            const principal = ownerBrowserSession(c, db);
            if (!principal)
                return { status: 401, error: "Your session ended. Sign in again.", reason: "session_ended" };
            const origin = verifiedBrowserOrigin(c, options.originPolicy());
            if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
                return { status: 403, error: "Pin from the signed-in Earmark page (same origin, JSON and its CSRF token).", reason: "csrf_or_origin" };
            return cookieUser(c, db) ? null : { status: 401, error: "Sign in to Earmark.", reason: "no_owner" };
        }
        if (!basicUser(c, db))
            return { status: 401, error: "Sign in to Earmark, or send your device token.", reason: "no_auth" };
        if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
            return { status: 400, error: "Send a JSON body.", reason: "not_json" };
        return null;
    };
    const assistant = (c: any): boolean => {
        const m = machine(c);
        if (m === null || m === "foreign")
            return false;
        const p = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as Row | undefined;
        if (!p?.session_uuid || p.machine !== m || c.req.header("x-earmark-resident-session") !== p.session_uuid || ignoredSession(db, p.machine, p.session_uuid))
            return false;
        const a = agentOnMachine(db, m, { from: p.handle, session: p.session_uuid });
        return typeof a !== "string" && residentSecretAllows(db, p as any, c.req.header(RESIDENT_SECRET_HEADER), true);
    };
    type Who = {
        by: Pinner;
        label: string;
    } | {
        refused: Response;
    };
    const writer = (c: any, action: string, body: Row | null): Who => {
        if (bearerPresent(c)) {
            const m = machine(c);
            if (m === null || m === "foreign") {
                log(`${action} refused`, { reason: m === null ? "unknown_token" : "not_own_device" });
                return { refused: c.json({ error: m === null ? "Unknown device token." : "Shortcuts are only for Owner's own devices." }, m === null ? 401 : 403) };
            }
            if (!body) {
                log(`${action} refused`, { reason: "bad_json", machine: m });
                return { refused: c.json({ error: "Send a JSON object with from and session." }, 400) };
            }
            const agent = agentOnMachine(db, m, body);
            if (typeof agent === "string") {
                log(`${action} refused`, { reason: "agent_identity", machine: m, from: typeof body.from === "string" ? body.from : undefined });
                return { refused: c.json({ error: agent }, 403) };
            }
            return { by: { kind: "agent", handle: agent.handle, machine: m, session: agent.session_uuid ?? (typeof body.session === "string" ? body.session : null) }, label: `${agent.handle}@${m}` };
        }
        const refusal = ownerRefusal(c);
        if (refusal) {
            log(`${action} refused`, { reason: refusal.reason, by: "owner?" });
            return { refused: c.json({ error: refusal.error }, refusal.status) };
        }
        return { by: { kind: "owner" }, label: "siteowner" };
    };
    const body = async (c: any): Promise<Row | null> => {
        const parsed = await c.req.json().catch(() => null);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null;
    };
    app.get(SHORTCUTS_API, c => {
        c.header("Cache-Control", "private, no-store");
        if (bearerPresent(c)) {
            const m = machine(c);
            if (m === null || m === "foreign") {
                log("read refused", { reason: m === null ? "unknown_token" : "not_own_device" });
                return c.json({ error: m === null ? "Unknown device token." : "Shortcuts are only for Owner's own devices." }, m === null ? 401 : 403);
            }
            return c.json({ shortcuts: activeShortcuts(db), limits: SHORTCUT_LIMITS });
        }
        if (!cookieUser(c, db) && !basicUser(c, db)) {
            log("read refused", { reason: "no_auth" });
            return c.json({ error: "Sign in to Earmark, or send your device token." }, 401);
        }
        return c.json({ shortcuts: activeShortcuts(db, true), limits: SHORTCUT_LIMITS, csrf_token: csrf(c) });
    });
    app.post(SHORTCUTS_API, async (c) => {
        c.header("Cache-Control", "no-store");
        const b = await body(c);
        const who = writer(c, "pin", b);
        if ("refused" in who)
            return who.refused;
        if (!b) {
            log("pin refused", { reason: "bad_json", by: who.label });
            return c.json({ error: "Send a JSON object: {url, title?}." }, 400);
        }
        const credential = b.credential === true;
        if (credential && who.by.kind === "agent" && !assistant(c)) {
            log("pin refused", { reason: "credential_not_assistant", by: who.label });
            return c.json({ error: "Only Resident's resident session (or Owner) can pin a link with a key." }, 403);
        }
        try {
            const { shortcut, created } = pinShortcut(db, who.by, { url: b.url, title: b.title }, Date.now(), { allowCredential: credential });
            log(created ? "pinned" : "pin deduped", { id: shortcut.id, by: who.label, url: shortcut.credential ? `(link with a key, ${String(b.url ?? "").trim().length} chars)` : shortcut.url, title: shortcut.title });
            return c.json({ ok: true, deduped: !created, shortcut }, created ? 201 : 200);
        }
        catch (e) {
            if (!(e instanceof ShortcutError))
                throw e;
            log("pin refused", { reason: e.reason, by: who.label, url_length: typeof b.url === "string" ? b.url.length : undefined });
            return c.json({ error: e.message, reason: e.reason }, e.status);
        }
    });
    app.post(`${SHORTCUTS_API}/:id/unpin`, async (c) => {
        c.header("Cache-Control", "no-store");
        const id = Number(c.req.param("id"));
        const b = await body(c);
        const who = writer(c, "unpin", b);
        if ("refused" in who)
            return who.refused;
        if (!Number.isSafeInteger(id) || id <= 0) {
            log("unpin refused", { reason: "bad_id", by: who.label });
            return c.json({ error: "No such shortcut." }, 404);
        }
        try {
            const { shortcut, changed } = unpinShortcut(db, who.by, id);
            log(changed ? "unpinned" : "unpin no-op", { id, by: who.label, reason: changed ? undefined : "already_unpinned" });
            return c.json({ ok: true, changed, shortcut });
        }
        catch (e) {
            if (!(e instanceof ShortcutError))
                throw e;
            log("unpin refused", { reason: e.reason, id, by: who.label });
            return c.json({ error: e.message, reason: e.reason }, e.status);
        }
    });
    app.post(`${SHORTCUTS_API}/:id/top`, async (c) => {
        c.header("Cache-Control", "no-store");
        if (bearerPresent(c)) {
            log("top refused", { reason: "owner_only" });
            return c.json({ error: "Only Owner pins shortcuts to the top.", reason: "owner_only" }, 403);
        }
        const refusal = ownerRefusal(c);
        if (refusal) {
            log("top refused", { reason: refusal.reason, by: "owner?" });
            return c.json({ error: refusal.error }, refusal.status);
        }
        const id = Number(c.req.param("id"));
        const b = await body(c);
        if (!b || typeof b.pinned !== "boolean") {
            log("top refused", { reason: "bad_json", by: "siteowner" });
            return c.json({ error: "Send a JSON object: {pinned: true|false}." }, 400);
        }
        if (!Number.isSafeInteger(id) || id <= 0) {
            log("top refused", { reason: "bad_id", by: "siteowner" });
            return c.json({ error: "No such shortcut." }, 404);
        }
        try {
            const { shortcut, changed } = setShortcutTop(db, id, b.pinned);
            log(changed ? (b.pinned ? "pinned to top" : "unpinned from top") : "top no-op", { id, by: "siteowner", reason: changed ? undefined : b.pinned ? "already_pinned" : "not_pinned" });
            return c.json({ ok: true, changed, shortcut });
        }
        catch (e) {
            if (!(e instanceof ShortcutError))
                throw e;
            log("top refused", { reason: e.reason, id, by: "siteowner" });
            return c.json({ error: e.message, reason: e.reason }, e.status);
        }
    });
}
