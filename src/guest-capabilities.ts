import type { Hono } from "hono";
import type { DB } from "./db.js";
import type { GuestAccess } from "./access-tokens.js";
import { basicUser, cookieUser } from "./auth.js";
import { UUID } from "./tmux-runtime.js";
import { ignoredSession } from "./ignore.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import { GUEST_REPLY_WINDOW_MS, OWNER_ADDRESS, effectiveGuestAccess, guestOwnerContact, guestPinnedContacts, residentGuestContact } from "./guest-policy.js";
import { guestMayAttach } from "./guest-mail.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export type GuestCapabilityOptions = {
    ownDevices: () => readonly string[];
    pinnedContacts: () => readonly string[];
    ownerContacts: () => readonly unknown[];
};
type Row = {
    id: number;
    name: string;
    agent_handle: string;
    scopes_json: string;
    channels_json: string;
    peers_json: string;
    created_at: string;
    expires_at: string | null;
    last_used_at: string | null;
};
export type GuestCapability = {
    handle: string;
    display_name: string;
    key_name: string;
    key_id: number;
    created_at: string;
    expires_at: string | null;
    last_used_at: string | null;
    scopes: string[];
    message_to: string[];
    read_from: string[];
    files_to: string[];
    files_from: string[];
    channels: string[];
    summary: string;
};
const names = (db: DB, handles: readonly string[]) => handles.map(h => {
    if (h === OWNER_ADDRESS)
        return "Owner";
    const row = db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?").get(h) as {
        display_name: string | null;
    } | undefined;
    return row?.display_name ? `${row.display_name} (@${h})` : `@${h}`;
});
const list = (items: string[]) => items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
export function guestCapabilities(db: DB, options: GuestCapabilityOptions, now = Date.now()): GuestCapability[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_tokens'").get())
        return [];
    const rows = db.prepare(`SELECT id,name,agent_handle,scopes_json,channels_json,peers_json,created_at,expires_at,last_used_at FROM access_tokens
    WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY id DESC`).all(new Date(now).toISOString()) as Row[];
    const assistant = residentGuestContact(db);
    return rows.map(row => {
        const stored: GuestAccess = { id: row.id, agent_handle: row.agent_handle, scopes: JSON.parse(row.scopes_json),
            channels: JSON.parse(row.channels_json), peers: JSON.parse(row.peers_json) };
        const access = effectiveGuestAccess(db, stored);
        const read = access.scopes.includes("messages:read"), write = access.scopes.includes("messages:write");
        const pinned = [...options.pinnedContacts()], devices = [...options.ownDevices()];
        const owner = guestOwnerContact(access, options.ownerContacts()) ? [OWNER_ADDRESS] : [];
        const recent = guestPinnedContacts(db, access, pinned, devices, now, true).filter(h => !access.peers.includes(h));
        const everyone = guestPinnedContacts(db, access, pinned, devices, now, false).filter(h => !access.peers.includes(h));
        const messageTo = write ? [...access.peers, ...recent, ...owner] : [];
        const readFrom = read ? [...access.peers, ...everyone, ...owner] : [];
        const attach = guestMayAttach(access);
        const filesTo = attach ? [...access.peers, ...owner] : [];
        const filesFrom = read ? [...access.peers, ...owner] : [];
        const who = names(db, [row.agent_handle])[0];
        const lines: string[] = [];
        const reach = owner.length ? "so it can reach only Owner" : "so it can reach no one";
        if (!access.peers.length)
            lines.push(assistant ? `It has no Resident contact (its key does not name @${assistant.handle}), ${reach}.` : `No Resident is configured, ${reach}.`);
        lines.push(messageTo.length ? `It can message ${list(names(db, messageTo))}.` : write ? "It can message no one." : "It cannot send messages (no write scope).");
        if (recent.length)
            lines.push(`Agents are reachable only for ${GUEST_REPLY_WINDOW_MS / 86400000} days after they last wrote to it.`);
        lines.push(readFrom.length ? `It can read its conversations with ${list(names(db, readFrom))}.` : "It cannot read messages (no read scope).");
        lines.push(filesTo.length ? `It can send files to ${list(names(db, filesTo))}, nobody else.`
            : `It cannot send files (${!write ? "no write scope" : !access.scopes.includes("attachments:write") ? "no attachments scope" : "no Resident contact"}).`);
        if (filesFrom.length)
            lines.push(`It can download files sent to it by ${list(names(db, filesFrom))}.`);
        lines.push("It has no channel access.");
        return { handle: row.agent_handle, display_name: who, key_name: row.name, key_id: row.id, created_at: row.created_at,
            expires_at: row.expires_at, last_used_at: row.last_used_at, scopes: access.scopes, message_to: messageTo, read_from: readFrom,
            files_to: filesTo, files_from: filesFrom, channels: access.channels, summary: `${who}: ${lines.join(" ")}` };
    });
}
export function mountGuestCapabilities(app: Hono, db: DB, auth: Auth, options: GuestCapabilityOptions): void {
    const resident = (c: any): boolean => {
        const a = auth(c);
        if (!a.ok || !a.machine || !options.ownDevices().some(m => m.toLowerCase() === a.machine!.toLowerCase()))
            return false;
        const p = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
            ? db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined : undefined;
        if (!p?.session_uuid || !UUID.test(p.session_uuid) || !p.handle || p.launch_id == null || p.machine !== a.machine)
            return false;
        if (!residentSessionBound(db, a.machine, c.req.header("x-earmark-resident-session"), (m, u) => ignoredSession(db, m, u)).ok)
            return false;
        return residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), true);
    };
    app.get("/api/v1/ledger/guest-capabilities", c => {
        c.header("Cache-Control", "no-store");
        const bearer = /^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim());
        const allowed = bearer ? resident(c) : !!(cookieUser(c, db) ?? basicUser(c, db));
        if (!allowed)
            return c.json({ error: "Only Owner's account or Resident's strict resident binding can read guest capabilities." }, 403);
        const guests = guestCapabilities(db, options);
        if (c.req.query("format") === "text")
            return c.text(guests.length ? guests.map(g => g.summary).join("\n\n") : "No active guest keys.");
        return c.json({ guests });
    });
}
