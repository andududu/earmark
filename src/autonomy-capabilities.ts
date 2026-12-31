import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import { AutonomyError, AutonomyStore, AUTONOMY_ACTIONS, type AutonomyAction, type AutonomyAssignment, type AutonomyPrincipal } from './autonomy-store.js';
import { ignoredSession } from './ignore.js';
import { privateAgent } from './incognito.js';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const MAX_CAPABILITY_CHAIN = 32;
function capabilityChainDepth(db: DB, capabilityId: string | null): number {
    let depth = 0, cursor = capabilityId;
    const seen = new Set<string>();
    while (cursor) {
        if (seen.has(cursor))
            return Number.MAX_SAFE_INTEGER;
        seen.add(cursor);
        depth++;
        if (depth > MAX_CAPABILITY_CHAIN)
            break;
        const row = db.prepare('SELECT parent_capability_id FROM autonomy_capabilities WHERE id=?').get(cursor) as {
            parent_capability_id: string | null;
        } | undefined;
        if (!row)
            break;
        cursor = row.parent_capability_id;
    }
    return depth;
}
export const COORDINATOR_DEPTH_MAX = 4;
type ChainRoot = {
    created_by: string;
    assignment_id: string;
    generation: number;
};
function capabilityRoot(db: DB, capabilityId: string): ChainRoot | null {
    let cursor: string | null = capabilityId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor) && seen.size < MAX_CAPABILITY_CHAIN) {
        seen.add(cursor);
        const row = db.prepare('SELECT created_by,assignment_id,generation,parent_capability_id FROM autonomy_capabilities WHERE id=?').get(cursor) as (ChainRoot & {
            parent_capability_id: string | null;
        }) | undefined;
        if (!row)
            return null;
        if (!row.parent_capability_id)
            return row;
        cursor = row.parent_capability_id;
    }
    return null;
}
function coordinatorChainAllows(db: DB, store: AutonomyStore, root: ChainRoot, target: AutonomyAssignment, operations: AutonomyAction[], now: number): boolean {
    let by: {
        kind?: string;
        grantId?: string;
    };
    try {
        by = JSON.parse(root.created_by);
    }
    catch {
        return true;
    }
    if (by?.kind !== 'coordinator_grant')
        return true;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_coordinator_grants'").get())
        return false;
    const grant = db.prepare('SELECT assignment_id,generation,max_depth,ends_at,revoked_at FROM autonomy_coordinator_grants WHERE grant_id=?').get(by.grantId ?? '') as {
        assignment_id: string;
        generation: number;
        max_depth: number;
        ends_at: number;
        revoked_at: number | null;
    } | undefined;
    if (!grant || grant.revoked_at !== null || now >= grant.ends_at || grant.assignment_id !== root.assignment_id || grant.generation !== root.generation)
        return false;
    let depth = 0, current: AutonomyAssignment | null = target;
    while (current && current.assignmentId !== grant.assignment_id) {
        if (!current.parentAssignmentId || ++depth > grant.max_depth)
            return false;
        current = store.getAssignment(current.parentAssignmentId);
    }
    return Boolean(current) && (depth < grant.max_depth || !operations.includes('assignment:delegate'));
}
export type CapabilityPrincipal = {
    kind: 'assignment';
    assignmentId: string;
    generation: number;
    capabilityId: string;
    operations: AutonomyAction[];
    expiresAt: number;
};
export function ensureAutonomyCapabilities(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_capabilities(
 id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,assignment_id TEXT NOT NULL,generation INTEGER NOT NULL,
 operations_json TEXT NOT NULL,expires_at INTEGER NOT NULL,revoked_at INTEGER,created_by TEXT NOT NULL,parent_capability_id TEXT,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')));`);
}
export function bindingCurrent(db: DB, assignment: Pick<AutonomyAssignment, "binding">): boolean {
    const b = assignment.binding;
    const row = db.prepare(`SELECT a.machine,a.harness,a.session_uuid,a.external FROM ledger_agents a JOIN machines m ON m.name=a.machine
 WHERE a.handle=? AND m.id=? AND m.token_hash IS NOT NULL`).get(b.handle, b.machineId) as {
        machine: string;
        harness: string;
        session_uuid: string;
        external: number;
    } | undefined;
    return Boolean(row && !row.external && row.harness === b.harness && row.session_uuid === b.sessionUuid &&
        !privateAgent(db, b.handle) && !ignoredSession(db, row.machine, b.sessionUuid));
}
export function mintAutonomyCapability(db: DB, store: AutonomyStore, issuer: AutonomyPrincipal & {
    operations?: AutonomyAction[];
    expiresAt?: number;
    capabilityId?: string;
}, targetId: string, input: {
    operations: AutonomyAction[];
    ttlSeconds: number;
}, now = Date.now()) {
    if (!input || Object.keys(input).sort().join(',') !== 'operations,ttlSeconds' || !Array.isArray(input.operations) ||
        !input.operations.length || input.operations.length > AUTONOMY_ACTIONS.length || new Set(input.operations).size !== input.operations.length ||
        input.operations.some(op => !AUTONOMY_ACTIONS.includes(op)) || !Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 86400)
        throw new AutonomyError('invalid_input', 'Use distinct allowed operations and ttlSeconds 60–86400.');
    const target = store.getAssignment(targetId);
    if (!target)
        throw new AutonomyError('not_found', 'Unknown assignment.');
    const effective = store.currentScope(target.assignmentId, target.generation);
    if (!effective.allowed || !effective.scope || !bindingCurrent(db, target))
        throw new AutonomyError('fenced', 'Assignment binding or authority is stale.');
    if (issuer.kind === 'assignment') {
        if (!issuer.capabilityId || !Array.isArray(issuer.operations) || input.operations.some(op => !issuer.operations!.includes(op)) ||
            !Number.isSafeInteger(issuer.expiresAt) || now + input.ttlSeconds * 1000 > issuer.expiresAt!)
            throw new AutonomyError('scope_violation', 'Delegated capability cannot exceed issuer operations or expiry.');
        const grant = store.currentScope(issuer.assignmentId, issuer.generation);
        if (!grant.allowed || !grant.scope)
            throw new AutonomyError('fenced', 'Issuer authority is stale.');
        if (target.assignmentId !== issuer.assignmentId && !(target.parentAssignmentId === issuer.assignmentId && target.parentGeneration === issuer.generation && grant.scope.actions.includes('assignment:delegate')))
            throw new AutonomyError('forbidden', 'Capabilities may be narrowed for self or a direct delegated child.');
        if (capabilityChainDepth(db, issuer.capabilityId) + 1 > MAX_CAPABILITY_CHAIN)
            throw new AutonomyError('limit_exceeded', `Delegation chain would exceed ${MAX_CAPABILITY_CHAIN} capabilities and could never be resolved.`);
        const root = capabilityRoot(db, issuer.capabilityId);
        if (!root || !coordinatorChainAllows(db, store, root, target, input.operations, now))
            throw new AutonomyError('scope_violation', 'Beyond the coordinator grant: it ended, or this is deeper than it allows.');
    }
    if (input.operations.some(op => !effective.scope!.actions.includes(op)))
        throw new AutonomyError('scope_violation', 'Capability exceeds assignment scope.');
    const id = randomUUID(), token = 'em_autonomy_' + randomBytes(32).toString('hex'), expiresAt = now + input.ttlSeconds * 1000;
    ensureAutonomyCapabilities(db);
    db.prepare('INSERT INTO autonomy_capabilities(id,token_hash,assignment_id,generation,operations_json,expires_at,created_by,parent_capability_id) VALUES(?,?,?,?,?,?,?,?)')
        .run(id, hash(token), target.assignmentId, target.generation, JSON.stringify(input.operations), expiresAt, JSON.stringify(issuer), issuer.kind === 'assignment' ? issuer.capabilityId : null);
    return { schemaVersion: 1 as const, id, token, assignmentId: target.assignmentId, bindingGeneration: target.generation, operations: input.operations, expiresAt };
}
export function mintStandingSupervisorCapability(db: DB, store: AutonomyStore, input: {
    jobId: string;
    enrolledByUser: number;
    assignmentId: string;
    operations: AutonomyAction[];
    ttlSeconds: number;
}, now = Date.now()) {
    if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 86400)
        throw new AutonomyError('invalid_input', 'Standing access lasts 60–86400 seconds.');
    const target = store.getAssignment(input.assignmentId);
    if (!target)
        throw new AutonomyError('not_found', 'Unknown assignment.');
    const effective = store.currentScope(target.assignmentId, target.generation);
    if (!effective.allowed || !effective.scope || !bindingCurrent(db, target))
        throw new AutonomyError('fenced', 'Assignment binding or authority is stale.');
    if (!input.operations.length || input.operations.some(op => !AUTONOMY_ACTIONS.includes(op) || !effective.scope!.actions.includes(op)))
        throw new AutonomyError('scope_violation', 'Standing access exceeds the assignment scope.');
    const id = randomUUID(), token = 'em_autonomy_' + randomBytes(32).toString('hex'), expiresAt = now + input.ttlSeconds * 1000;
    ensureAutonomyCapabilities(db);
    db.prepare('INSERT INTO autonomy_capabilities(id,token_hash,assignment_id,generation,operations_json,expires_at,created_by,parent_capability_id) VALUES(?,?,?,?,?,?,?,NULL)')
        .run(id, hash(token), target.assignmentId, target.generation, JSON.stringify(input.operations), expiresAt, JSON.stringify({ kind: 'standing_job', jobId: input.jobId, enrolledByUser: input.enrolledByUser }));
    return { schemaVersion: 1 as const, id, token, assignmentId: target.assignmentId, bindingGeneration: target.generation, operations: input.operations, expiresAt };
}
export function mintCoordinatorCapability(db: DB, store: AutonomyStore, input: {
    grantId: string;
    grantedByUser: number;
    assignmentId: string;
    generation: number;
    operations: AutonomyAction[];
    ttlSeconds: number;
}, now = Date.now()) {
    if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 86400)
        throw new AutonomyError('invalid_input', 'Coordinator access lasts 60–86400 seconds.');
    const target = store.getAssignment(input.assignmentId);
    if (!target)
        throw new AutonomyError('not_found', 'Unknown assignment.');
    const effective = store.currentScope(target.assignmentId, input.generation);
    if (target.generation !== input.generation || !effective.allowed || !effective.scope || !bindingCurrent(db, target))
        throw new AutonomyError('fenced', 'Assignment binding or authority is stale.');
    if (!input.operations.length || input.operations.some(op => !AUTONOMY_ACTIONS.includes(op) || !effective.scope!.actions.includes(op)))
        throw new AutonomyError('scope_violation', 'Coordinator access exceeds the assignment scope.');
    const id = randomUUID(), token = 'em_autonomy_' + randomBytes(32).toString('hex'), expiresAt = now + input.ttlSeconds * 1000;
    ensureAutonomyCapabilities(db);
    db.prepare('INSERT INTO autonomy_capabilities(id,token_hash,assignment_id,generation,operations_json,expires_at,created_by,parent_capability_id) VALUES(?,?,?,?,?,?,?,NULL)')
        .run(id, hash(token), target.assignmentId, target.generation, JSON.stringify(input.operations), expiresAt, JSON.stringify({ kind: 'coordinator_grant', grantId: input.grantId, grantedByUser: input.grantedByUser }));
    return { schemaVersion: 1 as const, id, token, assignmentId: target.assignmentId, bindingGeneration: target.generation, operations: input.operations, expiresAt };
}
export function resolveAutonomyCapability(db: DB, store: AutonomyStore, token: string, now = Date.now()): CapabilityPrincipal | null {
    if (!/^em_autonomy_[a-f0-9]{64}$/.test(token))
        return null;
    ensureAutonomyCapabilities(db);
    type Row = {
        id: string;
        assignment_id: string;
        generation: number;
        operations_json: string;
        expires_at: number;
        revoked_at: number | null;
        parent_capability_id: string | null;
        created_by: string;
    };
    const row = db.prepare('SELECT * FROM autonomy_capabilities WHERE token_hash=?').get(hash(token)) as Row | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= now)
        return null;
    let root: ChainRoot = row;
    let parent = row.parent_capability_id;
    const visited = new Set([row.id]);
    while (parent) {
        if (visited.has(parent) || visited.size >= MAX_CAPABILITY_CHAIN)
            return null;
        visited.add(parent);
        const ancestor = db.prepare('SELECT * FROM autonomy_capabilities WHERE id=?').get(parent) as Row | undefined;
        const ancestorAssignment = ancestor ? store.getAssignment(ancestor.assignment_id) : null;
        if (!ancestor || ancestor.revoked_at !== null || ancestor.expires_at <= now || ancestor.expires_at < row.expires_at ||
            !ancestorAssignment || !bindingCurrent(db, ancestorAssignment) || !store.currentScope(ancestor.assignment_id, ancestor.generation).allowed)
            return null;
        parent = ancestor.parent_capability_id;
        if (!parent)
            root = ancestor;
    }
    const assignment = store.getAssignment(row.assignment_id), scope = store.currentScope(row.assignment_id, row.generation);
    if (!assignment || !scope.allowed || !scope.scope || !bindingCurrent(db, assignment))
        return null;
    let operations: AutonomyAction[];
    try {
        operations = JSON.parse(row.operations_json);
    }
    catch {
        return null;
    }
    if (!Array.isArray(operations) || operations.some(op => !AUTONOMY_ACTIONS.includes(op) || !scope.scope!.actions.includes(op)))
        return null;
    if (!coordinatorChainAllows(db, store, root, assignment, operations, now))
        return null;
    return { kind: 'assignment', assignmentId: row.assignment_id, generation: row.generation, capabilityId: row.id, operations, expiresAt: row.expires_at };
}
export function revokeMachineCapabilities(db: DB, machineIds: number[], now = Date.now()): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_capabilities'").get())
        return;
    const ids = JSON.stringify(machineIds);
    db.prepare(`WITH RECURSIVE removed(id) AS (
   SELECT c.id FROM autonomy_capabilities c JOIN autonomy_assignment_bindings b
     ON b.assignment_id=c.assignment_id AND b.generation=c.generation
   WHERE json_extract(b.binding_json,'$.machineId') IN (SELECT value FROM json_each(?))
   UNION SELECT c.id FROM autonomy_capabilities c JOIN removed r ON c.parent_capability_id=r.id
 ) UPDATE autonomy_capabilities SET revoked_at=COALESCE(revoked_at,?) WHERE id IN (SELECT id FROM removed)`)
        .run(ids, now);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_coordinator_grants'").get())
        db.prepare(`UPDATE autonomy_coordinator_grants SET revoked_at=COALESCE(revoked_at,?),revoked_reason='machine_access_revoked'
   WHERE (assignment_id,generation) IN (SELECT assignment_id,generation FROM autonomy_assignment_bindings
     WHERE json_extract(binding_json,'$.machineId') IN (SELECT value FROM json_each(?)))`).run(now, ids);
}
