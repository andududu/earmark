import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { AutonomyError, AUTONOMY_ACTIONS, type AutonomyAction, type AutonomyStore } from "./autonomy-store.js";
import { bindingCurrent, COORDINATOR_DEPTH_MAX, ensureAutonomyCapabilities, mintCoordinatorCapability, resolveAutonomyCapability } from "./autonomy-capabilities.js";
import { capabilityFileName, writeCapabilityFile, type Ssh } from "./capability-handoff.js";
import { STANDING_GRANT_MAX_MS, STANDING_RENEW_BELOW_MS, STANDING_TTL_SECONDS } from "./autonomy-standing.js";
export const COORDINATOR_OPERATIONS: readonly AutonomyAction[] = ["assignment:delegate", "goal:read", "hierarchy:read", "task:read", "task:write"];
export const COORDINATOR_GRANT_MIN_MS = 3600000;
const RENEWAL_MIN_GAIN_MS = 60000;
export { COORDINATOR_DEPTH_MAX };
export type CoordinatorGrant = {
    grantId: string;
    goalId: string;
    assignmentId: string;
    generation: number;
    operations: AutonomyAction[];
    maxDepth: number;
    grantedByUser: number;
    createdAt: string;
    endsAt: string;
    revokedAt: string | null;
    revokedReason: string | null;
    capabilityExpiresAt: string | null;
    lastOutcome: string | null;
    lastOutcomeAt: string | null;
};
type Row = {
    grant_id: string;
    goal_id: string;
    assignment_id: string;
    generation: number;
    operations_json: string;
    max_depth: number;
    granted_by_user: number;
    created_at: string;
    ends_at: number;
    revoked_at: number | null;
    revoked_reason: string | null;
    capability_id: string | null;
    previous_capability_id: string | null;
    expires_at: number | null;
    last_outcome: string | null;
    last_outcome_at: number | null;
};
export function ensureCoordinatorSchema(db: DB): void {
    ensureAutonomyCapabilities(db);
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_coordinator_grants (
    grant_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, assignment_id TEXT NOT NULL, generation INTEGER NOT NULL, operations_json TEXT NOT NULL,
    max_depth INTEGER NOT NULL, granted_by_user INTEGER NOT NULL, created_at TEXT NOT NULL, ends_at INTEGER NOT NULL,
    revoked_at INTEGER, revoked_reason TEXT, capability_id TEXT, previous_capability_id TEXT, expires_at INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_coordinator_grant_active ON autonomy_coordinator_grants(goal_id) WHERE revoked_at IS NULL;`);
    for (const column of ["last_outcome TEXT", "last_outcome_at INTEGER"]) {
        try {
            db.exec(`ALTER TABLE autonomy_coordinator_grants ADD COLUMN ${column}`);
        }
        catch { }
    }
}
const view = (r: Row): CoordinatorGrant => ({ grantId: r.grant_id, goalId: r.goal_id, assignmentId: r.assignment_id, generation: r.generation,
    operations: JSON.parse(r.operations_json), maxDepth: r.max_depth, grantedByUser: r.granted_by_user, createdAt: r.created_at,
    endsAt: new Date(r.ends_at).toISOString(), revokedAt: r.revoked_at === null ? null : new Date(r.revoked_at).toISOString(),
    revokedReason: r.revoked_reason, capabilityExpiresAt: r.expires_at === null ? null : new Date(r.expires_at).toISOString(),
    lastOutcome: r.last_outcome, lastOutcomeAt: r.last_outcome_at === null ? null : new Date(r.last_outcome_at).toISOString() });
const row = (db: DB, grantId: string) => db.prepare("SELECT * FROM autonomy_coordinator_grants WHERE grant_id=?").get(grantId) as Row | undefined;
const revokeCapability = (db: DB, id: string | null, now: number) => {
    if (id)
        db.prepare("UPDATE autonomy_capabilities SET revoked_at=COALESCE(revoked_at,?) WHERE id=?").run(now, id);
};
export function grantCoordinator(db: DB, store: AutonomyStore, ownerUserId: number, input: unknown, now: number): CoordinatorGrant {
    ensureCoordinatorSchema(db);
    const b = input as Record<string, unknown>;
    if (!b || typeof b !== "object" || Object.keys(b).sort().join(",") !== "assignmentId,endsAt,generation,maxDepth,operations,schemaVersion" || b.schemaVersion !== 1)
        throw new AutonomyError("invalid_input", "Use schemaVersion, assignmentId, generation, operations, maxDepth and endsAt.");
    const ops = b.operations as AutonomyAction[], endsAt = typeof b.endsAt === "string" ? Date.parse(b.endsAt) : NaN;
    if (!Array.isArray(ops) || !ops.length || new Set(ops).size !== ops.length || ops.some(op => !COORDINATOR_OPERATIONS.includes(op) || !AUTONOMY_ACTIONS.includes(op)) ||
        !ops.includes("assignment:delegate"))
        throw new AutonomyError("invalid_input", `Operations must be distinct, from ${COORDINATOR_OPERATIONS.join(", ")}, and include assignment:delegate.`);
    if (!Number.isSafeInteger(b.maxDepth) || (b.maxDepth as number) < 1 || (b.maxDepth as number) > COORDINATOR_DEPTH_MAX)
        throw new AutonomyError("invalid_input", `maxDepth is 1–${COORDINATOR_DEPTH_MAX} levels below the coordinator.`);
    if (!Number.isFinite(endsAt) || endsAt - now < COORDINATOR_GRANT_MIN_MS || endsAt - now > STANDING_GRANT_MAX_MS)
        throw new AutonomyError("invalid_input", "endsAt is a fixed time between one hour and 30 days from now.");
    const assignment = typeof b.assignmentId === "string" ? store.getAssignment(b.assignmentId) : null;
    if (!assignment)
        throw new AutonomyError("not_found", "Unknown assignment.");
    if (assignment.parentAssignmentId !== null)
        throw new AutonomyError("forbidden", "Only a root assignment can hold a coordinator grant.");
    if (assignment.generation !== b.generation)
        throw new AutonomyError("conflict", "Name the assignment's current generation.");
    const scope = store.currentScope(assignment.assignmentId, assignment.generation);
    if (!scope.allowed || !scope.scope || !bindingCurrent(db, assignment))
        throw new AutonomyError("fenced", "The assignment's binding or authority is stale.");
    if (ops.some(op => !scope.scope!.actions.includes(op)))
        throw new AutonomyError("scope_violation", "The grant exceeds the assignment's own scope.");
    const grantId = randomUUID();
    try {
        db.prepare(`INSERT INTO autonomy_coordinator_grants(grant_id,goal_id,assignment_id,generation,operations_json,max_depth,granted_by_user,created_at,ends_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(grantId, assignment.goalId, assignment.assignmentId, assignment.generation, JSON.stringify(ops), b.maxDepth, ownerUserId, new Date(now).toISOString(), endsAt);
    }
    catch (error) {
        if ((error as {
            code?: string;
        }).code === "SQLITE_CONSTRAINT_UNIQUE")
            throw new AutonomyError("conflict", "This goal already has an active coordinator grant.");
        throw error;
    }
    return view(row(db, grantId)!);
}
export function revokeCoordinator(db: DB, grantId: string, reason: string, now: number): CoordinatorGrant | null {
    ensureCoordinatorSchema(db);
    return db.transaction(() => {
        const r = row(db, grantId);
        if (!r)
            return null;
        if (r.revoked_at === null)
            db.prepare("UPDATE autonomy_coordinator_grants SET revoked_at=?,revoked_reason=? WHERE grant_id=?").run(now, reason, grantId);
        revokeCapability(db, r.capability_id, now);
        revokeCapability(db, r.previous_capability_id, now);
        return view(row(db, grantId)!);
    })();
}
export function listCoordinatorGrants(db: DB, goalId?: string): CoordinatorGrant[] {
    ensureCoordinatorSchema(db);
    return (goalId ? db.prepare("SELECT * FROM autonomy_coordinator_grants WHERE goal_id=? ORDER BY created_at DESC").all(goalId)
        : db.prepare("SELECT * FROM autonomy_coordinator_grants ORDER BY created_at DESC LIMIT 100").all() as Row[]).map(r => view(r as Row));
}
function ended(store: AutonomyStore, r: Row, now: number): string | null {
    if (now >= r.ends_at)
        return "grant_ended";
    const assignment = store.getAssignment(r.assignment_id);
    if (!assignment)
        return "assignment_missing";
    if (assignment.generation !== r.generation)
        return "rebound";
    const scope = store.currentScope(r.assignment_id, r.generation);
    return scope.allowed ? null : scope.reason ?? "fenced";
}
export type CoordinatorPassResult = {
    issued: string[];
    reused: string[];
    held: Array<{
        grantId: string;
        reason: string;
    }>;
    revoked: Array<{
        grantId: string;
        reason: string;
    }>;
};
export async function runCoordinatorPass(db: DB, store: AutonomyStore, input: {
    now: number;
    localMachine: string;
    home?: string;
    ssh?: Ssh;
}): Promise<CoordinatorPassResult> {
    ensureCoordinatorSchema(db);
    const result: CoordinatorPassResult = { issued: [], reused: [], held: [], revoked: [] };
    for (const r of db.prepare("SELECT * FROM autonomy_coordinator_grants WHERE revoked_at IS NULL").all() as Row[]) {
        const reason = ended(store, r, input.now);
        if (reason) {
            revokeCoordinator(db, r.grant_id, reason, input.now);
            result.revoked.push({ grantId: r.grant_id, reason });
            continue;
        }
        const assignment = store.getAssignment(r.assignment_id)!;
        if (!bindingCurrent(db, assignment)) {
            result.held.push({ grantId: r.grant_id, reason: "binding_not_current" });
            continue;
        }
        const live = r.capability_id && r.expires_at !== null && r.expires_at > input.now &&
            (db.prepare("SELECT revoked_at FROM autonomy_capabilities WHERE id=?").get(r.capability_id) as {
                revoked_at: number | null;
            } | undefined)?.revoked_at === null;
        if (live && (r.expires_at! - input.now > STANDING_RENEW_BELOW_MS || r.ends_at - r.expires_at! < RENEWAL_MIN_GAIN_MS)) {
            result.reused.push(r.grant_id);
            continue;
        }
        const scope = store.currentScope(assignment.assignmentId, assignment.generation).scope!;
        const operations = (JSON.parse(r.operations_json) as AutonomyAction[]).filter(op => scope.actions.includes(op));
        if (!operations.includes("assignment:delegate")) {
            result.held.push({ grantId: r.grant_id, reason: "scope_insufficient" });
            continue;
        }
        const ttlSeconds = Math.min(STANDING_TTL_SECONDS, Math.floor((r.ends_at - input.now) / 1000));
        if (ttlSeconds < 60) {
            result.held.push({ grantId: r.grant_id, reason: "grant_ending" });
            continue;
        }
        const machine = (db.prepare("SELECT name FROM machines WHERE id=?").get(assignment.binding.machineId) as {
            name: string;
        } | undefined)?.name;
        if (!machine) {
            result.held.push({ grantId: r.grant_id, reason: "machine_unknown" });
            continue;
        }
        let minted: ReturnType<typeof mintCoordinatorCapability>;
        try {
            minted = db.transaction(() => {
                const fresh = mintCoordinatorCapability(db, store, { grantId: r.grant_id, grantedByUser: r.granted_by_user, assignmentId: r.assignment_id,
                    generation: r.generation, operations, ttlSeconds }, input.now);
                revokeCapability(db, r.previous_capability_id, input.now);
                db.prepare("UPDATE autonomy_coordinator_grants SET capability_id=?,previous_capability_id=?,expires_at=? WHERE grant_id=? AND revoked_at IS NULL")
                    .run(fresh.id, r.capability_id, fresh.expiresAt, r.grant_id);
                return fresh;
            })();
        }
        catch (error) {
            result.held.push({ grantId: r.grant_id, reason: `mint_${(error as {
                    code?: string;
                }).code ?? "failed"}` });
            continue;
        }
        const body = JSON.stringify({ schemaVersion: 1, kind: "earmark_autonomy_capability", assignmentId: minted.assignmentId, bindingGeneration: minted.bindingGeneration,
            machine, harness: assignment.binding.harness, sessionUuid: assignment.binding.sessionUuid, handle: assignment.binding.handle, capabilityId: minted.id,
            operations: minted.operations, expiresAt: minted.expiresAt, coordinatorGrantId: r.grant_id, grantEndsAt: r.ends_at, token: minted.token }) + "\n";
        try {
            await writeCapabilityFile({ machine, localMachine: input.localMachine, home: input.home, name: capabilityFileName(minted.assignmentId, minted.bindingGeneration), body, ssh: input.ssh });
        }
        catch {
            db.transaction(() => {
                revokeCapability(db, minted.id, input.now);
                db.prepare("UPDATE autonomy_coordinator_grants SET capability_id=?,previous_capability_id=NULL,expires_at=? WHERE grant_id=? AND capability_id=?")
                    .run(r.capability_id, r.expires_at, r.grant_id, minted.id);
            })();
            result.held.push({ grantId: r.grant_id, reason: "delivery_failed" });
            continue;
        }
        if (row(db, r.grant_id)?.revoked_at !== null || !resolveAutonomyCapability(db, store, minted.token, input.now)) {
            revokeCapability(db, minted.id, input.now);
            result.held.push({ grantId: r.grant_id, reason: "revoked_during_issue" });
            continue;
        }
        result.issued.push(r.grant_id);
    }
    const note = db.prepare("UPDATE autonomy_coordinator_grants SET last_outcome=?,last_outcome_at=? WHERE grant_id=?");
    for (const id of result.issued)
        note.run("issued", input.now, id);
    for (const id of result.reused)
        note.run("reused", input.now, id);
    for (const h of result.held)
        note.run(`held:${h.reason}`, input.now, h.grantId);
    for (const v of result.revoked)
        note.run(`revoked:${v.reason}`, input.now, v.grantId);
    return result;
}
