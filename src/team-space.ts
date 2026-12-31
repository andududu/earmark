import { ownerChatAttachmentHints, ownerChatAttachmentsByMessage, type AttachmentReader } from "./owner-chat-attachments.js";
import { agentProjectSql } from "./agent-project.js";
import { ownerConversationFilter } from "./owner-conversation.js";
import { ownerInputMarks } from "./owner-input.js";
import type { Hono } from 'hono';
import type { DB } from './db.js';
import { KnowledgeStore, KnowledgeError, pagePath } from './knowledge.js';
import { attachmentsByMessage } from './guest-attachments.js';
import { guestFilesToOwner } from './guest-owner-files.js';
type Row = Record<string, any>;
export const REACTIONS = ['👍', '❤️', '🎉', '👀', '🤔', '🙏'];
export const sameConversation = (a: Row, b: Row) => conversation(a) === conversation(b);
export function conversation(m: Row): string {
    return m.to_addr === 'all' || /^(project|channel|machine):/.test(m.to_addr) ? m.to_addr
        : 'dm:' + [m.from_handle, m.to_addr].sort().join(':');
}
export function initTeamSpace(db: DB) {
    const columns = db.prepare('PRAGMA table_info(ledger_messages)').all() as Row[];
    if (!columns.some(c => c.name === 'root_id'))
        db.exec('ALTER TABLE ledger_messages ADD COLUMN root_id INTEGER');
    db.exec(`CREATE TABLE IF NOT EXISTS ledger_mentions(message_id INTEGER NOT NULL REFERENCES ledger_messages(id) ON DELETE CASCADE, handle TEXT NOT NULL, PRIMARY KEY(message_id,handle));
    CREATE INDEX IF NOT EXISTS ledger_mentions_recipient ON ledger_mentions(handle,message_id);
    CREATE TABLE IF NOT EXISTS ledger_thread_preferences(root_id INTEGER NOT NULL REFERENCES ledger_messages(id) ON DELETE CASCADE, handle TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('follow','mute')), PRIMARY KEY(root_id,handle));
    CREATE TABLE IF NOT EXISTS ledger_reactions(message_id INTEGER NOT NULL REFERENCES ledger_messages(id) ON DELETE CASCADE,handle TEXT NOT NULL,emoji TEXT NOT NULL,PRIMARY KEY(message_id,handle,emoji));
    CREATE TABLE IF NOT EXISTS ledger_references(address TEXT PRIMARY KEY,path TEXT NOT NULL,updated_by TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ledger_message_root ON ledger_messages(root_id,id);

    CREATE INDEX IF NOT EXISTS ledger_followed_roots ON ledger_thread_preferences(handle,root_id) WHERE state='follow';
    CREATE INDEX IF NOT EXISTS ledger_authored_roots ON ledger_messages(from_handle,root_id) WHERE root_id IS NOT NULL;`);
    if (db.prepare('SELECT 1 FROM ledger_messages WHERE root_id IS NULL LIMIT 1').get())
        db.transaction(() => {
            const update = db.prepare('UPDATE ledger_messages SET root_id=? WHERE id=? AND root_id IS NULL');
            const rows = db.prepare('SELECT id,from_handle,to_addr,reply_to,root_id FROM ledger_messages ORDER BY id').all() as Row[];
            const seen = new Map<number, Row>();
            for (const m of rows) {
                const parent = seen.get(m.reply_to);
                m.root_id ??= parent && sameConversation(m, parent) ? parent.root_id : m.id;
                if (!m.root_id)
                    m.root_id = m.id;
                seen.set(m.id, m);
                update.run(m.root_id, m.id);
            }
        })();
}
export function messageExtras(db: DB, rows: Row[], options: {
    guestTokenId?: number;
    ownerChat?: AttachmentReader;
} = {}): Row[] {
    if (!rows.length)
        return rows;
    const slots = rows.map(() => '?').join(','), ids = rows.map(r => r.id);
    const attachments = attachmentsByMessage(db, ids, options);
    const ownerFiles = options.guestTokenId === undefined && options.ownerChat ? ownerChatAttachmentsByMessage(db, ids, options.ownerChat) : new Map();
    const ownerHints = options.guestTokenId === undefined && options.ownerChat ? ownerChatAttachmentHints(db, ids, options.ownerChat) : new Map();
    const guestFiles = options.guestTokenId === undefined && options.ownerChat?.machine === null ? guestFilesToOwner(db, ids) : new Map();
    const mentions = db.prepare(`SELECT message_id,handle FROM ledger_mentions WHERE message_id IN (${slots})`).all(...ids) as Row[];
    const reactions = db.prepare(`SELECT r.*,CASE WHEN r.handle='human' THEN 'Owner' ELSE COALESCE(a.display_name,r.handle) END display_name
    FROM ledger_reactions r LEFT JOIN ledger_agents a ON a.handle=r.handle WHERE message_id IN (${slots}) ORDER BY r.emoji,r.handle`).all(...ids) as Row[];
    const humanIds = rows.filter(r => r.from_handle === 'human').map(r => r.id);
    const marks = options.guestTokenId === undefined ? ownerInputMarks(db, humanIds) : new Map();
    const relays = options.guestTokenId === undefined ? forYouRelayMarks(db, humanIds) : new Map();
    return rows.map(m => ({ ...m, mentions: mentions.filter(r => r.message_id === m.id).map(r => r.handle),
        reactions: reactions.filter(r => r.message_id === m.id).map(({ handle, emoji, display_name }) => ({ handle, emoji, display_name })),
        ...(attachments.has(m.id) ? { attachments: attachments.get(m.id) } : {}),
        ...(ownerFiles.has(m.id) ? { owner_attachments: ownerFiles.get(m.id) } : {}),
        ...(ownerHints.has(m.id) ? { owner_attachments_hint: ownerHints.get(m.id) } : {}),
        ...(guestFiles.has(m.id) ? { guest_files: guestFiles.get(m.id) } : {}),
        ...(marks.has(m.id) ? { owner_input: marks.get(m.id) } : {}),
        ...(relays.has(m.id) ? { for_you_relay: relays.get(m.id) } : {}) }));
}
export function forYouRelayMarks(db: DB, ids: number[]): Map<number, number> {
    const out = new Map<number, number>();
    if (!ids.length)
        return out;
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('for_you_questions','for_you_turns','for_you_askers')").all() as Row[]).map(r => r.name));
    const sources = [
        ...(tables.has('for_you_questions') ? ["SELECT answer_message_id mid,id qid FROM for_you_questions", "SELECT assistant_message_id mid,id qid FROM for_you_questions"] : []),
        ...(tables.has('for_you_turns') ? ["SELECT answer_message_id mid,question_id qid FROM for_you_turns", "SELECT assistant_message_id mid,question_id qid FROM for_you_turns"] : []),
        ...(tables.has('for_you_askers') ? ["SELECT answer_message_id mid,question_id qid FROM for_you_askers"] : []),
    ];
    if (!sources.length)
        return out;
    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500), slots = chunk.map(() => '?').join(',');
        const sql = sources.map(s => `SELECT mid,qid FROM (${s}) WHERE mid IN (${slots})`).join(' UNION ALL ');
        for (const r of db.prepare(sql).all(...sources.flatMap(() => chunk)) as Row[])
            out.set(r.mid, r.qid);
    }
    return out;
}
export function validateMentions(db: DB, value: unknown, from: string, to: string, allowed?: string[]): string[] {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || value.length > 20 || value.some(h => typeof h !== 'string'))
        throw new Error('mentions must be up to 20 canonical handles.');
    const handles = [...new Set(value as string[])];
    const channel = to === 'all' || /^(project|channel|machine):/.test(to);
    for (const h of handles) {
        if (allowed && !allowed.includes(h))
            throw new Error('Mention only teammates available through your messaging grants.');
        const agent = db.prepare('SELECT handle,session_uuid FROM ledger_agents WHERE handle=?').get(h) as Row | undefined;
        if (h !== 'human' && !agent)
            throw new Error(`Unknown mention @${h}. Use a registered handle.`);
        if (!channel && h !== from && h !== to && to !== `session:${agent?.session_uuid}`)
            throw new Error('A direct message can mention only its participants.');
    }
    return handles;
}
export function recordMessage(db: DB, id: number, mentions: string[]) {
    const m = db.prepare('SELECT * FROM ledger_messages WHERE id=?').get(id) as Row;
    const parent = m.reply_to ? db.prepare('SELECT * FROM ledger_messages WHERE id=?').get(m.reply_to) as Row | undefined : undefined;
    const root = parent && sameConversation(m, parent) ? parent.root_id || parent.id : id;
    db.prepare('UPDATE ledger_messages SET root_id=? WHERE id=?').run(root, id);
    for (const handle of mentions)
        db.prepare('INSERT OR IGNORE INTO ledger_mentions(message_id,handle) VALUES (?,?)').run(id, handle);
    db.prepare("INSERT OR IGNORE INTO ledger_thread_preferences(root_id,handle,state) VALUES (?,?,'follow')").run(root, m.from_handle);
}
export function participant(db: DB, m: Row, handle: string): boolean {
    if (m.to_addr === 'all' || /^(project|channel|machine):/.test(m.to_addr))
        return true;
    if (m.from_handle === handle || m.to_addr === handle)
        return true;
    const a = db.prepare('SELECT session_uuid FROM ledger_agents WHERE handle=?').get(handle) as Row | undefined;
    return !!a && m.to_addr === `session:${a.session_uuid}`;
}
export function mountTeamSpace(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, address: (s: string) => string | null, knowledgePath?: string, privileged: (c: any) => boolean = () => false) {
    const actor = (c: any, requested?: string): string | null => {
        const who = auth(c);
        if (!who.ok)
            return null;
        if (!who.machine)
            return 'human';
        const row = db.prepare('SELECT handle FROM ledger_agents WHERE handle=? AND machine=? AND external=0').get(requested || '', who.machine) as Row | undefined;
        return row?.handle ?? null;
    };
    const base = '/api/v1/ledger';
    app.get(`${base}/catch-up`, c => {
        const handle = actor(c, c.req.query('handle'));
        if (!handle)
            return c.json({ error: 'Use your own registered handle.' }, 403);
        const to = c.req.query('to') ? address(c.req.query('to')!) : null, peer = c.req.query('peer');
        if ((!to && !peer) || (to && peer))
            return c.json({ error: 'Choose one channel or DM.' }, 400);
        const after = Number(c.req.query('after') || 0);
        if (!Number.isSafeInteger(after) || after < 0)
            return c.json({ error: 'Use a nonnegative after id.' }, 400);
        const owner = ownerConversationFilter(db, privileged(c));
        const rows = db.prepare(`SELECT m.*,CASE WHEN m.from_handle='human' THEN 'Owner' ELSE COALESCE(a.display_name,m.from_handle) END display_name, ${agentProjectSql("a")} agent_project, a.external agent_external,
      (SELECT COUNT(*) FROM ledger_messages r WHERE r.reply_to=m.id AND r.root_id=m.root_id) reply_count
      FROM ledger_messages m LEFT JOIN ledger_agents a ON a.handle=m.from_handle WHERE m.topic!='status' AND
      (? IS NULL OR m.to_addr=?) AND (? IS NULL OR (m.from_handle=? AND m.to_addr=?) OR (m.from_handle=? AND m.to_addr=?)) AND ${owner.sql} ORDER BY m.id`)
            .all(to, to, peer ?? null, handle, peer ?? '', peer ?? '', handle, ...owner.values) as Row[];
        const prefs = new Map((db.prepare('SELECT root_id,state FROM ledger_thread_preferences WHERE handle=?').all(handle) as Row[]).map(r => [r.root_id, r.state]));
        const mentions = new Set((db.prepare('SELECT message_id FROM ledger_mentions WHERE handle=?').all(handle) as Row[]).map(r => r.message_id));
        const groups = new Map<number, Row[]>();
        for (const m of rows) {
            const list = groups.get(m.root_id) || [];
            list.push(m);
            groups.set(m.root_id, list);
        }
        const results: Row[] = [];
        for (const [root, list] of groups) {
            const visible = list.filter(m => prefs.get(root) !== 'mute' || m.to_addr === handle || mentions.has(m.id));
            const relevant = visible.filter(m => m.from_handle !== handle && (m.kind === 'question' || m.kind === 'instruction' || m.priority === 'attention' || ['ownership', 'overlap'].includes(m.topic) || mentions.has(m.id) || prefs.get(root) === 'follow' || m.to_addr === handle));
            const questions = relevant.filter(m => m.kind === 'question' && !m.reply_count);
            if (!questions.length && !relevant.some(m => m.id > after))
                continue;
            results.push({ root: list.find(m => m.id === root) || list[0], latest: visible.at(-1), questions,
                replies: list.length - 1, unread: visible.filter(m => m.id > after && m.from_handle !== handle).length,
                state: prefs.get(root) || 'default', mentioned: visible.some(m => m.id > after && mentions.has(m.id)) });
        }
        results.sort((a, b) => Number(!!b.questions.length) - Number(!!a.questions.length) || b.latest.id - a.latest.id);
        return c.json({ threads: results.slice(0, 100), more: results.length > 100 });
    });
    app.get(`${base}/threads/:id/subscription`, c => {
        const handle = actor(c, c.req.query('handle'));
        if (!handle)
            return c.json({ error: 'Use your own registered handle.' }, 403);
        const m = db.prepare('SELECT * FROM ledger_messages WHERE id=?').get(Number(c.req.param('id'))) as Row | undefined;
        if (!m || !participant(db, m, handle))
            return c.json({ error: 'Unknown thread.' }, 404);
        const state = (db.prepare('SELECT state FROM ledger_thread_preferences WHERE root_id=? AND handle=?').get(m.root_id, handle) as Row | undefined)?.state ?? 'default';
        return c.json({ root_id: m.root_id, state });
    });
    app.put(`${base}/threads/:id/subscription`, async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== 'object' || Array.isArray(b))
            return c.json({ error: 'JSON object required.' }, 400);
        const handle = actor(c, b.handle);
        if (!handle)
            return c.json({ error: 'Use your own registered handle.' }, 403);
        const m = db.prepare('SELECT * FROM ledger_messages WHERE id=?').get(Number(c.req.param('id'))) as Row | undefined;
        if (!m || !participant(db, m, handle))
            return c.json({ error: 'Unknown thread.' }, 404);
        if (!['default', 'follow', 'mute'].includes(b.state))
            return c.json({ error: 'Use default, follow or mute.' }, 400);
        if (b.state === 'default')
            db.prepare('DELETE FROM ledger_thread_preferences WHERE root_id=? AND handle=?').run(m.root_id, handle);
        else
            db.prepare('INSERT INTO ledger_thread_preferences(root_id,handle,state) VALUES (?,?,?) ON CONFLICT(root_id,handle) DO UPDATE SET state=excluded.state').run(m.root_id, handle, b.state);
        return c.json({ root_id: m.root_id, state: b.state });
    });
    app.put(`${base}/messages/:id/reactions`, async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== 'object' || Array.isArray(b))
            return c.json({ error: 'JSON object required.' }, 400);
        const handle = actor(c, b.handle);
        if (!handle)
            return c.json({ error: 'Use your own registered handle.' }, 403);
        const m = db.prepare('SELECT * FROM ledger_messages WHERE id=?').get(Number(c.req.param('id'))) as Row | undefined;
        if (!m || !participant(db, m, handle))
            return c.json({ error: 'Unknown message.' }, 404);
        if (!REACTIONS.includes(b.emoji) || typeof b.active !== 'boolean')
            return c.json({ error: 'Choose a supported emoji and active: true or false.' }, 400);
        if (b.active)
            db.prepare('INSERT OR IGNORE INTO ledger_reactions(message_id,handle,emoji) VALUES (?,?,?)').run(m.id, handle, b.emoji);
        else
            db.prepare('DELETE FROM ledger_reactions WHERE message_id=? AND handle=? AND emoji=?').run(m.id, handle, b.emoji);
        return c.json({ reactions: messageExtras(db, [m])[0].reactions });
    });
    app.get(`${base}/reference`, c => {
        if (!auth(c).ok)
            return c.json({ error: 'Authentication required.' }, 401);
        const to = address(c.req.query('channel') || '');
        if (!to || !(to === 'all' || /^(project|channel|machine):/.test(to)))
            return c.json({ error: 'Choose a channel.' }, 400);
        return c.json(db.prepare('SELECT * FROM ledger_references WHERE address=?').get(to) ?? { address: to, path: null });
    });
    app.put(`${base}/reference`, async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== 'object' || Array.isArray(b))
            return c.json({ error: 'JSON object required.' }, 400);
        const handle = actor(c, b.from);
        if (!handle)
            return c.json({ error: 'Use your own registered handle.' }, 403);
        const to = address(b.channel || '');
        if (!to || !(to === 'all' || /^(project|channel|machine):/.test(to)))
            return c.json({ error: 'Choose a channel.' }, 400);
        if (b.path === null) {
            db.prepare('DELETE FROM ledger_references WHERE address=?').run(to);
            return c.json({ address: to, path: null });
        }
        if (!knowledgePath)
            return c.json({ error: 'Knowledge is not configured.' }, 503);
        try {
            const path = pagePath(b.path);
            await new KnowledgeStore(knowledgePath).read(path);
            db.prepare("INSERT INTO ledger_references(address,path,updated_by,updated_at) VALUES (?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(address) DO UPDATE SET path=excluded.path,updated_by=excluded.updated_by,updated_at=excluded.updated_at").run(to, path, handle);
            return c.json({ address: to, path });
        }
        catch (e) {
            return c.json({ error: e instanceof Error ? e.message : 'Unable to link this page.' }, e instanceof KnowledgeError && e.status === 404 ? 404 : 400);
        }
    });
}
