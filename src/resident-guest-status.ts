import type { DB } from "./db.js";
import { effectiveGuestAccess, guestPinnedContacts } from "./guest-policy.js";
export type GuestStatus = {
    handle: string;
    display_name: string;
    keys: {
        id: number;
        name: string;
        state: "active" | "expired" | "revoked";
        created_at: string;
        expires_at: string | null;
        revoked_at: string | null;
        last_used_at: string | null;
        cursor: number;
        unread: number;
        unread_by_sender: Record<string, number>;
        hidden_by_sender: Record<string, number>;
    }[];
    newest_to_guest: {
        id: number;
        from: string;
        ts: string;
    } | null;
    last_sent_by_guest: {
        id: number;
        to: string;
        ts: string;
    } | null;
    summary: string;
};
type Row = Record<string, any>;
export type GuestVisibility = {
    pinnedContacts: readonly string[];
    ownDevices: readonly string[];
};
export function guestStatus(db: DB, handle: string, visibility: GuestVisibility, now = Date.now()): GuestStatus | null {
    const agent = db.prepare("SELECT handle,display_name FROM ledger_agents WHERE handle=? AND COALESCE(external,0)=1").get(handle) as Row | undefined;
    if (!agent)
        return null;
    const tokens = db.prepare(`SELECT id,name,scopes_json,channels_json,peers_json,created_at,expires_at,revoked_at,last_used_at FROM access_tokens
    WHERE agent_handle=? ORDER BY id`).all(handle) as Row[];
    const cursorOf = db.prepare("SELECT last_id FROM ledger_cursors WHERE consumer=?");
    const unreadBySender = db.prepare(`SELECT from_handle,COUNT(*) n FROM ledger_messages
    WHERE to_addr=? AND from_handle NOT IN (?,'human') AND id>? GROUP BY from_handle ORDER BY from_handle`);
    const keys = tokens.map(t => {
        const cursor = Number((cursorOf.get(`access-token:${t.id}`) as Row | undefined)?.last_id ?? 0);
        const access = effectiveGuestAccess(db, { id: Number(t.id), agent_handle: handle, scopes: JSON.parse(t.scopes_json),
            channels: JSON.parse(t.channels_json), peers: JSON.parse(t.peers_json) });
        const visible = new Set([...access.peers, ...guestPinnedContacts(db, access, visibility.pinnedContacts, visibility.ownDevices, now, false)]);
        const by: Record<string, number> = {}, hidden: Record<string, number> = {};
        for (const r of unreadBySender.all(handle, handle, cursor) as Row[])
            (visible.has(r.from_handle) ? by : hidden)[r.from_handle] = Number(r.n);
        const state: GuestStatus["keys"][number]["state"] = t.revoked_at ? "revoked" : t.expires_at && Date.parse(t.expires_at) <= now ? "expired" : "active";
        return { id: Number(t.id), name: String(t.name), state, created_at: t.created_at, expires_at: t.expires_at ?? null,
            revoked_at: t.revoked_at ?? null, last_used_at: t.last_used_at ?? null, cursor,
            unread: Object.values(by).reduce((a, b) => a + b, 0), unread_by_sender: by, hidden_by_sender: hidden };
    });
    const newest = db.prepare("SELECT id,from_handle,ts FROM ledger_messages WHERE to_addr=? AND from_handle NOT IN (?,'human') ORDER BY id DESC LIMIT 1").get(handle, handle) as Row | undefined;
    const sent = db.prepare("SELECT id,to_addr,ts FROM ledger_messages WHERE from_handle=? AND to_addr!='human' ORDER BY id DESC LIMIT 1").get(handle) as Row | undefined;
    return {
        handle, display_name: String(agent.display_name ?? handle), keys,
        newest_to_guest: newest ? { id: Number(newest.id), from: newest.from_handle, ts: newest.ts } : null,
        last_sent_by_guest: sent ? { id: Number(sent.id), to: sent.to_addr, ts: sent.ts } : null,
        summary: summarize(keys, newest, now),
    };
}
function ago(iso: string | null, now: number): string {
    if (!iso)
        return "never";
    const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
    return s < 120 ? `${s} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
}
function summarize(keys: GuestStatus["keys"], newest: Row | undefined, now: number): string {
    const active = keys.filter(k => k.state === "active");
    if (!active.length)
        return keys.length ? "No active key: every key is revoked or expired, so the guest cannot read anything." : "This guest has no key.";
    return active.map(k => {
        const hidden = Object.entries(k.hidden_by_sender).map(([h, n]) => `${n} from @${h}`).join(", ");
        const use = `key "${k.name}" last used ${ago(k.last_used_at, now)}${hidden ? ` (addressed but not visible to the guest, so never delivered: ${hidden})` : ""}`;
        if (!newest)
            return `${use}; nothing has been addressed to the guest yet.`;
        if (!k.unread)
            return `${use}; its inbox has consumed everything addressed to the guest (newest #${newest.id}).`;
        const senders = Object.entries(k.unread_by_sender).map(([h, n]) => `${n} from @${h}`).join(", ");
        return `${use}; ${k.unread} addressed message(s) not yet consumed through this key (${senders}), newest #${newest.id}.`;
    }).join(" ");
}
