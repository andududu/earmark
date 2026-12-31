import { noteBlockedUpdate } from "./update-blocked-note.js";
import { runDraftBlockSweep } from "./draft-blocks.js";
import { execFileSync } from "node:child_process";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { recordCapacity } from "./device-capacity.js";
import { browserCsrf, ownerBrowserSession, type BrowserOriginPolicy } from "./browser-security.js";
import { REPOSITORY, revisionAncestor } from "./client-version.js";
import { classifyDrift, type Ancestor } from "./device-drift.js";
import { claimDeviceTasks, DEVICE_TASK_KINDS, deviceHealth, deviceTask, initDeviceTasks, listDeviceTasks, queueDeviceTask, heldDeviceTask, recordCheckoutFacts, deviceCheckoutFacts, reportDeviceTask, scheduleDeviceChecks, skipDeviceTask, sweepDeviceTasks, taskMachines, type DeviceTaskKind } from "./device-tasks.js";
import { isPostingReminder, type PostingReminders, agentJobBusy, agentJobEvidence, agentJobModelGap, agentRunPrompt, deliverAgentJobRun, jobRunSwitch, noteJobModelMismatch, recordJobRunSwitch, missedRunReason, auditJob, createDeviceJob, deleteDeviceJob, deviceJob, initDeviceJobs, JobInputError, jobAudit, jobRunSummary, jobCreationWarnings, jobSwitch, jobTimeoutMs, learnAgentSessions, listDeviceJobs, notifyJobOutcome, notifyOneTimeJobRefusals, notifyTerminalJobOutcomes, recordJobSwitch, scheduleDeviceJobs, updateDeviceJob } from "./device-jobs.js";
import { dispatchedJob, expireHarnessFallbacks, harnessFallback, setHarnessFallback, snapshotJobDispatch } from "./harness-fallback.js";
import { VERSION } from "./version.js";
import { ensureModelSwitchSchema, queueModelSwitch } from "./model-switch.js";
import { ledgerOperator } from "./ledger-operator.js";
import { HARNESSES } from "./harness-versions.js";
import { forgetRequirement, initHarnessFleet, recordDeviceHarnesses } from "./harness-fleet.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type TrustedInternalActor } from "./trusted-internal-actor.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export interface DeviceApiOptions {
    postingReminders?: () => PostingReminders;
    hubMachine: string | null;
    ownDevices?: () => string[];
    systemSenders?: () => readonly string[];
    originPolicy?: () => BrowserOriginPolicy;
    supported?: () => {
        version: string;
        commit: string | null;
    };
    ancestor?: Ancestor;
}
let supportedCommit: {
    version: string;
    commit: string | null;
} | null = null;
export function hubSupportedBuild(): {
    version: string;
    commit: string | null;
} {
    if (supportedCommit?.version === VERSION)
        return supportedCommit;
    const short = /\+([a-f0-9]{7,40})$/.exec(VERSION)?.[1];
    let commit: string | null = null;
    if (short)
        try {
            commit = execFileSync("git", ["-C", REPOSITORY, "rev-parse", "--verify", `${short}^{commit}`], { encoding: "utf8", timeout: 2000,
                stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
        }
        catch {
            commit = null;
        }
    return supportedCommit = { version: VERSION, commit };
}
export function runDeviceCoordinatorTick(db: DB, options: {
    checkIntervalMs: number;
    now?: number;
}) {
    const now = options.now ?? Date.now();
    initDeviceTasks(db);
    initDeviceJobs(db);
    expireHarnessFallbacks(db, now);
    const swept = sweepDeviceTasks(db, now);
    for (const task of swept.lost)
        notifyJobOutcome(db, task);
    const checks = scheduleDeviceChecks(db, options.checkIntervalMs, now);
    const sessions = learnAgentSessions(db);
    const jobs = scheduleDeviceJobs(db, now);
    notifyTerminalJobOutcomes(db);
    notifyOneTimeJobRefusals(db);
    const drafts = runDraftBlockSweep(db, now);
    return { lost: swept.lost.length, expired: swept.expired, checks, sessions, ...jobs, draft_blocked: drafts.open };
}
export function mountDevices(app: Hono, db: DB, auth: Auth, options: DeviceApiOptions): void {
    initDeviceTasks(db);
    initDeviceJobs(db);
    initHarnessFleet(db);
    const supported = options.supported ?? hubSupportedBuild, ancestor = options.ancestor ?? revisionAncestor;
    const known = (name: string) => taskMachines(db).some(m => m.name === name);
    const json = async (c: any) => { try {
        return await c.req.json();
    }
    catch {
        return null;
    } };
    const reader = (c: any) => auth(c).ok ? null : c.json({ error: "Sign in to Earmark or use a machine token." }, 401);
    const jobScope = (c: any): {
        all: true;
    } | {
        machine: string;
    } | Response => {
        const who = auth(c);
        if (!who.ok)
            return c.json({ error: "Sign in to Earmark or use a machine token." }, 401);
        if (!who.machine || who.machine === options.hubMachine)
            return { all: true };
        if (!(options.ownDevices?.() ?? []).includes(who.machine))
            return c.json({ error: "Device jobs are readable only from Owner's own devices." }, 403);
        return { machine: who.machine };
    };
    const operator = (c: any) => ledgerOperator(c, db, auth, options.originPolicy);
    const device = (c: any): string | null => {
        if (!/^Bearer\s/i.test(c.req.header("authorization") ?? ""))
            return null;
        const who = auth(c);
        return who.ok ? who.machine : null;
    };
    const jobView = (job: NonNullable<ReturnType<typeof deviceJob>>) => ({ ...job, runs: jobRunSummary(db, job),
        busy: agentJobBusy(db, job),
        harness_fallback: job.agent?.fallback ? harnessFallback(db, job.machine) : null });
    app.get("/api/v1/ledger/devices", c => {
        const denied = reader(c);
        if (denied)
            return denied;
        const principal = ownerBrowserSession(c, db);
        const who = auth(c), allJobs = !who.machine || who.machine === options.hubMachine;
        const ownJobMachine = who.machine && (options.ownDevices?.() ?? []).includes(who.machine) ? who.machine : null;
        const build = supported();
        return c.json({ supported_version: build.version, supported_commit: build.commit, hub: options.hubMachine,
            devices: deviceHealth(db, { supported: build.version, hubMachine: options.hubMachine, ancestor }).map(d => ({ ...d, jobs: jobSwitch(db, d.machine), ...(allJobs || ownJobMachine === d.machine ? { harness_fallback: harnessFallback(db, d.machine) } : {}) })),
            ...(principal ? { csrf_token: browserCsrf(principal) } : {}) });
    });
    app.get("/api/v1/ledger/devices/:machine/harness-fallback", c => {
        const scope = jobScope(c);
        if (scope instanceof Response)
            return scope;
        const machine = c.req.param("machine");
        if (("machine" in scope && scope.machine !== machine) || !known(machine))
            return c.json({ error: "Unknown device." }, 404);
        return c.json({ fallback: harnessFallback(db, machine) });
    });
    app.put("/api/v1/ledger/devices/:machine/harness-fallback", async (c) => {
        const allowed = operator(c);
        if (allowed instanceof Response)
            return allowed;
        const machine = c.req.param("machine");
        if (!known(machine))
            return c.json({ error: "Unknown device." }, 404);
        try {
            return c.json({ fallback: setHarnessFallback(db, machine, await json(c), allowed.actor) });
        }
        catch (error) {
            if (error instanceof JobInputError)
                return c.json({ error: error.message }, 400);
            throw error;
        }
    });
    app.post("/api/v1/ledger/devices/:machine/tasks", async (c) => {
        const body = await json(c), kind = body?.kind as DeviceTaskKind, machine = c.req.param("machine");
        if (!["check", "update", "restart", "harness-update"].includes(kind))
            return c.json({ error: "kind: check, update, restart or harness-update." }, 400);
        if (kind === "harness-update" && !(HARNESSES as readonly string[]).includes(body?.harness))
            return c.json({ error: "harness-update needs harness: claude-code or codex." }, 400);
        let actor: string, internal: TrustedInternalActor | undefined;
        if (kind === "check") {
            const denied = reader(c);
            if (denied)
                return denied;
            const who = auth(c);
            actor = who.machine ? `machine:${who.machine}` : "owner";
        }
        else {
            const allowed = operator(c);
            if (!(allowed instanceof Response))
                actor = allowed.actor;
            else {
                if (!["update", "restart"].includes(kind) || !options.systemSenders || (body.from === undefined && body.session === undefined))
                    return allowed;
                if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !["kind", "from", "session"].includes(k)))
                    return c.json({ error: "Expected kind, from and session only." }, 400);
                const resolved = resolveTrustedInternalActor(db, auth(c), options.ownDevices?.() ?? [], { from: body.from, session: body.session }, options.systemSenders());
                if (!resolved.ok)
                    return c.json({ error: "Worker updates and restarts require the dashboard, Resident or a trusted internal actor.", reason: resolved.reason }, 403);
                internal = resolved.actor;
                actor = `agent:${internal.handle}`;
            }
        }
        if (!known(machine))
            return c.json({ error: "Unknown device." }, 404);
        if (kind !== "check" && kind !== "harness-update" && machine === options.hubMachine)
            return c.json({ error: "The hub updates and restarts from its own reviewed checkout, not from a queued task." }, 409);
        return db.transaction(() => {
            if (internal) {
                const current = recheckTrustedInternalActor(db, () => auth(c), () => options.ownDevices?.() ?? [], internal, () => options.systemSenders!());
                if (!current.ok)
                    return c.json({ error: "The internal actor is no longer qualified.", reason: current.reason }, 403);
            }
            const { task, created } = queueDeviceTask(db, { machine, kind, requestedBy: actor, requestedActor: internal,
                slot: kind === "harness-update" ? body.harness : null });
            return c.json({ task, created }, created ? 201 : 200);
        })();
    });
    app.delete("/api/v1/ledger/harness-requirements/:harness/:model", c => {
        const allowed = operator(c);
        if (allowed instanceof Response)
            return allowed;
        return forgetRequirement(db, c.req.param("harness"), c.req.param("model")) ? c.json({ ok: true })
            : c.json({ error: "No learned minimum for that harness and model." }, 404);
    });
    app.get("/api/v1/ledger/devices/tasks", c => {
        const scope = jobScope(c);
        if (scope instanceof Response)
            return scope;
        const kind = c.req.query("kind"), before = Number(c.req.query("before") ?? 0), limit = Number(c.req.query("limit") ?? 50);
        if (kind && !(DEVICE_TASK_KINDS as readonly string[]).includes(kind))
            return c.json({ error: "Unknown kind." }, 400);
        return c.json({ tasks: listDeviceTasks(db, { machine: "machine" in scope ? scope.machine : c.req.query("machine") || undefined, kind: kind || undefined,
                jobId: c.req.query("job") || undefined, before: Number.isSafeInteger(before) && before > 0 ? before : undefined,
                limit: Number.isSafeInteger(limit) ? limit : 50 }) });
    });
    app.get("/api/v1/ledger/devices/tasks/:id{[0-9]+}", c => {
        const scope = jobScope(c);
        if (scope instanceof Response)
            return scope;
        const task = deviceTask(db, Number(c.req.param("id")));
        return task && (!("machine" in scope) || task.machine === scope.machine) ? c.json({ task }) : c.json({ error: "No such task." }, 404);
    });
    app.post("/api/v1/ledger/devices/tasks/claim", async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A device claims its own tasks with its machine token." }, 401);
        const body = await json(c);
        const switches = { enabled: body?.jobs === true && body?.killed !== true, killed: body?.killed === true };
        recordJobSwitch(db, machine, switches);
        recordDeviceHarnesses(db, machine, body?.harnesses);
        recordCheckoutFacts(db, machine, body?.checkout);
        recordCapacity(db, machine, body?.capacity);
        const offers = body?.offers === true ? { ack: Array.isArray(body?.ack) ? body.ack.filter((id: unknown): id is number => Number.isSafeInteger(id)) : [] } : undefined;
        const { claimed, running, refused, reoffered } = claimDeviceTasks(db, machine, { jobs: switches.enabled, killed: switches.killed, holdJobs: body?.hold_jobs === true, jobTimeoutMs: jobTimeoutMs(db),
            isPostingReminder: (id, slot) => isPostingReminder(db, options.postingReminders?.(), machine, id, slot),
            missedRun: (row, now) => missedRunReason(db, row.job_id, row.slot, machine, now), offers });
        if (reoffered.length)
            console.log(`earmark device tasks: offered ${machine} its unconfirmed job claim${reoffered.length === 1 ? "" : "s"} ${reoffered.join(", ")} again`);
        for (const task of refused)
            notifyJobOutcome(db, task);
        const build = supported(), dispatchAt = Date.now();
        const checkout = deviceCheckoutFacts(db, machine);
        const runningBuild = typeof body?.running === "string" && /^\d+\.\d+\.\d+\+[a-f0-9]{7,40}$/.test(body.running) ? body.running
            : (db.prepare("SELECT agent_version FROM machines WHERE name=?").get(machine) as {
                agent_version: string | null;
            }).agent_version;
        const drift = classifyDrift({ supported: build.version, running: runningBuild, checkout, hub: machine === options.hubMachine, ancestor });
        try {
            noteBlockedUpdate(db, machine, drift, checkout, machine === options.hubMachine);
        }
        catch (error) {
            console.error("[device-api] update-blocked note:", error instanceof Error ? error.message.slice(0, 200) : "failed");
        }
        return c.json({ machine, supported: build, hub: machine === options.hubMachine,
            drift,
            tasks: claimed.map(task => {
                if (task.kind !== "job")
                    return task;
                const job = dispatchedJob(db, task.id) ?? snapshotJobDispatch(db, task.id, deviceJob(db, task.job_id!)!, dispatchAt);
                return { ...task, job: job.kind === "agent" && job.agent
                        ? { id: job.id, name: job.name, kind: "agent", revision: job.revision, timeout_s: job.timeout_s, fallback_active: !!job.agent.fallback && harnessFallback(db, machine, dispatchAt).active, agent: job.agent, session: job.agent_session, prompt: agentRunPrompt({ ...job, agent: job.agent }, task.id) }
                        : { id: job.id, name: job.name, kind: "command", argv: job.argv, cwd: job.cwd, timeout_s: job.timeout_s } };
            }),
            running });
    });
    app.post("/api/v1/ledger/devices/tasks/:id{[0-9]+}/report", async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A device reports with its machine token." }, 401);
        const body = await json(c);
        if (!body)
            return c.json({ error: "Send a JSON report." }, 400);
        const outcome = reportDeviceTask(db, machine, Number(c.req.param("id")), body);
        if (!outcome.ok)
            return c.json({ error: outcome.error }, outcome.code as 403);
        notifyJobOutcome(db, outcome.task);
        return c.json({ task: outcome.task });
    });
    app.post("/api/v1/ledger/devices/tasks/:id{[0-9]+}/deliver", async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A device delivers its own job runs with its machine token." }, 401);
        const body = await json(c);
        const task = heldDeviceTask(db, machine, Number(c.req.param("id")), body?.token);
        if (!task)
            return c.json({ error: "This device does not hold that task's claim." }, 403);
        const job = task.kind === "job" && task.job_id ? dispatchedJob(db, task.id) ?? deviceJob(db, task.job_id) : null;
        if (!job)
            return c.json({ error: "Not a job task." }, 409);
        const linked = jobRunSwitch(db, task.id);
        if (linked !== null)
            return c.json(switchDelivery(linked));
        let mismatch: Record<string, unknown> | null = null;
        const now = Date.now();
        const gap = agentJobEvidence(db, job, task) ? null : agentJobModelGap(db, job, task, now);
        if (gap) {
            let why = gap.busy ?? "";
            if (gap.idle) {
                ensureModelSwitchSchema(db);
                const out = db.transaction(() => {
                    const queued = queueModelSwitch(db, { ownDevices: () => options.ownDevices?.() ?? [], now: () => now }, { sessionId: gap.session_id, model: gap.configured.model,
                        effort: gap.configured.effort, prompt: agentRunPrompt({ ...job, agent: job.agent! }, task.id), note: `device job ${job.name}, run ${task.id}`,
                        actor: { kind: "system" }, systemPrompt: job.agent!.system_prompt ?? null });
                    if ("refusal" in queued || queued.reused)
                        return queued;
                    recordJobRunSwitch(db, task.id, queued.switch.id);
                    return queued;
                })();
                if (!("refusal" in out) && !out.reused) {
                    console.log(`[device-jobs] ${job.name} run ${task.id}: agent on ${gap.running.model}, job set to ${gap.configured.model}; delivering through model switch #${out.switch.id}`);
                    return c.json(switchDelivery(out.switch.id));
                }
                why = "refusal" in out ? `the switch was refused (${out.refusal.reason}: ${out.refusal.error})` : `switch #${out.switch.id} to that model was already in flight without this run's prompt`;
            }
            mismatch = { configured: gap.configured, running: gap.running, reason: why };
            console.log(`[device-jobs] ${job.name} run ${task.id}: agent on ${gap.running.model}, job set to ${gap.configured.model}; delivering by wake: ${why}`);
        }
        const delivered = deliverAgentJobRun(db, job, task);
        if (delivered.ok && gap && mismatch)
            noteJobModelMismatch(db, job, task, gap, String(mismatch.reason));
        return delivered.ok ? c.json(mismatch ? { ...delivered, model_mismatch: mismatch } : delivered) : c.json({ error: delivered.error }, 409);
    });
    const switchDelivery = (id: number) => {
        const sw = db.prepare("SELECT id,status,reason,model,reasoning_effort,launch_id FROM model_switches WHERE id=?").get(id) as Record<string, unknown> | undefined;
        return { ok: true, path: "switch", switch_id: id, switch: sw ?? null, message_id: null, wake_request_id: null };
    };
    app.post("/api/v1/ledger/devices/tasks/:id{[0-9]+}/delivery", async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A device reads its own job runs with its machine token." }, 401);
        const body = await json(c);
        const task = heldDeviceTask(db, machine, Number(c.req.param("id")), body?.token);
        if (!task)
            return c.json({ error: "This device does not hold that task's claim." }, 403);
        const job = task.kind === "job" && task.job_id ? dispatchedJob(db, task.id) ?? deviceJob(db, task.job_id) : null;
        const linked = jobRunSwitch(db, task.id);
        if (linked !== null)
            return c.json(switchDelivery(linked));
        const evidence = job ? agentJobEvidence(db, job, task) : null;
        return evidence ? c.json(evidence) : c.json({ error: "Nothing was delivered for this task." }, 404);
    });
    const jobError = (c: any, error: unknown) => {
        if (error instanceof JobInputError)
            return c.json({ error: error.message }, 400);
        throw error;
    };
    const jobBody = async (c: any) => {
        const body = await json(c);
        if (!body || typeof body !== "object" || Array.isArray(body))
            return body;
        const { from: _from, session: _session, ...rest } = body as Record<string, unknown>;
        return rest;
    };
    app.get("/api/v1/ledger/devices/jobs", c => {
        const scope = jobScope(c);
        if (scope instanceof Response)
            return scope;
        return c.json({ jobs: listDeviceJobs(db, "machine" in scope ? scope.machine : c.req.query("machine") || undefined).map(jobView) });
    });
    app.get("/api/v1/ledger/devices/jobs/:id", c => {
        const scope = jobScope(c);
        if (scope instanceof Response)
            return scope;
        const job = deviceJob(db, c.req.param("id"));
        if (!job || ("machine" in scope && job.machine !== scope.machine))
            return c.json({ error: "No such job." }, 404);
        return c.json({ job: jobView(job) });
    });
    app.post("/api/v1/ledger/devices/jobs", async (c) => {
        const allowed = operator(c);
        if (allowed instanceof Response)
            return allowed;
        try {
            const job = createDeviceJob(db, await jobBody(c), allowed.actor, known);
            return c.json({ job: jobView(job), warnings: jobCreationWarnings(db, job.machine), actor: allowed.actor }, 201);
        }
        catch (error) {
            return jobError(c, error);
        }
    });
    app.patch("/api/v1/ledger/devices/jobs/:id", async (c) => {
        const allowed = operator(c);
        if (allowed instanceof Response)
            return allowed;
        try {
            return c.json({ job: jobView(updateDeviceJob(db, c.req.param("id"), await jobBody(c), known, allowed.actor)), actor: allowed.actor });
        }
        catch (error) {
            return jobError(c, error);
        }
    });
    app.delete("/api/v1/ledger/devices/jobs/:id", async (c) => {
        const allowed = operator(c);
        if (allowed instanceof Response)
            return allowed;
        try {
            deleteDeviceJob(db, c.req.param("id"), (await json(c))?.revision, allowed.actor);
            return c.json({ ok: true, actor: allowed.actor });
        }
        catch (error) {
            return jobError(c, error);
        }
    });
    app.post("/api/v1/ledger/devices/jobs/:id/run", c => {
        const allowed = operator(c);
        if (allowed instanceof Response)
            return allowed;
        const job = deviceJob(db, c.req.param("id"));
        if (!job)
            return c.json({ error: "No such job." }, 404);
        const busy = agentJobBusy(db, job);
        if (busy) {
            const task = skipDeviceTask(db, { machine: job.machine, jobId: job.id, requestedBy: allowed.actor, reason: busy });
            auditJob(db, job.id, allowed.actor, "run", job.revision, { task: task.id, skipped: busy });
            return c.json({ task, created: false, skipped: busy }, 409);
        }
        const { task, created } = queueDeviceTask(db, { machine: job.machine, kind: "job", jobId: job.id, requestedBy: allowed.actor });
        auditJob(db, job.id, allowed.actor, "run", job.revision, { task: task.id, created });
        return c.json({ task, created }, created ? 201 : 200);
    });
    app.get("/api/v1/ledger/devices/jobs/:id/audit", c => {
        const scope = jobScope(c);
        if (scope instanceof Response)
            return scope;
        const job = deviceJob(db, c.req.param("id"));
        if ("machine" in scope && job?.machine !== scope.machine)
            return c.json({ error: "No such job." }, 404);
        return c.json({ audit: jobAudit(db, c.req.param("id")) });
    });
}
