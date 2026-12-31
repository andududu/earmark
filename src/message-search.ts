import type { DB } from './db.js';
import { MESSAGE_SEARCH_INDEX, messageSearchIndexReady } from './message-search-index.js';
export function messageSearch(db: DB, query: string, address: (s: string) => string | null, allowedSenders?: string[]) {
    const conditions: string[] = [], values: (string | number)[] = [];
    const text = query.replace(/(?:^|\s)(from|in|before|after):("[^"]+"|\S+)/gi, (_, op: string, raw: string) => {
        const value = raw.replace(/^"|"$/g, '').replace(/^[@#]/, '');
        if (op.toLowerCase() === 'from') {
            const candidates = /^(siteowner|human)$/i.test(value) ? [{ handle: 'human' }]
                : db.prepare('SELECT handle FROM ledger_agents WHERE handle=? COLLATE NOCASE OR display_name=? COLLATE NOCASE').all(value, value) as {
                    handle: string;
                }[];
            const agents = allowedSenders ? candidates.filter(a => allowedSenders.includes(a.handle)) : candidates;
            if (agents.length !== 1)
                throw new Error(`Unknown or ambiguous sender “${value}”. Use their @handle.`);
            conditions.push('m.from_handle=?');
            values.push(agents[0].handle);
        }
        else if (op.toLowerCase() === 'in') {
            const names = value.includes(':') ? [address(value.toLowerCase())] : value.toLowerCase() === 'general' ? [address('all')]
                : [address('project:' + value.toLowerCase()), address('channel:' + value.toLowerCase()),
                    db.prepare('SELECT name FROM machines WHERE name=? COLLATE NOCASE').get(value) ? address('machine:' + value.toLowerCase()) : null];
            const found = [...new Set(names.filter(Boolean))];
            if (found.length !== 1)
                throw new Error(`Unknown or ambiguous channel “${value}”. Use in:project:name or in:channel:name.`);
            conditions.push('m.to_addr=?');
            values.push(found[0]!);
        }
        else {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)
                throw new Error('Use before:YYYY-MM-DD or after:YYYY-MM-DD (UTC).');
            conditions.push(`m.ts${op.toLowerCase() === 'before' ? '<' : '>='}?`);
            values.push(value + 'T00:00:00.000Z');
        }
        return ' ';
    }).trim();
    const indexed: string[] = [];
    for (const word of text.match(/"[^"]+"|\S+/g) ?? []) {
        const term = word.replace(/^"|"$/g, '');
        if (term.includes('\0')) {
            conditions.push('instr(lower(m.body),lower(?))>0');
            values.push(term);
            continue;
        }
        conditions.push("(m.body LIKE ? ESCAPE '\\' OR (instr(CAST(m.body AS BLOB),x'00')>0 AND instr(lower(m.body),lower(?))>0))");
        values.push(`%${term.replace(/[\\%_]/g, c => '\\' + c)}%`, term);
        if ([...term].length >= 3 && !term.includes('\0'))
            indexed.push(`"${term.replace(/"/g, '""')}"`);
    }
    const index = indexed.length && messageSearchIndexReady(db)
        ? { sql: `m.id IN (SELECT rowid FROM ${MESSAGE_SEARCH_INDEX} WHERE ${MESSAGE_SEARCH_INDEX} MATCH ?)`, values: [indexed.join(' AND ')] } : null;
    return { sql: conditions.length ? conditions.join(' AND ') : '1', values, text, index };
}
