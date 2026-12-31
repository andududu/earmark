import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DB } from './db.js';
import { basicUser, cookieUser } from './auth.js';
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from './browser-security.js';
import { AutonomyError, AutonomyStore, type AutonomyAction, type AutonomyOwner, type AutonomyAssignment, type AutonomyBinding, type AutonomyScope } from './autonomy-store.js';
import { ensureAutonomyCapabilities, mintAutonomyCapability, resolveAutonomyCapability, type CapabilityPrincipal, bindingCurrent } from './autonomy-capabilities.js';
import { readConversationMessages } from './conversation-store.js';
import { ignoredSession, ignoresPath } from './ignore.js';
import { privateAgent } from './incognito.js';
import { recordMessage } from './team-space.js';
import { redactConversationText } from './conversation-normalize.js';
import { mountAutonomyRuntimeRoutes, type OwnerNotification } from './autonomy-runtime-api.js';
import { acknowledgeSourceGrant, assertGrantMayCorrect, checkSourceGrant, residentSessionBound, resolveSourceImport, type SourceGrant } from './autonomy-source-grants.js';
import { applyEnrollmentPolicy, readGrantGoals, type SubscriptionAvailabilityLookup } from './autonomy-enrollment.js';
import { ownerRequestInstruction, readGoalSources, recordGoalSource } from './autonomy-supervisor.js';
import { grantCoordinator, listCoordinatorGrants, revokeCoordinator } from './autonomy-coordinator.js';
const BASE = '/api/v1/ledger/autonomy', UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Actor = AutonomyOwner | CapabilityPrincipal;
const exact = (value: any, keys: string[]) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
function fail(code: 'invalid_input' | 'forbidden' | 'not_found' | 'conflict' | 'fenced' | 'scope_violation', message: string): never { throw new AutonomyError(code, message); }
function page(c: Context) {
    const limit = c.req.query('limit') === undefined ? 20 : Number(c.req.query('limit')), before = c.req.query('before') === undefined ? undefined : Number(c.req.query('before'));
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || before !== undefined && (!Number.isSafeInteger(before) || before < 1))
        fail('invalid_input', 'Use limit1–100 and a positive before.');
    return { limit, before };
}
export type ArchiveSourceScope = {
    sourceId: string;
    generation: string;
    start: number;
    end: number;
};
export type ArchiveTextAccess = {
    allowed: true;
    evidence?: unknown;
    covers?: (row: {
        provenance: ArchiveSourceScope;
    }) => boolean;
    coveredSources?: string[];
} | {
    allowed: false;
    reason: string;
    refreshable: boolean;
    detail: string;
};
export type ArchiveTextAccessFn = (db: DB, ref: {
    machineId: number;
    machine: string;
    harness: 'codex' | 'claude-code';
    sessionUuid: string;
}) => ArchiveTextAccess;
export class StaleAutonomyCredential extends Error {
    constructor(message = 'Credential is no longer valid; re-authenticate and retry.') { super(message); this.name = 'StaleAutonomyCredential'; }
}
export function mountAutonomy(parentApp: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
    now?: () => number;
    archiveTextAccess?: ArchiveTextAccessFn;
    subscriptionAvailability?: SubscriptionAvailabilityLookup;
    ownerNotification?: OwnerNotification;
    ownerNoticesInDigest?: (goalId: string) => boolean;
}): void {
    const app = new Hono();
    app.onError((error, c) => {
        if (error instanceof StaleAutonomyCredential)
            return c.json({ error: error.message, code: 'stale_credential' }, 401);
        if (error instanceof AutonomyError)
            return c.json({ error: error.message, code: error.code }, error.status as 400 | 403 | 404 | 409 | 422);
        if (error instanceof SyntaxError)
            return c.json({ error: 'Invalid JSON.' }, 400);
        return c.json({ error: 'Unable to complete autonomy request.' }, 500);
    });
    const store = new AutonomyStore(db), actors = new WeakMap<object, Actor>(), now = options.now ?? Date.now;
    ensureAutonomyCapabilities(db);
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_task_channels(goal_id TEXT PRIMARY KEY,slug TEXT NOT NULL UNIQUE,created_by_user INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS autonomy_task_message_keys(assignment_id TEXT NOT NULL,generation INTEGER NOT NULL,request_id TEXT NOT NULL,
 body_hash TEXT NOT NULL,message_id INTEGER NOT NULL,PRIMARY KEY(assignment_id,request_id));`);
    const actor = (c: Context) => actors.get(c)!;
    const principalNow = (c: Context): Actor | null => {
        const authorization = c.req.header('authorization') ?? '';
        if (/^Bearer(?:\s|$)/i.test(authorization)) {
            const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
            return token ? resolveAutonomyCapability(db, store, token, now()) : null;
        }
        const user = authorization ? basicUser(c, db) : cookieUser(c, db);
        return user ? { kind: 'owner_operator', userId: user.id } : null;
    };
    const sameIdentity = (a: Actor, b: Actor) => a.kind === b.kind && (a.kind === 'owner_operator'
        ? a.userId === (b as typeof a).userId
        : a.capabilityId === (b as Extract<Actor, {
            kind: 'assignment';
        }>).capabilityId && a.assignmentId === (b as Extract<Actor, {
            kind: 'assignment';
        }>).assignmentId &&
            a.generation === (b as Extract<Actor, {
                kind: 'assignment';
            }>).generation);
    const fresh = (c: Context): Actor => {
        const current = principalNow(c), cached = actors.get(c);
        if (!current || !cached || !sameIdentity(current, cached))
            throw new StaleAutonomyCredential();
        actors.set(c, current);
        return current;
    };
    const trustedPrincipal = (who: Actor) => who.kind === 'owner_operator' ? who : { kind: 'assignment' as const, assignmentId: who.assignmentId, generation: who.generation };
    const requireOwner = (c: Context) => { const who = actor(c); if (who.kind !== 'owner_operator')
        fail('forbidden', 'Account operator access required.'); return who; };
    const requireOp = (c: Context, op: AutonomyAction) => { const who = actor(c); if (who.kind === 'assignment' && !who.operations.includes(op))
        fail('forbidden', 'Capability does not grant this operation.'); return who; };
    const ownAssignment = (c: Context, id: string, op: AutonomyAction) => {
        const who = requireOp(c, op), assignment = store.getAssignment(id);
        if (!assignment)
            fail('not_found', 'Unknown assignment.');
        if (who.kind === 'assignment' && who.assignmentId !== id)
            fail('forbidden', 'Use this capability for its own assignment.');
        return assignment;
    };
    const channel = (goalId: string) => db.prepare('SELECT slug FROM autonomy_task_channels WHERE goal_id=?').get(goalId) as {
        slug: string;
    } | undefined;
    function resolveBinding(handle: unknown): AutonomyBinding {
        if (typeof handle !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(handle))
            fail('invalid_input', 'Choose a registered internal agent handle.');
        const a = db.prepare(`SELECT a.handle,a.session_uuid,a.harness,a.machine,a.external,m.id machine_id FROM ledger_agents a JOIN machines m ON m.name=a.machine WHERE a.handle=?`).get(handle) as any;
        if (!a || a.external || !['codex', 'claude-code'].includes(a.harness) || !UUID.test(a.session_uuid ?? '') || privateAgent(db, handle) || ignoredSession(db, a.machine, a.session_uuid))
            fail('forbidden', 'Use an existing internal, non-private native binding.');
        return { handle: a.handle, machineId: a.machine_id, harness: a.harness, sessionUuid: a.session_uuid };
    }
    function joinTask(assignment: AutonomyAssignment) {
        const ch = channel(assignment.goalId);
        if (!ch || assignment.taskChannel.slug !== ch.slug)
            fail('conflict', 'Task channel evidence is missing.');
        if (!bindingCurrent(db, assignment))
            fail('fenced', 'Assignment registry binding is stale.');
        db.prepare('INSERT OR IGNORE INTO ledger_channel_members(channel,handle) VALUES(?,?)').run(ch.slug, assignment.binding.handle);
    }
    app.use(BASE + '/*', async (c, next) => {
        c.header('Cache-Control', 'private, no-store');
        const authorization = c.req.header('authorization') ?? '';
        if (/^Bearer(?:\s|$)/i.test(authorization)) {
            const principal = principalNow(c);
            if (!principal)
                return c.json({ error: 'Invalid or stale autonomy capability.' }, 401);
            actors.set(c, principal);
        }
        else {
            const user = authorization ? basicUser(c, db) : cookieUser(c, db);
            if (!user)
                return c.json({ error: 'Sign in with an operator account or use a scoped autonomy capability.' }, 401);
            actors.set(c, { kind: 'owner_operator', userId: user.id });
            if (!['GET', 'HEAD'].includes(c.req.method)) {
                if (authorization) {
                    const origin = c.req.header('origin'), site = c.req.header('sec-fetch-site');
                    if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? '') ||
                        site && site !== 'same-origin' && site !== 'none' || origin && origin !== (verifiedBrowserOrigin(c, options.originPolicy())?.origin ?? new URL(c.req.url).origin))
                        return c.json({ error: 'Use same-origin JSON or explicit account Basic authentication.' }, 403);
                }
                else {
                    const principal = ownerBrowserSession(c, db), origin = verifiedBrowserOrigin(c, options.originPolicy());
                    if (!principal || !origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
                        return c.json({ error: 'Same-origin operator CSRF token required.' }, 403);
                }
            }
        }
        try {
            return await next();
        }
        catch (error) {
            if (error instanceof AutonomyError)
                return c.json({ error: error.message, code: error.code }, error.status as 400 | 403 | 404 | 409 | 422);
            if (error instanceof SyntaxError)
                return c.json({ error: 'Invalid JSON.' }, 400);
            throw error;
        }
    });
    app.use(BASE + '/*', bodyLimit({ maxSize: 8 * 1024 * 1024, onError: c => c.json({ error: 'Autonomy request exceeds8MiB.' }, 413) }));
    app.get(BASE + '/access', c => {
        const who = actor(c), principal = who.kind === 'owner_operator' ? ownerBrowserSession(c, db) : null;
        return c.json({ schemaVersion: 1, principal: who, csrf: principal ? browserCsrf(principal) : null, executionEnabled: false,
            archivePathEvidence: options.archiveTextAccess ? 'wired' : 'not_wired' });
    });
    const createGoalAndChannel = (who: AutonomyOwner, input: unknown) => {
        const g = store.createGoal(who, input as Parameters<typeof store.createGoal>[1]), slug = 'task-' + g.goalId.replaceAll('-', '');
        db.prepare('INSERT INTO ledger_channels(slug,description,created_by) VALUES(?,?,?)').run(slug, 'Managed task coordination', 'human');
        db.prepare('INSERT INTO autonomy_task_channels(goal_id,slug,created_by_user) VALUES(?,?,?)').run(g.goalId, slug, who.userId);
        return g;
    };
    app.post(BASE + '/goals', async (c) => {
        requireOwner(c);
        const input = await c.req.json();
        fresh(c);
        requireOwner(c);
        const goal = db.transaction(() => createGoalAndChannel(requireOwner((fresh(c), c)) as AutonomyOwner, input))();
        return c.json({ schemaVersion: 1, goal, sharedChannel: { address: 'channel:' + channel(goal.goalId)!.slug } }, 201);
    });
    app.get(BASE + '/goals/:id', c => {
        const who = requireOp(c, 'goal:read'), goal = store.getGoal((c.req.param('id') ?? ''));
        if (!goal)
            fail('not_found', 'Unknown goal.');
        if (who.kind === 'assignment' && store.getAssignment(who.assignmentId)?.goalId !== goal.goalId)
            fail('forbidden', 'Goal is outside capability scope.');
        return c.json({ schemaVersion: 1, goal, authoritySource: 'authenticated_operator_import', nativeUserRoleAuthenticatesHuman: false });
    });
    app.post(BASE + '/goals/:id/revisions', async (c) => {
        requireOwner(c);
        const input = await c.req.json(), id = (c.req.param('id') ?? '');
        fresh(c);
        requireOwner(c);
        return c.json({ schemaVersion: 1, goal: db.transaction(() => store.reviseGoal(requireOwner((fresh(c), c)) as AutonomyOwner, id, input))() });
    });
    app.get(BASE + '/goals/:id/history', c => {
        const who = requireOp(c, 'goal:read'), id = (c.req.param('id') ?? '');
        if (who.kind === 'assignment' && store.getAssignment(who.assignmentId)?.goalId !== id)
            fail('forbidden', 'Goal is outside capability scope.');
        if (!store.getGoal(id))
            fail('not_found', 'Unknown goal.');
        const revisions = store.readGoalHistory(id, page(c));
        return c.json({ schemaVersion: 1, revisions, next_before: revisions.at(-1)?.revision ?? null, coverage: { complete: false, reason: 'Page through every applicable revision before reconciling authority.' } });
    });
    app.post(BASE + '/assignments', async (c) => {
        requireOp(c, 'assignment:delegate');
        const b = await c.req.json();
        const who = requireOp((fresh(c), c), 'assignment:delegate');
        if (!exact(b, ['schemaVersion', 'goalId', 'parentAssignmentId', 'parentGeneration', 'handle', 'scope']) || b.schemaVersion !== 1)
            fail('invalid_input', 'Use the versioned assignment fields.');
        if (who.kind === 'assignment' && (!Array.isArray(b.scope?.actions) || b.scope.actions.some((op: AutonomyAction) => !who.operations.includes(op))))
            fail('scope_violation', 'Child operations exceed this capability.');
        const ch = channel(b.goalId);
        if (!ch)
            fail('not_found', 'Goal channel is unavailable.');
        const assignment = db.transaction(() => {
            const live = requireOp((fresh(c), c), 'assignment:delegate');
            const a = store.createAssignment(trustedPrincipal(live), { schemaVersion: 1, goalId: b.goalId, parentAssignmentId: b.parentAssignmentId, parentGeneration: b.parentGeneration,
                binding: resolveBinding(b.handle), scope: b.scope, taskChannel: { slug: ch.slug, rootMessageId: null } });
            joinTask(a);
            return a;
        })();
        return c.json({ schemaVersion: 1, assignment }, 201);
    });
    app.post(BASE + '/assignments/:id/bindings', async (c) => {
        requireOwner(c);
        const b = await c.req.json(), id = (c.req.param('id') ?? '');
        fresh(c);
        requireOwner(c);
        if (!exact(b, ['schemaVersion', 'expectedGeneration', 'handle', 'scope']) || b.schemaVersion !== 1)
            fail('invalid_input', 'Use versioned binding fields.');
        const assignment = db.transaction(() => {
            const who = requireOwner((fresh(c), c)) as AutonomyOwner;
            const a = store.rebindAssignment(who, id, { schemaVersion: 1, expectedGeneration: b.expectedGeneration, binding: resolveBinding(b.handle), scope: b.scope });
            joinTask(a);
            return a;
        })();
        return c.json({ schemaVersion: 1, assignment });
    });
    app.post(BASE + '/assignments/:id/state', async (c) => {
        const id = (c.req.param('id') ?? '');
        const before = actor(c);
        if (before.kind === 'assignment' && before.assignmentId !== id)
            fail('forbidden', 'Use your own assignment.');
        const input = await c.req.json();
        return c.json({ schemaVersion: 1, assignment: db.transaction(() => {
                const who = fresh(c);
                if (who.kind === 'assignment' && who.assignmentId !== id)
                    fail('forbidden', 'Use your own assignment.');
                if (who.kind === 'assignment')
                    requireOp(c, 'task:write');
                return store.setAssignmentState(trustedPrincipal(who), id, input);
            })() });
    });
    app.post(BASE + '/assignments/:id/capabilities', async (c) => {
        const id = (c.req.param('id') ?? '');
        if (actor(c).kind === 'assignment')
            requireOp(c, 'assignment:delegate');
        const input = await c.req.json();
        return c.json(db.transaction(() => {
            const who = fresh(c);
            if (who.kind === 'assignment')
                requireOp(c, 'assignment:delegate');
            return mintAutonomyCapability(db, store, who, id, input, now());
        })(), 201);
    });
    app.post(BASE + '/capabilities/:id/revoke', c => {
        const who = requireOwner(c), id = (c.req.param('id') ?? '');
        db.transaction(() => {
            const row = db.prepare('SELECT created_by FROM autonomy_capabilities WHERE id=?').get(id) as {
                created_by: string;
            } | undefined;
            if (!row)
                fail('not_found', 'Unknown capability.');
            db.prepare('UPDATE autonomy_capabilities SET revoked_at=COALESCE(revoked_at,?) WHERE id=?').run(now(), id);
            let by: {
                kind?: string;
                grantId?: string;
            } | null = null;
            try {
                by = JSON.parse(row.created_by);
            }
            catch { }
            if (by?.kind === 'coordinator_grant' && typeof by.grantId === 'string')
                revokeCoordinator(db, by.grantId, 'capability_revoked', now());
        })();
        return c.json({ ok: true, revokedBy: who.userId });
    });
    app.post(BASE + '/coordinator-grants', async (c) => {
        requireOwner(c);
        const input = await c.req.json();
        return c.json({ schemaVersion: 1, grant: db.transaction(() => { const who = requireOwner((fresh(c), c)) as AutonomyOwner; return grantCoordinator(db, store, who.userId, input, now()); })() }, 201);
    });
    app.get(BASE + '/coordinator-grants', c => {
        requireOwner(c);
        const goalId = c.req.query('goalId');
        if (goalId !== undefined && !UUID.test(goalId))
            fail('invalid_input', 'Use a goal id.');
        return c.json({ schemaVersion: 1, grants: listCoordinatorGrants(db, goalId) });
    });
    app.post(BASE + '/coordinator-grants/:id/revoke', c => {
        requireOwner((fresh(c), c));
        const grant = revokeCoordinator(db, c.req.param('id') ?? '', 'owner_revoked', now());
        if (!grant)
            fail('not_found', 'Unknown coordinator grant.');
        return c.json({ schemaVersion: 1, grant });
    });
    app.get(BASE + '/hierarchy', c => {
        const who = requireOp(c, 'hierarchy:read'), ownGoal = who.kind === 'assignment' ? store.getAssignment(who.assignmentId)?.goalId : undefined;
        if (who.kind === 'assignment' && c.req.query('goalId') && c.req.query('goalId') !== ownGoal)
            fail('forbidden', 'Goal is outside capability scope.');
        const all = store.readHierarchy(c.req.query('goalId') ?? ownGoal);
        let nodes = all.nodes;
        if (who.kind === 'assignment') {
            const byId = new Map(nodes.map(n => [n.assignmentId, n]));
            nodes = nodes.filter(n => {
                let current: typeof n | undefined = n;
                const visited = new Set<string>();
                while (current && !visited.has(current.assignmentId)) {
                    if (current.assignmentId === who.assignmentId)
                        return true;
                    visited.add(current.assignmentId);
                    current = current.parentAssignmentId ? byId.get(current.parentAssignmentId) : undefined;
                }
                return false;
            });
        }
        const visibleAssignments = new Map(nodes.map(n => [n.assignmentId, n]));
        return c.json({ schemaVersion: 1, asOf: new Date(now()).toISOString(), coverage: { enrolledOnly: true, truncated: all.truncated, scoped: who.kind === 'assignment' },
            nodes: nodes.map(n => {
                const machine = db.prepare('SELECT name FROM machines WHERE id=?').get(n.binding.machineId) as {
                    name: string;
                } | undefined;
                const ch = channel(n.goalId), joined = ch && Boolean(db.prepare('SELECT 1 FROM ledger_channel_members WHERE channel=? AND handle=?').get(ch.slug, n.binding.handle));
                return { assignmentId: n.assignmentId, bindingGeneration: n.generation, goalId: n.goalId, goalRevision: n.goalRevision, parentAssignmentId: n.parentAssignmentId,
                    runId: null, coordinatorHandle: n.parentAssignmentId ? visibleAssignments.get(n.parentAssignmentId)?.binding.handle ?? null : n.binding.handle,
                    role: n.parentAssignmentId ? 'worker' : 'coordinator', state: n.state, effective: n.effective,
                    binding: { machine: machine?.name ?? null, osAccount: null, harness: n.binding.harness, sessionUuid: n.binding.sessionUuid, nativeGeneration: null },
                    identity: { handle: n.binding.handle, nativeAgentId: null, origin: 'earmark_session', parentBridgeId: null, verified: bindingCurrent(db, n) },
                    sharedChannel: ch ? { address: 'channel:' + ch.slug, membership: joined ? 'joined' : 'pending', source: 'verified_assignment', url: '/#messages?to=' + encodeURIComponent('channel:' + ch.slug) } : null,
                    placement: { policy: n.parentAssignmentId ? 'parent' : 'hq', tmuxSession: null, observed: false },
                    runtime: { observedAt: null, activity: 'unknown', eligibleForCleanup: false, reason: 'runtime_not_qualified' } };
            }) });
    });
    const lexicalAccess = (machine: string, cwd: string | null, sessionUuid: string): ArchiveTextAccess => {
        const incognito = db.prepare('SELECT 1 FROM incognito_chats WHERE machine=? AND session_uuid=?').get(machine, sessionUuid);
        if (!cwd?.startsWith('/') || ignoredSession(db, machine, sessionUuid) || ignoresPath(db, machine, cwd) || incognito)
            return { allowed: false, reason: 'session_excluded', refreshable: false, detail: 'This session is unavailable.' };
        return { allowed: true };
    };
    app.get(BASE + '/assignments/:id/conversation', c => {
        const assignment = ownAssignment(c, (c.req.param('id') ?? ''), 'archive:read'), scope = store.currentScope(assignment.assignmentId, assignment.generation).scope;
        if (!scope)
            fail('fenced', 'Assignment authority is stale.');
        const machineId = Number(c.req.query('machineId')), harness = c.req.query('harness'), sessionUuid = c.req.query('sessionUuid');
        if (!scope.sessions.some(s => s.machineId === machineId && s.harness === harness && s.sessionUuid === sessionUuid))
            fail('forbidden', 'Archive session is outside this assignment scope.');
        const s = db.prepare(`SELECT s.cwd,m.name machine FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.machine_id=? AND s.harness=? AND s.session_uuid=?`).get(machineId, harness!, sessionUuid!) as {
            cwd: string | null;
            machine: string;
        } | undefined;
        if (!s)
            fail('not_found', 'Archive session is unavailable.');
        const pathEvidence = options.archiveTextAccess ? 'verified' : 'not_wired_lexical_only';
        const access = options.archiveTextAccess
            ? options.archiveTextAccess(db, { machineId, machine: s.machine, harness: harness as 'codex' | 'claude-code', sessionUuid: sessionUuid! })
            : lexicalAccess(s.machine, s.cwd, sessionUuid!);
        const base = { schemaVersion: 1, authority: 'archive_only', pathEvidence,
            coverage: { complete: false, reason: 'Source coverage is not established by an archive page' } };
        if (!access.allowed) {
            if (!access.refreshable)
                fail('not_found', 'Archive session is unavailable.');
            return c.json({ ...base, messages: [], next_before: null, withheld: { reason: access.reason, refreshable: true, detail: access.detail } });
        }
        const read = readConversationMessages(db, machineId, sessionUuid!, { ...page(c), harness: harness as 'codex' | 'claude-code' });
        const covers = access.covers;
        const messages = covers ? read.filter(row => covers(row)) : read;
        return c.json({ ...base, messages, next_before: read.at(-1)?.sequence ?? null,
            ...(messages.length === read.length ? {} : { withheld: { reason: 'path_evidence_legacy', refreshable: true, rows: read.length - messages.length } }) });
    });
    app.get(BASE + '/assignments/:id/task', c => {
        const a = ownAssignment(c, (c.req.param('id') ?? ''), 'task:read'), ch = channel(a.goalId);
        if (!ch)
            fail('not_found', 'Task channel is unavailable.');
        const { limit, before } = page(c);
        const messages = db.prepare('SELECT id,from_handle,kind,topic,body,reply_to,ts FROM ledger_messages WHERE to_addr=? AND id<? ORDER BY id DESC LIMIT ?')
            .all('channel:' + ch.slug, before ?? Number.MAX_SAFE_INTEGER, limit) as Array<{
            id: number;
        }>;
        return c.json({ schemaVersion: 1, assignmentId: a.assignmentId, sharedChannel: { address: 'channel:' + ch.slug }, messages, next_before: messages.at(-1)?.id ?? null });
    });
    app.post(BASE + '/assignments/:id/task/messages', async (c) => {
        const id = (c.req.param('id') ?? '');
        ownAssignment(c, id, 'task:write');
        const b = await c.req.json();
        const a = ownAssignment((fresh(c), c), id, 'task:write'), who = actor(c);
        if (who.kind !== 'assignment')
            fail('forbidden', 'Use an individual worker capability to preserve sender identity.');
        if (!exact(b, ['requestId', 'body', 'kind', 'topic', 'replyTo']) || !UUID.test(b.requestId ?? '') || typeof b.body !== 'string' ||
            !b.body.trim() || Buffer.byteLength(b.body) > 8000 || !['note', 'question', 'answer'].includes(b.kind) ||
            !['message', 'ownership', 'status'].includes(b.topic) || b.replyTo !== null && (!Number.isSafeInteger(b.replyTo) || b.replyTo < 1))
            fail('invalid_input', 'Use bounded versioned task message fields and a stable requestId.');
        const ch = channel(a.goalId);
        if (!ch)
            fail('not_found', 'Task channel is unavailable.');
        b.requestId = b.requestId.toLowerCase();
        const address = 'channel:' + ch.slug, bodyHash = createHash('sha256').update(JSON.stringify([b.body, b.kind, b.topic, b.replyTo])).digest('hex');
        const result = db.transaction(() => {
            fresh(c);
            const current = ownAssignment(c, id, 'task:write');
            if (current.generation !== a.generation)
                fail('fenced', 'The assignment binding changed while this request was in flight.');
            joinTask(current);
            const previous = db.prepare('SELECT body_hash,message_id FROM autonomy_task_message_keys WHERE assignment_id=? AND request_id=?').get(a.assignmentId, b.requestId) as {
                body_hash: string;
                message_id: number;
            } | undefined;
            if (previous) {
                if (previous.body_hash !== bodyHash)
                    fail('conflict', 'That requestId already records a different message.');
                return { messageId: previous.message_id, duplicate: true };
            }
            if (b.replyTo !== null && !db.prepare('SELECT id FROM ledger_messages WHERE id=? AND to_addr=?').get(b.replyTo, address))
                fail('forbidden', 'Reply only within this task channel.');
            const messageId = Number(db.prepare('INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,reply_to) VALUES(?,?,?,?,?,?)')
                .run(a.binding.handle, address, b.kind, b.topic, redactConversationText(b.body).text, b.replyTo).lastInsertRowid);
            recordMessage(db, messageId, []);
            db.prepare('INSERT INTO autonomy_task_message_keys(assignment_id,generation,request_id,body_hash,message_id) VALUES(?,?,?,?,?)').run(a.assignmentId, a.generation, b.requestId, bodyHash, messageId);
            return { messageId, duplicate: false };
        })();
        return c.json({ schemaVersion: 1, ...result, sharedChannel: { address }, wakeQueued: false, authority: 'worker_report' }, result.duplicate ? 200 : 201);
    });
    mountAutonomyRuntimeRoutes(app, db, { base: BASE, store, actor, fresh, page, channelSlug: goalId => channel(goalId)?.slug, createGoalAndChannel, now,
        subscriptionAvailability: options.subscriptionAvailability, ownerNotification: options.ownerNotification, ownerNoticesInDigest: options.ownerNoticesInDigest });
    const importApp = new Hono();
    const machineFor = (c: Context) => {
        const header = c.req.header('authorization') ?? '';
        if (!/^Bearer\s+/i.test(header))
            return null;
        const token = header.replace(/^Bearer\s+/i, '');
        return db.prepare('SELECT id,name FROM machines WHERE token_hash=?').get(createHash('sha256').update(token).digest('hex')) as {
            id: number;
            name: string;
        } | undefined ?? null;
    };
    const denied = (c: Context, reason: string) => c.json({ error: 'Source import refused.', reason }, 403);
    type Decision = {
        error: Response;
        grant?: undefined;
    } | {
        error?: undefined;
        grant: SourceGrant;
    };
    const decided = (value: unknown): Decision => {
        const shape = value as Record<string, unknown> | null;
        if (!shape || typeof shape !== 'object' || typeof (shape as {
            then?: unknown;
        }).then === 'function' ||
            ('error' in shape) === ('grant' in shape))
            throw new AutonomyError('forbidden', 'Source import authorization did not decide synchronously.');
        return shape as unknown as Decision;
    };
    const authorizeImport = (c: Context) => {
        const machine = machineFor(c);
        if (!machine)
            return { error: denied(c, 'machine_credential_required') };
        const bound = residentSessionBound(db, machine.name, c.req.header('x-earmark-resident-session'), (m, session) => ignoredSession(db, m, session));
        if (!bound.ok)
            return { error: denied(c, bound.reason) };
        const check = checkSourceGrant(db, c.req.header('x-earmark-source-grant'), now());
        if (!check.ok)
            return { error: denied(c, check.reason) };
        if (check.grant.residentMachine !== machine.name)
            return { error: denied(c, 'grant_is_for_another_device') };
        return { grant: check.grant };
    };
    importApp.get(BASE + '/source-imports', c => {
        c.header('Cache-Control', 'private, no-store');
        const decision = decided(authorizeImport(c));
        if (decision.error)
            return decision.error;
        return c.json({ schemaVersion: 1, goals: readGrantGoals(db, store, decision.grant.grantId),
            enrollment: decision.grant.enrollment,
            note: 'Goals whose first revision this grant imported. Enabling a job stays with Owner.' });
    });
    importApp.post(BASE + '/source-imports', async (c) => {
        c.header('Cache-Control', 'private, no-store');
        const authorize = () => authorizeImport(c);
        const first = decided(authorize());
        if (first.error)
            return first.error;
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: 'Invalid JSON.' }, 400);
        }
        const second = decided(authorize());
        if (second.error)
            return second.error;
        const allowed = ['schemaVersion', 'requestId', 'expectedContentSha256', 'goalId', 'expectedGoalRevision'];
        if (!b || typeof b !== 'object' || Array.isArray(b) || b.schemaVersion !== 1 ||
            !['schemaVersion', 'requestId', 'expectedContentSha256'].every(k => Object.hasOwn(b, k)) ||
            Object.keys(b).some(k => !allowed.includes(k)) ||
            (b.goalId === undefined) !== (b.expectedGoalRevision === undefined))
            return c.json({ error: 'Use the versioned source import fields; a correction needs both goalId and expectedGoalRevision.' }, 400);
        try {
            const result = db.transaction(() => {
                const live = decided(authorize());
                if (live.error)
                    throw new AutonomyError('forbidden', 'Source grant is no longer valid.');
                const grant = live.grant;
                const { request } = resolveSourceImport(db, grant, b);
                const owner = { kind: 'owner_operator' as const, userId: grant.enrolledByUser };
                const instruction = ownerRequestInstruction(request);
                let goal, enrolled = null;
                if (b.goalId === undefined) {
                    goal = createGoalAndChannel(owner, { schemaVersion: 1, title: (grant.titlePrefix + ' ' + request.sourceEventId).slice(0, 256), instruction, scope: grant.scope });
                    if (grant.enrollment) {
                        const created = goal;
                        enrolled = applyEnrollmentPolicy(db, store, grant.enrollment, { goalId: created.goalId, goalScope: created.scope,
                            ownerUserId: grant.enrolledByUser, bind: (h, scope) => {
                                const ch = channel(created.goalId);
                                if (!ch)
                                    throw new AutonomyError('not_found', 'Goal channel is unavailable.');
                                const a = store.createAssignment(owner, { schemaVersion: 1, goalId: created.goalId, parentAssignmentId: null, parentGeneration: null,
                                    binding: resolveBinding(h), scope, taskChannel: { slug: ch.slug, rootMessageId: null } });
                                joinTask(a);
                                return a;
                            } });
                    }
                }
                else {
                    const target = store.getGoal(String(b.goalId));
                    if (!target)
                        throw new AutonomyError('not_found', 'Unknown goal.');
                    assertGrantMayCorrect(db, grant, target.goalId, target.scope);
                    goal = store.reviseGoal(owner, target.goalId, { schemaVersion: 1, expectedRevision: b.expectedGoalRevision, instruction });
                }
                recordGoalSource(db, { goalId: goal.goalId, revision: goal.revision, request, importedByUser: grant.enrolledByUser, grantId: grant.grantId, now: now() });
                acknowledgeSourceGrant(db, grant.grantId, now());
                return { goal, enrolled };
            })();
            const slug = channel(result.goal.goalId)?.slug;
            return c.json({ schemaVersion: 1, goal: result.goal, sharedChannel: slug ? { address: 'channel:' + slug } : null,
                enrollment: result.enrolled ? { assignments: result.enrolled.assignments.map(a => ({ assignmentId: a.assignmentId, handle: a.binding.handle,
                        generation: a.generation, actions: a.scope.actions })),
                    supervisor: { assignmentId: result.enrolled.supervisor.assignmentId, handle: result.enrolled.supervisor.binding.handle,
                        operations: result.enrolled.supervisorEnrollment.operations },
                    job: { jobId: result.enrolled.job.jobId, title: result.enrolled.job.title, enabled: result.enrolled.job.enabled,
                        machineId: result.enrolled.job.machineId, schedule: result.enrolled.job.schedule },
                    activation: 'The job is disabled. Owner enables it from the dashboard; nothing runs unattended until they do.' } : null,
                provenance: { route: 'resident_source_grant', sources: readGoalSources(db, result.goal.goalId), nativeUserRoleAuthenticatesHuman: false,
                    note: 'Text, reference and hash are server-derived from the stored verified request; the grant supplied no content, scope or owner.' } }, b.goalId === undefined ? 201 : 200);
        }
        catch (error) {
            if (error instanceof AutonomyError)
                return c.json({ error: error.message, code: error.code }, error.status as 400 | 403 | 404 | 409 | 422);
            return c.json({ error: 'Unable to complete source import.' }, 500);
        }
    });
    parentApp.route('/', importApp);
    parentApp.route('/', app);
}
