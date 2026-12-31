import { createHash, randomUUID } from "node:crypto";
import type { Hono, Context } from "hono";
import type { DB } from "./db.js";
import { standingAccessStatus } from "./autonomy-standing.js";
import { AutonomyError, type AutonomyAssignment, type AutonomyOwner, type AutonomyStore } from "./autonomy-store.js";
import type { CapabilityPrincipal } from "./autonomy-capabilities.js";
import { AutonomyJobStore, planDueSlot, validateSchedule, type AutonomyJobRevision, type AutonomyRun } from "./autonomy-jobs.js";
import { SUPERVISOR_OPERATIONS, checkSupervisor, enrollSupervisor, ensureAutonomySupervisorSchema, getLogicalAction, listLogicalActions, ownerRequestInstruction, readActionAttempts, readGoalSources, readReceipts, readSupervisor, receiptSummary, recordGoalSource, revokeSupervisor, supervisorBindingConflict, verifiedOwnerRequest, type SupervisorEvidence, type SupervisorOperation, } from "./autonomy-supervisor.js";
import { deviceObservation, notifierUsable, proposeSupervisorEffect, readbackExhausted, runCompletion } from "./autonomy-runtime.js";
import { listEnrollmentCandidates, type SubscriptionAvailabilityLookup } from "./autonomy-enrollment.js";
import { acknowledgeSourceGrant, checkSourceGrant, enrolSourceGrant, ensureSourceGrantSchema, listSourceGrants, resolveSourceImport, revokeSourceGrant } from "./autonomy-source-grants.js";
export type AutonomyRuntimeDeps = {
    base: string;
    store: AutonomyStore;
    actor: (c: Context) => AutonomyOwner | CapabilityPrincipal;
    fresh: (c: Context) => AutonomyOwner | CapabilityPrincipal;
    page: (c: Context) => {
        limit: number;
        before?: number;
    };
    channelSlug: (goalId: string) => string | undefined;
    createGoalAndChannel: (owner: AutonomyOwner, input: unknown) => {
        goalId: string;
        revision: number;
    };
    now: () => number;
    subscriptionAvailability?: SubscriptionAvailabilityLookup;
    ownerNotification?: OwnerNotification;
    ownerNoticesInDigest?: (goalId: string) => boolean;
};
export type OwnerNotification = (input: {
    from: string;
    callerMachine: string;
    residentSession: string;
    requestId: string;
    body: string;
    channel: "telegram" | "earmark";
}) => {
    id: number | string;
    status: string;
    reused: boolean;
};
export type OwnerNoticeResult = {
    channel: "telegram" | "earmark" | null;
    status: string;
    noticeId: string | null;
    reason: string | null;
};
export const OWNER_NOTICE_INTERVAL_MS = 3600000;
const VERDICT_LABEL: Record<string, string> = { progressing: "progressing", blocked: "blocked", waiting_on_owner: "waiting on you",
    work_remaining: "work remaining", no_change: "no change" };
const cut = (text: string, max: number) => {
    const chars = Array.from(text.replace(/\s+/g, " ").trim());
    return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
};
export function ownerNoticeBody(goal: {
    title: string;
    revision: number;
} | null, runId: string, findings: {
    summary: string;
    decisions: Array<{
        verdict: string;
        note: string;
    }>;
    reconciliationBlocked: boolean;
}): string {
    const counts = new Map<string, number>();
    for (const d of findings.decisions)
        counts.set(d.verdict, (counts.get(d.verdict) ?? 0) + 1);
    const attention = findings.decisions.filter(d => d.verdict === "blocked" || d.verdict === "waiting_on_owner");
    return [goal ? `Supervisor update: ${cut(goal.title, 120)} (goal revision ${goal.revision})` : "Supervisor update",
        "", cut(findings.summary, 900), "",
        "Decisions: " + [...counts].map(([verdict, n]) => `${n} ${VERDICT_LABEL[verdict] ?? verdict}`).join(", "),
        ...attention.slice(0, 5).map(d => `- ${VERDICT_LABEL[d.verdict]}: ${cut(d.note, 200)}`),
        ...(attention.length > 5 ? [`- and ${attention.length - 5} more`] : []),
        ...(findings.reconciliationBlocked ? ["Reconciliation is blocked: this run could not read the original instructions or corrections."] : []),
        "", `Run ${runId}. Full findings are in Earmark.`].join("\n");
}
const noticeRequestId = (runId: string) => {
    const h = createHash("sha256").update("autonomy-findings:" + runId).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TOKEN_SHAPED = /em_autonomy_[a-f0-9]{8}|\bBearer\s+\S{16}/i;
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
const exact = (value: any, required: string[], optional: string[] = []) => Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
function boundedText(value: unknown, name: string, max: number): string {
    if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > max)
        fail("invalid_input", `Invalid ${name}`);
    if (TOKEN_SHAPED.test(value as string))
        fail("invalid_input", `${name} must not contain credential material`);
    return value as string;
}
function requestKey(value: unknown): string {
    if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value))
        fail("invalid_input", "Invalid requestKey");
    return value as string;
}
export function mountAutonomyRuntimeRoutes(app: Hono, db: DB, deps: AutonomyRuntimeDeps): void {
    const { base, store, actor, fresh, now } = deps;
    const jobs = new AutonomyJobStore(db);
    ensureAutonomySupervisorSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_owner_notices(run_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL,
    channel TEXT, status TEXT NOT NULL, notice_id TEXT, reason TEXT, created_at TEXT NOT NULL)`);
    const notifyOwner = (run: AutonomyRun, binding: AutonomyAssignment["binding"], findings: Parameters<typeof ownerNoticeBody>[2]): OwnerNoticeResult | null => {
        const queue = deps.ownerNotification;
        if (!queue)
            return null;
        const at = now(), goal = store.getGoal(run.goalId);
        const machine = (db.prepare("SELECT name FROM machines WHERE id=?").get(binding.machineId) as {
            name: string;
        } | undefined)?.name ?? "";
        const quiet = !findings.reconciliationBlocked && findings.decisions.every(d => d.verdict === "no_change");
        const recent = db.prepare("SELECT 1 FROM autonomy_owner_notices WHERE goal_id=? AND channel='telegram' AND created_at>?")
            .get(run.goalId, new Date(at - OWNER_NOTICE_INTERVAL_MS).toISOString());
        const inDigest = deps.ownerNoticesInDigest?.(run.goalId) === true;
        let channel: "telegram" | "earmark" = quiet || recent || inDigest ? "earmark" : "telegram";
        let reason: string | null = quiet ? "no_change" : inDigest ? "in_fleet_digest" : recent ? "rate_bounded" : null;
        const input = { from: binding.handle, callerMachine: machine, residentSession: binding.sessionUuid,
            requestId: noticeRequestId(run.runId), body: ownerNoticeBody(goal ? { title: goal.title, revision: goal.revision } : null, run.runId, findings) };
        const attempt = (via: "telegram" | "earmark") => db.transaction(() => queue({ ...input, channel: via }))();
        const refusal = (error: unknown) => {
            const status = (error as {
                status?: unknown;
            })?.status;
            return status === 403 ? "sender_unavailable" : status === 409 ? "request_conflict" : "notification_unavailable";
        };
        let result: OwnerNoticeResult;
        try {
            const notice = attempt(channel);
            result = { channel, status: notice.status, noticeId: String(notice.id), reason };
        }
        catch (error) {
            if (channel === "telegram" && (error as {
                status?: unknown;
            })?.status === 503) {
                channel = "earmark";
                reason = "telegram_unavailable";
                try {
                    const notice = attempt(channel);
                    result = { channel, status: notice.status, noticeId: String(notice.id), reason };
                }
                catch (again) {
                    result = { channel: null, status: "not_queued", noticeId: null, reason: refusal(again) };
                }
            }
            else
                result = { channel: null, status: "not_queued", noticeId: null, reason: refusal(error) };
        }
        db.prepare("INSERT INTO autonomy_owner_notices(run_id,goal_id,channel,status,notice_id,reason,created_at) VALUES(?,?,?,?,?,?,?)")
            .run(run.runId, run.goalId, result.channel, result.status, result.noticeId, result.reason, new Date(at).toISOString());
        return result;
    };
    const requireOwner = (c: Context): AutonomyOwner => {
        const who = actor(c);
        if (who.kind !== "owner_operator")
            throw new AutonomyError("forbidden", "Account operator access required.");
        return who;
    };
    const requireSupervisor = (c: Context, jobId: string, operation: SupervisorOperation, capabilityOperation: "task:read" | "task:write") => {
        const who = actor(c);
        if (who.kind !== "assignment")
            throw new AutonomyError("forbidden", "Use the supervisor's own scoped capability.");
        if (!who.operations.includes(capabilityOperation))
            throw new AutonomyError("forbidden", `This capability does not grant ${capabilityOperation}.`);
        const check = checkSupervisor(db, store, jobId, operation, { assignmentId: who.assignmentId });
        if (!check.ok || !check.assignment)
            throw new AutonomyError("forbidden", `Supervisor access refused: ${check.reason}`);
        if (who.generation !== check.assignment.generation)
            throw new AutonomyError("fenced", "This capability predates the current supervisor binding.");
        return { principal: who, assignment: check.assignment };
    };
    const readAccess = (c: Context, jobId: string) => {
        const who = actor(c);
        if (who.kind === "owner_operator")
            return { owner: who, supervisor: null };
        return { owner: null, supervisor: requireSupervisor(c, jobId, "job:read", "task:read") };
    };
    const job = (id: unknown): AutonomyJobRevision => {
        if (typeof id !== "string" || !UUID.test(id))
            fail("invalid_input", "Invalid jobId");
        return jobs.getJob((id as string).toLowerCase()) ?? fail("not_found", "Unknown job.");
    };
    const run = (id: unknown) => {
        if (typeof id !== "string" || !UUID.test(id))
            fail("invalid_input", "Invalid runId");
        return jobs.getRun((id as string).toLowerCase()) ?? fail("not_found", "Unknown run.");
    };
    const jobReadiness = (definition: AutonomyJobRevision): {
        canRun: boolean;
        reason: string | null;
    } => {
        if (!definition.enabled)
            return { canRun: false, reason: "disabled" };
        const device = deviceObservation(db, definition.machineId, now());
        if (!device)
            return { canRun: false, reason: "unknown_device" };
        if (!device.connected)
            return { canRun: false, reason: "device_not_connected" };
        const supervisor = checkSupervisor(db, store, definition.jobId, "run:write", { assignmentId: definition.supervisorAssignmentId });
        if (!supervisor.ok)
            return { canRun: false, reason: supervisor.reason };
        const notifier = notifierUsable(db, definition.machineId, definition.notifierHandle, supervisor.assignment);
        if (!notifier.ok)
            return { canRun: false, reason: notifier.reason };
        const goal = store.getGoal(definition.goalId);
        if (!goal)
            return { canRun: false, reason: "goal_missing" };
        if (["paused", "cancelled", "accepted"].includes(goal.state))
            return { canRun: false, reason: `goal_state_${goal.state}` };
        return { canRun: true, reason: null };
    };
    const publicJob = (definition: AutonomyJobRevision) => {
        const readiness = jobReadiness(definition);
        return { ...definition, supervisor: readSupervisor(db, definition.jobId), standingAccess: standingAccessStatus(db, definition.jobId),
            nextSlotPreview: definition.enabled && readiness.canRun
                ? planDueSlot(definition.schedule, { lastSlot: jobs.lastReservedSlot(definition.jobId), now: now() })
                : null,
            readiness,
            device: deviceObservation(db, definition.machineId, now()),
            executionEnabled: definition.enabled && readiness.canRun };
    };
    const ownerRequest = (requestId: unknown) => {
        const verified = verifiedOwnerRequest(db, requestId);
        if (!verified.ok)
            fail(verified.reason === "request_missing" ? "not_found" : "forbidden", `This is not a verified owner request: ${verified.reason}`);
        return verified.ok ? verified.request : fail("forbidden", "unreachable");
    };
    const provenance = (goalId: string) => ({ route: "resident_owner_request", sources: readGoalSources(db, goalId),
        nativeUserRoleAuthenticatesHuman: false,
        note: "Text, reference and hash are server-derived from the stored verified request; the caller supplied only its id, a title and the granted scope." });
    app.post(base + "/goals/from-owner-request", async (c) => {
        requireOwner(c);
        const b = await c.req.json();
        fresh(c);
        requireOwner(c);
        if (!exact(b, ["schemaVersion", "requestId", "title", "scope"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned owner-request fields.");
        const request = ownerRequest(b.requestId);
        const goal = db.transaction(() => {
            const live = requireOwner((fresh(c), c));
            const created = deps.createGoalAndChannel(live, { schemaVersion: 1, title: boundedText(b.title, "title", 256),
                instruction: ownerRequestInstruction(request), scope: b.scope });
            recordGoalSource(db, { goalId: created.goalId, revision: created.revision, request, importedByUser: live.userId, now: now() });
            return created;
        })();
        const slug = deps.channelSlug(goal.goalId);
        return c.json({ schemaVersion: 1, goal, sharedChannel: slug ? { address: "channel:" + slug } : null, provenance: provenance(goal.goalId) }, 201);
    });
    app.post(base + "/goals/:id/revisions/from-owner-request", async (c) => {
        requireOwner(c);
        const b = await c.req.json(), goalId = (c.req.param("id") ?? "").toLowerCase();
        fresh(c);
        requireOwner(c);
        if (!exact(b, ["schemaVersion", "expectedRevision", "requestId"], ["state", "scope"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned owner-request correction fields.");
        const request = ownerRequest(b.requestId);
        const goal = db.transaction(() => {
            const live = requireOwner((fresh(c), c));
            const revised = store.reviseGoal(live, goalId, { schemaVersion: 1, expectedRevision: b.expectedRevision,
                instruction: ownerRequestInstruction(request), ...(b.state === undefined ? {} : { state: b.state }), ...(b.scope === undefined ? {} : { scope: b.scope }) });
            recordGoalSource(db, { goalId: revised.goalId, revision: revised.revision, request, importedByUser: live.userId, now: now() });
            return revised;
        })();
        return c.json({ schemaVersion: 1, goal, provenance: provenance(goal.goalId) });
    });
    app.get(base + "/goals/:id/provenance", c => {
        const goalId = (c.req.param("id") ?? "").toLowerCase();
        if (!UUID.test(goalId))
            fail("invalid_input", "Invalid goalId");
        const who = actor(c);
        if (who.kind !== "owner_operator") {
            if (!who.operations.includes("goal:read"))
                fail("forbidden", "This capability does not grant goal:read.");
            if (store.getAssignment(who.assignmentId)?.goalId !== goalId)
                fail("forbidden", "Goal is outside capability scope.");
        }
        return c.json({ schemaVersion: 1, ...provenance(goalId) });
    });
    ensureSourceGrantSchema(db);
    const publicGrant = (grant: ReturnType<typeof listSourceGrants>[number]) => {
        const unused = grant.acknowledgedAt === null, live = !grant.revokedAt && grant.expiresAt > now();
        const created = Date.parse(grant.createdAt);
        const halfway = Number.isFinite(created) ? created + (grant.expiresAt - created) / 2 : Infinity;
        return { ...grant, acknowledged: !unused,
            usage: unused ? `Enrolled ${grant.createdAt}, not used yet.` : `First used ${grant.acknowledgedAt}.`,
            ...(unused && live && now() >= halfway
                ? { hint: "Unused for more than half its lifetime. If its secret was lost, revoke and enrol again; a secret is never recoverable." }
                : {}) };
    };
    app.get(base + "/candidates", c => {
        requireOwner(c);
        return c.json({ schemaVersion: 1, ...listEnrollmentCandidates(db, now(), deps.subscriptionAvailability) });
    });
    app.post(base + "/source-grants", async (c) => {
        requireOwner(c);
        const b = await c.req.json();
        fresh(c);
        requireOwner(c);
        if (!exact(b, ["schemaVersion", "sourceKinds", "notBefore", "titlePrefix", "scope", "ttlSeconds"], ["enrollment"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned source grant fields.");
        const issued = db.transaction(() => enrolSourceGrant(db, requireOwner((fresh(c), c)).userId, b, now()))();
        return c.json({ schemaVersion: 1, grant: publicGrant(issued.grant), secret: issued.secret,
            note: "This secret is shown once and cannot be recovered. Deliver it privately; if it is lost, revoke this grant and enrol again." }, 201);
    });
    app.get(base + "/source-grants", c => { requireOwner(c); return c.json({ schemaVersion: 1, grants: listSourceGrants(db).map(publicGrant) }); });
    app.post(base + "/source-grants/:id/revoke", c => {
        requireOwner(c);
        const id = (c.req.param("id") ?? "").toLowerCase();
        if (!UUID.test(id))
            fail("invalid_input", "Invalid grantId");
        if (!revokeSourceGrant(db, id, now()))
            fail("not_found", "Unknown source grant.");
        return c.json({ schemaVersion: 1, grants: listSourceGrants(db).map(publicGrant) });
    });
    app.post(base + "/jobs", async (c) => {
        requireOwner(c);
        const b = await c.req.json();
        fresh(c);
        const who = requireOwner(c);
        if (!exact(b, ["schemaVersion", "title", "goalId", "machineId", "schedule", "supervisorAssignmentId", "supervisorOperations",
            "notifierHandle", "batchLimit", "leaseSeconds"], ["launch"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned job fields.");
        const operations: SupervisorOperation[] = Array.isArray(b.supervisorOperations) ? b.supervisorOperations : [];
        if (!operations.length || operations.some(op => !SUPERVISOR_OPERATIONS.includes(op)))
            fail("invalid_input", "Choose supervisor runtime operations.");
        const goal = store.getGoal(String(b.goalId)) ?? fail("not_found", "Unknown goal.");
        if (!deviceObservation(db, Number(b.machineId), now()))
            fail("not_found", "Unknown device.");
        const conflict = supervisorBindingConflict(db, store, goal.goalId, String(b.supervisorAssignmentId));
        if (conflict)
            fail("forbidden", `Supervisor binding is not independent: ${conflict}`);
        const created = db.transaction(() => {
            const live = requireOwner((fresh(c), c));
            const definition = jobs.createJob(live.userId, { schemaVersion: 1, title: b.title, goalId: b.goalId, machineId: b.machineId,
                schedule: validateSchedule(b.schedule), supervisorAssignmentId: b.supervisorAssignmentId, notifierHandle: b.notifierHandle,
                batchLimit: b.batchLimit, leaseSeconds: b.leaseSeconds, launch: b.launch });
            const notifier = notifierUsable(db, definition.machineId, definition.notifierHandle, store.getAssignment(definition.supervisorAssignmentId));
            if (!notifier.ok)
                fail("forbidden", `Job notifier is unusable: ${notifier.reason}`);
            enrollSupervisor(db, store, live.userId, { jobId: definition.jobId, goalId: goal.goalId,
                assignmentId: definition.supervisorAssignmentId, operations });
            return definition;
        })();
        return c.json({ schemaVersion: 1, job: publicJob(created), executionEnabled: false }, 201);
    });
    app.get(base + "/jobs", c => {
        const who = actor(c);
        if (who.kind !== "owner_operator")
            fail("forbidden", "Account operator access required.");
        return c.json({ schemaVersion: 1, jobs: jobs.listJobs().map(publicJob) });
    });
    app.get(base + "/jobs/:id", c => {
        const definition = job(c.req.param("id"));
        readAccess(c, definition.jobId);
        return c.json({ schemaVersion: 1, job: publicJob(definition), history: jobs.readJobHistory(definition.jobId, 20) });
    });
    app.post(base + "/jobs/:id/revisions", async (c) => {
        requireOwner(c);
        const definition = job(c.req.param("id")), b = await c.req.json();
        fresh(c);
        const who = requireOwner(c);
        if (!exact(b, ["schemaVersion", "expectedRevision"], ["enabled", "title", "schedule", "supervisorAssignmentId", "notifierHandle", "batchLimit", "leaseSeconds", "launch"]) ||
            b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned job revision fields.");
        if (b.enabled === true) {
            const assignmentId = b.supervisorAssignmentId ?? definition.supervisorAssignmentId;
            const conflict = supervisorBindingConflict(db, store, definition.goalId, String(assignmentId));
            if (conflict)
                fail("forbidden", `Supervisor binding is not independent: ${conflict}`);
            const enrollment = readSupervisor(db, definition.jobId);
            if (!enrollment || enrollment.revokedAt || enrollment.assignmentId !== assignmentId)
                fail("forbidden", "Enroll the supervisor for this job before enabling it.");
            const notifier = notifierUsable(db, definition.machineId, b.notifierHandle ?? definition.notifierHandle, store.getAssignment(String(assignmentId)));
            if (!notifier.ok)
                fail("forbidden", `Job notifier is unusable: ${notifier.reason}`);
        }
        return c.json({ schemaVersion: 1, job: publicJob(db.transaction(() => jobs.reviseJob(requireOwner((fresh(c), c)).userId, definition.jobId, b))()) });
    });
    app.post(base + "/jobs/:id/supervisor", async (c) => {
        requireOwner(c);
        const definition = job(c.req.param("id")), b = await c.req.json();
        fresh(c);
        requireOwner(c);
        if (!exact(b, ["schemaVersion", "assignmentId", "operations"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned supervisor fields.");
        const enrollment = db.transaction(() => {
            const live = requireOwner((fresh(c), c));
            revokeSupervisor(db, definition.jobId, now());
            db.prepare("DELETE FROM autonomy_supervisors WHERE job_id=?").run(definition.jobId);
            return enrollSupervisor(db, store, live.userId, { jobId: definition.jobId, goalId: definition.goalId,
                assignmentId: b.assignmentId, operations: b.operations });
        })();
        return c.json({ schemaVersion: 1, supervisor: enrollment }, 201);
    });
    app.post(base + "/jobs/:id/supervisor/revoke", c => {
        requireOwner(c);
        const definition = job(c.req.param("id"));
        if (!revokeSupervisor(db, definition.jobId, now()))
            fail("not_found", "No supervisor is enrolled for this job.");
        return c.json({ schemaVersion: 1, supervisor: readSupervisor(db, definition.jobId) });
    });
    app.get(base + "/jobs/:id/runs", c => {
        const definition = job(c.req.param("id"));
        readAccess(c, definition.jobId);
        const { limit } = deps.page(c);
        return c.json({ schemaVersion: 1, runs: jobs.listRuns({ jobId: definition.jobId, limit })
                .map(row => ({ ...row, completion: runCompletion(db, row, now()) })) });
    });
    app.post(base + "/jobs/:id/runs", async (c) => {
        requireOwner(c);
        const definition = job(c.req.param("id")), b = await c.req.json();
        fresh(c);
        requireOwner(c);
        if (!exact(b, ["schemaVersion"], ["slot"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned manual run fields.");
        const enrollment = readSupervisor(db, definition.jobId);
        if (!enrollment || enrollment.revokedAt)
            fail("forbidden", "Enroll a supervisor before requesting a run.");
        const reserved = db.transaction(() => {
            requireOwner((fresh(c), c));
            return jobs.reserveDueRun(definition.jobId, { now: now(), trigger: "manual", manualSlot: b.slot });
        })();
        if (!reserved)
            fail("conflict", "That slot is already reserved.");
        return c.json({ schemaVersion: 1, run: reserved, dispatched: false,
            note: "Reserved only. The job's device executes it on its next autonomy pass." }, 201);
    });
    app.get(base + "/runs/:id", c => {
        const row = run(c.req.param("id"));
        readAccess(c, row.jobId);
        const actions = listLogicalActions(db, { runId: row.runId });
        return c.json({ schemaVersion: 1, run: row, actions: actions.map(action => ({ ...action, readbackExhausted: readbackExhausted(action), receipts: receiptSummary(db, action.actionId) })),
            receipts: readReceipts(db, { runId: row.runId }),
            completion: runCompletion(db, row, now()),
            coverage: (row.evidence as SupervisorEvidence | null)?.coverage ?? null });
    });
    app.get(base + "/runs/:id/events", c => {
        const row = run(c.req.param("id"));
        readAccess(c, row.jobId);
        return c.json({ schemaVersion: 1, events: jobs.readRunEvents(row.runId, deps.page(c).limit) });
    });
    app.post(base + "/runs/:id/queries", async (c) => {
        const row = run(c.req.param("id"));
        requireSupervisor(c, row.jobId, "run:write", "task:write");
        const b = await c.req.json();
        const who = requireSupervisor((fresh(c), c), row.jobId, "run:write", "task:write");
        if (!exact(b, ["schemaVersion", "requestKey", "assignmentId", "body"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned query fields.");
        if (who.assignment.assignmentId === b.assignmentId)
            fail("forbidden", "A supervisor does not query itself.");
        const slug = deps.channelSlug(row.goalId);
        if (!slug)
            fail("not_found", "The goal's shared task channel is unavailable.");
        const proposal = db.transaction(() => {
            requireSupervisor((fresh(c), c), row.jobId, "run:write", "task:write");
            return proposeSupervisorEffect(db, store, { runId: row.runId, jobId: row.jobId, goalId: row.goalId,
                kind: "worker_query", assignmentId: String(b.assignmentId), requestKey: requestKey(b.requestKey),
                body: `[autonomy run ${row.runId} · key ${requestKey(b.requestKey)}] ${boundedText(b.body, "query body", 4000)}`,
                channel: "channel:" + slug, now: now() });
        })();
        return c.json({ schemaVersion: 1, action: proposal.action, created: proposal.created, delivered: false,
            note: "Recorded before delivery. The device pass sends it once, after revalidating current authority." }, proposal.created ? 201 : 200);
    });
    app.post(base + "/runs/:id/continuations", async (c) => {
        const row = run(c.req.param("id"));
        requireSupervisor(c, row.jobId, "continuation:request", "task:write");
        const b = await c.req.json();
        const who = requireSupervisor((fresh(c), c), row.jobId, "continuation:request", "task:write");
        if (!exact(b, ["schemaVersion", "requestKey", "assignmentId", "body"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned continuation fields.");
        if (who.assignment.assignmentId === b.assignmentId)
            fail("forbidden", "A supervisor does not continue its own assignment.");
        const goal = store.getGoal(row.goalId) ?? fail("not_found", "Unknown goal.");
        const evidence = row.evidence as SupervisorEvidence | null;
        if (evidence?.coverage?.reconciliationBlocked)
            fail("fenced", "Original instructions or corrections are unavailable; reconciliation is blocked for this run.");
        if (evidence && evidence.goal.revision !== goal.revision)
            fail("conflict", "The goal was corrected after this run's evidence was frozen.");
        const proposal = db.transaction(() => {
            requireSupervisor((fresh(c), c), row.jobId, "continuation:request", "task:write");
            return proposeSupervisorEffect(db, store, { runId: row.runId, jobId: row.jobId, goalId: row.goalId,
                kind: "continuation_request", assignmentId: String(b.assignmentId), requestKey: requestKey(b.requestKey),
                body: [`Earmark autonomy continuation request (run ${row.runId}, goal ${goal.goalId} revision ${goal.revision}, key ${requestKey(b.requestKey)}).`,
                    `From ${who.assignment.binding.handle}, the enrolled supervisor for this goal. This continues work Owner already authorized under this goal; it is not a new grant and does not widen your scope.`,
                    "", boundedText(b.body, "continuation body", 4000), "",
                    "If anything here falls outside your current assignment scope, stop and report it instead of doing it. Payments and other irreversible effects still need explicit approval."].join("\n"),
                channel: null, now: now() });
        })();
        return c.json({ schemaVersion: 1, action: proposal.action, created: proposal.created, delivered: false,
            note: "Recorded before delivery. Authority is rechecked immediately before the single send." }, proposal.created ? 201 : 200);
    });
    app.post(base + "/runs/:id/findings", async (c) => {
        const row = run(c.req.param("id"));
        requireSupervisor(c, row.jobId, "run:write", "task:write");
        const b = await c.req.json();
        const who = requireSupervisor((fresh(c), c), row.jobId, "run:write", "task:write");
        if (!exact(b, ["schemaVersion", "summary", "decisions", "reconciliationBlocked"], ["evidenceRefs"]) || b.schemaVersion !== 1 ||
            typeof b.reconciliationBlocked !== "boolean" || !Array.isArray(b.decisions) || b.decisions.length > 25)
            fail("invalid_input", "Use the versioned findings fields.");
        const evidence = row.evidence as SupervisorEvidence | null;
        if (evidence?.coverage?.reconciliationBlocked && b.reconciliationBlocked !== true)
            fail("conflict", "This run's originals or corrections were unavailable; findings must report reconciliation as blocked.");
        const verdicts = ["progressing", "blocked", "waiting_on_owner", "work_remaining", "no_change"];
        if (!b.decisions.length)
            fail("invalid_input", "State at least one decision; when nothing changed, use assignmentId null with verdict no_change.");
        const reviewed = evidence ? new Set(evidence.workers.map(worker => worker.assignmentId)) : null;
        const decisions = b.decisions.map((decision: any) => {
            if (!exact(decision, ["assignmentId", "verdict", "note"]))
                fail("invalid_input", "Use assignmentId, verdict and note in each decision.");
            if (!verdicts.includes(decision.verdict))
                fail("invalid_input", "Unknown decision verdict.");
            if (decision.assignmentId !== null && (typeof decision.assignmentId !== "string" || !UUID.test(decision.assignmentId)))
                fail("invalid_input", "Invalid decision assignmentId.");
            if (decision.assignmentId !== null && reviewed && !reviewed.has(decision.assignmentId))
                fail("invalid_input", "A decision names an assignment this run did not review.");
            return { assignmentId: decision.assignmentId, verdict: decision.verdict, note: boundedText(decision.note, "decision note", 500) };
        });
        const evidenceRefs = (b.evidenceRefs ?? []).slice(0, 32).map((ref: unknown) => boundedText(ref, "evidence reference", 256));
        if (!Array.isArray(b.evidenceRefs ?? []))
            fail("invalid_input", "evidenceRefs must be a list.");
        const findings = { schemaVersion: 1 as const, summary: boundedText(b.summary, "summary", 2000), decisions, evidenceRefs,
            reconciliationBlocked: b.reconciliationBlocked, reportedBy: who.assignment.binding.handle,
            goalAcceptance: "not_claimed" as const, reportedAt: new Date(now()).toISOString() };
        const settled = db.transaction(() => {
            const live = requireSupervisor((fresh(c), c), row.jobId, "run:write", "task:write");
            const run = jobs.settleRunWithFindings(row.runId, { supervisorAssignmentId: live.assignment.assignmentId,
                supervisorGeneration: live.assignment.generation, findings, now: now() });
            return { run, ownerNotice: notifyOwner(run, live.assignment.binding, findings) };
        })();
        return c.json({ schemaVersion: 1, run: settled.run, findings, ownerNotice: settled.ownerNotice });
    });
    app.post(base + "/runs/:id/release", async (c) => {
        requireOwner(c);
        const row = run(c.req.param("id")), b = await c.req.json();
        fresh(c);
        requireOwner(c);
        if (!exact(b, ["schemaVersion", "expectedState", "expectedLeaseGeneration", "expectedEvidenceHash"]) || b.schemaVersion !== 1)
            fail("invalid_input", "Use the versioned release fields.");
        const stranded = () => {
            const supervisor = checkSupervisor(db, store, row.jobId, "run:write", { assignmentId: row.supervisorAssignmentId });
            if (supervisor.ok)
                fail("conflict", "This run can still be settled by its supervisor; release is only for a run nobody can close.");
            return supervisor.reason ?? "supervisor_unavailable";
        };
        stranded();
        const released = db.transaction(() => {
            const live = requireOwner((fresh(c), c));
            return jobs.releaseStrandedRun(row.runId, { expectedState: b.expectedState,
                expectedLeaseGeneration: b.expectedLeaseGeneration, expectedEvidenceHash: b.expectedEvidenceHash ?? null,
                reason: stranded(), releasedByUser: live.userId, now: now() });
        })();
        return c.json({ schemaVersion: 1, run: released,
            note: "Closed as fenced. No findings were recorded, no acceptance is asserted, the frozen evidence is unchanged, and no effect of this run was settled or replayed." });
    });
    app.get(base + "/actions/:id", c => {
        const id = c.req.param("id") ?? "";
        if (!UUID.test(id))
            fail("invalid_input", "Invalid actionId");
        const action = getLogicalAction(db, id.toLowerCase()) ?? fail("not_found", "Unknown action.");
        const row = jobs.getRun(action.lastRunId) ?? fail("not_found", "Unknown run.");
        readAccess(c, row.jobId);
        return c.json({ schemaVersion: 1, action: { ...action, readbackExhausted: readbackExhausted(action) }, attempts: readActionAttempts(db, action.actionId),
            receipts: readReceipts(db, { actionId: action.actionId }), facts: receiptSummary(db, action.actionId),
            note: "Queued, submitted, a native turn, legacy consumption, an explicit model read, verified progress and goal acceptance are independent facts. A missing one is unknown, not false." });
    });
    app.get(base + "/request-key", c => { requireOwner(c); return c.json({ schemaVersion: 1, requestKey: randomUUID() }); });
}
