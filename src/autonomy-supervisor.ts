import { createHash, randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { AutonomyError, AutonomyStore, type AutonomyAction, type AutonomyAssignment, type AutonomyFence, type AutonomyState } from "./autonomy-store.js";
import { bindingCurrent } from "./autonomy-capabilities.js";
import { isResidentOwnerRequest } from "./resident-wake-work.js";
export const SUPERVISOR_OPERATIONS = ["job:read", "run:write", "continuation:request"] as const;
export type SupervisorOperation = typeof SUPERVISOR_OPERATIONS[number];
export const ACTION_KINDS = ["review_dispatch", "worker_query", "continuation_request"] as const;
export type AutonomyActionKind = typeof ACTION_KINDS[number];
export const ACTION_OUTCOMES = ["proposed", "submitted", "uncertain", "confirmed", "failed", "superseded"] as const;
export type AutonomyActionOutcome = typeof ACTION_OUTCOMES[number];
export const RECEIPT_FACTS = ["queued", "wake_submitted", "native_turn_observed", "legacy_consumed", "model_read", "progress_verified", "goal_accepted"] as const;
export type AutonomyReceiptFact = typeof RECEIPT_FACTS[number];
export type SupervisorEnrollment = {
    schemaVersion: 1;
    supervisorId: string;
    jobId: string;
    assignmentId: string;
    operations: SupervisorOperation[];
    enrolledByUser: number;
    createdAt: string;
    revokedAt: string | null;
};
export type SupervisorCheck = {
    ok: boolean;
    reason: string | null;
    assignment: AutonomyAssignment | null;
    enrollment: SupervisorEnrollment | null;
};
export type AutonomyLogicalAction = {
    schemaVersion: 1;
    actionId: string;
    goalId: string;
    assignmentId: string;
    kind: AutonomyActionKind;
    dedupeKey: string;
    outcome: AutonomyActionOutcome;
    attempts: number;
    firstRunId: string;
    lastRunId: string;
    target: unknown;
    result: unknown;
    createdAt: string;
    updatedAt: string;
};
export type AutonomyAttemptMode = "effect" | "readback";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();
const uuid = (value: unknown, name: string): string => {
    if (typeof value !== "string" || !UUID.test(value))
        fail("invalid_input", `Invalid ${name}`);
    return value as string;
};
const PROTECTED_WORKER_STATES = new Set(["paused", "cancelled", "accepted"]);
export function ensureAutonomySupervisorSchema(db: DB): void {
    if (db.readonly)
        return;
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_supervisors (
    supervisor_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, assignment_id TEXT NOT NULL,
    operations_json TEXT NOT NULL, enrolled_by_user INTEGER NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS autonomy_supervisors_assignment ON autonomy_supervisors(assignment_id);
  CREATE TABLE IF NOT EXISTS autonomy_logical_actions (
    action_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, assignment_id TEXT NOT NULL, kind TEXT NOT NULL,
    dedupe_key TEXT NOT NULL, effect_key TEXT NOT NULL UNIQUE, outcome TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, first_run_id TEXT NOT NULL, last_run_id TEXT NOT NULL,
    target_json TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS autonomy_actions_run ON autonomy_logical_actions(last_run_id,outcome);
  CREATE TABLE IF NOT EXISTS autonomy_action_attempts (
    action_id TEXT NOT NULL REFERENCES autonomy_logical_actions(action_id), sequence INTEGER NOT NULL, attempt INTEGER NOT NULL,
    run_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, goal_revision INTEGER, binding_generation INTEGER,
    detail_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(action_id,sequence)
  );
  CREATE TABLE IF NOT EXISTS autonomy_receipts (
    receipt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, action_id TEXT, fact TEXT NOT NULL,
    recipient_json TEXT NOT NULL, evidence_key TEXT NOT NULL, evidence_json TEXT NOT NULL, observed_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS autonomy_receipts_fact ON autonomy_receipts(run_id,COALESCE(action_id,''),fact,evidence_key);
  CREATE INDEX IF NOT EXISTS autonomy_receipts_action ON autonomy_receipts(action_id,fact);
  CREATE TABLE IF NOT EXISTS autonomy_action_messages (
    action_id TEXT PRIMARY KEY, attempt INTEGER NOT NULL, message_id INTEGER NOT NULL UNIQUE,
    sender TEXT NOT NULL, target TEXT NOT NULL, body_sha256 TEXT NOT NULL,
    goal_revision INTEGER, binding_generation INTEGER, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS autonomy_wake_links (
    wake_request_id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, action_id TEXT NOT NULL, action_kind TEXT NOT NULL,
    job_id TEXT NOT NULL, job_revision INTEGER NOT NULL, goal_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
    goal_revision INTEGER NOT NULL, binding_generation INTEGER NOT NULL,
    supervisor_id TEXT NOT NULL, supervisor_assignment_id TEXT NOT NULL, supervisor_generation INTEGER NOT NULL,
    message_id INTEGER NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT, cancel_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS autonomy_wake_links_action ON autonomy_wake_links(action_id);
  CREATE TABLE IF NOT EXISTS autonomy_goal_sources (
    goal_id TEXT NOT NULL, revision INTEGER NOT NULL, request_id INTEGER NOT NULL,
    content_sha256 TEXT NOT NULL DEFAULT '', ingress TEXT NOT NULL DEFAULT 'unknown',
    source TEXT NOT NULL, source_event_id TEXT NOT NULL, verified_route TEXT NOT NULL,
    human_route_verified INTEGER NOT NULL, native_user_role_trusted INTEGER NOT NULL DEFAULT 0,
    imported_by_user INTEGER NOT NULL, grant_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY(goal_id,revision)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS autonomy_goal_sources_version ON autonomy_goal_sources(request_id,content_sha256);`);
    for (const column of ["grant_id TEXT", "content_sha256 TEXT NOT NULL DEFAULT ''", "ingress TEXT NOT NULL DEFAULT 'unknown'", "lineage_key TEXT"])
        try {
            db.exec(`ALTER TABLE autonomy_goal_sources ADD COLUMN ${column}`);
        }
        catch { }
    db.exec("CREATE INDEX IF NOT EXISTS autonomy_goal_sources_lineage ON autonomy_goal_sources(lineage_key)");
    for (const table of ["autonomy_action_attempts", "autonomy_receipts", "autonomy_goal_sources", "autonomy_action_messages"]) {
        for (const operation of ["UPDATE", "DELETE"])
            db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation.toLowerCase()}
      BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Autonomy receipts and attempts are append-only'); END`);
    }
}
export type ResidentBinding = {
    handle: string;
    machine: string;
    harness: string | null;
    sessionUuid: string | null;
    launchId: number | null;
    bindNonceHash: string | null;
};
export function residentBinding(db: DB): ResidentBinding | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
        return null;
    const row = db.prepare("SELECT handle,machine,harness,session_uuid,launch_id,launch_bind_nonce_hash FROM resident_profile WHERE id='resident'").get() as Record<string, any> | undefined;
    return row ? { handle: row.handle, machine: row.machine, harness: row.harness ?? null, sessionUuid: row.session_uuid,
        launchId: row.launch_id ?? null, bindNonceHash: row.launch_bind_nonce_hash ?? null } : null;
}
function isResident(db: DB, binding: {
    handle: string;
    machineId: number;
    sessionUuid: string;
}): boolean {
    const resident = residentBinding(db);
    if (!resident)
        return false;
    if (resident.handle === binding.handle)
        return true;
    const machine = db.prepare("SELECT name FROM machines WHERE id=?").get(binding.machineId) as {
        name: string;
    } | undefined;
    return Boolean(resident.sessionUuid && machine?.name === resident.machine && resident.sessionUuid === binding.sessionUuid);
}
const nativeKey = (binding: {
    machineId: number;
    harness: string;
    sessionUuid: string;
}) => JSON.stringify([binding.machineId, binding.harness, binding.sessionUuid]);
export function supervisorBindingConflict(db: DB, store: AutonomyStore, goalId: string, assignmentId: string): string | null {
    const supervisor = store.getAssignment(assignmentId);
    if (!supervisor)
        return "assignment_missing";
    if (supervisor.goalId !== goalId)
        return "goal_mismatch";
    if (isResident(db, supervisor.binding))
        return "resident_binding_protected";
    const key = nativeKey(supervisor.binding);
    for (const node of store.readHierarchy(goalId).nodes) {
        if (node.assignmentId === assignmentId)
            continue;
        if (nativeKey(node.binding) === key)
            return "shares_worker_binding";
        if (node.binding.handle === supervisor.binding.handle)
            return "shares_worker_handle";
    }
    return null;
}
export function enrollSupervisor(db: DB, store: AutonomyStore, ownerUserId: number, input: {
    jobId: string;
    goalId: string;
    assignmentId: string;
    operations: SupervisorOperation[];
}): SupervisorEnrollment {
    ensureAutonomySupervisorSchema(db);
    if (!Number.isSafeInteger(ownerUserId) || ownerUserId < 1)
        fail("forbidden", "Owner operator required");
    uuid(input.jobId, "jobId");
    uuid(input.goalId, "goalId");
    uuid(input.assignmentId, "assignmentId");
    const operations = [...new Set(input.operations ?? [])];
    if (!operations.length || operations.some(op => !SUPERVISOR_OPERATIONS.includes(op)))
        fail("invalid_input", "Choose supervisor runtime operations");
    const conflict = supervisorBindingConflict(db, store, input.goalId, input.assignmentId);
    if (conflict)
        fail("forbidden", `Supervisor binding is not independent: ${conflict}`);
    const effective = store.currentScope(input.assignmentId, store.getAssignment(input.assignmentId)!.generation);
    if (!effective.allowed)
        fail("fenced", `Supervisor assignment is fenced: ${effective.reason}`);
    if (!bindingCurrent(db, store.getAssignment(input.assignmentId)!))
        fail("fenced", "Supervisor registry binding is stale");
    const supervisorId = randomUUID(), now = new Date().toISOString();
    db.prepare("INSERT INTO autonomy_supervisors(supervisor_id,job_id,assignment_id,operations_json,enrolled_by_user,created_at) VALUES(?,?,?,?,?,?)")
        .run(supervisorId, input.jobId, input.assignmentId, JSON.stringify(operations.sort()), ownerUserId, now);
    return readSupervisor(db, input.jobId)!;
}
export function readSupervisor(db: DB, jobId: string): SupervisorEnrollment | null {
    ensureAutonomySupervisorSchema(db);
    const row = db.prepare("SELECT * FROM autonomy_supervisors WHERE job_id=?").get(uuid(jobId, "jobId")) as Record<string, any> | undefined;
    return row ? { schemaVersion: 1, supervisorId: row.supervisor_id, jobId: row.job_id, assignmentId: row.assignment_id,
        operations: JSON.parse(row.operations_json), enrolledByUser: row.enrolled_by_user, createdAt: row.created_at, revokedAt: row.revoked_at } : null;
}
export function revokeSupervisor(db: DB, jobId: string, now = Date.now()): boolean {
    ensureAutonomySupervisorSchema(db);
    return db.prepare("UPDATE autonomy_supervisors SET revoked_at=COALESCE(revoked_at,?) WHERE job_id=?").run(iso(now), uuid(jobId, "jobId")).changes === 1;
}
export function checkSupervisor(db: DB, store: AutonomyStore, jobId: string, operation: SupervisorOperation, options: {
    assignmentId?: string;
} = {}): SupervisorCheck {
    const deny = (reason: string): SupervisorCheck => ({ ok: false, reason, assignment: null, enrollment: null });
    const enrollment = readSupervisor(db, jobId);
    if (!enrollment)
        return deny("not_enrolled");
    if (enrollment.revokedAt)
        return deny("enrollment_revoked");
    if (!enrollment.operations.includes(operation))
        return deny("operation_not_enrolled");
    if (options.assignmentId !== undefined && options.assignmentId !== enrollment.assignmentId)
        return deny("assignment_mismatch");
    const assignment = store.getAssignment(enrollment.assignmentId);
    if (!assignment)
        return deny("assignment_missing");
    const effective = store.currentScope(assignment.assignmentId, assignment.generation);
    if (!effective.allowed)
        return deny(`fenced:${effective.reason}`);
    if (!bindingCurrent(db, assignment))
        return deny("binding_stale");
    const conflict = supervisorBindingConflict(db, store, assignment.goalId, assignment.assignmentId);
    if (conflict)
        return deny(conflict);
    return { ok: true, reason: null, assignment, enrollment };
}
export type EvidenceWorker = {
    assignmentId: string;
    generation: number;
    handle: string;
    machineId: number;
    harness: string;
    sessionUuid: string;
    state: string;
    fenced: string | null;
    bindingCurrent: boolean;
    addressable: boolean;
    reason: string | null;
};
export type SupervisorEvidence = {
    schemaVersion: 1;
    asOf: string;
    runId: string;
    jobId: string;
    goal: {
        goalId: string;
        revision: number;
        title: string;
        state: string;
        instruction: {
            reference: string;
            contentHash: string;
            textAvailable: boolean;
            text: string | null;
            bytes: number;
        };
    };
    corrections: Array<{
        revision: number;
        reference: string;
        contentHash: string;
        state: string;
        createdAt: string;
        storedTextIntact: boolean;
        retrievable: boolean;
        differsFromCurrent: boolean;
    }>;
    coverage: {
        revisionsComplete: boolean;
        oldestRevisionRead: number | null;
        missingRevisions: boolean;
        archiveWholeSourceEstablished: false;
        priorRevisionTextOnThisPage: false;
        originalsRetrievable: boolean;
        supervisorGrant: AutonomyAction[];
        reconciliationBlocked: boolean;
        reasons: string[];
    };
    workers: EvidenceWorker[];
    truncatedWorkers: boolean;
    openActions: Array<{
        actionId: string;
        kind: string;
        outcome: string;
        attempts: number;
        assignmentId: string;
        dedupeKey: string;
    }>;
    archiveSessions: Array<{
        machineId: number;
        harness: string;
        sessionUuid: string;
    }>;
};
export function assembleSupervisorEvidence(db: DB, store: AutonomyStore, input: {
    runId: string;
    jobId: string;
    goalId: string;
    batchLimit: number;
    now: number;
    supervisorGrant?: AutonomyAction[];
}): SupervisorEvidence {
    ensureAutonomySupervisorSchema(db);
    const goal = store.getGoal(input.goalId) ?? fail("not_found", "Goal not found");
    const history = store.readGoalHistory(input.goalId, { limit: Math.min(100, Math.max(goal.revision, 1)) });
    const oldest = history.length ? Math.min(...history.map(row => row.revision)) : null;
    const revisionsComplete = oldest === 1 && history.length === goal.revision;
    const reasons: string[] = [];
    if (!revisionsComplete)
        reasons.push("goal revision history page does not cover every original and correction");
    const instructionText = typeof goal.instruction.text === "string" ? goal.instruction.text : null;
    const textAvailable = instructionText !== null && sha(instructionText) === goal.instruction.contentHash;
    if (!textAvailable)
        reasons.push("current instruction text is unavailable or does not match its recorded hash");
    const grant = input.supervisorGrant ?? [];
    const originalsRetrievable = grant.includes("goal:read");
    const corrections = history.map(row => {
        const storedTextIntact = typeof row.instruction.text === "string" && sha(row.instruction.text) === row.instruction.contentHash;
        return { revision: row.revision, reference: row.instruction.reference, contentHash: row.instruction.contentHash,
            state: row.state, createdAt: row.createdAt, storedTextIntact, retrievable: storedTextIntact && originalsRetrievable,
            differsFromCurrent: row.instruction.contentHash !== goal.instruction.contentHash };
    });
    if (corrections.some(row => !row.storedTextIntact))
        reasons.push("at least one stored revision text does not match its hash");
    if (!originalsRetrievable)
        reasons.push("this supervisor assignment does not grant goal:read, so it cannot read the originals or any earlier correction");
    else if (corrections.some(row => row.differsFromCurrent))
        reasons.push("an earlier revision differs from the current wording; fetch each revision from the goal history before judging progress");
    reasons.push("prior revision text is not carried in the review message; it must be fetched from the goal history endpoint");
    reasons.push("archive pages are selected text; whole-source coverage is not established by this evidence");
    const hierarchy = store.readHierarchy(input.goalId);
    const resident = residentBinding(db);
    const workers: EvidenceWorker[] = hierarchy.nodes.slice(0, input.batchLimit).map(node => {
        const live = bindingCurrent(db, node);
        const protectedState = PROTECTED_WORKER_STATES.has(node.state);
        const residentTarget = isResident(db, node.binding);
        const reason = protectedState ? `worker_state_${node.state}` : !node.effective.allowed ? `fenced:${node.effective.reason}`
            : residentTarget ? "resident_binding_protected" : !live ? "binding_stale" : null;
        return { assignmentId: node.assignmentId, generation: node.generation, handle: node.binding.handle,
            machineId: node.binding.machineId, harness: node.binding.harness, sessionUuid: node.binding.sessionUuid,
            state: node.state, fenced: node.effective.allowed ? null : node.effective.reason, bindingCurrent: live,
            addressable: reason === null, reason };
    });
    if (resident)
        reasons.push("Resident's resident binding is excluded from every autonomy target set");
    const openActions = (db.prepare(`SELECT action_id,kind,outcome,attempts,assignment_id,dedupe_key FROM autonomy_logical_actions
    WHERE goal_id=? AND outcome IN ('proposed','submitted','uncertain') ORDER BY created_at LIMIT 100`).all(input.goalId) as Record<string, any>[])
        .map(row => ({ actionId: row.action_id, kind: row.kind, outcome: row.outcome, attempts: row.attempts,
        assignmentId: row.assignment_id, dedupeKey: row.dedupe_key }));
    if (openActions.some(action => action.outcome === "uncertain"))
        reasons.push("an earlier effect is uncertain; reconcile it by readback on the same action ID before proposing another");
    const archiveSessions = (goal.scope.sessions ?? []).map(session => ({ machineId: session.machineId, harness: session.harness, sessionUuid: session.sessionUuid }));
    return { schemaVersion: 1, asOf: iso(input.now), runId: input.runId, jobId: input.jobId,
        goal: { goalId: goal.goalId, revision: goal.revision, title: goal.title, state: goal.state,
            instruction: { reference: goal.instruction.reference, contentHash: goal.instruction.contentHash,
                textAvailable, text: textAvailable ? instructionText : null, bytes: Buffer.byteLength(instructionText ?? "", "utf8") } },
        corrections, coverage: { revisionsComplete, oldestRevisionRead: oldest, missingRevisions: !revisionsComplete,
            archiveWholeSourceEstablished: false, priorRevisionTextOnThisPage: false, originalsRetrievable, supervisorGrant: [...grant].sort(),
            reconciliationBlocked: !revisionsComplete || !textAvailable || !originalsRetrievable || corrections.some(row => !row.storedTextIntact), reasons },
        workers, truncatedWorkers: hierarchy.nodes.length > input.batchLimit || hierarchy.truncated, openActions, archiveSessions };
}
function actionRow(row: Record<string, any>): AutonomyLogicalAction {
    return { schemaVersion: 1, actionId: row.action_id, goalId: row.goal_id, assignmentId: row.assignment_id, kind: row.kind,
        dedupeKey: row.dedupe_key, outcome: row.outcome, attempts: row.attempts, firstRunId: row.first_run_id, lastRunId: row.last_run_id,
        target: JSON.parse(row.target_json), result: row.result_json === null ? null : JSON.parse(row.result_json),
        createdAt: row.created_at, updatedAt: row.updated_at };
}
export function getLogicalAction(db: DB, actionId: string): AutonomyLogicalAction | null {
    ensureAutonomySupervisorSchema(db);
    const row = db.prepare("SELECT * FROM autonomy_logical_actions WHERE action_id=?").get(uuid(actionId, "actionId")) as Record<string, any> | undefined;
    return row ? actionRow(row) : null;
}
export function listLogicalActions(db: DB, filter: {
    goalId?: string;
    runId?: string;
    outcomes?: AutonomyActionOutcome[];
} = {}): AutonomyLogicalAction[] {
    ensureAutonomySupervisorSchema(db);
    const where: string[] = [], args: unknown[] = [];
    if (filter.goalId) {
        where.push("goal_id=?");
        args.push(uuid(filter.goalId, "goalId"));
    }
    if (filter.runId) {
        where.push("last_run_id=?");
        args.push(uuid(filter.runId, "runId"));
    }
    if (filter.outcomes?.length) {
        where.push(`outcome IN (${filter.outcomes.map(() => "?").join(",")})`);
        args.push(...filter.outcomes);
    }
    return (db.prepare(`SELECT * FROM autonomy_logical_actions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at,action_id LIMIT 200`)
        .all(...args) as Record<string, any>[]).map(actionRow);
}
export const RECEIPT_HORIZON_MS = 7 * 24 * 3600000;
export function listObservableActions(db: DB, filter: {
    runId?: string;
    now: number;
    limit?: number;
}): AutonomyLogicalAction[] {
    ensureAutonomySupervisorSchema(db);
    const since = iso(filter.now - RECEIPT_HORIZON_MS), limit = filter.limit ?? 200;
    const run = filter.runId ? "AND last_run_id=?" : "", args: unknown[] = filter.runId ? [uuid(filter.runId, "runId")] : [];
    return (db.prepare(`SELECT * FROM autonomy_logical_actions
    WHERE (outcome IN ('submitted','uncertain') OR (outcome='confirmed' AND updated_at>=?)) ${run}
    ORDER BY outcome='confirmed',created_at DESC,action_id DESC LIMIT ?`).all(since, ...args, limit) as Record<string, any>[]).map(actionRow);
}
export function openLogicalAction(db: DB, input: {
    goalId: string;
    assignmentId: string;
    kind: AutonomyActionKind;
    dedupeKey: string;
    runId: string;
    target: unknown;
    now: number;
}): {
    action: AutonomyLogicalAction;
    created: boolean;
} {
    ensureAutonomySupervisorSchema(db);
    uuid(input.goalId, "goalId");
    uuid(input.assignmentId, "assignmentId");
    uuid(input.runId, "runId");
    if (!ACTION_KINDS.includes(input.kind))
        fail("invalid_input", "Unknown logical action kind");
    if (typeof input.dedupeKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.dedupeKey))
        fail("invalid_input", "Invalid action dedupe key");
    const effectKey = sha(JSON.stringify([input.goalId, input.assignmentId, input.kind, input.dedupeKey]));
    const now = iso(input.now);
    return db.transaction(() => {
        const existing = db.prepare("SELECT * FROM autonomy_logical_actions WHERE effect_key=?").get(effectKey) as Record<string, any> | undefined;
        if (existing)
            return { action: actionRow(existing), created: false };
        const actionId = randomUUID();
        db.prepare(`INSERT INTO autonomy_logical_actions(action_id,goal_id,assignment_id,kind,dedupe_key,effect_key,outcome,attempts,
      first_run_id,last_run_id,target_json,result_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'proposed',0,?,?,?,NULL,?,?)`)
            .run(actionId, input.goalId, input.assignmentId, input.kind, input.dedupeKey, effectKey, input.runId, input.runId, JSON.stringify(input.target ?? null), now, now);
        return { action: getLogicalAction(db, actionId)!, created: true };
    }).immediate();
}
export function beginActionAttempt(db: DB, actionId: string, input: {
    runId: string;
    mode: AutonomyAttemptMode;
    goalRevision: number | null;
    bindingGeneration: number | null;
    detail?: unknown;
    now: number;
}): number {
    ensureAutonomySupervisorSchema(db);
    uuid(actionId, "actionId");
    uuid(input.runId, "runId");
    if (input.mode !== "effect" && input.mode !== "readback")
        fail("invalid_input", "Unknown attempt mode");
    return db.transaction(() => {
        const action = getLogicalAction(db, actionId) ?? fail("not_found", "Action not found");
        if (["confirmed", "failed", "superseded"].includes(action.outcome))
            fail("conflict", "Action already settled");
        if (action.outcome !== "proposed" && input.mode === "effect")
            fail("conflict", "An uncertain or submitted effect is reconciled by readback, never repeated");
        if (action.outcome === "proposed" && input.mode === "readback")
            fail("conflict", "There is no submitted effect to read back");
        const attempt = action.attempts + 1, now = iso(input.now), sequence = nextAttemptSequence(db, actionId);
        db.prepare("INSERT INTO autonomy_action_attempts(action_id,sequence,attempt,run_id,mode,state,goal_revision,binding_generation,detail_json,created_at) VALUES(?,?,?,?,?,'started',?,?,?,?)")
            .run(actionId, sequence, attempt, input.runId, input.mode, input.goalRevision, input.bindingGeneration, JSON.stringify(input.detail ?? null), now);
        db.prepare("UPDATE autonomy_logical_actions SET attempts=?,last_run_id=?,outcome=CASE WHEN outcome='proposed' AND ?='effect' THEN 'submitted' ELSE outcome END,updated_at=? WHERE action_id=?")
            .run(attempt, input.runId, input.mode, now, actionId);
        return attempt;
    }).immediate();
}
export function settleActionAttempt(db: DB, actionId: string, attempt: number, input: {
    outcome: Exclude<AutonomyActionOutcome, "proposed">;
    result?: unknown;
    now: number;
}): AutonomyLogicalAction {
    ensureAutonomySupervisorSchema(db);
    uuid(actionId, "actionId");
    if (!ACTION_OUTCOMES.includes(input.outcome) || (input.outcome as string) === "proposed")
        fail("invalid_input", "Invalid action outcome");
    return db.transaction(() => {
        const action = getLogicalAction(db, actionId) ?? fail("not_found", "Action not found");
        if (["confirmed", "failed", "superseded"].includes(action.outcome))
            fail("conflict", "Action already settled");
        if (action.outcome === "uncertain" && input.outcome === "submitted")
            fail("conflict", "An uncertain effect cannot be downgraded to submitted");
        const now = iso(input.now);
        db.prepare("INSERT INTO autonomy_action_attempts(action_id,sequence,attempt,run_id,mode,state,goal_revision,binding_generation,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
            .run(actionId, nextAttemptSequence(db, actionId), attempt, action.lastRunId, "settle", input.outcome, null, null, JSON.stringify(input.result ?? null), now);
        db.prepare("UPDATE autonomy_logical_actions SET outcome=?,result_json=COALESCE(?,result_json),updated_at=? WHERE action_id=?")
            .run(input.outcome, input.result === undefined ? null : JSON.stringify(input.result), now, actionId);
        return getLogicalAction(db, actionId)!;
    }).immediate();
}
const nextAttemptSequence = (db: DB, actionId: string) => (db.prepare("SELECT COALESCE(MAX(sequence),0) n FROM autonomy_action_attempts WHERE action_id=?").get(actionId) as {
    n: number;
}).n + 1;
export function readActionAttempts(db: DB, actionId: string): Array<Record<string, unknown>> {
    ensureAutonomySupervisorSchema(db);
    return (db.prepare("SELECT * FROM autonomy_action_attempts WHERE action_id=? ORDER BY sequence").all(uuid(actionId, "actionId")) as Record<string, any>[])
        .map(row => ({ sequence: row.sequence, attempt: row.attempt, runId: row.run_id, mode: row.mode, state: row.state, goalRevision: row.goal_revision,
        bindingGeneration: row.binding_generation, detail: JSON.parse(row.detail_json), createdAt: row.created_at }));
}
export function recordReceipt(db: DB, input: {
    runId: string;
    actionId: string | null;
    fact: AutonomyReceiptFact;
    recipient: unknown;
    evidenceKey: string;
    evidence: unknown;
    now: number;
}): boolean {
    ensureAutonomySupervisorSchema(db);
    uuid(input.runId, "runId");
    if (input.actionId !== null)
        uuid(input.actionId, "actionId");
    if (!RECEIPT_FACTS.includes(input.fact))
        fail("invalid_input", "Unknown receipt fact");
    if (typeof input.evidenceKey !== "string" || !/^[A-Za-z0-9._:#-]{1,160}$/.test(input.evidenceKey))
        fail("invalid_input", "Invalid receipt evidence key");
    return db.prepare(`INSERT INTO autonomy_receipts(receipt_id,run_id,action_id,fact,recipient_json,evidence_key,evidence_json,observed_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(randomUUID(), input.runId, input.actionId, input.fact, JSON.stringify(input.recipient ?? null), input.evidenceKey, JSON.stringify(input.evidence ?? null), iso(input.now)).changes === 1;
}
export function readReceipts(db: DB, filter: {
    runId?: string;
    actionId?: string;
} = {}): Array<Record<string, unknown>> {
    ensureAutonomySupervisorSchema(db);
    const where: string[] = [], args: unknown[] = [];
    if (filter.runId) {
        where.push("run_id=?");
        args.push(uuid(filter.runId, "runId"));
    }
    if (filter.actionId) {
        where.push("action_id=?");
        args.push(uuid(filter.actionId, "actionId"));
    }
    return (db.prepare(`SELECT * FROM autonomy_receipts ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY observed_at,receipt_id LIMIT 500`)
        .all(...args) as Record<string, any>[]).map(row => ({ receiptId: row.receipt_id, runId: row.run_id, actionId: row.action_id,
        fact: row.fact, recipient: JSON.parse(row.recipient_json), evidenceKey: row.evidence_key,
        evidence: JSON.parse(row.evidence_json), observedAt: row.observed_at }));
}
export function receiptSummary(db: DB, actionId: string): Record<AutonomyReceiptFact, boolean> {
    const held = new Set((db.prepare("SELECT DISTINCT fact FROM autonomy_receipts WHERE action_id=?").all(uuid(actionId, "actionId")) as {
        fact: string;
    }[]).map(row => row.fact));
    return Object.fromEntries(RECEIPT_FACTS.map(fact => [fact, held.has(fact)])) as Record<AutonomyReceiptFact, boolean>;
}
export function workerAddressable(db: DB, store: AutonomyStore, assignmentId: string): {
    ok: boolean;
    reason: string | null;
    assignment: AutonomyAssignment | null;
} {
    const assignment = store.getAssignment(assignmentId);
    if (!assignment)
        return { ok: false, reason: "assignment_missing", assignment: null };
    if (PROTECTED_WORKER_STATES.has(assignment.state))
        return { ok: false, reason: `worker_state_${assignment.state}`, assignment };
    const effective = store.currentScope(assignment.assignmentId, assignment.generation);
    if (!effective.allowed)
        return { ok: false, reason: `fenced:${effective.reason}`, assignment };
    if (isResident(db, assignment.binding))
        return { ok: false, reason: "resident_binding_protected", assignment };
    if (!bindingCurrent(db, assignment))
        return { ok: false, reason: "binding_stale", assignment };
    return { ok: true, reason: null, assignment };
}
export type OwnerRequestIngress = "telegram_configured_pair" | "earmark_human_address";
export type VerifiedOwnerRequest = {
    requestId: number;
    source: string;
    sourceEventId: string;
    text: string;
    createdAt: string;
    contentSha256: string;
    ingress: OwnerRequestIngress;
    ingressProven: boolean;
    messageKey: string | null;
};
export function verifiedOwnerRequest(db: DB, requestId: unknown): {
    ok: true;
    request: VerifiedOwnerRequest;
} | {
    ok: false;
    reason: string;
} {
    if (!Number.isSafeInteger(requestId) || (requestId as number) < 1)
        return { ok: false, reason: "invalid_request_id" };
    const table = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if (!table("resident_requests") || !table("resident_profile"))
        return { ok: false, reason: "resident_route_unavailable" };
    const row = db.prepare("SELECT * FROM resident_requests WHERE id=?").get(requestId) as Record<string, any> | undefined;
    if (!row)
        return { ok: false, reason: "request_missing" };
    const profile = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as Record<string, any> | undefined;
    if (!profile)
        return { ok: false, reason: "resident_profile_unavailable" };
    if (!isResidentOwnerRequest(row as never, profile as never))
        return { ok: false, reason: "not_a_verified_owner_request" };
    if (row.status === "cancelled")
        return { ok: false, reason: "request_cancelled" };
    const text = typeof row.body === "string" ? row.body : "";
    if (!text.trim())
        return { ok: false, reason: "request_body_unavailable" };
    if (Buffer.byteLength(text, "utf8") > 64 * 1024)
        return { ok: false, reason: "request_body_exceeds_instruction_limit" };
    const telegram = row.source === "telegram";
    return { ok: true, request: { requestId: row.id, source: row.source, sourceEventId: row.source_event_id, text,
            createdAt: row.created_at, contentSha256: sha(text),
            ingress: telegram ? "telegram_configured_pair" : "earmark_human_address", ingressProven: telegram,
            messageKey: typeof row.source_message_key === "string" && row.source_message_key ? row.source_message_key : null } };
}
const lineageKey = (request: VerifiedOwnerRequest) => request.messageKey === null ? `request:${request.requestId}` : `message:${request.source}:${request.messageKey}`;
export function ownerRequestInstruction(request: VerifiedOwnerRequest) {
    return { schemaVersion: 1 as const, kind: "owner_operator_import" as const,
        reference: `resident_owner_request:${request.source}:${request.sourceEventId}`, contentHash: sha(request.text), text: request.text };
}
export function recordGoalSource(db: DB, input: {
    goalId: string;
    revision: number;
    request: VerifiedOwnerRequest;
    importedByUser: number;
    grantId?: string | null;
    now: number;
}): void {
    ensureAutonomySupervisorSchema(db);
    const lineage = lineageKey(input.request);
    const prior = db.prepare(`SELECT goal_id,request_id,content_sha256 FROM autonomy_goal_sources
    WHERE lineage_key=? OR (lineage_key IS NULL AND request_id=?) ORDER BY created_at`)
        .all(lineage, input.request.requestId) as {
        goal_id: string;
        request_id: number;
        content_sha256: string;
    }[];
    if (prior.some(row => row.request_id === input.request.requestId && row.content_sha256 === input.request.contentSha256))
        fail("conflict", "That exact owner request version already established a goal or correction.");
    if (prior.length && prior.some(row => row.goal_id !== input.goalId))
        fail("forbidden", "That owner message already belongs to another goal; import a later version as a correction of that goal.");
    db.prepare(`INSERT INTO autonomy_goal_sources(goal_id,revision,request_id,content_sha256,ingress,source,source_event_id,
    verified_route,human_route_verified,native_user_role_trusted,imported_by_user,grant_id,created_at,lineage_key)
    VALUES(?,?,?,?,?,?,?,'resident_owner_request',?,0,?,?,?,?)`)
        .run(input.goalId, input.revision, input.request.requestId, input.request.contentSha256, input.request.ingress, input.request.source, input.request.sourceEventId, input.request.ingressProven ? 1 : 0, input.importedByUser, input.grantId ?? null, iso(input.now), lineage);
}
export function goalEstablishedByGrant(db: DB, goalId: string, grantId: string): boolean {
    ensureAutonomySupervisorSchema(db);
    const first = db.prepare("SELECT grant_id FROM autonomy_goal_sources WHERE goal_id=? AND revision=1").get(uuid(goalId, "goalId")) as {
        grant_id: string | null;
    } | undefined;
    return Boolean(first && first.grant_id === grantId);
}
export function readGoalSources(db: DB, goalId: string): Array<Record<string, unknown>> {
    ensureAutonomySupervisorSchema(db);
    return (db.prepare("SELECT * FROM autonomy_goal_sources WHERE goal_id=? ORDER BY revision").all(uuid(goalId, "goalId")) as Record<string, any>[])
        .map(row => ({ revision: row.revision, requestId: row.request_id, source: row.source, sourceEventId: row.source_event_id,
        verifiedRoute: row.verified_route, contentSha256: row.content_sha256, ingress: row.ingress,
        ingressProven: row.human_route_verified === 1, humanRouteVerified: row.human_route_verified === 1,
        nativeUserRoleTrusted: row.native_user_role_trusted === 1, importedByUser: row.imported_by_user,
        grantId: row.grant_id ?? null, createdAt: row.created_at }));
}
export function linkAutonomyWake(db: DB, input: {
    wakeRequestId: number;
    runId: string;
    actionId: string;
    actionKind: AutonomyActionKind;
    jobId: string;
    jobRevision: number;
    goalId: string;
    assignmentId: string;
    goalRevision: number;
    bindingGeneration: number;
    supervisorId: string;
    supervisorAssignmentId: string;
    supervisorGeneration: number;
    messageId: number;
    now: number;
}): void {
    ensureAutonomySupervisorSchema(db);
    db.prepare(`INSERT INTO autonomy_wake_links(wake_request_id,run_id,action_id,action_kind,job_id,job_revision,goal_id,assignment_id,
    goal_revision,binding_generation,supervisor_id,supervisor_assignment_id,supervisor_generation,message_id,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(wake_request_id) DO NOTHING`)
        .run(input.wakeRequestId, input.runId, input.actionId, input.actionKind, input.jobId, input.jobRevision, input.goalId, input.assignmentId, input.goalRevision, input.bindingGeneration, input.supervisorId, input.supervisorAssignmentId, input.supervisorGeneration, input.messageId, iso(input.now));
}
export function autonomyWakeLink(db: DB, wakeRequestId: number): Record<string, any> | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_wake_links'").get())
        return null;
    return (db.prepare("SELECT * FROM autonomy_wake_links WHERE wake_request_id=?").get(wakeRequestId) as Record<string, any> | undefined) ?? null;
}
export function autonomyWakeFence(db: DB, wakeRequestId: number, now = Date.now()): string | null {
    const link = autonomyWakeLink(db, wakeRequestId);
    if (!link)
        return null;
    if (link.cancelled_at)
        return link.cancel_reason ?? "cancelled";
    const refuse = (reason: string) => {
        db.prepare("UPDATE autonomy_wake_links SET cancelled_at=COALESCE(cancelled_at,?),cancel_reason=COALESCE(cancel_reason,?) WHERE wake_request_id=?")
            .run(iso(now), reason, wakeRequestId);
        return reason;
    };
    const run = db.prepare("SELECT state,trigger FROM autonomy_job_runs WHERE run_id=?").get(link.run_id) as {
        state: string;
        trigger: string;
    } | undefined;
    if (!run)
        return refuse("run_missing");
    if (link.action_kind === "review_dispatch" && ["settled", "fenced", "failed"].includes(run.state))
        return refuse(`run_${run.state}`);
    const job = db.prepare(`SELECT r.enabled,r.revision FROM autonomy_jobs j JOIN autonomy_job_revisions r
    ON r.job_id=j.job_id AND r.revision=j.current_revision WHERE j.job_id=?`).get(link.job_id) as {
        enabled: number;
        revision: number;
    } | undefined;
    if (!job)
        return refuse("job_missing");
    if (job.enabled !== 1 && run.trigger === "schedule")
        return refuse("job_disabled");
    if (job.revision !== link.job_revision)
        return refuse("job_revision_superseded");
    const enrollment = readSupervisor(db, link.job_id);
    if (!enrollment || enrollment.revokedAt)
        return refuse("supervisor_revoked");
    if (enrollment.supervisorId !== link.supervisor_id || enrollment.assignmentId !== link.supervisor_assignment_id)
        return refuse("supervisor_replaced");
    const store = new AutonomyStore(db);
    const supervisor = store.getAssignment(link.supervisor_assignment_id);
    if (!supervisor)
        return refuse("supervisor_missing");
    if (supervisor.generation !== link.supervisor_generation)
        return refuse("supervisor_rebound");
    const goal = store.getGoal(link.goal_id);
    if (!goal)
        return refuse("goal_missing");
    if (PROTECTED_WORKER_STATES.has(goal.state))
        return refuse(`goal_${goal.state}`);
    if (goal.revision !== link.goal_revision)
        return refuse("goal_corrected");
    const guard = workerAddressable(db, store, link.assignment_id);
    if (!guard.ok || !guard.assignment)
        return refuse(guard.reason ?? "assignment_unavailable");
    if (guard.assignment.generation !== link.binding_generation)
        return refuse("rebound");
    return null;
}
export type AutonomyActionMessage = {
    actionId: string;
    attempt: number;
    messageId: number;
    sender: string;
    target: string;
    bodySha256: string;
    goalRevision: number | null;
    bindingGeneration: number | null;
    createdAt: string;
};
export function recordActionMessage(db: DB, input: {
    actionId: string;
    attempt: number;
    messageId: number;
    sender: string;
    target: string;
    body: string;
    goalRevision: number | null;
    bindingGeneration: number | null;
    now: number;
}): void {
    ensureAutonomySupervisorSchema(db);
    db.prepare(`INSERT INTO autonomy_action_messages(action_id,attempt,message_id,sender,target,body_sha256,goal_revision,binding_generation,created_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(action_id) DO NOTHING`)
        .run(input.actionId, input.attempt, input.messageId, input.sender, input.target, sha(input.body), input.goalRevision, input.bindingGeneration, iso(input.now));
}
export function actionMessage(db: DB, actionId: string): AutonomyActionMessage | null {
    ensureAutonomySupervisorSchema(db);
    const row = db.prepare("SELECT * FROM autonomy_action_messages WHERE action_id=?").get(uuid(actionId, "actionId")) as Record<string, any> | undefined;
    return row ? { actionId: row.action_id, attempt: row.attempt, messageId: row.message_id, sender: row.sender,
        target: row.target, bodySha256: row.body_sha256, goalRevision: row.goal_revision,
        bindingGeneration: row.binding_generation, createdAt: row.created_at } : null;
}
export function reconcileActionMessage(db: DB, actionId: string): {
    confirmed: boolean;
    messageId: number | null;
    reason: string;
} {
    const link = actionMessage(db, actionId);
    if (!link)
        return { confirmed: false, messageId: null, reason: "no_message_link" };
    const row = db.prepare("SELECT from_handle,to_addr,body FROM ledger_messages WHERE id=?").get(link.messageId) as {
        from_handle: string;
        to_addr: string;
        body: string;
    } | undefined;
    if (!row)
        return { confirmed: false, messageId: link.messageId, reason: "linked_message_missing" };
    if (row.from_handle !== link.sender || row.to_addr !== link.target)
        return { confirmed: false, messageId: link.messageId, reason: "linked_message_identity_changed" };
    if (sha(row.body) !== link.bodySha256)
        return { confirmed: false, messageId: link.messageId, reason: "linked_message_body_changed" };
    return { confirmed: true, messageId: link.messageId, reason: "linked_message_verified" };
}
export function acknowledgedOfferFor(db: DB, consumer: string, messageId: number, machine?: string | null): {
    token: string;
    acknowledgedAt: string;
} | null {
    if (!Number.isSafeInteger(messageId) || messageId < 1)
        return null;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_inbox_offers'").get())
        return null;
    const rows = db.prepare(`SELECT token,machine,payload,acknowledged_at FROM ledger_inbox_offers
    WHERE consumer=? AND acknowledged_at IS NOT NULL ORDER BY acknowledged_at DESC,rowid DESC LIMIT 50`).all(consumer) as {
        token: string;
        machine: string | null;
        payload: string;
        acknowledged_at: string;
    }[];
    for (const row of rows) {
        if (machine && row.machine && row.machine !== machine)
            continue;
        let payload: {
            groups?: Array<{
                rows?: Array<{
                    id?: unknown;
                }>;
            }>;
        };
        try {
            payload = JSON.parse(row.payload);
        }
        catch {
            continue;
        }
        const ids = (payload.groups ?? []).flatMap(group => (group.rows ?? []).map(entry => entry.id));
        if (ids.some(id => typeof id === "number" && Number.isSafeInteger(id) && id === messageId))
            return { token: row.token, acknowledgedAt: row.acknowledged_at };
    }
    return null;
}
export type AutonomyChildReason = "child_not_registered" | "child_not_enrolled" | "binding_drifted" | "parent_mismatch" | "ambiguous" | "lookup_truncated";
export type AutonomyRefIdentity = {
    assignmentId: string;
    generation: number;
    goalId: string;
    goalRevision: number;
};
export const AUTONOMY_REF_FIELDS = {
    assignmentId: (value: unknown) => typeof value === "string" && UUID.test(value),
    generation: (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1,
    goalId: (value: unknown) => typeof value === "string" && UUID.test(value),
    goalRevision: (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1,
} as const satisfies Record<keyof AutonomyRefIdentity, (value: unknown) => boolean>;
const refIdentity = (source: AutonomyRefIdentity): AutonomyRefIdentity => Object.fromEntries(Object.keys(AUTONOMY_REF_FIELDS).map(field => [field, source[field as keyof AutonomyRefIdentity]])) as AutonomyRefIdentity;
export type AutonomyChildResolution = {
    resolved: true;
    assignmentId: string;
    generation: number;
    goalId: string;
    goalRevision: number;
    ref: AutonomyRefIdentity;
    state: AutonomyState;
    fenced: AutonomyFence | null;
    bindingCurrent: boolean;
    resolvedAt: string;
} | {
    resolved: false;
    reason: AutonomyChildReason;
    absenceProven: boolean;
};
const ABSENCE_PROVEN: Record<AutonomyChildReason, boolean> = {
    child_not_enrolled: true,
    parent_mismatch: true,
    child_not_registered: false,
    binding_drifted: false,
    ambiguous: false,
    lookup_truncated: false,
};
const CHILD_LOOKUP_LIMIT = 200;
export function autonomyChildRef(db: DB, input: {
    parent: string;
    child: string;
}, now = Date.now()): AutonomyChildResolution {
    const store = new AutonomyStore(db);
    const refuse = (reason: AutonomyChildReason): AutonomyChildResolution => ({ resolved: false, reason, absenceProven: ABSENCE_PROVEN[reason] });
    const handle = (value: unknown) => typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(value) ? value : null;
    const child = handle(input.child), parent = handle(input.parent);
    if (!child || !parent)
        return refuse("child_not_registered");
    const agent = db.prepare(`SELECT a.machine,a.harness,a.session_uuid,a.external,m.id machine_id FROM ledger_agents a
    LEFT JOIN machines m ON m.name=a.machine WHERE a.handle=?`).get(child) as {
        machine: string | null;
        harness: string | null;
        session_uuid: string | null;
        external: number;
        machine_id: number | null;
    } | undefined;
    if (!agent || agent.external !== 0 || !agent.machine || !agent.session_uuid || agent.machine_id === null)
        return refuse("child_not_registered");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_assignments'").get())
        return refuse("child_not_enrolled");
    const rows = db.prepare(`SELECT a.assignment_id FROM autonomy_assignments a
    JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id AND b.generation=a.current_generation
    WHERE json_extract(b.binding_json,'$.handle')=? ORDER BY a.assignment_id LIMIT ?`)
        .all(child, CHILD_LOOKUP_LIMIT + 1) as {
        assignment_id: string;
    }[];
    if (rows.length > CHILD_LOOKUP_LIMIT)
        return refuse("lookup_truncated");
    if (!rows.length)
        return refuse("child_not_enrolled");
    const held = rows.flatMap(row => { const found = store.getAssignment(row.assignment_id); return found ? [found] : []; });
    const matches = held.filter(node => node.binding.machineId === agent.machine_id &&
        node.binding.harness === agent.harness && node.binding.sessionUuid === agent.session_uuid);
    if (!matches.length)
        return refuse("binding_drifted");
    const underParent = matches.filter(node => {
        const above = node.parentAssignmentId ? store.getAssignment(node.parentAssignmentId) : null;
        return above?.binding.handle === parent;
    });
    if (!underParent.length)
        return refuse("parent_mismatch");
    if (underParent.length > 1)
        return refuse("ambiguous");
    const node = underParent[0], effective = store.currentScope(node.assignmentId, node.generation);
    const ref = refIdentity(node as unknown as AutonomyRefIdentity);
    return { resolved: true, ...ref, ref, state: node.state, fenced: effective.allowed ? null : effective.reason,
        bindingCurrent: bindingCurrent(db, node), resolvedAt: iso(now) };
}
export type FrozenAutonomyRef = {
    assignmentId: string;
    generation: number;
    goalId: string;
    goalRevision: number;
} | null;
export type AutonomyRefCheck = {
    unchanged: boolean;
    compared: readonly string[];
    sameEnrolment: boolean;
    reason: string;
    current: AutonomyChildResolution;
};
const REF_FIELDS = Object.keys(AUTONOMY_REF_FIELDS) as readonly (keyof AutonomyRefIdentity)[];
export function autonomyRefUnchanged(db: DB, frozen: FrozenAutonomyRef, input: {
    parent: string;
    child: string;
}, now = Date.now()): AutonomyRefCheck {
    const current = autonomyChildRef(db, input, now);
    let compared: readonly string[] = [];
    const verdict = (unchanged: boolean, sameEnrolment: boolean, reason: string): AutonomyRefCheck => ({ unchanged, sameEnrolment, compared, reason, current });
    if (frozen !== null && (typeof frozen !== "object" || Object.entries(AUTONOMY_REF_FIELDS)
        .some(([field, valid]) => !valid((frozen as Record<string, unknown>)[field]))))
        return verdict(false, false, "frozen_ref_malformed");
    if (frozen === null) {
        if (current.resolved)
            return verdict(false, false, "newly_enrolled");
        return current.absenceProven ? verdict(true, true, "still_unenrolled") : verdict(false, false, `absence_unproven:${current.reason}`);
    }
    if (!current.resolved)
        return verdict(false, false, `no_longer_resolvable:${current.reason}`);
    compared = REF_FIELDS;
    if (current.assignmentId !== frozen.assignmentId)
        return verdict(false, false, "different_assignment");
    if (current.generation !== frozen.generation)
        return verdict(false, false, "rebound_generation");
    if (current.goalId !== frozen.goalId)
        return verdict(false, false, "different_goal");
    if (!current.bindingCurrent)
        return verdict(false, false, "binding_stale");
    if (current.fenced)
        return verdict(false, true, `fenced:${current.fenced}`);
    if (current.goalRevision !== frozen.goalRevision)
        return verdict(false, true, "goal_corrected");
    return verdict(true, true, "unchanged");
}
