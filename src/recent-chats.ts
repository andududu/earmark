import type { DB } from "./db.js";
import { ownerConversationFilter } from "./owner-conversation.js";
import { credentialShaped } from "./wiki-upkeep.js";
import { agentAvatarSvg } from "./agent-avatar.js";
export const RECENT_CHATS_MAX = 10;
const PREVIEW_CHARS = 140;
export type RecentChat = {
    handle: string;
    name: string;
    last_message_id: number;
    last_message_at: string;
    last_from_siteowner: boolean;
    preview: string | null;
    avatar_svg: string | null;
};
type Row = {
    handle: string;
    name: string | null;
};
type Latest = {
    id: number;
    ts: string;
    from_handle: string;
    body: string;
};
export function plainLine(body: string): string {
    return body
        .replace(/\[([^\]\n]*)\]\([^)\s]*\)/g, "$1")
        .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, "")
        .replace(/(\*\*|__|`+)/g, "")
        .replace(/\s+/g, " ").trim();
}
export function recentChats(db: DB, limit = 3): RecentChat[] {
    const n = Math.max(1, Math.min(RECENT_CHATS_MAX, Math.floor(limit) || 3));
    const owner = ownerConversationFilter(db, false, "m");
    const rows = db.prepare(`SELECT m.to_addr handle, MAX(m.id) sent, a.display_name name FROM ledger_messages m
      LEFT JOIN ledger_agents a ON a.handle = m.to_addr
      WHERE m.from_handle='human' AND m.to_addr NOT IN ('all','human') AND m.to_addr NOT LIKE '%:%' AND ${owner.sql}
      GROUP BY m.to_addr ORDER BY sent DESC LIMIT ?`).all(...owner.values, n) as Row[];
    const latest = db.prepare(`SELECT id, ts, from_handle, body FROM ledger_messages
      WHERE id = (SELECT MAX(id) FROM (
        SELECT MAX(id) id FROM ledger_messages WHERE from_handle='human' AND to_addr=? AND topic!='status'
        UNION ALL SELECT MAX(id) FROM ledger_messages WHERE from_handle=? AND to_addr='human' AND topic!='status'))`);
    const out: RecentChat[] = [];
    for (const r of rows) {
        const m = latest.get(r.handle, r.handle) as Latest | undefined;
        if (!m)
            continue;
        const line = plainLine(m.body);
        const name = r.name?.trim() || r.handle;
        out.push({
            handle: r.handle,
            name,
            last_message_id: m.id,
            last_message_at: m.ts,
            last_from_siteowner: m.from_handle === "human",
            preview: credentialShaped(m.body) ? null : line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line,
            avatar_svg: agentAvatarSvg(name),
        });
    }
    return out;
}
