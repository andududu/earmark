import { createHash, randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { AutonomyError } from "./autonomy-store.js";
import { CLAUDE_LAUNCH_MODEL, MODEL_SLUG, effortError, validEffort } from "./launch-defaults.js";
export const AUTONOMY_RUN_STATES = ["reserved", "leased", "dispatching", "delivered", "uncertain", "fenced", "settled", "failed"] as const;
export type AutonomyRunState = typeof AUTONOMY_RUN_STATES[number];
const RUN_TERMINAL = new Set<AutonomyRunState>(["settled", "fenced", "failed"]);
const MANUAL_SLOT_SKEW_MS = 60000;
const RELEASABLE = new Set<AutonomyRunState>(["delivered", "uncertain"]);
export const AUTONOMY_RUN_TRIGGERS = ["schedule", "manual"] as const;
export type AutonomyRunTrigger = typeof AUTONOMY_RUN_TRIGGERS[number];
export type AutonomySchedule = {
    kind: "interval";
    seconds: number;
    anchor: string;
} | {
    kind: "daily";
    timeZone: string;
    hour: number;
    minute: number;
} | {
    kind: "once";
    at: string;
};
export type AutonomyLaunchEffect = {
    harness: "claude-code" | "codex";
    model: string;
    effort: string;
    cwd: string;
    prompt: string;
    agentName: string | null;
    expect: AutonomyLaunchExpectation | null;
};
export type AutonomyLaunchExpectation = {
    knowledgePage: string;
    withinHours: number;
};
export const LAUNCH_DATE_PLACEHOLDERS = ["{{slotDate}}", "{{previousDate}}"] as const;
export const LAUNCH_EFFECT_PROMPT_MAX = 3000;
export type AutonomyJobRevision = {
    schemaVersion: 1;
    jobId: string;
    revision: number;
    title: string;
    goalId: string;
    machineId: number;
    enabled: boolean;
    schedule: AutonomySchedule;
    supervisorAssignmentId: string;
    notifierHandle: string;
    batchLimit: number;
    leaseSeconds: number;
    ownerUserId: number;
    createdAt: string;
    launch: AutonomyLaunchEffect | null;
};
export type CreateAutonomyJob = {
    schemaVersion: 1;
    title: string;
    goalId: string;
    machineId: number;
    schedule: AutonomySchedule;
    supervisorAssignmentId: string;
    notifierHandle: string;
    batchLimit: number;
    leaseSeconds: number;
    launch?: AutonomyLaunchEffect | null;
};
export type ReviseAutonomyJob = {
    schemaVersion: 1;
    expectedRevision: number;
    enabled?: boolean;
    title?: string;
    schedule?: AutonomySchedule;
    supervisorAssignmentId?: string;
    notifierHandle?: string;
    batchLimit?: number;
    leaseSeconds?: number;
    launch?: AutonomyLaunchEffect | null;
};
export function validateLaunchEffect(value: unknown): AutonomyLaunchEffect | null {
    if (value === null || value === undefined)
        return null;
    obj(value, ["harness", "model", "effort", "cwd", "prompt"], ["agentName", "expect"]);
    const harness = value.harness;
    if (harness !== "claude-code" && harness !== "codex")
        fail("invalid_input", "A launch effect needs harness claude-code or codex");
    if (typeof value.model !== "string" || !MODEL_SLUG.test(value.model))
        fail("invalid_input", "Invalid launch model");
    if (harness === "claude-code" && value.model !== CLAUDE_LAUNCH_MODEL)
        fail("invalid_input", `A scheduled Claude launch uses the exact model ${CLAUDE_LAUNCH_MODEL}`);
    if (!validEffort(harness as string, value.effort))
        fail("invalid_input", effortError(harness as string));
    if (typeof value.cwd !== "string" || !value.cwd.startsWith("/") || value.cwd.length > 1024 || /[\x00-\x1f\x7f]/.test(value.cwd))
        fail("invalid_input", "A launch effect needs an absolute working folder");
    if (typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > LAUNCH_EFFECT_PROMPT_MAX)
        fail("invalid_input", `A launch prompt needs 1-${LAUNCH_EFFECT_PROMPT_MAX} characters`);
    const agentName = value.agentName === undefined || value.agentName === null ? null : value.agentName;
    if (agentName !== null && (typeof agentName !== "string" || !agentName.trim() || agentName.length > 60 || /[\x00-\x1f\x7f]/.test(agentName)))
        fail("invalid_input", "Invalid launch agent name");
    let expect: AutonomyLaunchExpectation | null = null;
    if (value.expect !== undefined && value.expect !== null) {
        const e = value.expect;
        obj(e, ["knowledgePage", "withinHours"]);
        const page = e.knowledgePage;
        const sample = typeof page === "string" ? page.replaceAll("{{slotDate}}", "2026-01-02").replaceAll("{{previousDate}}", "2026-01-01") : "";
        if (typeof page !== "string" || page.length > 300 || !sample.endsWith(".md") || sample.includes("{{") ||
            /[\\\x00-\x1f\x7f:]/.test(sample) || sample.split("/").some(part => !part || part.startsWith(".") || part.startsWith("-") || part.trim() !== part))
            fail("invalid_input", "expect.knowledgePage must be a wiki Markdown path, optionally with {{slotDate}} or {{previousDate}}");
        expect = { knowledgePage: page as string, withinHours: bounded(e.withinHours, "expect.withinHours", 1, 48) };
    }
    return { harness: harness as AutonomyLaunchEffect["harness"], model: value.model as string, effort: value.effort as string,
        cwd: value.cwd as string, prompt: value.prompt as string, agentName: agentName as string | null, expect };
}
export type AutonomyRunLease = {
    runId: string;
    owner: string;
    generation: number;
    expiresAt: number;
};
export type AutonomyRun = {
    schemaVersion: 1;
    runId: string;
    jobId: string;
    jobRevision: number;
    machineId: number;
    goalId: string;
    dueSlot: string;
    trigger: AutonomyRunTrigger;
    coalescedSlots: number;
    state: AutonomyRunState;
    leaseOwner: string | null;
    leaseGeneration: number;
    leaseExpiresAt: number | null;
    supervisorAssignmentId: string;
    supervisorGeneration: number | null;
    goalRevision: number | null;
    evidence: unknown;
    evidenceHash: string | null;
    outcome: unknown;
    createdAt: string;
    updatedAt: string;
};
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_INTERVAL_SECONDS = 7 * 86400, MIN_INTERVAL_SECONDS = 60;
const MAX_COALESCE_SCAN = 4096;
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
function obj(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value) || required.some(key => !Object.hasOwn(value, key)) ||
        Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)))
        fail("invalid_input", "Unexpected autonomy job fields");
}
function instant(value: unknown, name: string): number {
    if (typeof value !== "string" || value.length > 40)
        fail("invalid_input", `Invalid ${name}`);
    const ms = Date.parse(value as string);
    if (!Number.isFinite(ms))
        fail("invalid_input", `Invalid ${name}`);
    return ms;
}
function bounded(value: unknown, name: string, min: number, max: number): number {
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
        fail("invalid_input", `Invalid ${name}`);
    return value as number;
}
function identifier(value: unknown, name: string): string {
    if (typeof value !== "string" || !UUID.test(value))
        fail("invalid_input", `Invalid ${name}`);
    return value as string;
}
function agentHandle(value: unknown, name: string): string {
    if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(value))
        fail("invalid_input", `Invalid ${name}`);
    return value as string;
}
function leaseOwner(value: unknown): string {
    if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(value))
        fail("invalid_input", "Invalid lease owner");
    return value as string;
}
export function timeZoneOffsetMs(timeZone: string, utcMs: number): number {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false,
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(utcMs));
    const read = (type: string) => Number(parts.find(part => part.type === type)?.value);
    const wall = new Date(0);
    wall.setUTCFullYear(read("year"), read("month") - 1, read("day"));
    wall.setUTCHours(read("hour") % 24, read("minute"), read("second"), 0);
    return wall.getTime() - utcMs;
}
export type ZonedSlot = {
    ms: number;
    fold: boolean;
    gap: boolean;
};
export function zonedDailySlot(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): ZonedSlot {
    const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
    const before = timeZoneOffsetMs(timeZone, naive - 86400000), after = timeZoneOffsetMs(timeZone, naive + 86400000);
    const matches = (ms: number) => timeZoneOffsetMs(timeZone, ms) === naive - ms;
    const candidates = [...new Set([naive - before, naive - after])].filter(matches).sort((a, b) => a - b);
    if (!candidates.length)
        return { ms: naive - before, fold: false, gap: true };
    return { ms: candidates[0], fold: candidates.length > 1, gap: false };
}
function localDate(timeZone: string, utcMs: number): {
    year: number;
    month: number;
    day: number;
} {
    const shifted = new Date(utcMs + timeZoneOffsetMs(timeZone, utcMs));
    return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}
export function validateSchedule(value: unknown): AutonomySchedule {
    if (!value || typeof value !== "object" || Array.isArray(value))
        fail("invalid_input", "Invalid schedule");
    const kind = (value as Record<string, unknown>).kind;
    if (kind === "interval") {
        obj(value, ["kind", "seconds", "anchor"]);
        const seconds = bounded(value.seconds, "schedule seconds", MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS);
        return { kind: "interval", seconds, anchor: iso(instant(value.anchor, "schedule anchor")) };
    }
    if (kind === "daily") {
        obj(value, ["kind", "timeZone", "hour", "minute"]);
        if (typeof value.timeZone !== "string" || value.timeZone.length > 64)
            fail("invalid_input", "Invalid schedule timeZone");
        const timeZone = value.timeZone as string;
        try {
            new Intl.DateTimeFormat("en-US", { timeZone });
        }
        catch {
            fail("invalid_input", "Daily schedules need an explicit supported IANA time zone");
        }
        return { kind: "daily", timeZone, hour: bounded(value.hour, "schedule hour", 0, 23), minute: bounded(value.minute, "schedule minute", 0, 59) };
    }
    if (kind === "once") {
        obj(value, ["kind", "at"]);
        return { kind: "once", at: iso(instant(value.at, "schedule at")) };
    }
    return fail("invalid_input", "Unsupported schedule kind");
}
export type PlannedSlot = {
    dueSlot: string;
    coalescedSlots: number;
};
export function planDueSlot(schedule: AutonomySchedule, options: {
    lastSlot: string | null;
    now: number;
}): PlannedSlot | null {
    const { now } = options;
    const last = options.lastSlot === null ? null : Date.parse(options.lastSlot);
    if (last !== null && !Number.isFinite(last))
        fail("invalid_input", "Invalid lastSlot");
    if (schedule.kind === "once") {
        const at = Date.parse(schedule.at);
        return now < at || last !== null ? null : { dueSlot: iso(at), coalescedSlots: 0 };
    }
    if (schedule.kind === "interval") {
        const anchor = Date.parse(schedule.anchor), step = schedule.seconds * 1000;
        if (now < anchor)
            return null;
        const index = Math.floor((now - anchor) / step), dueMs = anchor + index * step;
        if (last === null)
            return { dueSlot: iso(dueMs), coalescedSlots: 0 };
        if (dueMs <= last)
            return null;
        const lastIndex = Math.floor((last - anchor) / step);
        return { dueSlot: iso(dueMs), coalescedSlots: Math.max(0, Math.min(index - lastIndex - 1, MAX_COALESCE_SCAN)) };
    }
    const { timeZone, hour, minute } = schedule;
    let { year, month, day } = localDate(timeZone, now), due: number | null = null;
    for (let scan = 0; scan < 3 && due === null; scan++) {
        const slot = zonedDailySlot(timeZone, year, month, day, hour, minute);
        if (slot.ms <= now) {
            due = slot.ms;
            break;
        }
        const previous = new Date(Date.UTC(year, month - 1, day) - 86400000);
        year = previous.getUTCFullYear();
        month = previous.getUTCMonth() + 1;
        day = previous.getUTCDate();
    }
    if (due === null || (last !== null && due <= last))
        return null;
    if (last === null)
        return { dueSlot: iso(due), coalescedSlots: 0 };
    let coalesced = 0, cursor = new Date(Date.UTC(year, month - 1, day));
    for (let scan = 0; scan < MAX_COALESCE_SCAN; scan++) {
        cursor = new Date(cursor.getTime() - 86400000);
        const slot = zonedDailySlot(timeZone, cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, cursor.getUTCDate(), hour, minute);
        if (slot.ms <= last)
            break;
        coalesced++;
    }
    return { dueSlot: iso(due), coalescedSlots: coalesced };
}
export class AutonomyJobStore {
    constructor(private db: DB) {
        if (db.readonly)
            return;
        db.exec(`CREATE TABLE IF NOT EXISTS autonomy_jobs (
      job_id TEXT PRIMARY KEY, current_revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS autonomy_job_revisions (
      job_id TEXT NOT NULL REFERENCES autonomy_jobs(job_id), revision INTEGER NOT NULL,
      title TEXT NOT NULL, goal_id TEXT NOT NULL, machine_id INTEGER NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), schedule_json TEXT NOT NULL,
      supervisor_assignment_id TEXT NOT NULL, notifier_handle TEXT NOT NULL, batch_limit INTEGER NOT NULL, lease_seconds INTEGER NOT NULL,
      owner_user_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id,revision)
    );
    CREATE INDEX IF NOT EXISTS autonomy_job_revisions_machine ON autonomy_job_revisions(machine_id,job_id);
    CREATE TABLE IF NOT EXISTS autonomy_job_runs (
      run_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES autonomy_jobs(job_id), job_revision INTEGER NOT NULL,
      machine_id INTEGER NOT NULL, goal_id TEXT NOT NULL, due_slot TEXT NOT NULL, trigger TEXT NOT NULL,
      coalesced_slots INTEGER NOT NULL, state TEXT NOT NULL, lease_owner TEXT, lease_generation INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER, supervisor_assignment_id TEXT NOT NULL, supervisor_generation INTEGER,
      goal_revision INTEGER, evidence_json TEXT, evidence_hash TEXT, outcome_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(job_id,due_slot), FOREIGN KEY(job_id,job_revision) REFERENCES autonomy_job_revisions(job_id,revision)
    );
    CREATE INDEX IF NOT EXISTS autonomy_job_runs_open ON autonomy_job_runs(machine_id,state,run_id);
    CREATE TABLE IF NOT EXISTS autonomy_run_launches (
      run_id TEXT PRIMARY KEY REFERENCES autonomy_job_runs(run_id), launch_id INTEGER NOT NULL UNIQUE, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS autonomy_run_events (
      run_id TEXT NOT NULL REFERENCES autonomy_job_runs(run_id), sequence INTEGER NOT NULL,
      state TEXT NOT NULL, lease_generation INTEGER NOT NULL, detail_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(run_id,sequence)
    );`);
        if (!(db.prepare("PRAGMA table_info(autonomy_job_revisions)").all() as Array<{
            name: string;
        }>).some(col => col.name === "launch_json"))
            db.exec("ALTER TABLE autonomy_job_revisions ADD COLUMN launch_json TEXT");
        for (const table of ["autonomy_job_revisions", "autonomy_run_events"]) {
            for (const operation of ["UPDATE", "DELETE"])
                db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation.toLowerCase()}
        BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Autonomy job history is append-only'); END`);
        }
    }
    private jobRow(row: Record<string, any>): AutonomyJobRevision {
        return { schemaVersion: 1, jobId: row.job_id, revision: row.revision, title: row.title, goalId: row.goal_id,
            machineId: row.machine_id, enabled: row.enabled === 1, schedule: JSON.parse(row.schedule_json),
            supervisorAssignmentId: row.supervisor_assignment_id, notifierHandle: row.notifier_handle,
            batchLimit: row.batch_limit, leaseSeconds: row.lease_seconds, ownerUserId: row.owner_user_id, createdAt: row.created_at,
            launch: row.launch_json ? JSON.parse(row.launch_json) : null };
    }
    getJob(jobId: string): AutonomyJobRevision | null {
        identifier(jobId, "jobId");
        const row = this.db.prepare(`SELECT r.* FROM autonomy_jobs j JOIN autonomy_job_revisions r
      ON r.job_id=j.job_id AND r.revision=j.current_revision WHERE j.job_id=?`).get(jobId) as Record<string, any> | undefined;
        return row ? this.jobRow(row) : null;
    }
    listJobs(options: {
        machineId?: number;
        goalId?: string;
        enabledOnly?: boolean;
    } = {}): AutonomyJobRevision[] {
        const where: string[] = [], args: unknown[] = [];
        if (options.machineId !== undefined) {
            where.push("r.machine_id=?");
            args.push(bounded(options.machineId, "machineId", 1, Number.MAX_SAFE_INTEGER));
        }
        if (options.goalId !== undefined) {
            where.push("r.goal_id=?");
            args.push(identifier(options.goalId, "goalId"));
        }
        if (options.enabledOnly)
            where.push("r.enabled=1");
        return (this.db.prepare(`SELECT r.* FROM autonomy_jobs j JOIN autonomy_job_revisions r
      ON r.job_id=j.job_id AND r.revision=j.current_revision ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY r.job_id LIMIT 200`).all(...args) as Record<string, any>[]).map(row => this.jobRow(row));
    }
    readJobHistory(jobId: string, limit = 20): AutonomyJobRevision[] {
        identifier(jobId, "jobId");
        bounded(limit, "history limit", 1, 100);
        return (this.db.prepare("SELECT * FROM autonomy_job_revisions WHERE job_id=? ORDER BY revision DESC LIMIT ?")
            .all(jobId, limit) as Record<string, any>[]).map(row => this.jobRow(row));
    }
    createJob(ownerUserId: number, input: CreateAutonomyJob): AutonomyJobRevision {
        bounded(ownerUserId, "owner userId", 1, Number.MAX_SAFE_INTEGER);
        obj(input, ["schemaVersion", "title", "goalId", "machineId", "schedule", "supervisorAssignmentId", "notifierHandle", "batchLimit", "leaseSeconds"], ["launch"]);
        if (input.schemaVersion !== 1)
            fail("invalid_input", "Unsupported autonomy job schema version");
        if (typeof input.title !== "string" || !input.title.length || input.title.length > 256 || /[\x00-\x1f\x7f]/.test(input.title))
            fail("invalid_input", "Invalid job title");
        const jobId = randomUUID(), now = new Date().toISOString(), schedule = validateSchedule(input.schedule);
        const goalId = identifier(input.goalId, "goalId"), supervisor = identifier(input.supervisorAssignmentId, "supervisorAssignmentId");
        const notifier = agentHandle(input.notifierHandle, "notifierHandle");
        const machineId = bounded(input.machineId, "machineId", 1, Number.MAX_SAFE_INTEGER);
        const batchLimit = bounded(input.batchLimit, "batchLimit", 1, 25), leaseSeconds = bounded(input.leaseSeconds, "leaseSeconds", 60, 3600);
        const launch = validateLaunchEffect(input.launch);
        return this.db.transaction(() => {
            this.db.prepare("INSERT INTO autonomy_jobs(job_id,current_revision) VALUES (?,1)").run(jobId);
            this.insertRevision({ jobId, revision: 1, title: input.title, goalId, machineId, enabled: false, schedule, supervisorAssignmentId: supervisor,
                notifierHandle: notifier, batchLimit, leaseSeconds, ownerUserId, createdAt: now, launch });
            return this.getJob(jobId)!;
        })();
    }
    reviseJob(ownerUserId: number, jobId: string, input: ReviseAutonomyJob): AutonomyJobRevision {
        bounded(ownerUserId, "owner userId", 1, Number.MAX_SAFE_INTEGER);
        identifier(jobId, "jobId");
        obj(input, ["schemaVersion", "expectedRevision"], ["enabled", "title", "schedule", "supervisorAssignmentId", "notifierHandle", "batchLimit", "leaseSeconds", "launch"]);
        if (input.schemaVersion !== 1)
            fail("invalid_input", "Unsupported autonomy job schema version");
        bounded(input.expectedRevision, "expectedRevision", 1, Number.MAX_SAFE_INTEGER);
        if (input.enabled !== undefined && typeof input.enabled !== "boolean")
            fail("invalid_input", "Invalid enabled flag");
        return this.db.transaction(() => {
            const job = this.getJob(jobId) ?? fail("not_found", "Job not found");
            if (job.revision !== input.expectedRevision)
                fail("conflict", "Job revision changed");
            const next: AutonomyJobRevision = { ...job, revision: job.revision + 1, createdAt: new Date().toISOString(), ownerUserId,
                enabled: input.enabled ?? job.enabled,
                title: input.title === undefined ? job.title : String(input.title).slice(0, 256),
                schedule: input.schedule === undefined ? job.schedule : validateSchedule(input.schedule),
                supervisorAssignmentId: input.supervisorAssignmentId === undefined ? job.supervisorAssignmentId : identifier(input.supervisorAssignmentId, "supervisorAssignmentId"),
                notifierHandle: input.notifierHandle === undefined ? job.notifierHandle : agentHandle(input.notifierHandle, "notifierHandle"),
                batchLimit: input.batchLimit === undefined ? job.batchLimit : bounded(input.batchLimit, "batchLimit", 1, 25),
                leaseSeconds: input.leaseSeconds === undefined ? job.leaseSeconds : bounded(input.leaseSeconds, "leaseSeconds", 60, 3600),
                launch: input.launch === undefined ? job.launch : validateLaunchEffect(input.launch) };
            if (input.title !== undefined && (typeof input.title !== "string" || !input.title.length || /[\x00-\x1f\x7f]/.test(input.title)))
                fail("invalid_input", "Invalid job title");
            this.insertRevision(next);
            if (this.db.prepare("UPDATE autonomy_jobs SET current_revision=? WHERE job_id=? AND current_revision=?")
                .run(next.revision, jobId, job.revision).changes !== 1)
                fail("conflict", "Job revision changed");
            return this.getJob(jobId)!;
        })();
    }
    private insertRevision(r: Omit<AutonomyJobRevision, "schemaVersion">) {
        this.db.prepare(`INSERT INTO autonomy_job_revisions(job_id,revision,title,goal_id,machine_id,enabled,schedule_json,supervisor_assignment_id,
      notifier_handle,batch_limit,lease_seconds,owner_user_id,created_at,launch_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(r.jobId, r.revision, r.title, r.goalId, r.machineId, r.enabled ? 1 : 0, JSON.stringify(r.schedule), r.supervisorAssignmentId, r.notifierHandle, r.batchLimit, r.leaseSeconds, r.ownerUserId, r.createdAt, r.launch ? JSON.stringify(r.launch) : null);
    }
    private runRow(row: Record<string, any>): AutonomyRun {
        return { schemaVersion: 1, runId: row.run_id, jobId: row.job_id, jobRevision: row.job_revision, machineId: row.machine_id,
            goalId: row.goal_id, dueSlot: row.due_slot, trigger: row.trigger, coalescedSlots: row.coalesced_slots, state: row.state,
            leaseOwner: row.lease_owner, leaseGeneration: row.lease_generation, leaseExpiresAt: row.lease_expires_at,
            supervisorAssignmentId: row.supervisor_assignment_id, supervisorGeneration: row.supervisor_generation,
            goalRevision: row.goal_revision, evidence: row.evidence_json === null ? null : JSON.parse(row.evidence_json),
            evidenceHash: row.evidence_hash, outcome: row.outcome_json === null ? null : JSON.parse(row.outcome_json),
            createdAt: row.created_at, updatedAt: row.updated_at };
    }
    getRun(runId: string): AutonomyRun | null {
        identifier(runId, "runId");
        const row = this.db.prepare("SELECT * FROM autonomy_job_runs WHERE run_id=?").get(runId) as Record<string, any> | undefined;
        return row ? this.runRow(row) : null;
    }
    listRuns(options: {
        jobId?: string;
        machineId?: number;
        states?: AutonomyRunState[];
        limit?: number;
    } = {}): AutonomyRun[] {
        const where: string[] = [], args: unknown[] = [];
        if (options.jobId !== undefined) {
            where.push("job_id=?");
            args.push(identifier(options.jobId, "jobId"));
        }
        if (options.machineId !== undefined) {
            where.push("machine_id=?");
            args.push(bounded(options.machineId, "machineId", 1, Number.MAX_SAFE_INTEGER));
        }
        if (options.states?.length) {
            for (const state of options.states)
                if (!AUTONOMY_RUN_STATES.includes(state))
                    fail("invalid_input", "Unknown run state");
            where.push(`state IN (${options.states.map(() => "?").join(",")})`);
            args.push(...options.states);
        }
        const limit = bounded(Object.hasOwn(options, "limit") && options.limit !== undefined ? options.limit : 50, "limit", 1, 200);
        return (this.db.prepare(`SELECT * FROM autonomy_job_runs ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY due_slot DESC, run_id LIMIT ?`).all(...args, limit) as Record<string, any>[]).map(row => this.runRow(row));
    }
    readRunEvents(runId: string, limit = 50): Array<{
        sequence: number;
        state: string;
        leaseGeneration: number;
        detail: unknown;
        createdAt: string;
    }> {
        identifier(runId, "runId");
        bounded(limit, "limit", 1, 200);
        return (this.db.prepare("SELECT * FROM autonomy_run_events WHERE run_id=? ORDER BY sequence DESC LIMIT ?").all(runId, limit) as Record<string, any>[])
            .map(row => ({ sequence: row.sequence, state: row.state, leaseGeneration: row.lease_generation, detail: JSON.parse(row.detail_json), createdAt: row.created_at }));
    }
    private appendEvent(runId: string, state: string, leaseGeneration: number, detail: unknown, now: string) {
        const next = (this.db.prepare("SELECT COALESCE(MAX(sequence),0) n FROM autonomy_run_events WHERE run_id=?").get(runId) as {
            n: number;
        }).n + 1;
        this.db.prepare("INSERT INTO autonomy_run_events VALUES (?,?,?,?,?,?)").run(runId, next, state, leaseGeneration, JSON.stringify(detail ?? null), now);
    }
    lastReservedSlot(jobId: string): string | null {
        identifier(jobId, "jobId");
        return (this.db.prepare("SELECT MAX(due_slot) slot FROM autonomy_job_runs WHERE job_id=?").get(jobId) as {
            slot: string | null;
        }).slot;
    }
    reserveDueRun(jobId: string, options: {
        now: number;
        trigger?: AutonomyRunTrigger;
        manualSlot?: string;
    }): AutonomyRun | null {
        identifier(jobId, "jobId");
        const trigger = options.trigger ?? "schedule";
        if (!AUTONOMY_RUN_TRIGGERS.includes(trigger))
            fail("invalid_input", "Unknown run trigger");
        return this.db.transaction(() => {
            const job = this.getJob(jobId) ?? fail("not_found", "Job not found");
            let planned: PlannedSlot | null;
            if (trigger === "manual") {
                const slotMs = options.manualSlot === undefined ? options.now : instant(options.manualSlot, "manualSlot");
                if (slotMs > options.now + MANUAL_SLOT_SKEW_MS)
                    fail("invalid_input", "A manual run cannot be reserved for a future slot.");
                planned = { dueSlot: iso(slotMs), coalescedSlots: 0 };
            }
            else {
                if (!job.enabled)
                    return null;
                planned = planDueSlot(job.schedule, { lastSlot: this.lastReservedSlot(jobId), now: options.now });
            }
            if (!planned)
                return null;
            if (this.db.prepare("SELECT 1 FROM autonomy_job_runs WHERE job_id=? AND due_slot=?").get(jobId, planned.dueSlot))
                return null;
            const runId = randomUUID(), now = iso(options.now);
            this.db.prepare(`INSERT INTO autonomy_job_runs(run_id,job_id,job_revision,machine_id,goal_id,due_slot,trigger,coalesced_slots,
        state,lease_owner,lease_generation,lease_expires_at,supervisor_assignment_id,supervisor_generation,goal_revision,
        evidence_json,evidence_hash,outcome_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'reserved',NULL,0,NULL,?,NULL,NULL,NULL,NULL,NULL,?,?)`)
                .run(runId, jobId, job.revision, job.machineId, job.goalId, planned.dueSlot, trigger, planned.coalescedSlots, job.supervisorAssignmentId, now, now);
            this.appendEvent(runId, "reserved", 0, { trigger, coalescedSlots: planned.coalescedSlots, jobRevision: job.revision }, now);
            return this.getRun(runId)!;
        }).immediate();
    }
    acquireRunLease(runId: string, owner: string, ttlSeconds: number, now: number): AutonomyRunLease | null {
        identifier(runId, "runId");
        leaseOwner(owner);
        bounded(ttlSeconds, "ttlSeconds", 10, 3600);
        return this.db.transaction(() => {
            const run = this.getRun(runId) ?? fail("not_found", "Run not found");
            if (RUN_TERMINAL.has(run.state))
                return null;
            if (run.leaseOwner !== null && run.leaseOwner !== owner && run.leaseExpiresAt !== null && run.leaseExpiresAt > now)
                return null;
            const generation = run.leaseGeneration + 1, expiresAt = now + ttlSeconds * 1000;
            if (this.db.prepare("UPDATE autonomy_job_runs SET lease_owner=?,lease_generation=?,lease_expires_at=?,state=CASE WHEN state='reserved' THEN 'leased' ELSE state END,updated_at=? WHERE run_id=? AND lease_generation=?")
                .run(owner, generation, expiresAt, iso(now), runId, run.leaseGeneration).changes !== 1)
                return null;
            this.appendEvent(runId, "leased", generation, { owner, expiresAt }, iso(now));
            return { runId, owner, generation, expiresAt };
        }).immediate();
    }
    renewRunLease(lease: AutonomyRunLease, ttlSeconds: number, now: number): AutonomyRunLease | null {
        bounded(ttlSeconds, "ttlSeconds", 10, 3600);
        const expiresAt = now + ttlSeconds * 1000;
        const changed = this.db.prepare(`UPDATE autonomy_job_runs SET lease_expires_at=?,updated_at=? WHERE run_id=? AND lease_owner=?
      AND lease_generation=? AND lease_expires_at>? AND state NOT IN ('settled','fenced','failed')`)
            .run(expiresAt, iso(now), lease.runId, lease.owner, lease.generation, now).changes;
        return changed === 1 ? { ...lease, expiresAt } : null;
    }
    advanceRun(lease: AutonomyRunLease, patch: {
        state: AutonomyRunState;
        detail?: unknown;
        supervisorGeneration?: number;
        goalRevision?: number;
        evidence?: unknown;
        outcome?: unknown;
    }, now: number): AutonomyRun {
        if (!AUTONOMY_RUN_STATES.includes(patch.state))
            fail("invalid_input", "Unknown run state");
        return this.db.transaction(() => {
            const run = this.getRun(lease.runId) ?? fail("not_found", "Run not found");
            if (run.leaseOwner !== lease.owner || run.leaseGeneration !== lease.generation)
                fail("fenced", "Run lease was taken over");
            if (run.leaseExpiresAt === null || run.leaseExpiresAt <= now)
                fail("fenced", "Run lease expired");
            if (RUN_TERMINAL.has(run.state))
                fail("fenced", "Run already settled");
            const evidenceJson = patch.evidence === undefined ? null : JSON.stringify(patch.evidence);
            const changed = this.db.prepare(`UPDATE autonomy_job_runs SET state=?,updated_at=?,
        supervisor_generation=COALESCE(?,supervisor_generation), goal_revision=COALESCE(?,goal_revision),
        evidence_json=COALESCE(?,evidence_json), evidence_hash=COALESCE(?,evidence_hash),
        outcome_json=COALESCE(?,outcome_json) WHERE run_id=? AND lease_owner=? AND lease_generation=?`)
                .run(patch.state, iso(now), patch.supervisorGeneration ?? null, patch.goalRevision ?? null, evidenceJson, evidenceJson === null ? null : sha(evidenceJson), patch.outcome === undefined ? null : JSON.stringify(patch.outcome), lease.runId, lease.owner, lease.generation).changes;
            if (changed !== 1)
                fail("fenced", "Run lease was taken over");
            this.appendEvent(lease.runId, patch.state, lease.generation, patch.detail ?? null, iso(now));
            return this.getRun(lease.runId)!;
        }).immediate();
    }
    settleRunWithFindings(runId: string, input: {
        supervisorAssignmentId: string;
        supervisorGeneration: number;
        findings: unknown;
        now: number;
    }): AutonomyRun {
        identifier(runId, "runId");
        identifier(input.supervisorAssignmentId, "supervisorAssignmentId");
        bounded(input.supervisorGeneration, "supervisorGeneration", 1, Number.MAX_SAFE_INTEGER);
        return this.db.transaction(() => {
            const run = this.getRun(runId) ?? fail("not_found", "Run not found");
            if (run.supervisorAssignmentId !== input.supervisorAssignmentId)
                fail("forbidden", "This run belongs to another supervisor");
            if (run.supervisorGeneration !== null && run.supervisorGeneration !== input.supervisorGeneration)
                fail("fenced", "The supervisor binding generation changed after this run was dispatched");
            if (RUN_TERMINAL.has(run.state))
                fail("conflict", "Run already settled");
            if (run.state !== "delivered" && run.state !== "uncertain")
                fail("conflict", `A ${run.state} run has not been delivered yet`);
            const now = iso(input.now);
            const outcome = { ...(run.outcome as Record<string, unknown> | null ?? {}), findings: input.findings, settledFrom: run.state };
            if (this.db.prepare("UPDATE autonomy_job_runs SET state='settled',outcome_json=?,updated_at=? WHERE run_id=? AND state=?")
                .run(JSON.stringify(outcome), now, runId, run.state).changes !== 1)
                fail("conflict", "Run changed while settling");
            this.appendEvent(runId, "settled", run.leaseGeneration, { by: "supervisor_findings", previous: run.state }, now);
            return this.getRun(runId)!;
        }).immediate();
    }
    releaseStrandedRun(runId: string, input: {
        expectedState: AutonomyRunState;
        expectedLeaseGeneration: number;
        expectedEvidenceHash: string | null;
        reason: string;
        releasedByUser: number;
        now: number;
    }): AutonomyRun {
        identifier(runId, "runId");
        bounded(input.releasedByUser, "releasedByUser", 1, Number.MAX_SAFE_INTEGER);
        if (!RELEASABLE.has(input.expectedState))
            fail("invalid_input", "Only a delivered or uncertain run can be released");
        if (!Number.isSafeInteger(input.expectedLeaseGeneration) || input.expectedLeaseGeneration < 0)
            fail("invalid_input", "Invalid expectedLeaseGeneration");
        if (input.expectedEvidenceHash !== null && !/^[a-f0-9]{64}$/.test(input.expectedEvidenceHash))
            fail("invalid_input", "Invalid expectedEvidenceHash");
        if (typeof input.reason !== "string" || !/^[a-z0-9_:]{1,80}$/.test(input.reason))
            fail("invalid_input", "Invalid release reason");
        return this.db.transaction(() => {
            const run = this.getRun(runId) ?? fail("not_found", "Run not found");
            if (!RELEASABLE.has(run.state))
                fail("conflict", `A ${run.state} run cannot be released`);
            if (run.state !== input.expectedState || run.leaseGeneration !== input.expectedLeaseGeneration ||
                (run.evidenceHash ?? null) !== input.expectedEvidenceHash)
                fail("conflict", "The run changed since it was read");
            const now = iso(input.now);
            const outcome = { ...(run.outcome as Record<string, unknown> | null ?? {}),
                released: { reason: input.reason, byUser: input.releasedByUser, at: now, from: run.state,
                    findings: "none_recorded", goalAcceptance: "not_claimed" } };
            const changed = this.db.prepare(`UPDATE autonomy_job_runs SET state='fenced',outcome_json=?,updated_at=?
        WHERE run_id=? AND state=? AND lease_generation=? AND evidence_hash IS ?`)
                .run(JSON.stringify(outcome), now, runId, input.expectedState, input.expectedLeaseGeneration, input.expectedEvidenceHash).changes;
            if (changed !== 1)
                fail("conflict", "The run changed while it was being released");
            this.appendEvent(runId, "fenced", run.leaseGeneration, { released: true, reason: input.reason, byUser: input.releasedByUser }, now);
            return this.getRun(runId)!;
        }).immediate();
    }
    closeLaunchRun(runId: string, input: {
        state: "settled" | "failed" | "fenced";
        detail: Record<string, unknown>;
        now: number;
    }): AutonomyRun | null {
        identifier(runId, "runId");
        return this.db.transaction(() => {
            const run = this.getRun(runId) ?? fail("not_found", "Run not found");
            if (run.state !== "delivered")
                return null;
            const now = iso(input.now), outcome = { ...(run.outcome as Record<string, unknown> | null ?? {}), closed: { ...input.detail, state: input.state, at: now } };
            if (this.db.prepare("UPDATE autonomy_job_runs SET state=?,outcome_json=?,updated_at=? WHERE run_id=? AND state='delivered'")
                .run(input.state, JSON.stringify(outcome), now, runId).changes !== 1)
                return null;
            this.appendEvent(runId, input.state, run.leaseGeneration, { by: "launch_observed", ...input.detail }, now);
            return this.getRun(runId)!;
        }).immediate();
    }
    recordLaunchStarted(runId: string, input: {
        tmuxTarget: string | null;
        paneId: string | null;
        now: number;
    }): boolean {
        identifier(runId, "runId");
        return this.db.transaction(() => {
            const run = this.getRun(runId) ?? fail("not_found", "Run not found");
            if (run.state !== "delivered")
                return false;
            const outcome = run.outcome as {
                launch?: Record<string, unknown>;
            } | null ?? {};
            if (outcome.launch?.startedAt)
                return false;
            const now = iso(input.now), next = { ...outcome, launch: { ...(outcome.launch ?? {}), startedAt: now, tmuxTarget: input.tmuxTarget, paneId: input.paneId } };
            if (this.db.prepare("UPDATE autonomy_job_runs SET outcome_json=?,updated_at=? WHERE run_id=? AND state='delivered'")
                .run(JSON.stringify(next), now, runId).changes !== 1)
                return false;
            this.appendEvent(runId, "delivered", run.leaseGeneration, { by: "launch_observed", launchStatus: "launched", tmuxTarget: input.tmuxTarget }, now);
            return true;
        }).immediate();
    }
    expireRunLeases(now: number, machineId?: number): string[] {
        const rows = this.db.prepare(`SELECT run_id FROM autonomy_job_runs WHERE lease_expires_at IS NOT NULL AND lease_expires_at<=?
      AND state IN ('leased','dispatching') ${machineId === undefined ? "" : "AND machine_id=?"} ORDER BY run_id LIMIT 100`)
            .all(...(machineId === undefined ? [now] : [now, machineId])) as {
            run_id: string;
        }[];
        return this.db.transaction(() => rows.flatMap(({ run_id }) => {
            const run = this.getRun(run_id)!;
            const next: AutonomyRunState = run.state === "dispatching" ? "uncertain" : "reserved";
            const changed = this.db.prepare("UPDATE autonomy_job_runs SET state=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE run_id=? AND lease_generation=? AND state=?")
                .run(next, iso(now), run_id, run.leaseGeneration, run.state).changes;
            if (!changed)
                return [];
            this.appendEvent(run_id, next, run.leaseGeneration, { reason: "lease_expired", previous: run.state }, iso(now));
            return [run_id];
        }))();
    }
}
