import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import type { DB } from './db.js';
import { KnowledgeError, KnowledgeStore } from './knowledge.js';
import { agentRemovalPages, unverifiedAgentPages } from './agent-removal-wiki.js';
import { closed, removalTarget, RemovalError } from './agent-removal.js';
import { removalOperator, type RemovalApiOptions } from './agent-removal-api.js';
import { ownerBrowserSession, browserCsrf } from './browser-security.js';
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
const handleName = (value: unknown) => {
    if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(value) || ['human', 'earmark', 'all'].includes(value))
        throw new KnowledgeError('Choose one exact agent handle.');
    return value;
};
export async function previewWikiRemoval(store: KnowledgeStore, value: unknown) {
    const handle = handleName(value), created = await agentRemovalPages(store, handle), unverified = await unverifiedAgentPages(store, handle), head = await store.head();
    if ([...created, ...unverified].some(p => p.head !== head))
        throw new KnowledgeError('The wiki changed while checking its history. Preview again.', 409);
    const ownSpace = (name: string) => name === `Agents/${handle}.md` || name.startsWith(`Agents/${handle}/`);
    const pages = [...created.map(p => ({ path: p.path, version: p.version, action: ownSpace(p.path) && !p.editedByOthers ? 'remove' as const : 'keep' as const, reason: !ownSpace(p.path) ? 'Written by this agent in a shared or another space; it stays.' : p.editedByOthers ? 'Other people edited this page; it stays.' : 'Created and edited only by this agent in its own space.' })), ...unverified.map(p => ({ path: p.path, version: p.version, action: 'keep' as const, reason: 'Creation by this agent could not be verified; it stays.' }))].sort((a, b) => a.path.localeCompare(b.path));
    const token = createHash('sha256').update(JSON.stringify({ handle, head, pages })).digest('hex');
    return { handle, head, pages, preview_token: token, history_retained: true };
}
export function mountAgentRemovalWiki(app: Hono, db: DB, auth: Auth, store: KnowledgeStore, options: RemovalApiOptions) {
    const base = '/api/v1/ledger/agent-removal/wiki';
    const checkTarget = (handle: string) => {
        const row = db.prepare('SELECT external FROM ledger_agents WHERE handle=?').get(handle) as {
            external: number;
        } | undefined;
        const guestTable = db.prepare("SELECT 1 FROM sqlite_master WHERE name='access_tokens' AND type='table'").get();
        if (row?.external || guestTable && db.prepare('SELECT 1 FROM access_tokens WHERE agent_handle=?').get(handle))
            throw new RemovalError('Guest pages are outside agent removal.', 403);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger_agent_rebinds'").get() && db.prepare('SELECT 1 FROM ledger_agent_rebinds WHERE handle=? AND old_session_uuid<>new_session_uuid LIMIT 1').get(handle))
            throw new RemovalError('This name was used for more than one session. Its wiki authorship cannot be assigned safely to one agent.');
        if (row) {
            const reason = closed(db, removalTarget(db, handle));
            if (reason)
                throw new RemovalError(reason);
        }
    };
    const fail = (c: any, error: unknown) => error instanceof KnowledgeError || error instanceof RemovalError ? c.json({ error: error.message }, error.status) : c.json({ error: 'The wiki operation was not confirmed. Check its history before retrying.' }, 500);
    app.get(`${base}/preview/:handle`, async (c) => {
        const denied = removalOperator(c, db, auth, options);
        if (denied)
            return denied;
        try {
            const handle = handleName(c.req.param('handle'));
            checkTarget(handle);
            const preview = await previewWikiRemoval(store, handle), owner = ownerBrowserSession(c, db);
            return c.json({ ...preview, csrf_token: owner ? browserCsrf(owner) : null });
        }
        catch (error) {
            return fail(c, error);
        }
    });
    app.post(`${base}/remove`, async (c) => {
        const denied = removalOperator(c, db, auth, options, true);
        if (denied)
            return denied;
        try {
            const body = await c.req.json(), handle = handleName(body.handle);
            if (body.confirm_handle !== handle || typeof body.preview_token !== 'string')
                throw new KnowledgeError('Confirm the exact handle and its fresh wiki preview.');
            checkTarget(handle);
            const preview = await previewWikiRemoval(store, handle);
            if (preview.preview_token !== body.preview_token)
                throw new KnowledgeError('The wiki preview changed. Read it again before removing pages.', 409);
            const pages = preview.pages.filter(p => p.action === 'remove'), who = auth(c), resident = who.machine ? db.prepare("SELECT handle,name FROM resident_profile WHERE id='resident'").get() as {
                handle: string;
                name: string;
            } : null;
            const author = resident ? { name: resident.name || resident.handle, handle: resident.handle, machine: who.machine } : { name: 'Owner', handle: 'human', machine: null };
            checkTarget(handle);
            const receipt = pages.length ? await store.removePages(pages, preview.head, author, 'Remove pages created by a closed agent') : { removed_pages: 0, revision: preview.head, history_retained: true };
            return c.json({ ...receipt, kept_pages: preview.pages.length - pages.length, reason: preview.pages.length > pages.length ? 'Shared pages and pages with other or uncertain authorship were kept.' : null });
        }
        catch (error) {
            return fail(c, error);
        }
    });
}
