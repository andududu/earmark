import { AUTONOMY_ACTIONS, AutonomyError, type AutonomyAction, type AutonomyAssignment, type AutonomyScope, type AutonomyStore } from "./autonomy-store.js";
import { AutonomyJobStore, validateSchedule, type AutonomyJobRevision, type AutonomySchedule } from "./autonomy-jobs.js";
import { SUPERVISOR_OPERATIONS, enrollSupervisor, readSupervisor, residentBinding, supervisorBindingConflict, type SupervisorEnrollment, type SupervisorOperation } from "./autonomy-supervisor.js";
import { notifierUsable, runCompletion } from "./autonomy-runtime.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
export type AutonomyEnrollmentPolicy = {
    schemaVersion: 1;
    assignments: Array<{
        handle: string;
        actions: AutonomyAction[];
    }>;
    supervisor: {
        handle: string;
        actions: AutonomyAction[];
        operations: SupervisorOperation[];
    };
    job: {
        title: string;
        machineId: number;
        schedule: AutonomySchedule;
        notifierHandle: string;
        batchLimit: number;
        leaseSeconds: number;
    };
};
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
const HANDLE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const keys = (value: unknown, expected: string[], what: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value))
        fail("invalid_input", `Invalid ${what}.`);
    const have = Object.keys(value as object).sort();
    if (have.join(",") !== [...expected].sort().join(","))
        fail("invalid_input", `Use exactly the ${what} fields: ${[...expected].sort().join(", ")}.`);
    return value as Record<string, unknown>;
};
const actionList = (value: unknown, what: string, allowed: readonly AutonomyAction[]): AutonomyAction[] => {
    if (!Array.isArray(value) || !value.length || value.length > AUTONOMY_ACTIONS.length)
        fail("invalid_input", `Choose ${what}.`);
    const actions = value as AutonomyAction[];
    if (new Set(actions).size !== actions.length)
        fail("invalid_input", `Do not repeat an action in ${what}.`);
    for (const action of actions) {
        if (!AUTONOMY_ACTIONS.includes(action))
            fail("invalid_input", `Unknown action in ${what}.`);
        if (!allowed.includes(action))
            fail("scope_violation", `${what} exceeds the grant's frozen scope.`);
    }
    return actions;
};
const handle = (value: unknown, what: string): string => {
    if (typeof value !== "string" || !HANDLE.test(value))
        fail("invalid_input", `Invalid ${what}.`);
    return value as string;
};
export function validateEnrollmentPolicy(value: unknown, scope: AutonomyScope): AutonomyEnrollmentPolicy {
    const policy = keys(value, ["schemaVersion", "assignments", "supervisor", "job"], "enrollment");
    if (policy.schemaVersion !== 1)
        fail("invalid_input", "Unsupported enrollment schema version.");
    const allowed = scope.actions;
    if (!Array.isArray(policy.assignments) || !policy.assignments.length || policy.assignments.length > 8)
        fail("invalid_input", "Enrol between one and eight workers.");
    const assignments = (policy.assignments as unknown[]).map(entry => {
        const row = keys(entry, ["handle", "actions"], "enrollment assignment");
        return { handle: handle(row.handle, "worker handle"), actions: actionList(row.actions, "worker actions", allowed) };
    });
    const supervisorRow = keys(policy.supervisor, ["handle", "actions", "operations"], "enrollment supervisor");
    const supervisor = { handle: handle(supervisorRow.handle, "supervisor handle"),
        actions: actionList(supervisorRow.actions, "supervisor actions", allowed),
        operations: (() => {
            const operations = supervisorRow.operations;
            if (!Array.isArray(operations) || !operations.length || new Set(operations).size !== operations.length ||
                operations.some(op => !SUPERVISOR_OPERATIONS.includes(op as SupervisorOperation)))
                fail("invalid_input", "Choose distinct supervisor runtime operations.");
            return operations as SupervisorOperation[];
        })() };
    const jobRow = keys(policy.job, ["title", "machineId", "schedule", "notifierHandle", "batchLimit", "leaseSeconds"], "enrollment job");
    const bounded = (input: unknown, what: string, low: number, high: number): number => {
        if (!Number.isSafeInteger(input) || (input as number) < low || (input as number) > high)
            fail("invalid_input", `${what} must be an integer between ${low} and ${high}.`);
        return input as number;
    };
    if (typeof jobRow.title !== "string" || !jobRow.title.length || jobRow.title.length > 256 || /[\x00-\x1f\x7f]/.test(jobRow.title))
        fail("invalid_input", "Invalid job title.");
    const job = { title: jobRow.title as string, machineId: bounded(jobRow.machineId, "machineId", 1, Number.MAX_SAFE_INTEGER),
        schedule: validateSchedule(jobRow.schedule), notifierHandle: handle(jobRow.notifierHandle, "notifier handle"),
        batchLimit: bounded(jobRow.batchLimit, "batchLimit", 1, 25), leaseSeconds: bounded(jobRow.leaseSeconds, "leaseSeconds", 60, 3600) };
    const workers = new Set(assignments.map(entry => entry.handle));
    if (workers.size !== assignments.length)
        fail("invalid_input", "Enrol each worker handle once.");
    if (workers.has(supervisor.handle))
        fail("forbidden", "The supervisor cannot also be an enrolled worker.");
    if (job.notifierHandle === supervisor.handle)
        fail("forbidden", "The job notifier cannot be the supervisor.");
    return { schemaVersion: 1, assignments, supervisor, job };
}
export type AppliedEnrollment = {
    assignments: AutonomyAssignment[];
    supervisor: AutonomyAssignment;
    job: AutonomyJobRevision;
    supervisorEnrollment: SupervisorEnrollment;
};
export function applyEnrollmentPolicy(db: Parameters<typeof enrollSupervisor>[0], store: AutonomyStore, policy: AutonomyEnrollmentPolicy, input: {
    goalId: string;
    goalScope: AutonomyScope;
    ownerUserId: number;
    bind: (handle: string, scope: AutonomyScope) => AutonomyAssignment;
}): AppliedEnrollment {
    const scopeFor = (actions: AutonomyAction[]): AutonomyScope => ({ ...input.goalScope, actions });
    const assignments = policy.assignments.map(entry => input.bind(entry.handle, scopeFor(entry.actions)));
    const supervisor = input.bind(policy.supervisor.handle, scopeFor(policy.supervisor.actions));
    const conflict = supervisorBindingConflict(db, store, input.goalId, supervisor.assignmentId);
    if (conflict)
        fail("forbidden", `Supervisor binding is not independent: ${conflict}`);
    const jobs = new AutonomyJobStore(db);
    const job = jobs.createJob(input.ownerUserId, { schemaVersion: 1, title: policy.job.title, goalId: input.goalId,
        machineId: policy.job.machineId, schedule: policy.job.schedule, supervisorAssignmentId: supervisor.assignmentId,
        notifierHandle: policy.job.notifierHandle, batchLimit: policy.job.batchLimit, leaseSeconds: policy.job.leaseSeconds });
    const notifier = notifierUsable(db, job.machineId, job.notifierHandle, supervisor);
    if (!notifier.ok)
        fail("forbidden", `Job notifier is unusable: ${notifier.reason}`);
    const supervisorEnrollment = enrollSupervisor(db, store, input.ownerUserId, { jobId: job.jobId, goalId: input.goalId, assignmentId: supervisor.assignmentId, operations: policy.supervisor.operations });
    return { assignments, supervisor, job, supervisorEnrollment };
}
export type GrantGoalView = {
    goalId: string;
    title: string;
    revision: number;
    state: string;
    createdAt: string;
    jobs: Array<{
        jobId: string;
        title: string;
        enabled: boolean;
        machineId: number;
        revision: number;
        supervisor: {
            assignmentId: string;
            operations: SupervisorOperation[];
            revoked: boolean;
        } | null;
        lastRun: {
            runId: string;
            state: string;
            dueSlot: string;
            updatedAt: string;
            complete: boolean;
            stall: string | null;
        } | null;
    }>;
};
export function readGrantGoals(db: Parameters<typeof enrollSupervisor>[0], store: AutonomyStore, grantId: string, limit = 25, now = Date.now()): GrantGoalView[] {
    const rows = db.prepare(`SELECT goal_id FROM autonomy_goal_sources WHERE grant_id=? AND revision=1
    ORDER BY created_at DESC LIMIT ?`).all(grantId, Math.max(1, Math.min(limit, 100))) as Array<{
        goal_id: string;
    }>;
    const jobs = new AutonomyJobStore(db);
    const views: GrantGoalView[] = [];
    for (const { goal_id } of rows) {
        const goal = store.getGoal(goal_id);
        if (!goal)
            continue;
        views.push({ goalId: goal.goalId, title: goal.title, revision: goal.revision, state: goal.state, createdAt: goal.createdAt,
            jobs: jobs.listJobs({ goalId: goal.goalId }).map(job => {
                const enrollment = readSupervisor(db, job.jobId), run = jobs.listRuns({ jobId: job.jobId, limit: 1 })[0] ?? null;
                return { jobId: job.jobId, title: job.title, enabled: job.enabled, machineId: job.machineId, revision: job.revision,
                    supervisor: enrollment ? { assignmentId: enrollment.assignmentId, operations: enrollment.operations,
                        revoked: Boolean(enrollment.revokedAt) } : null,
                    lastRun: run ? (() => {
                        const completion = runCompletion(db, run, now);
                        return { runId: run.runId, state: run.state, dueSlot: run.dueSlot, updatedAt: run.updatedAt,
                            complete: completion.complete, stall: completion.stall?.cause ?? null };
                    })() : null };
            }) });
    }
    return views;
}
export type SubscriptionAvailability = {
    eligible: boolean;
    reason: string | null;
    partial?: boolean;
    observedAt: string | null;
    accountMismatch?: boolean;
};
export type SubscriptionAvailabilityLookup = (target: {
    handle: string;
    machine: string;
    machineId: number;
    harness: string;
}) => SubscriptionAvailability | null;
export type EnrollmentCandidate = {
    handle: string;
    displayName: string | null;
    machine: string;
    machineId: number;
    harness: string;
    sessionUuid: string;
    isResident: boolean;
    eligible: boolean;
    reason: string | null;
    subscriptionAvailability: SubscriptionAvailability | null;
    availableForNewWork: boolean;
};
export type EnrollmentCandidates = {
    machines: Array<{
        machineId: number;
        name: string;
        connected: boolean;
        lastSeenAt: string | null;
    }>;
    agents: EnrollmentCandidate[];
    omitted: {
        private: number;
        excluded: number;
    };
    subscriptionAdapter: "wired" | "not_wired";
};
export function listEnrollmentCandidates(db: Parameters<typeof enrollSupervisor>[0], now: number, availability?: SubscriptionAvailabilityLookup): EnrollmentCandidates {
    const machines = (db.prepare("SELECT id,name,token_hash,last_seen FROM machines ORDER BY name").all() as Array<{
        id: number;
        name: string;
        token_hash: string | null;
        last_seen: string | null;
    }>)
        .map(row => ({ machineId: row.id, name: row.name, connected: row.token_hash !== null, lastSeenAt: row.last_seen ?? null }));
    const resident = residentBinding(db);
    const rows = db.prepare(`SELECT a.handle,a.display_name,a.machine,a.harness,a.session_uuid,a.external,m.id machine_id
    FROM ledger_agents a LEFT JOIN machines m ON m.name=a.machine ORDER BY a.handle`).all() as Array<{
        handle: string;
        display_name: string | null;
        machine: string | null;
        harness: string | null;
        session_uuid: string | null;
        external: number;
        machine_id: number | null;
    }>;
    const omitted = { private: 0, excluded: 0 };
    const agents: EnrollmentCandidate[] = [];
    for (const row of rows) {
        if (row.machine && privateAgent(db, row.handle)) {
            omitted.private++;
            continue;
        }
        if (row.machine && row.session_uuid && ignoredSession(db, row.machine, row.session_uuid)) {
            omitted.excluded++;
            continue;
        }
        const isResident = Boolean(resident && (resident.handle === row.handle ||
            (resident.sessionUuid && row.machine === resident.machine && row.session_uuid === resident.sessionUuid)));
        const reason = row.external !== 0 ? "external_agent"
            : !row.machine || row.machine_id === null ? "unknown_machine"
                : !["codex", "claude-code"].includes(row.harness ?? "") ? "unsupported_harness"
                    : !UUID.test(row.session_uuid ?? "") ? "no_native_session"
                        : isResident ? "resident_binding_protected"
                            : null;
        const eligible = reason === null;
        const account = eligible && availability
            ? availability({ handle: row.handle, machine: row.machine!, machineId: row.machine_id!, harness: row.harness! })
            : null;
        agents.push({ handle: row.handle, displayName: row.display_name, machine: row.machine ?? "", machineId: row.machine_id ?? 0,
            harness: row.harness ?? "", sessionUuid: row.session_uuid ?? "", isResident, eligible, reason,
            subscriptionAvailability: account, availableForNewWork: eligible && account?.eligible === true });
    }
    return { machines, agents, omitted, subscriptionAdapter: availability ? "wired" : "not_wired" };
}
