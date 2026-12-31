import type { Context, Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import { basicUser, cookieUser } from "./auth.js";
import type { DB } from "./db.js";
import { guestMailbox, type GuestMailboxOptions } from "./guest-mail.js";
import { effectiveGuestAccess, residentGuestContact } from "./guest-policy.js";
import { cancelInvalidGuestRequests } from "./resident-guest.js";
import { guestRefusalContext, guestRefusals, recordGuestRefusal } from "./guest-refusals.js";
import { ensureGuestUploadSchema } from "./guest-uploads.js";
export const MESSAGE_SCOPES = ["messages:read", "messages:write"] as const;
export type MessageScope = typeof MESSAGE_SCOPES[number];
export const GUEST_SCOPES = [...MESSAGE_SCOPES, "attachments:write"] as const;
export type GuestScope = typeof GUEST_SCOPES[number];
export type GuestAccess = {
    id: number;
    agent_handle: string;
    scopes: GuestScope[];
    channels: string[];
    peers: string[];
};
type TokenRow = {
    id: number;
    name: string;
    agent_handle: string;
    token_prefix: string;
    scopes_json: string;
    channels_json: string;
    peers_json: string;
    created_at: string;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
};
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const RESERVED = new Set(["human", "siteowner", "earmark", "all"]);
export function channelAddress(db: DB, input: string): string | null {
    const value = input.toLowerCase();
    if (value === "all" || value === "channel:general")
        return "all";
    if (value.startsWith("channel:"))
        return db.prepare("SELECT slug FROM ledger_channels WHERE slug=?").get(value.slice(8)) ? value : null;
    if (value.startsWith("project:")) {
        const ref = value.slice(8);
        const row = /^\d+$/.test(ref)
            ? db.prepare("SELECT id FROM projects WHERE id=?").get(Number(ref)) as {
                id: number;
            } | undefined
            : db.prepare("SELECT id FROM projects WHERE LOWER(name)=?").get(ref) as {
                id: number;
            } | undefined;
        return row ? `project:${row.id}` : null;
    }
    return null;
}
const SCOPE_ERROR = "Choose messages:read, messages:write, or both; attachments:write also needs messages:write.";
function guestScopes(value: unknown): GuestScope[] | null {
    if (!Array.isArray(value) || !value.length || value.length > GUEST_SCOPES.length || value.some((s) => !GUEST_SCOPES.includes(s as GuestScope)))
        return null;
    const scopes = GUEST_SCOPES.filter((s) => value.includes(s));
    return scopes.includes("attachments:write") && !scopes.includes("messages:write") ? null : scopes;
}
function publicToken(db: DB, row: TokenRow) {
    const { scopes_json, channels_json, peers_json, ...safe } = row;
    const access = effectiveGuestAccess(db, { id: row.id, agent_handle: row.agent_handle,
        scopes: JSON.parse(scopes_json), channels: JSON.parse(channels_json), peers: JSON.parse(peers_json) });
    return { ...safe, scopes: access.scopes, channels: access.channels, peers: access.peers };
}
const COLUMNS = "id,name,agent_handle,token_prefix,scopes_json,channels_json,peers_json,created_at,expires_at,revoked_at,last_used_at";
export type BearerResult = {
    kind: "guest";
    id: number;
    access: GuestAccess;
} | {
    kind: "revoked";
} | {
    kind: "machine";
} | {
    kind: "unknown";
};
export function resolveBearer(db: DB, token: string): BearerResult {
    const hash = digest(token);
    const row = db.prepare(`SELECT ${COLUMNS} FROM access_tokens WHERE token_hash=?`).get(hash) as TokenRow | undefined;
    if (!row)
        return db.prepare("SELECT id FROM machines WHERE token_hash=?").get(hash) ? { kind: "machine" } : { kind: "unknown" };
    if (row.revoked_at || (row.expires_at && row.expires_at <= new Date().toISOString()))
        return { kind: "revoked" };
    return { kind: "guest", id: row.id, access: effectiveGuestAccess(db, { id: row.id, agent_handle: row.agent_handle,
            scopes: JSON.parse(row.scopes_json), channels: JSON.parse(row.channels_json), peers: JSON.parse(row.peers_json) }) };
}
export async function serveGuest(c: Context, db: DB, guest: {
    id: number;
    access: GuestAccess;
}, options: GuestMailboxOptions = {}): Promise<Response> {
    guestRefusalContext(c).token_id = guest.id;
    const response = await guestMailbox(c, db, guest.access, options);
    if (response.status < 400)
        db.prepare("UPDATE access_tokens SET last_used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(guest.id);
    return recordGuestRefusal(db, c, response);
}
export function mountAccessTokens(app: Hono, db: DB, options: GuestMailboxOptions = {}): void {
    db.exec(`CREATE TABLE IF NOT EXISTS access_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, agent_handle TEXT NOT NULL REFERENCES ledger_agents(handle),
    token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL,
    scopes_json TEXT NOT NULL, channels_json TEXT NOT NULL, peers_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expires_at TEXT, revoked_at TEXT, last_used_at TEXT
  )`);
    ensureGuestUploadSchema(db);
    app.use("*", async (c, next) => {
        const auth = c.req.header("authorization") ?? "";
        const bearer = /^Bearer\s+(.+)$/i.exec(auth);
        if (!bearer)
            return /^Bearer(?:\s|$)/i.test(auth) ? recordGuestRefusal(db, c, c.json({ error: "invalid or expired access token", code: "auth" }, 401), "auth") : next();
        const found = resolveBearer(db, bearer[1]);
        if (found.kind === "machine")
            return next();
        if (found.kind === "unknown")
            return recordGuestRefusal(db, c, c.json({ error: "invalid or expired access token", code: "auth" }, 401), "auth");
        c.header("Cache-Control", "no-store");
        if (found.kind === "revoked")
            return recordGuestRefusal(db, c, c.json({ error: "invalid or expired access token", code: "auth" }, 401), "auth");
        return serveGuest(c, db, found, { pinnedContacts: options.pinnedContacts, ownDevices: options.ownDevices, ownerContacts: options.ownerContacts });
    });
    app.get("/api/v1/guest-refusals", c => {
        c.header("Cache-Control", "no-store");
        if (/^Bearer(?:\s|$)/i.test(c.req.header("authorization") ?? "") || !(cookieUser(c, db) ?? basicUser(c, db)))
            return recordGuestRefusal(db, c, c.json({ error: "Sign in to read guest refusals.", code: "auth" }, 401), "auth");
        const limit = Number(c.req.query("limit") ?? 50);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
            return recordGuestRefusal(db, c, c.json({ error: "Use a limit from 1 to 200.", code: "shape" }, 400), "shape");
        return c.json(guestRefusals(db, limit));
    });
    app.use("/api/v1/access-tokens/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        if (c.req.header("authorization")?.toLowerCase().startsWith("bearer ") || !(cookieUser(c, db) ?? basicUser(c, db)))
            return c.json({ error: "Sign in to manage access tokens." }, 401);
        return next();
    });
    app.get("/api/v1/access-tokens", (c) => c.json((db.prepare(`SELECT ${COLUMNS} FROM access_tokens ORDER BY id DESC`).all() as TokenRow[]).map(row => publicToken(db, row))));
    app.post("/api/v1/access-tokens", async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "JSON object required" }, 400);
        const name = typeof b.name === "string" ? b.name.trim() : "";
        const handle = typeof b.agent_handle === "string" ? b.agent_handle.trim().toLowerCase() : "";
        const display = typeof b.display_name === "string" ? b.display_name.trim() : "";
        if (!name || name.length > 80 || !HANDLE.test(handle) || RESERVED.has(handle) || !display || display.length > 40 || RESERVED.has(display.toLowerCase()) || /[\x00-\x1f\x7f]/.test(name + display))
            return c.json({ error: "Give the token a label and its guest a unique handle and display name (max 40 characters)." }, 400);
        const scopes = guestScopes(b.scopes);
        if (!scopes)
            return c.json({ error: SCOPE_ERROR }, 400);
        const resident = residentGuestContact(db);
        if (!resident)
            return c.json({ error: "Configure Resident before creating a guest token." }, 409);
        const requestedChannels = b.channels === undefined ? [] : b.channels;
        const requestedPeers = b.peers === undefined ? [resident.handle] : b.peers;
        if (![requestedChannels, requestedPeers].every((list) => Array.isArray(list) && list.length <= 50 && list.every((s: unknown) => typeof s === "string")))
            return c.json({ error: "channels and peers must be lists of up to 50 addresses." }, 400);
        if (requestedChannels.length || !requestedPeers.length || requestedPeers.some((h: string) => h.toLowerCase() !== resident.handle))
            return c.json({ error: "Guest tokens can contact Resident only; channels and other contacts are not allowed." }, 400);
        const channels: string[] = [], peers = [resident.handle];
        if (b.expires_at != null && typeof b.expires_at !== "string")
            return c.json({ error: "expires_at must be an ISO date string or null." }, 400);
        const expires = b.expires_at === null ? null : b.expires_at === undefined ? new Date(Date.now() + 30 * 86400000) : new Date(b.expires_at);
        if (expires && (!Number.isFinite(expires.getTime()) || expires.getTime() <= Date.now()))
            return c.json({ error: "Expiry must be a future date, or null for no expiry." }, 400);
        const previous = db.prepare("SELECT external,display_name FROM ledger_agents WHERE handle=?").get(handle) as {
            external: number;
            display_name: string;
        } | undefined;
        if (previous && (!previous.external || previous.display_name !== display))
            return c.json({ error: "That identity is already in use. For another token for an existing guest, keep their handle and display name." }, 409);
        if (db.prepare("SELECT handle FROM ledger_agents WHERE handle!=? AND (LOWER(handle) IN (LOWER(?),LOWER(?)) OR LOWER(display_name) IN (LOWER(?),LOWER(?)))").get(handle, handle, display, handle, display))
            return c.json({ error: "That name belongs to another teammate." }, 409);
        const token = `em_access_${randomBytes(32).toString("hex")}`;
        const id = db.transaction(() => {
            if (!previous)
                db.prepare("INSERT INTO ledger_agents(handle,display_name,bio,external) VALUES (?,?,?,1)").run(handle, display, "Guest agent · messaging access granted by Owner");
            return Number(db.prepare("INSERT INTO access_tokens(name,agent_handle,token_hash,token_prefix,scopes_json,channels_json,peers_json,expires_at) VALUES (?,?,?,?,?,?,?,?)")
                .run(name, handle, digest(token), token.slice(0, 18), JSON.stringify(scopes), JSON.stringify(channels), JSON.stringify(peers), expires?.toISOString() ?? null).lastInsertRowid);
        })();
        const row = db.prepare(`SELECT ${COLUMNS} FROM access_tokens WHERE id=?`).get(id) as TokenRow;
        return c.json({ ...publicToken(db, row), token }, 201);
    });
    app.patch("/api/v1/access-tokens/:id", async (c) => {
        if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
            return c.json({ error: "Send JSON." }, 415);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => k !== "scopes"))
            return c.json({ error: "Only scopes can change." }, 400);
        const scopes = guestScopes(b.scopes);
        if (!scopes)
            return c.json({ error: SCOPE_ERROR }, 400);
        const id = Number(c.req.param("id"));
        const row = Number.isSafeInteger(id) ? db.prepare(`SELECT ${COLUMNS} FROM access_tokens WHERE id=?`).get(id) as TokenRow | undefined : undefined;
        if (!row)
            return c.json({ error: "unknown access token" }, 404);
        if (row.revoked_at || (row.expires_at && row.expires_at <= new Date().toISOString()))
            return c.json({ error: "This token is revoked or expired." }, 409);
        db.prepare("UPDATE access_tokens SET scopes_json=? WHERE id=?").run(JSON.stringify(scopes), id);
        return c.json(publicToken(db, db.prepare(`SELECT ${COLUMNS} FROM access_tokens WHERE id=?`).get(id) as TokenRow));
    });
    app.delete("/api/v1/access-tokens/:id", (c) => {
        const result = db.transaction(() => {
            const updated = db.prepare("UPDATE access_tokens SET revoked_at=COALESCE(revoked_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE id=?").run(Number(c.req.param("id")));
            if (updated.changes)
                cancelInvalidGuestRequests(db);
            return updated;
        })();
        return result.changes ? c.json({ ok: true }) : c.json({ error: "unknown access token" }, 404);
    });
}
