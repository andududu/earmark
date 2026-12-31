import { GUIDE_COMMAND } from "./guide-core.js";
import type { DB } from "./db.js";
import { syncSupervisorGone } from "./autonomy-supervisor-gone.js";
import { createHash } from "node:crypto";
import { CLEANUP_TTL_MS } from "./inactive-kills.js";
import { AutonomyError, AutonomyStore, type AutonomyAssignment } from "./autonomy-store.js";
import { AutonomyJobStore, type AutonomyJobRevision, type AutonomyRun, type AutonomyRunLease } from "./autonomy-jobs.js";
import { suggestAgentName, takenAgentNames } from "./agent-names.js";
import { launchExecutor } from "./launch-defaults.js";
import { acknowledgedOfferFor, assembleSupervisorEvidence, beginActionAttempt, checkSupervisor, ensureAutonomySupervisorSchema, getLogicalAction, linkAutonomyWake, listObservableActions, openLogicalAction, readSupervisor, recordActionMessage, receiptSummary, recordReceipt, reconcileActionMessage, residentBinding, settleActionAttempt, workerAddressable, type AutonomyActionKind, type AutonomyLogicalAction, type AutonomyReceiptFact, type SupervisorEvidence, } from "./autonomy-supervisor.js";
import { ignoredSession, ignoresPath } from "./ignore.js";
import { privateAgent } from "./incognito.js";
import { recordMessage, validateMentions } from "./team-space.js";
import { queueAutomaticMessageWakes } from "./wake-requests.js";
import { ensureStandingAccess, reconcileStandingAccess, type StandingAccess } from "./autonomy-standing.js";
import { notifyStalledRuns } from "./autonomy-stall-notices.js";
import type { OwnerNotification } from "./autonomy-runtime-api.js";
export type AutonomyDelivery = {
    to: string;
    kind: "note" | "question" | "instruction";
    topic: "message" | "ownership" | "status";
    body: string;
    mentions: string[];
    wake: boolean;
    link?: {
        actionId: string;
        attempt: number;
        goalRevision: number | null;
        bindingGeneration: number | null;
    };
};
export type AutonomyDeliveryResult = {
    messageId: number;
    wakeRequestIds: number[];
};
export type AutonomyTransport = (db: DB, from: string, delivery: AutonomyDelivery) => AutonomyDeliveryResult;
const MAX_BODY = 7500;
const clamp = (text: string) => text.length <= MAX_BODY ? text : text.slice(0, MAX_BODY - 40) + "\n[truncated; read the run evidence]";
export const ledgerTransport: AutonomyTransport = (db, from, delivery) => db.transaction(() => {
    const mentions = validateMentions(db, delivery.mentions, from, delivery.to), body = clamp(delivery.body);
    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,?,?,?,'normal')")
        .run(from, delivery.to, delivery.kind, delivery.topic, body).lastInsertRowid);
    recordMessage(db, id, mentions);
    if (delivery.link)
        recordActionMessage(db, { actionId: delivery.link.actionId, attempt: delivery.link.attempt, messageId: id,
            sender: from, target: delivery.to, body, goalRevision: delivery.link.goalRevision,
            bindingGeneration: delivery.link.bindingGeneration, now: Date.now() });
    const wakes = queueAutomaticMessageWakes(db, id, delivery.wake);
    return { messageId: id, wakeRequestIds: wakes.map(wake => wake.id) };
})();
const WORK_SQL = `SELECT DISTINCT m.name name FROM autonomy_jobs j
    JOIN autonomy_job_revisions r ON r.job_id=j.job_id AND r.revision=j.current_revision
    JOIN machines m ON m.id=r.machine_id
    WHERE EXISTS(SELECT 1 FROM autonomy_supervisors s WHERE s.job_id=j.job_id AND s.revoked_at IS NULL)
      AND (r.enabled=1 OR EXISTS(
        SELECT 1 FROM autonomy_job_runs run WHERE run.job_id=j.job_id AND run.state IN ('reserved','leased','dispatching','delivered','uncertain')))
    ORDER BY m.name`;
export function autonomyMachinesWithWork(db: DB): string[] {
    const table = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if (!table("autonomy_job_revisions") || !table("autonomy_supervisors") || !table("autonomy_job_runs"))
        return [];
    return (db.prepare(WORK_SQL).all() as Array<{
        name: string;
    }>).map(row => row.name);
}
export function runAutonomyTick(db: DB, options: {
    executor: string;
    standingRoot?: string;
    now?: () => number;
    transport?: AutonomyTransport;
    ownerNotification?: OwnerNotification;
    log?: (line: string) => void;
}): {
    devices: string[];
    withdrawn: string[];
    errors: string[];
} {
    const now = options.now ?? Date.now, errors: string[] = [];
    const log = options.log ?? ((line: string) => console.error(line));
    const step = <T>(name: string, fn: () => T, fallback: T): T => {
        try {
            return fn();
        }
        catch (error) {
            errors.push(name);
            log(`autonomy: ${name} failed: ${(error as Error).message}`);
            return fallback;
        }
    };
    const withdrawn = step("standing_reconcile", () => reconcileStandingAccess(db, new AutonomyStore(db), { root: options.standingRoot, now: now() }), [] as string[]);
    step("launch_observation", () => observeAutonomyLaunches(db, { now }), null);
    if (options.ownerNotification) {
        const ownerNotification = options.ownerNotification;
        step("stall_notices", () => notifyStalledRuns(db, { ownerNotification, now, log }), []);
    }
    const devices = step("work_gate", () => autonomyMachinesWithWork(db), [] as string[]);
    for (const machine of devices) {
        step(`job_pass:${machine}`, () => runAutonomyJobPass(db, { machine, executor: options.executor, now, transport: options.transport, standingRoot: options.standingRoot }), null);
        step(`effect_pass:${machine}`, () => runAutonomyEffectPass(db, { machine, executor: options.executor, now, transport: options.transport }), null);
    }
    if (devices.length)
        step("receipts", () => observeAutonomyReceipts(db, { now }), null);
    return { devices, withdrawn, errors };
}
export function standingAccessJobs(db: DB): Array<{
    jobId: string;
    supervisorAssignmentId: string;
}> {
    if (!autonomyMachinesWithWork(db).length)
        return [];
    const jobs = new AutonomyJobStore(db), out = new Map<string, {
        jobId: string;
        supervisorAssignmentId: string;
    }>();
    const reserved = new Set(jobs.listRuns({ states: ["reserved"], limit: 200 }).map(run => run.jobId));
    for (const job of jobs.listJobs())
        if (!job.launch && (job.enabled || reserved.has(job.jobId)))
            out.set(job.jobId, { jobId: job.jobId, supervisorAssignmentId: job.supervisorAssignmentId });
    return [...out.values()];
}
export function autonomyExecutionEnabled(db: DB, machine: string): boolean {
    return autonomyMachinesWithWork(db).includes(machine);
}
export type AutonomyDeviceObservation = {
    machineId: number;
    machine: string;
    connected: boolean;
    lastSeenAt: string | null;
    secondsSinceSeen: number | null;
};
export function deviceObservation(db: DB, machineId: number, now: number): AutonomyDeviceObservation | null {
    const row = db.prepare("SELECT id,name,token_hash,last_seen FROM machines WHERE id=?").get(machineId) as {
        id: number;
        name: string;
        token_hash: string | null;
        last_seen: string | null;
    } | undefined;
    if (!row)
        return null;
    const seen = row.last_seen ? Date.parse(row.last_seen) : NaN;
    return { machineId: row.id, machine: row.name, connected: row.token_hash !== null, lastSeenAt: row.last_seen ?? null,
        secondsSinceSeen: Number.isFinite(seen) ? Math.max(0, Math.round((now - seen) / 1000)) : null };
}
export type AutonomyTargetVerdict = {
    eligible: boolean;
    reason: string | null;
    partial?: boolean;
};
export type AutonomyTargetEligibility = (target: {
    handle: string;
    machine: string;
    harness: string;
}) => AutonomyTargetVerdict | null;
export const UNMEASURED_TARGET_REASONS: readonly string[] = ["no_telemetry", "status_unknown"];
export type AutonomyRuntimeOptions = {
    machine: string;
    executor?: string;
    now?: () => number;
    leaseOwner?: string;
    transport?: AutonomyTransport;
    maxRuns?: number;
    targetEligibility?: AutonomyTargetEligibility;
    standingRoot?: string;
};
export type JobPassResult = {
    machine: string;
    executor: string;
    considered: number;
    reserved: string[];
    delivered: string[];
    fenced: Array<{
        runId: string;
        reason: string;
    }>;
    uncertain: string[];
    skipped: Array<{
        jobId: string;
        reason: string;
    }>;
    ignoredVerdicts: Array<{
        jobId: string;
        reason: string;
    }>;
};
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
const machineRow = (db: DB, machine: string) => db.prepare("SELECT id,name FROM machines WHERE name=?").get(machine) as {
    id: number;
    name: string;
} | undefined;
export function notifierUsable(db: DB, machineId: number, handle: string, supervisor: AutonomyAssignment | null): {
    ok: boolean;
    reason: string | null;
} {
    const row = db.prepare(`SELECT a.handle,a.machine,a.session_uuid,a.external,m.id machine_id FROM ledger_agents a
    LEFT JOIN machines m ON m.name=a.machine WHERE a.handle=?`).get(handle) as {
        handle: string;
        machine: string | null;
        session_uuid: string | null;
        external: number;
        machine_id: number | null;
    } | undefined;
    if (!row)
        return { ok: false, reason: "notifier_missing" };
    if (row.external !== 0)
        return { ok: false, reason: "notifier_external" };
    if (row.machine_id !== machineId)
        return { ok: false, reason: "notifier_wrong_machine" };
    if (privateAgent(db, handle))
        return { ok: false, reason: "notifier_private" };
    if (row.session_uuid && row.machine && ignoredSession(db, row.machine, row.session_uuid))
        return { ok: false, reason: "notifier_excluded" };
    const resident = residentBinding(db);
    if (resident && (resident.handle === handle || (resident.sessionUuid && row.machine === resident.machine && row.session_uuid === resident.sessionUuid)))
        return { ok: false, reason: "notifier_is_resident" };
    if (supervisor && row.handle === supervisor.binding.handle)
        return { ok: false, reason: "notifier_is_supervisor" };
    if (supervisor && row.session_uuid && row.session_uuid === supervisor.binding.sessionUuid)
        return { ok: false, reason: "notifier_shares_supervisor_session" };
    return { ok: true, reason: null };
}
function reviewBody(evidence: SupervisorEvidence, run: AutonomyRun, supervisorHandle: string, device: AutonomyDeviceObservation, access: (StandingAccess & {
    hub: string;
}) | null = null): string {
    const coverage = evidence.coverage;
    const workers = evidence.workers.map(worker => `  - ${worker.handle} (${worker.assignmentId} gen ${worker.generation}) state=${worker.state} ` +
        `${worker.addressable ? "addressable" : `NOT addressable: ${worker.reason}`}`).join("\n") || "  - none enrolled";
    const open = evidence.openActions.map(action => `  - ${action.actionId} ${action.kind} ${action.outcome} (${action.attempts} attempt(s))`).join("\n") || "  - none";
    const revisions = evidence.corrections.map(row => `  - revision ${row.revision} ${row.contentHash.slice(0, 12)} ${row.state}${row.differsFromCurrent ? " (DIFFERS from the current wording)" : " (current wording)"}` +
        `${row.storedTextIntact ? "" : " STORED TEXT DOES NOT MATCH ITS HASH"}`).join("\n") || "  - none recorded";
    return [
        `Earmark autonomy review run ${run.runId} (job ${run.jobId}, slot ${run.dueSlot}${run.coalescedSlots ? `, ${run.coalescedSlots} missed slot(s) coalesced into this one` : ""}).`,
        `You are ${supervisorHandle}, the separately bound supervisor for this goal. This run is a review obligation created by a schedule; it is not new authority from Owner and it does not widen your grant.`,
        "",
        `Goal ${evidence.goal.goalId} revision ${evidence.goal.revision}, state ${evidence.goal.state}: ${evidence.goal.title}`,
        `Instruction source ${evidence.goal.instruction.reference} sha256 ${evidence.goal.instruction.contentHash} (${evidence.goal.instruction.bytes} bytes${evidence.goal.instruction.textAvailable ? "" : ", TEXT UNAVAILABLE"}).`,
        "",
        "Revisions on record. This message does NOT carry their text:",
        revisions,
        coverage.originalsRetrievable
            ? `  Fetch each one from GET /api/v1/ledger/autonomy/goals/${evidence.goal.goalId}/history with your goal:read grant. Reading the latest wording alone is not reconciliation.`
            : "  Your assignment does not grant goal:read, so you cannot read the originals or earlier corrections at all. Report that, and do not judge progress from the latest wording.",
        "",
        "Coverage:",
        coverage.reconciliationBlocked
            ? "  RECONCILIATION BLOCKED. Do not conclude the goal is met, cancelled or newly authorized. Report the missing evidence instead."
            : "  Every recorded revision is intact in storage and retrievable with your grant. Storage is not a read: fetch them before reconciling.",
        ...coverage.reasons.map(reason => `  - ${reason}`),
        "",
        "Enrolled workers:",
        workers,
        "",
        "Unsettled effects (reconcile by readback on the SAME action ID; never repeat one):",
        open,
        "",
        ...(access ? [`Your standing access for this job is the Bearer capability in ${access.path} on ${access.machine ?? access.hub} (an owner-only file on your own device). ` +
                `Read it fresh for each request, e.g. -H "authorization: Bearer $(jq -r .token "${access.path}")"; never paste, post or log the token. ` +
                `Earmark renews it while the job stands, until the owner's grant ends ${new Date(access.grantEndsAt).toISOString()} (this capability expires ${new Date(access.expiresAt).toISOString()}); a paused or closed goal or a revoked enrolment ends it sooner.`, ""] : []),
        "What to do with your scoped capability:",
        `  GET  /api/v1/ledger/autonomy/runs/${run.runId}                      the frozen evidence for this run`,
        `  GET  /api/v1/ledger/autonomy/goals/${evidence.goal.goalId}/history  the exact originals and corrections`,
        "  GET  /api/v1/ledger/autonomy/assignments/<id>/conversation          explicitly scoped archive pages",
        `  POST /api/v1/ledger/autonomy/runs/${run.runId}/queries              ask one worker what remains`,
        `  POST /api/v1/ledger/autonomy/runs/${run.runId}/continuations        request continuation inside the current grant`,
        `  POST /api/v1/ledger/autonomy/runs/${run.runId}/findings             settle this run with per-goal decisions`,
        "",
        `Device ${device.machine} (this run was executed by the hub, not by that device): ` +
            (device.secondsSinceSeen === null
                ? "the hub has no record of it shipping data, so treat any silence as unexplained rather than as a worker ignoring you."
                : `it last shipped data to the hub ${Math.floor(device.secondsSinceSeen / 60)} minute(s) ago (${device.lastSeenAt}). ` +
                    "A device that stops reporting can leave this run unanswered for reasons that have nothing to do with the worker."),
        "",
        "Rules for this run: do not revive a paused, cancelled, accepted or stopped worker; do not propose anything outside the current scope; do not treat a worker's claim of success as acceptance; do not approve a payment. An ended model turn does not complete this run — settle it with findings.",
    ].join("\n");
}
export function runAutonomyJobPass(db: DB, options: AutonomyRuntimeOptions): JobPassResult {
    ensureAutonomySupervisorSchema(db);
    const now = options.now ?? Date.now, transport = options.transport ?? ledgerTransport;
    const executor = options.executor ?? options.machine;
    const owner = options.leaseOwner ?? `${executor}:${process.pid}`;
    const store = new AutonomyStore(db), jobs = new AutonomyJobStore(db);
    const result: JobPassResult = { machine: options.machine, executor, considered: 0, reserved: [], delivered: [], fenced: [],
        uncertain: [], skipped: [], ignoredVerdicts: [] };
    const machine = machineRow(db, options.machine);
    if (!machine) {
        result.skipped.push({ jobId: "*", reason: "unknown_machine" });
        return result;
    }
    const device = deviceObservation(db, machine.id, now());
    if (!device?.connected) {
        result.skipped.push({ jobId: "*", reason: "device_not_connected" });
        return result;
    }
    jobs.expireRunLeases(now(), machine.id);
    const limit = options.maxRuns ?? 10;
    const verdicts = new Map<string, string | null>();
    const heldFor = (job: {
        jobId: string;
        supervisorAssignmentId: string;
        launch?: AutonomyJobRevision["launch"];
    }): string | null => {
        if (verdicts.has(job.jobId))
            return verdicts.get(job.jobId)!;
        const answer = askEligibility(job);
        verdicts.set(job.jobId, answer);
        return answer;
    };
    const askEligibility = (job: {
        jobId: string;
        supervisorAssignmentId: string;
        launch?: AutonomyJobRevision["launch"];
    }): string | null => {
        if (!options.targetEligibility)
            return null;
        const launchLane = job.launch ? { handle: `autonomy:${job.jobId}`, machine: options.machine, harness: job.launch.harness } : null;
        const assignment = launchLane ? null : store.getAssignment(job.supervisorAssignmentId);
        if (launchLane) {
            const verdict = options.targetEligibility(launchLane);
            if (!verdict || verdict.eligible)
                return null;
            const reason = verdict.reason ?? "unstated";
            if (UNMEASURED_TARGET_REASONS.includes(reason)) {
                result.ignoredVerdicts.push({ jobId: job.jobId, reason });
                return null;
            }
            return `target_${reason}`;
        }
        if (!assignment)
            return null;
        const device = db.prepare("SELECT name FROM machines WHERE id=?").get(assignment.binding.machineId) as {
            name: string;
        } | undefined;
        if (!device)
            return null;
        const verdict = options.targetEligibility({ handle: assignment.binding.handle, machine: device.name,
            harness: assignment.binding.harness });
        if (!verdict || verdict.eligible)
            return null;
        const reason = verdict.reason ?? "unstated";
        if (UNMEASURED_TARGET_REASONS.includes(reason)) {
            result.ignoredVerdicts.push({ jobId: job.jobId, reason });
            return null;
        }
        return `target_${reason}`;
    };
    const outstanding = jobs.listRuns({ machineId: machine.id, states: ["reserved"], limit });
    const definitions = new Map(jobs.listJobs({ machineId: machine.id }).map(job => [job.jobId, job]));
    const enabled = jobs.listJobs({ machineId: machine.id, enabledOnly: true }).slice(0, limit);
    const queue: AutonomyRun[] = [...outstanding.filter(run => definitions.has(run.jobId))];
    for (const job of enabled) {
        result.considered++;
        if (syncSupervisorGone(db, store, job, now())) {
            result.skipped.push({ jobId: job.jobId, reason: "supervisor_gone" });
            continue;
        }
        const held = heldFor(job);
        if (held) {
            result.skipped.push({ jobId: job.jobId, reason: held });
            continue;
        }
        const blocked = job.launch ? launchBlocking(db, job.jobId, now()) : null;
        if (blocked) {
            result.skipped.push({ jobId: job.jobId, reason: blocked });
            continue;
        }
        let run: AutonomyRun | null = null;
        try {
            run = jobs.reserveDueRun(job.jobId, { now: now() });
        }
        catch {
            result.skipped.push({ jobId: job.jobId, reason: "reservation_failed" });
            continue;
        }
        if (run)
            queue.push(run);
    }
    for (const run of queue.slice(0, limit)) {
        const job = definitions.get(run.jobId);
        if (!job) {
            result.skipped.push({ jobId: run.jobId, reason: "job_missing" });
            continue;
        }
        if (!job.enabled && run.trigger === "schedule") {
            const lease = jobs.acquireRunLease(run.runId, owner, job.leaseSeconds, now());
            if (lease)
                try {
                    jobs.advanceRun(lease, { state: "fenced", detail: { reason: "job_disabled" } }, now());
                }
                catch { }
            result.skipped.push({ jobId: run.jobId, reason: "job_disabled" });
            continue;
        }
        const held = heldFor(job);
        if (held) {
            result.skipped.push({ jobId: run.jobId, reason: held });
            continue;
        }
        let access: StandingAccess | null = null;
        if (options.standingRoot && !job.launch) {
            const standing = ensureStandingAccess(db, store, { jobId: job.jobId, supervisorAssignmentId: job.supervisorAssignmentId, root: options.standingRoot,
                now: now(), localMachine: executor });
            if (!standing.ok) {
                result.skipped.push({ jobId: job.jobId, reason: `standing_access_${standing.reason}` });
                continue;
            }
            access = standing;
        }
        result.reserved.push(run.runId);
        const lease = jobs.acquireRunLease(run.runId, owner, job.leaseSeconds, now());
        if (!lease) {
            result.skipped.push({ jobId: job.jobId, reason: "lease_unavailable" });
            continue;
        }
        const settled = job.launch ? executeLaunchRun(db, store, jobs, { run, lease, job, now, device })
            : executeReviewRun(db, store, jobs, { run, lease, job, transport, now, device, access, hub: executor });
        if (settled.state === "delivered")
            result.delivered.push(run.runId);
        else if (settled.state === "uncertain")
            result.uncertain.push(run.runId);
        else
            result.fenced.push({ runId: run.runId, reason: settled.reason ?? settled.state });
    }
    return result;
}
export const LAUNCH_CLAIM_STALE_MS = 3600000;
export const LAUNCH_STOP_QUIET_MS = 10 * 60000;
export const LAUNCH_STOP_RETRY_MS = 30 * 60000;
export const INVENTORY_FRESH_MS = 3 * 60000;
export type RunStopState = "requested" | "deferred" | "stopped" | "gone" | "unknown";
const DEFERRED_REASONS = new Set(["not_idle", "recent_or_unverified_transcript", "changed", "process_mismatch", "missing_transcript", "expired"]);
function ensureRunStopsSchema(db: DB): void {
    db.exec("CREATE TABLE IF NOT EXISTS autonomy_run_stops (run_id TEXT PRIMARY KEY, kill_id INTEGER NOT NULL UNIQUE, created_at TEXT NOT NULL)");
    const cols = new Set((db.prepare("PRAGMA table_info(autonomy_run_stops)").all() as Array<{
        name: string;
    }>).map(c => c.name));
    if (!cols.has("attempts"))
        db.exec("ALTER TABLE autonomy_run_stops ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1");
    if (!cols.has("state"))
        db.exec("ALTER TABLE autonomy_run_stops ADD COLUMN state TEXT NOT NULL DEFAULT 'requested'");
}
function stopOutcome(kill: {
    status: string;
    error: string | null;
    cleanup_result_json: string | null;
    claimed_at: string | null;
} | undefined): RunStopState {
    if (!kill)
        return "unknown";
    if (kill.status === "pending" || kill.status === "claimed")
        return "requested";
    if (kill.cleanup_result_json) {
        let outcome: {
            status?: string;
            reason?: string;
        } | undefined;
        try {
            outcome = JSON.parse(kill.cleanup_result_json).cleanup_outcomes?.[0];
        }
        catch {
            return "unknown";
        }
        if (outcome?.status === "closed")
            return "stopped";
        if (outcome?.status === "skipped" && DEFERRED_REASONS.has(outcome.reason ?? ""))
            return "deferred";
        if (!outcome && /gone or changed/.test(kill.error ?? ""))
            return "gone";
        return "unknown";
    }
    if (/gone or changed/.test(kill.error ?? ""))
        return "gone";
    if (/expired before completion/i.test(kill.error ?? "") && !kill.claimed_at)
        return "deferred";
    return "unknown";
}
function launchBlocking(db: DB, jobId: string, now: number): string | null {
    const stops = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_run_stops'").get());
    const rows = db.prepare(`SELECT r.state run_state, l.id, l.status, l.machine, l.tmux_pane_id, ${stops ? "s.state" : "NULL"} stop_state
    FROM autonomy_run_launches rl JOIN autonomy_job_runs r ON r.run_id=rl.run_id JOIN launches l ON l.id=rl.launch_id
    ${stops ? "LEFT JOIN autonomy_run_stops s ON s.run_id=r.run_id" : ""}
    WHERE r.job_id=? ORDER BY l.id DESC LIMIT 5`).all(jobId) as Array<{
        run_state: string;
        id: number;
        status: string;
        machine: string;
        tmux_pane_id: string | null;
        stop_state: string | null;
    }>;
    for (const row of rows) {
        if (row.run_state === "delivered" && row.status !== "failed")
            return "previous_run_open";
        if (row.status !== "launched" || !row.tmux_pane_id)
            continue;
        if (row.stop_state === "stopped" || row.stop_state === "gone")
            continue;
        const pane = paneState(db, row.machine, row.tmux_pane_id, row.id, now);
        if (pane === "alive")
            return "previous_session_running";
        if (pane === "unknown")
            return "previous_session_unverified";
    }
    return null;
}
function paneState(db: DB, machine: string, paneId: string, launchId: number, now: number): "alive" | "absent" | "unknown" {
    const snapshot = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(machine) as {
        panes_json: string;
        updated_at: string;
    } | undefined;
    if (!snapshot || !(now - Date.parse(snapshot.updated_at) < INVENTORY_FRESH_MS))
        return "unknown";
    let panes: unknown;
    try {
        panes = JSON.parse(snapshot.panes_json);
    }
    catch {
        return "unknown";
    }
    if (!Array.isArray(panes))
        return "unknown";
    return (panes as InventoryPane[]).some(p => p?.id === paneId && p.launch_id === launchId && !p.dead) ? "alive" : "absent";
}
type InventoryPane = {
    id?: string;
    dead?: boolean;
    session_uuid?: string | null;
    harness?: string | null;
    managed?: boolean;
    launch_id?: number;
    pid?: number | null;
};
export const STOP_EXPIRY_MARGIN_MS = 10 * 60000;
type StopKill = {
    id: number;
    status: string;
    error: string | null;
    cleanup_result_json: string | null;
    claimed_at: string | null;
    created_at: string;
    cleanup_request_id: string | null;
    cleanup_expires_at: string | null;
    cleanup_target_json: string | null;
    cleanup_mode: string | null;
    requested_by: string | null;
};
function unknownStopHadNoEffect(db: DB, runId: string, machine: string, launchId: number, kill: StopKill, now: number): {
    killId: number;
    expiresAt: string;
    inventoryAt: string;
    paneId: string;
    launchId: number;
    pid: number;
    pidFrom: string;
} | null {
    if (!kill.cleanup_request_id || kill.cleanup_mode !== null || kill.cleanup_result_json !== null || kill.requested_by !== `autonomy-run:${runId}`)
        return null;
    if (kill.status !== "failed" && kill.status !== "done")
        return null;
    const expires = Date.parse(kill.cleanup_expires_at ?? "");
    if (!Number.isFinite(expires) || now < expires + STOP_EXPIRY_MARGIN_MS)
        return null;
    let target: {
        pane_id?: unknown;
        launch_id?: unknown;
        pane_pid?: unknown;
    };
    try {
        target = JSON.parse(kill.cleanup_target_json ?? "");
    }
    catch {
        return null;
    }
    if (typeof target?.pane_id !== "string" || target.launch_id !== launchId)
        return null;
    let pid: number | null = null, pidFrom = "";
    if (Number.isSafeInteger(target.pane_pid) && (target.pane_pid as number) > 0) {
        pid = target.pane_pid as number;
        pidFrom = "target";
    }
    else {
        const before = kill.claimed_at ?? kill.created_at;
        const earlier = db.prepare(`SELECT id,cleanup_result_json FROM kills WHERE requested_by=? AND id<? AND cleanup_target_json=? AND cleanup_result_json IS NOT NULL
      AND done_at IS NOT NULL AND done_at<?`).all(kill.requested_by, kill.id, kill.cleanup_target_json, before) as Array<{
            id: number;
            cleanup_result_json: string;
        }>;
        const pids = new Set<number>(), from: number[] = [];
        for (const row of earlier) {
            let outcome: {
                pane_id?: unknown;
                launch_id?: unknown;
                pane_pid?: unknown;
            } | undefined;
            try {
                outcome = JSON.parse(row.cleanup_result_json).cleanup_outcomes?.[0];
            }
            catch {
                return null;
            }
            if (!outcome || outcome.pane_id !== target.pane_id || outcome.launch_id !== launchId)
                continue;
            if (!Number.isSafeInteger(outcome.pane_pid) || (outcome.pane_pid as number) < 1)
                continue;
            pids.add(outcome.pane_pid as number);
            from.push(row.id);
        }
        if (pids.size !== 1)
            return null;
        pid = [...pids][0];
        pidFrom = `earlier_attempts:${from.join(",")}`;
    }
    const snapshot = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(machine) as {
        panes_json: string;
        updated_at: string;
    } | undefined;
    const received = Date.parse(snapshot?.updated_at ?? "");
    if (!snapshot || !Number.isFinite(received) || received < expires + STOP_EXPIRY_MARGIN_MS || !(now - received < INVENTORY_FRESH_MS))
        return null;
    let panes: InventoryPane[];
    try {
        panes = JSON.parse(snapshot.panes_json);
    }
    catch {
        return null;
    }
    if (!Array.isArray(panes))
        return null;
    const matches = panes.filter(p => p?.id === target.pane_id);
    if (matches.length !== 1)
        return null;
    const pane = matches[0];
    if (pane.launch_id !== launchId || pane.dead !== false || pane.pid !== pid)
        return null;
    return { killId: kill.id, expiresAt: new Date(expires).toISOString(), inventoryAt: snapshot.updated_at, paneId: target.pane_id, launchId, pid, pidFrom };
}
function livePane(db: DB, machine: string, paneId: string, launchId: number): InventoryPane | null {
    const snapshot = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=?").get(machine) as {
        panes_json: string;
    } | undefined;
    if (!snapshot)
        return null;
    try {
        return (JSON.parse(snapshot.panes_json) as InventoryPane[]).find(p => p.id === paneId && p.launch_id === launchId && !p.dead) ?? null;
    }
    catch {
        return null;
    }
}
const GOAL_CLOSED = ["paused", "cancelled", "accepted"];
function slotDay(job: AutonomyJobRevision, ms: number): string {
    const timeZone = job.schedule.kind === "daily" ? job.schedule.timeZone : "UTC";
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
export function expectedPage(job: AutonomyJobRevision, run: AutonomyRun): string | null {
    const page = job.launch?.expect?.knowledgePage;
    if (!page)
        return null;
    const slot = Date.parse(run.dueSlot);
    return page.replaceAll("{{slotDate}}", slotDay(job, slot)).replaceAll("{{previousDate}}", slotDay(job, slot - 86400000));
}
export function launchPrompt(job: AutonomyJobRevision, run: AutonomyRun, goal: {
    title: string;
    revision: number;
}): string {
    const slot = Date.parse(run.dueSlot);
    const body = job.launch!.prompt.replaceAll("{{slotDate}}", slotDay(job, slot)).replaceAll("{{previousDate}}", slotDay(job, slot - 86400000));
    return [`Earmark scheduled launch: job "${job.title}" (${job.jobId}), run ${run.runId}, slot ${run.dueSlot}.`,
        `It runs under the goal "${goal.title}" (revision ${goal.revision}), which Owner authorized. This schedule is not new authority and does not widen that goal: if the task below falls outside it, stop and report that instead. Payments and other irreversible effects still need Owner's explicit approval.`,
        "Fetch /llms.txt first using this machine's login:",
        GUIDE_COMMAND,
        "Pick your own name. When the task is done, stop and stay idle: Earmark closes this session after it has observed the outcome.",
        ...(job.launch!.expect ? [`The outcome Earmark checks for: the wiki page ${expectedPage(job, run)}.`] : []), "", body].join("\n");
}
type LaunchContext = {
    run: AutonomyRun;
    lease: AutonomyRunLease;
    job: AutonomyJobRevision;
    now: () => number;
    device: AutonomyDeviceObservation;
};
function executeLaunchRun(db: DB, store: AutonomyStore, jobs: AutonomyJobStore, context: LaunchContext): {
    state: string;
    reason: string | null;
} {
    const { run, lease, job, now, device } = context, launch = job.launch!;
    const fenced = (reason: string) => {
        try {
            jobs.advanceRun(lease, { state: "fenced", detail: { reason } }, now());
        }
        catch { }
        return { state: "fenced", reason };
    };
    type Authority = {
        ok: false;
        reason: string;
    } | {
        ok: true;
        supervisor: AutonomyAssignment;
        goal: {
            title: string;
            revision: number;
        };
    };
    const authority = (): Authority => {
        const supervisor = checkSupervisor(db, store, job.jobId, "run:write", { assignmentId: job.supervisorAssignmentId });
        if (!supervisor.ok || !supervisor.assignment)
            return { ok: false, reason: supervisor.reason ?? "supervisor_unavailable" };
        const goal = store.getGoal(job.goalId);
        if (!goal)
            return { ok: false, reason: "goal_missing" };
        if (GOAL_CLOSED.includes(goal.state))
            return { ok: false, reason: `goal_state_${goal.state}` };
        return { ok: true, supervisor: supervisor.assignment, goal };
    };
    const first = authority();
    if (!first.ok)
        return fenced(first.reason);
    if (ignoresPath(db, device.machine, launch.cwd))
        return fenced("folder_excluded");
    const prompt = launchPrompt(job, run, first.goal);
    try {
        const launchId = db.transaction(() => {
            const live = authority();
            if (!live.ok)
                throw new AutonomyError("fenced", live.reason);
            if (ignoresPath(db, device.machine, launch.cwd))
                throw new AutonomyError("fenced", "folder_excluded");
            const linked = db.prepare("SELECT launch_id FROM autonomy_run_launches WHERE run_id=?").get(run.runId) as {
                launch_id: number;
            } | undefined;
            if (linked) {
                jobs.advanceRun(lease, { state: "delivered", detail: { launchId: linked.launch_id, reason: "already_linked" },
                    outcome: { launch: { launchId: linked.launch_id, machine: device.machine } } }, now());
                return linked.launch_id;
            }
            const agentName = launch.agentName ?? suggestAgentName(takenAgentNames(db));
            const id = Number(db.prepare(`INSERT INTO launches(machine,harness,cwd,prompt,model,requested_by,agent_name,no_prompt,executor_version,reasoning_effort)
        VALUES (?,?,?,?,?,?,?,0,?,?)`).run(device.machine, launch.harness, launch.cwd, prompt, launch.model, `autonomy:${job.jobId}`, agentName, launchExecutor(launch.harness, launch.effort, 4), launch.effort).lastInsertRowid);
            db.prepare("INSERT INTO autonomy_run_launches(run_id,launch_id,created_at) VALUES (?,?,?)").run(run.runId, id, new Date(now()).toISOString());
            jobs.advanceRun(lease, { state: "delivered", goalRevision: live.goal.revision, supervisorGeneration: live.supervisor.generation,
                detail: { launchId: id }, outcome: { launch: { launchId: id, machine: device.machine, harness: launch.harness,
                        model: launch.model, effort: launch.effort, agentName } } }, now());
            return id;
        })();
        return launchId ? { state: "delivered", reason: null } : fenced("launch_not_queued");
    }
    catch (error) {
        if (error instanceof AutonomyError && error.code === "fenced" && !/lease|settled/i.test(error.message))
            return fenced(error.message);
        return { state: "fenced", reason: "launch_not_queued" };
    }
}
export type LaunchObservation = {
    started: string[];
    failed: string[];
    cancelled: string[];
    stopped: string[];
};
export function observeAutonomyLaunches(db: DB, options: {
    now?: () => number;
} = {}): LaunchObservation {
    const result: LaunchObservation = { started: [], failed: [], cancelled: [], stopped: [] };
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_run_launches'").get())
        return result;
    db.exec("CREATE TABLE IF NOT EXISTS autonomy_run_stops (run_id TEXT PRIMARY KEY, kill_id INTEGER NOT NULL UNIQUE, created_at TEXT NOT NULL)");
    ensureRunStopsSchema(db);
    const now = options.now ?? Date.now, store = new AutonomyStore(db), jobs = new AutonomyJobStore(db);
    const rows = db.prepare(`SELECT r.run_id, r.job_id, r.trigger, r.outcome_json, l.id launch_id, l.status, l.error, l.tmux_target, l.tmux_pane_id FROM autonomy_job_runs r
    JOIN autonomy_run_launches rl ON rl.run_id=r.run_id JOIN launches l ON l.id=rl.launch_id
    WHERE r.state='delivered' ORDER BY r.run_id LIMIT 100`).all() as Array<{
        run_id: string;
        job_id: string;
        trigger: string;
        outcome_json: string | null;
        launch_id: number;
        status: string;
        error: string | null;
        tmux_target: string | null;
        tmux_pane_id: string | null;
    }>;
    for (const row of rows) {
        if (row.status === "launched") {
            const outcome = row.outcome_json ? JSON.parse(row.outcome_json) : {};
            if (outcome.launch?.startedAt)
                continue;
            if (jobs.recordLaunchStarted(row.run_id, { tmuxTarget: row.tmux_target, paneId: row.tmux_pane_id, now: now() }))
                result.started.push(row.run_id);
        }
        else if (row.status === "failed") {
            if (jobs.closeLaunchRun(row.run_id, { state: "failed", detail: { launchId: row.launch_id, launchStatus: "failed", error: row.error }, now: now() }))
                result.failed.push(row.run_id);
        }
        else if (row.status === "pending") {
            const job = jobs.getJob(row.job_id), goal = job ? store.getGoal(job.goalId) : null;
            const supervisor = job ? checkSupervisor(db, store, job.jobId, "run:write", { assignmentId: job.supervisorAssignmentId }) : null;
            const reason = !job ? "job_missing" : !goal ? "goal_missing" : GOAL_CLOSED.includes(goal.state) ? `goal_state_${goal.state}`
                : !supervisor?.ok ? supervisor?.reason ?? "supervisor_unavailable" : !job.enabled && row.trigger === "schedule" ? "job_disabled" : null;
            if (!reason)
                continue;
            db.transaction(() => {
                const cancelled = db.prepare(`UPDATE launches SET status='failed',error=?,done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id=? AND status='pending'`).run(`Cancelled before it started: ${reason}.`, row.launch_id).changes === 1;
                if (cancelled && jobs.closeLaunchRun(row.run_id, { state: "fenced", detail: { launchId: row.launch_id, launchStatus: "cancelled", reason }, now: now() }))
                    result.cancelled.push(row.run_id);
            })();
        }
    }
    const closed = db.prepare(`SELECT r.run_id, l.id launch_id, l.machine, l.harness, l.tmux_pane_id, s.kill_id, s.attempts, s.created_at stop_at, s.state stop_state
    FROM autonomy_job_runs r JOIN autonomy_run_launches rl ON rl.run_id=r.run_id JOIN launches l ON l.id=rl.launch_id
    LEFT JOIN autonomy_run_stops s ON s.run_id=r.run_id
    WHERE r.state IN ('settled','fenced','failed') AND l.status='launched' AND l.tmux_pane_id IS NOT NULL
      AND COALESCE(s.state,'') NOT IN ('stopped','gone')
    ORDER BY COALESCE(s.state,'')='unknown', r.updated_at DESC LIMIT 50`).all() as Array<{
        run_id: string;
        launch_id: number;
        machine: string;
        harness: string;
        tmux_pane_id: string;
        kill_id: number | null;
        attempts: number | null;
        stop_at: string | null;
        stop_state: RunStopState | null;
    }>;
    for (const row of closed) {
        if (row.kill_id !== null) {
            const kill = db.prepare(`SELECT id,status,error,cleanup_result_json,claimed_at,created_at,cleanup_request_id,cleanup_expires_at,cleanup_target_json,cleanup_mode,requested_by
        FROM kills WHERE id=?`).get(row.kill_id) as StopKill | undefined;
            let state = stopOutcome(kill);
            const proof = state === "unknown" && kill ? unknownStopHadNoEffect(db, row.run_id, row.machine, row.launch_id, kill, now()) : null;
            if (proof) {
                state = "deferred";
                const recorded = db.prepare(`SELECT 1 FROM autonomy_run_events WHERE run_id=? AND json_extract(detail_json,'$.by')='stop_unknown_no_effect'
          AND json_extract(detail_json,'$.killId')=?`).get(row.run_id, proof.killId);
                if (!recorded)
                    db.transaction(() => {
                        const run = db.prepare("SELECT state,lease_generation FROM autonomy_job_runs WHERE run_id=?").get(row.run_id) as {
                            state: string;
                            lease_generation: number;
                        };
                        const next = (db.prepare("SELECT COALESCE(MAX(sequence),0) n FROM autonomy_run_events WHERE run_id=?").get(row.run_id) as {
                            n: number;
                        }).n + 1;
                        db.prepare("INSERT INTO autonomy_run_events VALUES (?,?,?,?,?,?)").run(row.run_id, next, run.state, run.lease_generation, JSON.stringify({ by: "stop_unknown_no_effect", ...proof }), new Date(now()).toISOString());
                    })();
            }
            if (state !== row.stop_state)
                db.prepare("UPDATE autonomy_run_stops SET state=? WHERE run_id=?").run(state, row.run_id);
            if (state !== "deferred" || now() - Date.parse(row.stop_at ?? "") < LAUNCH_STOP_RETRY_MS)
                continue;
        }
        const pane = livePane(db, row.machine, row.tmux_pane_id, row.launch_id);
        if (!pane)
            continue;
        const uuid = pane.session_uuid;
        if (!uuid || pane.harness !== row.harness || pane.managed === false)
            continue;
        const session = db.prepare(`SELECT s.last_at FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=? AND s.session_uuid=?`)
            .get(row.machine, uuid) as {
            last_at: string | null;
        } | undefined;
        if (!session?.last_at || now() - Date.parse(session.last_at) < LAUNCH_STOP_QUIET_MS)
            continue;
        const resident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() &&
            db.prepare("SELECT 1 FROM resident_profile WHERE machine=? AND harness=? AND session_uuid=?").get(row.machine, row.harness, uuid);
        if (resident)
            continue;
        const at = now(), attempt = (row.attempts ?? 0) + 1;
        const h = createHash("sha256").update(`autonomy-stop:${row.run_id}:${attempt}`).digest("hex");
        const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
        const target = JSON.stringify({ pane_id: row.tmux_pane_id, launch_id: row.launch_id, session_uuid: uuid, harness: row.harness,
            ...(Number.isSafeInteger(pane.pid) && (pane.pid as number) > 0 ? { pane_pid: pane.pid } : {}) });
        db.transaction(() => {
            const kill = Number(db.prepare(`INSERT INTO kills (machine, session_uuid, harness, requested_by, tmux_pane_id, created_at,
          cleanup_request_id, cleanup_hours, cleanup_cutoff, cleanup_expires_at, cleanup_target_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
                .run(row.machine.toLowerCase(), uuid, row.harness, `autonomy-run:${row.run_id}`, row.tmux_pane_id, new Date(at).toISOString(), requestId, 1, new Date(at - LAUNCH_STOP_QUIET_MS).toISOString(), new Date(at + CLEANUP_TTL_MS).toISOString(), target).lastInsertRowid);
            db.prepare(`INSERT INTO autonomy_run_stops(run_id,kill_id,created_at,attempts,state) VALUES (?,?,?,?,'requested')
        ON CONFLICT(run_id) DO UPDATE SET kill_id=excluded.kill_id,created_at=excluded.created_at,attempts=excluded.attempts,state='requested'`)
                .run(row.run_id, kill, new Date(at).toISOString(), attempt);
        })();
        result.stopped.push(row.run_id);
    }
    return result;
}
export async function checkLaunchOutcomes(db: DB, options: {
    pageExists: (path: string) => Promise<boolean>;
    now?: () => number;
}): Promise<string[]> {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_run_launches'").get())
        return [];
    const now = options.now ?? Date.now, jobs = new AutonomyJobStore(db), observed: string[] = [];
    const rows = db.prepare(`SELECT r.run_id, rl.launch_id FROM autonomy_job_runs r JOIN autonomy_run_launches rl ON rl.run_id=r.run_id
    JOIN launches l ON l.id=rl.launch_id WHERE r.state='delivered' AND l.status='launched' ORDER BY r.run_id LIMIT 50`).all() as Array<{
        run_id: string;
        launch_id: number;
    }>;
    for (const row of rows) {
        const run = jobs.getRun(row.run_id), job = run ? jobs.getJob(run.jobId) : null;
        const page = run && job ? expectedPage(job, run) : null;
        if (!run || !page)
            continue;
        let exists: boolean;
        try {
            exists = await options.pageExists(page);
        }
        catch {
            continue;
        }
        if (exists && jobs.closeLaunchRun(run.runId, { state: "settled", detail: { launchId: row.launch_id, outcome: "observed", knowledgePage: page }, now: now() }))
            observed.push(run.runId);
    }
    return observed;
}
type ReviewContext = {
    run: AutonomyRun;
    lease: AutonomyRunLease;
    job: {
        jobId: string;
        goalId: string;
        machineId: number;
        supervisorAssignmentId: string;
        notifierHandle: string;
        batchLimit: number;
    };
    transport: AutonomyTransport;
    now: () => number;
    device: AutonomyDeviceObservation;
    access?: StandingAccess | null;
    hub?: string;
};
function executeReviewRun(db: DB, store: AutonomyStore, jobs: AutonomyJobStore, context: ReviewContext): {
    state: string;
    reason: string | null;
} {
    const { run, lease, job, transport, now, device, access = null, hub = "the hub" } = context;
    const fenced = (reason: string) => {
        try {
            jobs.advanceRun(lease, { state: "fenced", detail: { reason } }, now());
        }
        catch { }
        return { state: "fenced", reason };
    };
    const supervisor = checkSupervisor(db, store, job.jobId, "run:write", { assignmentId: job.supervisorAssignmentId });
    if (!supervisor.ok || !supervisor.assignment)
        return fenced(supervisor.reason ?? "supervisor_unavailable");
    const notifier = notifierUsable(db, job.machineId, job.notifierHandle, supervisor.assignment);
    if (!notifier.ok)
        return fenced(notifier.reason!);
    const goal = store.getGoal(job.goalId);
    if (!goal)
        return fenced("goal_missing");
    if (["paused", "cancelled", "accepted"].includes(goal.state))
        return fenced(`goal_state_${goal.state}`);
    let evidence: SupervisorEvidence;
    const grant = store.currentScope(supervisor.assignment.assignmentId, supervisor.assignment.generation).scope?.actions ?? [];
    try {
        evidence = assembleSupervisorEvidence(db, store, { runId: run.runId, jobId: job.jobId, goalId: job.goalId,
            batchLimit: job.batchLimit, now: now(), supervisorGrant: grant });
    }
    catch (error) {
        return fenced(error instanceof AutonomyError ? `evidence_${error.code}` : "evidence_unavailable");
    }
    try {
        jobs.advanceRun(lease, { state: "dispatching", evidence, goalRevision: goal.revision,
            supervisorGeneration: supervisor.assignment.generation, detail: { supervisor: supervisor.assignment.binding.handle,
                device: { machine: device.machine, lastSeenAt: device.lastSeenAt, secondsSinceSeen: device.secondsSinceSeen } } }, now());
    }
    catch {
        return { state: "fenced", reason: "lease_lost_before_dispatch" };
    }
    const { action } = openLogicalAction(db, { goalId: job.goalId, assignmentId: supervisor.assignment.assignmentId,
        kind: "review_dispatch", dedupeKey: `run:${run.runId}`, runId: run.runId,
        target: { to: supervisor.assignment.binding.handle, via: "ledger_dm_with_guarded_wake" }, now: now() });
    if (action.outcome !== "proposed") {
        try {
            jobs.advanceRun(lease, { state: "uncertain", detail: { reason: "dispatch_already_attempted", actionId: action.actionId } }, now());
        }
        catch { }
        return { state: "uncertain", reason: "dispatch_already_attempted" };
    }
    const attempt = beginActionAttempt(db, action.actionId, { runId: run.runId, mode: "effect", goalRevision: goal.revision,
        bindingGeneration: supervisor.assignment.generation, detail: { recipient: supervisor.assignment.binding.handle }, now: now() });
    const recheck = checkSupervisor(db, store, job.jobId, "run:write", { assignmentId: job.supervisorAssignmentId });
    const fresh = store.getGoal(job.goalId);
    if (!recheck.ok || !fresh || fresh.revision !== goal.revision || ["paused", "cancelled", "accepted"].includes(fresh.state)) {
        settleActionAttempt(db, action.actionId, attempt, { outcome: "failed", result: { reason: "authority_changed_before_send" }, now: now() });
        return fenced("authority_changed_before_send");
    }
    let delivery: AutonomyDeliveryResult;
    try {
        delivery = transport(db, job.notifierHandle, { to: supervisor.assignment.binding.handle, kind: "instruction", topic: "message",
            body: reviewBody(evidence, run, supervisor.assignment.binding.handle, device, access ? { ...access, hub } : null), mentions: [], wake: true,
            link: { actionId: action.actionId, attempt, goalRevision: goal.revision, bindingGeneration: supervisor.assignment.generation } });
    }
    catch (error) {
        settleActionAttempt(db, action.actionId, attempt, { outcome: "uncertain", result: { reason: "delivery_response_lost",
                detail: error instanceof Error ? error.message : String(error) }, now: now() });
        try {
            jobs.advanceRun(lease, { state: "uncertain", detail: { actionId: action.actionId, reason: "delivery_response_lost" } }, now());
        }
        catch { }
        return { state: "uncertain", reason: "delivery_response_lost" };
    }
    settleActionAttempt(db, action.actionId, attempt, { outcome: "confirmed", result: delivery, now: now() });
    recordReceipt(db, { runId: run.runId, actionId: action.actionId, fact: "queued",
        recipient: { handle: supervisor.assignment.binding.handle, sessionUuid: supervisor.assignment.binding.sessionUuid },
        evidenceKey: `message:${delivery.messageId}`, evidence: { messageId: delivery.messageId, wakeRequestIds: delivery.wakeRequestIds }, now: now() });
    for (const wakeRequestId of delivery.wakeRequestIds)
        linkAutonomyWake(db, { wakeRequestId, runId: run.runId, actionId: action.actionId, actionKind: "review_dispatch",
            jobId: job.jobId, jobRevision: run.jobRevision, goalId: job.goalId,
            assignmentId: supervisor.assignment.assignmentId, goalRevision: goal.revision,
            bindingGeneration: supervisor.assignment.generation, supervisorId: supervisor.enrollment!.supervisorId,
            supervisorAssignmentId: supervisor.assignment.assignmentId, supervisorGeneration: supervisor.assignment.generation,
            messageId: delivery.messageId, now: now() });
    try {
        jobs.advanceRun(lease, { state: "delivered", detail: { actionId: action.actionId, messageId: delivery.messageId },
            outcome: { dispatch: { actionId: action.actionId, messageId: delivery.messageId, wakeRequestIds: delivery.wakeRequestIds } } }, now());
    }
    catch {
        return { state: "delivered", reason: "lease_lost_after_delivery" };
    }
    return { state: "delivered", reason: null };
}
export type EffectPassResult = {
    delivered: string[];
    uncertain: string[];
    refused: Array<{
        actionId: string;
        reason: string;
    }>;
    reconciled: string[];
};
export const READBACK_LIMIT = 8;
const readbackDelay = (attempts: number) => Math.min(10000 * 2 ** Math.max(0, attempts - 1), 3600000);
export const readbackExhausted = (action: {
    outcome: string;
    attempts: number;
}) => action.outcome === "uncertain" && action.attempts > READBACK_LIMIT;
function pendingEffects(db: DB, filter: {
    machineId: number;
    runId?: string;
    now: number;
}): AutonomyLogicalAction[] {
    const run = filter.runId ? "AND a.last_run_id=?" : "";
    const rows = db.prepare(`SELECT a.action_id FROM autonomy_logical_actions a JOIN autonomy_job_runs r ON r.run_id=a.last_run_id
    WHERE r.machine_id=? AND a.kind IN ('worker_query','continuation_request')
      AND (a.outcome='proposed' OR (a.outcome='uncertain' AND a.attempts<=?)) ${run}
    ORDER BY a.outcome='uncertain',a.created_at,a.action_id LIMIT 200`)
        .all(filter.machineId, READBACK_LIMIT, ...(filter.runId ? [filter.runId] : [])) as {
        action_id: string;
    }[];
    return rows.map(row => getLogicalAction(db, row.action_id)!).filter(action => action.outcome === "proposed" || Date.parse(action.updatedAt) + readbackDelay(action.attempts) <= filter.now);
}
export function runAutonomyEffectPass(db: DB, options: AutonomyRuntimeOptions & {
    runId?: string;
}): EffectPassResult {
    ensureAutonomySupervisorSchema(db);
    const now = options.now ?? Date.now, transport = options.transport ?? ledgerTransport;
    const owner = options.leaseOwner ?? `${options.executor ?? options.machine}:${process.pid}`;
    const store = new AutonomyStore(db), jobs = new AutonomyJobStore(db);
    const result: EffectPassResult = { delivered: [], uncertain: [], refused: [], reconciled: [] };
    const machine = machineRow(db, options.machine);
    if (!machine)
        return result;
    const effectBudget = Object.hasOwn(options, "maxRuns") && options.maxRuns !== undefined ? options.maxRuns : 20;
    if (!Number.isSafeInteger(effectBudget) || effectBudget < 1)
        fail("invalid_input", "Invalid maxRuns");
    const pending = pendingEffects(db, { machineId: machine.id, runId: options.runId, now: now() });
    for (const action of pending.slice(0, effectBudget)) {
        const run = jobs.getRun(action.lastRunId);
        if (!run || run.machineId !== machine.id)
            continue;
        if (action.outcome === "uncertain") {
            const found = reconcileActionMessage(db, action.actionId);
            const attempt = beginActionAttempt(db, action.actionId, { runId: run.runId, mode: "readback", goalRevision: run.goalRevision,
                bindingGeneration: null, detail: { via: "action_message_link" }, now: now() });
            if (found.confirmed && found.messageId !== null) {
                settleActionAttempt(db, action.actionId, attempt, { outcome: "confirmed", result: { messageId: found.messageId, via: "readback", reason: found.reason }, now: now() });
                recordReceipt(db, { runId: run.runId, actionId: action.actionId, fact: "queued", recipient: action.target,
                    evidenceKey: `message:${found.messageId}`, evidence: { messageId: found.messageId, via: "readback" }, now: now() });
                result.reconciled.push(action.actionId);
            }
            else {
                settleActionAttempt(db, action.actionId, attempt, { outcome: "uncertain", result: { reason: "readback_inconclusive", detail: found.reason }, now: now() });
                result.uncertain.push(action.actionId);
            }
            continue;
        }
        const closed = ["settled", "fenced", "failed"].includes(run.state) ? `run_${run.state}`
            : run.trigger === "schedule" && !jobs.getJob(run.jobId)?.enabled ? "job_disabled" : null;
        if (closed) {
            result.refused.push({ actionId: action.actionId, reason: closed });
            settleActionAttempt(db, action.actionId, action.attempts, { outcome: "failed", result: { reason: closed }, now: now() });
            continue;
        }
        const lease = jobs.acquireRunLease(run.runId, owner, 120, now());
        if (!lease) {
            result.refused.push({ actionId: action.actionId, reason: "lease_unavailable" });
            continue;
        }
        const guard = workerAddressable(db, store, action.assignmentId);
        const goal = store.getGoal(action.goalId);
        const target = action.target as {
            body: string;
            requestKey: string;
            channel?: string;
            writtenAtRevision: number;
        } | null;
        if (!guard.ok || !guard.assignment || !goal || !target) {
            result.refused.push({ actionId: action.actionId, reason: guard.reason ?? "target_missing" });
            settleActionAttempt(db, action.actionId, action.attempts, { outcome: "failed", result: { reason: guard.reason ?? "target_missing" }, now: now() });
            continue;
        }
        if (["paused", "cancelled", "accepted"].includes(goal.state) || goal.revision !== target.writtenAtRevision) {
            result.refused.push({ actionId: action.actionId, reason: `authority_changed:${goal.state}:${goal.revision}` });
            settleActionAttempt(db, action.actionId, action.attempts, { outcome: "failed",
                result: { reason: "authority_changed_before_send", goalState: goal.state, goalRevision: goal.revision, writtenAtRevision: target.writtenAtRevision }, now: now() });
            continue;
        }
        const supervisor = readSupervisor(db, run.jobId), supervisorCheck = supervisor
            ? checkSupervisor(db, store, run.jobId, "continuation:request", { assignmentId: supervisor.assignmentId }) : null;
        if (!supervisorCheck?.ok || !supervisorCheck.assignment) {
            result.refused.push({ actionId: action.actionId, reason: supervisorCheck?.reason ?? "supervisor_unavailable" });
            continue;
        }
        const attempt = beginActionAttempt(db, action.actionId, { runId: run.runId, mode: "effect", goalRevision: goal.revision,
            bindingGeneration: guard.assignment.generation, detail: { recipient: guard.assignment.binding.handle }, now: now() });
        try {
            const link = { actionId: action.actionId, attempt, goalRevision: goal.revision, bindingGeneration: guard.assignment.generation };
            const delivery = action.kind === "worker_query" && target.channel
                ? transport(db, supervisorCheck.assignment.binding.handle, { to: target.channel, kind: "question", topic: "message",
                    body: target.body, mentions: [guard.assignment.binding.handle], wake: true, link })
                : transport(db, supervisorCheck.assignment.binding.handle, { to: guard.assignment.binding.handle, kind: "instruction",
                    topic: "message", body: target.body, mentions: [], wake: true, link });
            settleActionAttempt(db, action.actionId, attempt, { outcome: "confirmed", result: delivery, now: now() });
            recordReceipt(db, { runId: run.runId, actionId: action.actionId, fact: "queued",
                recipient: { handle: guard.assignment.binding.handle, sessionUuid: guard.assignment.binding.sessionUuid },
                evidenceKey: `message:${delivery.messageId}`, evidence: delivery, now: now() });
            for (const wakeRequestId of delivery.wakeRequestIds)
                linkAutonomyWake(db, { wakeRequestId, runId: run.runId, actionId: action.actionId, actionKind: action.kind,
                    jobId: run.jobId, jobRevision: run.jobRevision, goalId: action.goalId,
                    assignmentId: action.assignmentId, goalRevision: goal.revision, bindingGeneration: guard.assignment.generation,
                    supervisorId: supervisor!.supervisorId, supervisorAssignmentId: supervisorCheck.assignment.assignmentId,
                    supervisorGeneration: supervisorCheck.assignment.generation, messageId: delivery.messageId, now: now() });
            result.delivered.push(action.actionId);
        }
        catch (error) {
            settleActionAttempt(db, action.actionId, attempt, { outcome: "uncertain",
                result: { reason: "delivery_response_lost", detail: error instanceof Error ? error.message : String(error) }, now: now() });
            result.uncertain.push(action.actionId);
        }
    }
    return result;
}
export type ReceiptPassResult = {
    recorded: Array<{
        actionId: string;
        fact: string;
    }>;
};
export function observeAutonomyReceipts(db: DB, options: {
    runId?: string;
    now?: () => number;
} = {}): ReceiptPassResult {
    ensureAutonomySupervisorSchema(db);
    const now = options.now ?? Date.now;
    const recorded: ReceiptPassResult["recorded"] = [];
    const actions = listObservableActions(db, { ...(options.runId ? { runId: options.runId } : {}), now: now() });
    for (const action of actions) {
        const result = action.result as {
            messageId?: number;
        } | null;
        const messageId = result?.messageId;
        if (!Number.isSafeInteger(messageId))
            continue;
        const note = (fact: Parameters<typeof recordReceipt>[1]["fact"], evidenceKey: string, evidence: unknown, recipient: unknown) => {
            if (recordReceipt(db, { runId: action.lastRunId, actionId: action.actionId, fact, recipient, evidenceKey, evidence, now: now() }))
                recorded.push({ actionId: action.actionId, fact });
        };
        for (const wake of db.prepare("SELECT * FROM wake_requests WHERE message_id=?").all(messageId) as Record<string, any>[]) {
            const recipient = { handle: wake.to_handle, machine: wake.machine, harness: wake.harness, sessionUuid: wake.session_uuid };
            if (wake.status === "submitted")
                note("wake_submitted", `wake:${wake.id}`, { wakeRequestId: wake.id, status: wake.status, reason: wake.reason }, recipient);
            if (wake.wake_id) {
                const observed = db.prepare("SELECT status,ended_at FROM runtime_wakes WHERE machine=? AND wake_id=?").get(wake.machine, wake.wake_id) as {
                    status: string;
                    ended_at: string | null;
                } | undefined;
                if (observed?.status === "completed")
                    note("native_turn_observed", `runtime_wake:${wake.wake_id}`, { wakeId: wake.wake_id, endedAt: observed.ended_at }, recipient);
            }
            if (db.prepare("SELECT 1 FROM ledger_deliveries WHERE consumer=? AND message_id=?").get(`session:${wake.session_uuid}`, messageId))
                note("legacy_consumed", `delivery:session:${wake.session_uuid}`, { consumer: `session:${wake.session_uuid}`,
                    meaning: "legacy consumption recorded before the model received the page; not a model read" }, recipient);
            const acked = acknowledgedOfferFor(db, `session:${wake.session_uuid}`, messageId as number, wake.machine);
            if (acked)
                note("model_read", `offer:${acked.token}`, { acknowledgedAt: acked.acknowledgedAt,
                    meaning: "explicit inbox ACK by the model, matched on an exact message id in the offer payload" }, recipient);
        }
    }
    return recorded.length ? { recorded } : { recorded };
}
export const COMPLETION_GRACE_MS = 30 * 60000;
export const WAKE_ATTEMPT_STUCK_MS = 10 * 60000;
export type AutonomyRunCompletion = {
    complete: boolean;
    closed: boolean;
    facts: Record<AutonomyReceiptFact, boolean> | null;
    wake: {
        status: string;
        reason: string | null;
        expiresAt: string | null;
    } | null;
    stall: {
        since: string;
        cause: string;
        detail: string;
    } | null;
};
export function runCompletion(db: DB, run: AutonomyRun, now: number): AutonomyRunCompletion {
    const closed = ["settled", "fenced", "failed"].includes(run.state);
    const complete = run.state === "settled";
    const dispatch = (run.outcome as {
        dispatch?: {
            actionId?: string;
            messageId?: number;
        };
    } | null)?.dispatch ?? null;
    const actionId = typeof dispatch?.actionId === "string" ? dispatch.actionId : null;
    const facts = actionId ? receiptSummary(db, actionId) : null;
    const wakeRow = Number.isSafeInteger(dispatch?.messageId)
        ? db.prepare("SELECT status,reason,expires_at,updated_at,created_at FROM wake_requests WHERE message_id=? ORDER BY id LIMIT 1").get(dispatch!.messageId) as {
            status: string;
            reason: string | null;
            expires_at: string | null;
            updated_at: string | null;
            created_at: string | null;
        } | undefined
        : undefined;
    const wake = wakeRow ? { status: wakeRow.status, reason: wakeRow.reason ?? null, expiresAt: wakeRow.expires_at ?? null } : null;
    if (closed)
        return { complete, closed, facts, wake, stall: null };
    const since = run.updatedAt, age = now - Date.parse(run.updatedAt);
    const stalled = (cause: string, detail: string) => ({ since, cause, detail });
    const launchId = (run.outcome as {
        launch?: {
            launchId?: number;
        };
    } | null)?.launch?.launchId;
    if (Number.isSafeInteger(launchId)) {
        const row = db.prepare("SELECT status FROM launches WHERE id=?").get(launchId) as {
            status: string;
        } | undefined;
        const started = (run.outcome as {
            launch?: {
                startedAt?: string;
            };
        } | null)?.launch?.startedAt;
        if (row?.status === "launched" && started) {
            const job = new AutonomyJobStore(db).getJob(run.jobId), page = job ? expectedPage(job, run) : null;
            const waited = now - Date.parse(started);
            if (page && job?.launch?.expect && waited >= job.launch.expect.withinHours * 3600000)
                return { complete, closed, facts, wake, stall: stalled("outcome_missing", `The session started ${started} and ${page} does not exist yet. The run stays open and the job's next slot stays held until the page appears, the supervisor settles it with findings, or the owner releases it.`) };
            if (!page && waited >= COMPLETION_GRACE_MS)
                return { complete, closed, facts, wake, stall: stalled("awaiting_outcome_review", "The session started; this job names no observable outcome, so its supervisor settles the run with findings. Until then the next slot stays held.") };
            return { complete, closed, facts, wake, stall: null };
        }
        if (row?.status === "claimed" && age >= LAUNCH_CLAIM_STALE_MS)
            return { complete, closed, facts, wake, stall: stalled("launch_claim_stale", `Launch #${launchId} was claimed by its device and never reported, so its outcome is unknown and the job's next slot stays held. ` +
                    "Once the session is known to be gone, the supervisor settles this run with findings (or the owner releases it); the launch is never retried.") };
        return { complete, closed, facts, wake, stall: age >= COMPLETION_GRACE_MS && (row?.status === "pending" || row?.status === "claimed")
                ? stalled("launch_not_started", `Launch #${launchId} is still ${row.status}. The device daemon starts it; it is never queued twice.`) : null };
    }
    let stall: {
        since: string;
        cause: string;
        detail: string;
    } | null = null;
    const exhausted = (db.prepare("SELECT action_id FROM autonomy_logical_actions WHERE last_run_id=? AND outcome='uncertain' AND attempts>? LIMIT 1")
        .get(run.runId, READBACK_LIMIT) as {
        action_id: string;
    } | undefined)?.action_id;
    if (run.state === "uncertain")
        stall = stalled("delivery_uncertain", "The send may or may not exist. Reconcile by readback on the same action id; never repeat it.");
    else if (exhausted)
        stall = stalled("readback_exhausted", `Action ${exhausted} could not be proven sent after ${READBACK_LIMIT} readbacks. It is never re-sent; a person reconciles it.`);
    else if (wake?.status === "unavailable")
        stall = stalled("wake_unavailable", `The guarded wake could not reach the supervisor (${wake.reason ?? "no reason recorded"}). No review turn was started.`);
    else if (wake?.status === "unconfirmed")
        stall = stalled("wake_unconfirmed", "The wake attempt was never confirmed. Earmark's rule for an unconfirmed attempt is inspection, not repeated input.");
    else if (wake?.status === "pending" && wake.expiresAt && Date.parse(wake.expiresAt) <= now)
        stall = stalled("wake_expired", "The queued wake expired before a safely idle composer was found.");
    else if (wake?.status === "pending")
        stall = null;
    else if (wake?.status === "attempting" && wakeAttemptStuck(wakeRow!, now, age))
        stall = stalled("wake_attempt_stuck", `The wake has been attempting (${wake.reason ?? "no reason recorded"}) since ${[wakeRow!.updated_at, wakeRow!.created_at].find(at => Number.isFinite(Date.parse(at ?? ""))) ?? "an unknown time"} ` +
            "and its outcome was never reported, so whether the supervisor received it is unconfirmed. Inspect the durable evidence (its transcript and receipts); " +
            "Earmark does not re-send or re-prompt.");
    else if (age >= COMPLETION_GRACE_MS && facts?.native_turn_observed)
        stall = stalled("turn_ended_without_findings", "A native turn ran and ended, and no findings were filed. An ended model turn is not a completed run.");
    else if (age >= COMPLETION_GRACE_MS && facts?.model_read)
        stall = stalled("read_without_findings", "The supervisor acknowledged the message and has filed no findings.");
    else if (age >= COMPLETION_GRACE_MS && !wake)
        stall = stalled("never_woken", "No wake exists for this dispatch, so nothing has asked the supervisor to look.");
    return { complete, closed, facts, wake, stall };
}
function wakeAttemptStuck(row: {
    updated_at: string | null;
    created_at: string | null;
}, now: number, runAge: number): boolean {
    const changed = [row.updated_at, row.created_at].map(at => Date.parse(at ?? "")).find(Number.isFinite);
    return changed !== undefined ? now - changed >= WAKE_ATTEMPT_STUCK_MS : runAge >= COMPLETION_GRACE_MS;
}
export function proposeSupervisorEffect(db: DB, store: AutonomyStore, input: {
    runId: string;
    jobId: string;
    goalId: string;
    kind: Extract<AutonomyActionKind, "worker_query" | "continuation_request">;
    assignmentId: string;
    requestKey: string;
    body: string;
    channel: string | null;
    now: number;
}) {
    const goal = store.getGoal(input.goalId) ?? fail("not_found", "Goal not found");
    if (["paused", "cancelled", "accepted"].includes(goal.state))
        fail("fenced", `Goal is ${goal.state}`);
    const guard = workerAddressable(db, store, input.assignmentId);
    if (!guard.ok || !guard.assignment)
        fail("fenced", `Worker is not addressable: ${guard.reason}`);
    const worker = guard.assignment!;
    if (worker.goalId !== input.goalId)
        fail("forbidden", "Worker belongs to another goal");
    return openLogicalAction(db, { goalId: input.goalId, assignmentId: input.assignmentId, kind: input.kind,
        dedupeKey: input.requestKey, runId: input.runId,
        target: { body: input.body, requestKey: input.requestKey, channel: input.channel, writtenAtRevision: goal.revision,
            recipient: worker.binding.handle }, now: input.now });
}
export { getLogicalAction };
