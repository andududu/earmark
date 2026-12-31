import { watchRemovalClosure } from './agent-removal-closure.js';
import { createHash } from 'node:crypto';
import { bodyLimit } from 'hono/body-limit';
import { checkResidentSecret, RESIDENT_SECRET_HEADER } from './resident-secret.js';
import type { Hono } from 'hono';
import type { DB } from './db.js';
import { ownerBrowserSession, browserCsrf, verifiedBrowserOrigin, sameBrowserOrigin, validBrowserCsrf, type BrowserOriginPolicy } from './browser-security.js';
import { residentSessionBound } from './autonomy-source-grants.js';
import { ignoredSession } from './ignore.js';
import { RemovalError, removalTarget, planAgentRemoval, beginAgentRemoval, runAgentRemoval, initAgentRemoval, startRemovalRecovery, type RemovalOptions } from './agent-removal.js';
export interface RemovalApiOptions extends RemovalOptions {
    originPolicy?: () => BrowserOriginPolicy;
}
export function removalOperator(c: any, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, options: RemovalApiOptions, write = false): Response | null {
    if (/^Bearer\s/i.test(c.req.header('authorization') ?? '')) {
        const who = auth(c), session = c.req.header('x-earmark-resident-session');
        if (!who.ok || !who.machine || !session || !residentSessionBound(db, who.machine, session, (m, u) => ignoredSession(db, m, u)).ok)
            return c.json({ error: 'Agent removal is only for the signed-in owner or the bound resident assistant.' }, 403);
        const binding = db.prepare("SELECT session_uuid,launch_id FROM resident_profile WHERE id='resident'").get() as {
            session_uuid: string;
            launch_id: number;
        } | undefined;
        if (!binding || checkResidentSecret(db, binding, c.req.header(RESIDENT_SECRET_HEADER)) !== 'valid')
            return c.json({ error: 'Current resident credentials are required.' }, 403);
        return null;
    }
    const principal = ownerBrowserSession(c, db);
    if (!principal)
        return c.json({ error: 'Sign in to the owner dashboard.' }, 401);
    const origin = options.originPolicy && verifiedBrowserOrigin(c, options.originPolicy());
    if (!origin || !sameBrowserOrigin(c, origin) || (write && !validBrowserCsrf(c, principal)))
        return c.json({ error: 'Use the same-origin owner dashboard and its confirmation token.' }, 403);
    return null;
}
export function mountAgentRemoval(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, options: RemovalApiOptions = {}) {
    initAgentRemoval(db);
    startRemovalRecovery(db, options);
    const fail = (c: any, e: unknown) => e instanceof RemovalError ? c.json({ error: e.message }, e.status) : c.json({ error: 'Removal could not be confirmed. Check its receipt before retrying.' }, 500);
    const base = '/api/v1/ledger/agent-removal';
    app.use(`${base}/*`, async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
    app.use(`${base}/*`, bodyLimit({ maxSize: 8192, onError: c => c.json({ error: 'The removal request is too large.' }, 413) }));
    app.get(`${base}/preview/:handle`, async (c) => {
        const denied = removalOperator(c, db, auth, options);
        if (denied)
            return denied;
        try {
            const plan = await planAgentRemoval(db, removalTarget(db, c.req.param('handle')), options), principal = ownerBrowserSession(c, db);
            return c.json({ target: plan.target, places: plan.places, blockers: plan.blockers, conversations: plan.conversations, preview_token: plan.token, csrf_token: principal ? browserCsrf(principal) : null });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${base}/closure/:handle`, async (c) => {
        const denied = removalOperator(c, db, auth, options, true);
        if (denied)
            return denied;
        try {
            watchRemovalClosure(db, removalTarget(db, c.req.param('handle')));
            return c.json({ checking: true, reason: 'Wait for fresh device reports, then read a fresh preview.' });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(`${base}/open`, c => {
        const denied = removalOperator(c, db, auth, options);
        if (denied)
            return denied;
        const jobs = db.prepare("SELECT j.id,j.state,json_extract(j.target_json,'$.handle') handle,p.reason FROM agent_removal_jobs j LEFT JOIN agent_removal_pauses p ON p.job_id=j.id WHERE j.state IN ('preparing','verifying','removing') ORDER BY j.created_at").all();
        const principal = ownerBrowserSession(c, db);
        return c.json({ jobs, csrf_token: principal ? browserCsrf(principal) : null });
    });
    app.post(`${base}/remove`, async (c) => {
        const denied = removalOperator(c, db, auth, options, true);
        if (denied)
            return denied;
        try {
            const b = await c.req.json();
            if (typeof b?.handle !== 'string' || typeof b.preview_token !== 'string' || typeof b.confirm_session !== 'string')
                throw new RemovalError('Preview one exact agent first.', 400);
            if (typeof b.request_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(b.request_id))
                throw new RemovalError('Save a request UUID before confirming removal.', 400);
            const prior = db.prepare('SELECT id,session_ref,state FROM agent_removal_jobs WHERE id=?').get(b.request_id) as {
                id: string;
                session_ref: string;
                state: string;
            } | undefined;
            if (prior) {
                if (prior.session_ref !== createHash('sha256').update(JSON.stringify(b.confirm_session)).digest('hex'))
                    throw new RemovalError('That request id belongs to a different session.');
                return c.json({ removal_id: prior.id, state: prior.state, resume: `${base}/${prior.id}/resume` }, 202);
            }
            const plan = await planAgentRemoval(db, removalTarget(db, b.handle), options);
            if (plan.token !== b.preview_token)
                throw new RemovalError('The preview changed. Read a fresh preview before confirming.');
            const id = await beginAgentRemoval(db, plan, b.confirm_session, { ...options, requestId: b.request_id });
            return c.json({ removal_id: id, state: 'removing', resume: `${base}/${id}/resume` }, 202);
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${base}/:id/resume`, async (c) => {
        const denied = removalOperator(c, db, auth, options, true);
        if (denied)
            return denied;
        try {
            return c.json(await runAgentRemoval(db, c.req.param('id'), options));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(`${base}/:id`, c => {
        const denied = removalOperator(c, db, auth, options);
        if (denied)
            return denied;
        const row = db.prepare('SELECT state,receipt_json FROM agent_removal_jobs WHERE id=?').get(c.req.param('id')) as {
            state: string;
            receipt_json: string | null;
        } | undefined;
        return row ? c.json({ state: row.state, ...(row.receipt_json ? JSON.parse(row.receipt_json) : {}), csrf_token: ownerBrowserSession(c, db) ? browserCsrf(ownerBrowserSession(c, db)!) : null }) : c.json({ error: 'No removal receipt has that id.' }, 404);
    });
}
