import type { DB } from "./db.js";
import { sameConversation } from "./team-space.js";
type Kind = "dm" | "reply" | "mention";
interface NetworkLink {
    source: string;
    target: string;
    count: number;
    dm: number;
    reply: number;
    mention: number;
    last_at: string;
    last_message_id: number;
    last_from: string;
    last_to: string;
}
export function agentNetwork(db: DB, hours: number, now = Date.now()) {
    const generated_at = new Date(now).toISOString();
    const since = new Date(now - hours * 3600000).toISOString();
    const agents = db.prepare(`SELECT handle, session_uuid FROM ledger_agents a
    WHERE handle NOT IN ('human','earmark') AND NOT EXISTS (
      SELECT 1 FROM ignored_sessions i WHERE i.machine=a.machine AND i.session_uuid=a.session_uuid)`)
        .all() as {
        handle: string;
        session_uuid: string | null;
    }[];
    const nodes = new Map(agents.map(a => [a.handle, { handle: a.handle, sent: 0, received: 0, last_message_at: null as string | null }]));
    const sessions = new Map<string, string | null>();
    for (const a of agents)
        if (a.session_uuid)
            sessions.set(a.session_uuid, sessions.has(a.session_uuid) ? null : a.handle);
    const resolve = (address: string) => nodes.has(address) ? address : address.startsWith("session:") ? sessions.get(address.slice(8)) : null;
    const limit = 5000;
    const rows = db.prepare(`SELECT m.id,m.from_handle,m.to_addr,m.ts,
      p.from_handle parent_from,p.to_addr parent_to,
      (SELECT json_group_array(handle) FROM ledger_mentions x WHERE x.message_id=m.id) mentions
    FROM ledger_messages m LEFT JOIN ledger_messages p ON p.id=m.reply_to
    WHERE m.ts>=? AND m.ts<=? ORDER BY m.ts DESC,m.id DESC LIMIT ?`).all(since, generated_at, limit + 1) as {
        id: number;
        from_handle: string;
        to_addr: string;
        ts: string;
        parent_from: string | null;
        parent_to: string | null;
        mentions: string;
    }[];
    const links = new Map<string, NetworkLink>();
    const events: {
        id: number;
        from: string;
        to: string;
        kind: Kind;
        ts: string;
    }[] = [];
    let message_count = 0;
    for (const m of rows.slice(0, limit)) {
        const sender = nodes.get(m.from_handle);
        if (!sender)
            continue;
        sender.sent++;
        sender.last_message_at ??= m.ts;
        message_count++;
        const recipients = new Map<string, Kind>();
        const add = (handle: string | null | undefined, kind: Kind) => {
            if (handle && handle !== sender.handle && nodes.has(handle) && !recipients.has(handle))
                recipients.set(handle, kind);
        };
        add(resolve(m.to_addr), "dm");
        if (m.parent_from && sameConversation(m, { from_handle: m.parent_from, to_addr: m.parent_to }))
            add(m.parent_from, "reply");
        for (const mention of JSON.parse(m.mentions) as string[])
            add(mention, "mention");
        for (const [recipient, kind] of recipients) {
            const receiver = nodes.get(recipient)!;
            receiver.received++;
            receiver.last_message_at ??= m.ts;
            const [source, target] = [sender.handle, recipient].sort();
            const key = JSON.stringify([source, target]);
            let link = links.get(key);
            if (!link) {
                link = { source, target, count: 0, dm: 0, reply: 0, mention: 0,
                    last_at: m.ts, last_message_id: m.id, last_from: sender.handle, last_to: recipient };
                links.set(key, link);
            }
            link.count++;
            link[kind]++;
            if (events.length < 40)
                events.push({ id: m.id, from: sender.handle, to: recipient, kind, ts: m.ts });
        }
    }
    return { generated_at, since, hours, truncated: rows.length > limit, message_count, nodes: [...nodes.values()], links: [...links.values()], events };
}
