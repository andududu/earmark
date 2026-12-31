import fs from "node:fs";
import { CONFIG_PATH } from "./config.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import type { EarmarkConfig } from "./types.js";
import { planDueSlot, validateSchedule, type AutonomySchedule } from "./autonomy-jobs.js";
import { parseJobHours, type JobHours } from "./job-hours.js";
import { parseJobPrelaunch, type JobPrelaunch } from "./job-prelaunch.js";
import { AUTO_EFFORT, MODEL_SLUG, resolveModelAlias, systemPromptError, validEffort, effortError } from "./launch-defaults.js";
import { annotateAgentModels } from "./agent-model.js";
import { recordMessage } from "./team-space.js";
import { credentialShaped } from "./wiki-upkeep.js";
import { queuePlatformWake } from "./wake-requests.js";
import { deviceTask, FINAL_STATES, queueDeviceTask, skipDeviceTask, type DeviceTask } from "./device-tasks.js";
export interface HarnessSpec {
    harness: "claude-code" | "codex";
    model: string;
    effort: string;
}
export interface AgentSpec {
    mode: "fresh" | "resume";
    harness: "claude-code" | "codex";
    model: string;
    effort: string;
    cwd: string;
    fallback?: HarnessSpec | null;
    prompt: string;
    system_prompt: string | null;
    agent_name: string;
    report_to: string | null;
    notify_siteowner: boolean;
    keep_handle?: boolean;
    hours?: JobHours | null;
    prelaunch?: JobPrelaunch | null;
}
export const AGENT_PROMPT_MAX = 3500;
export interface DeviceJob {
    id: string;
    name: string;
    machine: string;
    description: string;
    argv: string[];
    cwd: string | null;
    kind: "command" | "agent";
    agent: AgentSpec | null;
    agent_session: {
        session_uuid: string;
        session_id: string | null;
    } | null;
    schedule: AutonomySchedule;
    timeout_s: number;
    enabled: boolean;
    notify: string | null;
    owner: string;
    notify_on: "failure" | "terminal";
    notify_terminal_since: string | null;
    revision: number;
    created_by: string;
    created_at: string;
    updated_at: string;
    last_slot: string | null;
    skipped_runs: number;
    catch_up: "skip" | "once";
}
type Row = Omit<DeviceJob, "argv" | "schedule" | "enabled" | "agent" | "agent_session"> & {
    argv_json: string;
    schedule_json: string;
    enabled: number;
    agent_json: string | null;
    agent_session_uuid: string | null;
};
const REFUSAL_ALERT_SENDER = "device-job-alerts";
const REFUSAL_ALERT_PURPOSE = "One-time device job refusal alerts v1";
const REFUSAL_ALERT_SINCE = "device_job_refusal_alerts_since";
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ADDRESS = /^(human|[a-z0-9][a-z0-9._-]{0,63}|(project|channel|machine):[A-Za-z0-9._-]{1,64})$/;
export const MAX_TIMEOUT_S = 6 * 3600;
export function initDeviceJobs(db: DB): void {
    db.exec("CREATE TABLE IF NOT EXISTS device_job_run_switches (task_id INTEGER PRIMARY KEY, switch_id INTEGER NOT NULL)");
    db.exec(`CREATE TABLE IF NOT EXISTS device_jobs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, machine TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    argv_json TEXT NOT NULL, cwd TEXT, schedule_json TEXT NOT NULL, timeout_s INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0, notify TEXT, notify_on TEXT NOT NULL DEFAULT 'failure', notify_terminal_since TEXT,
    owner TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    last_slot TEXT, skipped_runs INTEGER NOT NULL DEFAULT 0,
    UNIQUE(machine, name));
  CREATE TABLE IF NOT EXISTS device_job_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, revision INTEGER, detail_json TEXT);
  CREATE INDEX IF NOT EXISTS device_job_audit_job ON device_job_audit(job_id, id);

  CREATE TABLE IF NOT EXISTS device_job_switches (
    machine TEXT PRIMARY KEY, enabled INTEGER NOT NULL, killed INTEGER NOT NULL, reported_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS device_harness_fallback (
    machine TEXT PRIMARY KEY, enabled INTEGER NOT NULL, since TEXT NOT NULL, until TEXT, reason TEXT NOT NULL, set_by TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS device_harness_fallback_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS device_job_sessions (
    job_id TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL, PRIMARY KEY(job_id,harness));
  CREATE TABLE IF NOT EXISTS device_job_dispatches (
    task_id INTEGER PRIMARY KEY, job_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS device_job_stuck_notes (
    job_id TEXT NOT NULL, launch_id INTEGER NOT NULL, message_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id,launch_id));
  CREATE TABLE IF NOT EXISTS device_job_terminal_notes (
    task_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS device_job_refusal_notes (
    task_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL);`);
    db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES (?,?)").run(REFUSAL_ALERT_SINCE, new Date().toISOString());
    for (const column of ["kind TEXT NOT NULL DEFAULT 'command'", "agent_json TEXT", "agent_session_uuid TEXT", "catch_up TEXT NOT NULL DEFAULT 'skip'",
        "notify_on TEXT NOT NULL DEFAULT 'failure'", "notify_terminal_since TEXT"])
        try {
            db.exec(`ALTER TABLE device_jobs ADD COLUMN ${column}`);
        }
        catch { }
}
export type JobAction = "create" | "edit" | "enable" | "disable" | "run" | "delete";
export function auditJob(db: DB, jobId: string, actor: string, action: JobAction, revision: number | null, detail: unknown = null, now = Date.now()): void {
    db.prepare("INSERT INTO device_job_audit(job_id,at,actor,action,revision,detail_json) VALUES (?,?,?,?,?,?)")
        .run(jobId, new Date(now).toISOString(), actor, action, revision, detail === null ? null : JSON.stringify(detail));
}
export function jobAudit(db: DB, jobId: string, limit = 100) {
    return (db.prepare("SELECT at,actor,action,revision,detail_json FROM device_job_audit WHERE job_id=? ORDER BY id DESC LIMIT ?").all(jobId, limit) as {
        at: string;
        actor: string;
        action: string;
        revision: number | null;
        detail_json: string | null;
    }[])
        .map(({ detail_json, ...row }) => ({ ...row, detail: detail_json ? JSON.parse(detail_json) : null }));
}
export function recordJobSwitch(db: DB, machine: string, state: {
    enabled: boolean;
    killed: boolean;
}, now = Date.now()): void {
    db.prepare(`INSERT INTO device_job_switches(machine,enabled,killed,reported_at) VALUES (?,?,?,?)
    ON CONFLICT(machine) DO UPDATE SET enabled=excluded.enabled,killed=excluded.killed,reported_at=excluded.reported_at`)
        .run(machine, state.enabled ? 1 : 0, state.killed ? 1 : 0, new Date(now).toISOString());
}
export function jobSwitch(db: DB, machine: string): {
    enabled: boolean;
    killed: boolean;
    reported_at: string;
} | null {
    const row = db.prepare("SELECT enabled,killed,reported_at FROM device_job_switches WHERE machine=?").get(machine) as {
        enabled: number;
        killed: number;
        reported_at: string;
    } | undefined;
    return row ? { enabled: row.enabled === 1, killed: row.killed === 1, reported_at: row.reported_at } : null;
}
const view = (row: Row | undefined, db?: DB): DeviceJob | null => {
    if (!row)
        return null;
    const { argv_json, schedule_json, agent_json, agent_session_uuid, ...rest } = row;
    const agent = agent_json ? JSON.parse(agent_json) as AgentSpec : null;
    return { ...rest, argv: JSON.parse(argv_json), schedule: JSON.parse(schedule_json), enabled: row.enabled === 1, agent,
        agent_session: agent && agent_session_uuid ? { session_uuid: agent_session_uuid,
            session_id: db ? recordedSession(db, row.machine, agent.harness, agent_session_uuid) : null } : null };
};
function recordedSession(db: DB, machine: string, harness: string, uuid: string): string | null {
    const row = db.prepare("SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=? AND s.harness=? AND s.session_uuid=?")
        .get(machine, harness, uuid) as {
        id: string;
    } | undefined;
    return row?.id ?? null;
}
export type PostingReminders = NonNullable<EarmarkConfig["deviceJobs"]>["postingReminders"];
const REMINDER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function validReminderPins(pins: NonNullable<PostingReminders>): boolean {
    const { policy } = pins;
    if (!policy || typeof pins.directory !== "string" || !path.isAbsolute(pins.directory) ||
        typeof pins.recipient !== "string" || !pins.recipient.trim() ||
        typeof policy.script !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.py$/.test(policy.script) ||
        typeof policy.timeZone !== "string" || !policy.timeZone || policy.timeZone.length > 64)
        return false;
    for (const key of ["m1", "m2"] as const) {
        const entry = policy[key];
        if (typeof pins[key] !== "string" || !REMINDER_ID.test(pins[key]) ||
            typeof entry?.name !== "string" || !NAME.test(entry.name) ||
            !Number.isInteger(entry.hour) || entry.hour < 0 || entry.hour > 23)
            return false;
    }
    return pins.m1 !== pins.m2 && policy.m1.name !== policy.m2.name && policy.m1.hour !== policy.m2.hour;
}
export function isPostingReminder(db: DB, pins: PostingReminders, machine: string, id: string, slot: string): boolean {
    return false;
}
export function deviceJob(db: DB, id: string): DeviceJob | null {
    return view(db.prepare("SELECT * FROM device_jobs WHERE id=?").get(id) as Row | undefined, db);
}
export function listDeviceJobs(db: DB, machine?: string): DeviceJob[] {
    return ((machine ? db.prepare("SELECT * FROM device_jobs WHERE machine=? ORDER BY machine,name").all(machine)
        : db.prepare("SELECT * FROM device_jobs ORDER BY machine,name").all()) as Row[]).map(row => view(row, db)!);
}
export const jobTimeoutMs = (db: DB) => (id: string): number | null => {
    const row = db.prepare("SELECT timeout_s FROM device_jobs WHERE id=?").get(id) as {
        timeout_s: number;
    } | undefined;
    return row ? row.timeout_s * 1000 : null;
};
export class JobInputError extends Error {
}
const fail = (message: string): never => { throw new JobInputError(message); };
const text = (value: unknown, label: string, max: number) => {
    if (typeof value !== "string")
        fail(`Invalid ${label}: it must be text.`);
    const s = value as string;
    if (s.length > max)
        fail(`Invalid ${label}: ${s.length.toLocaleString("en-US")} characters; the limit is ${max.toLocaleString("en-US")}.`);
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(s))
        fail(`Invalid ${label}: it contains a control character (only tab and newline are allowed).`);
    return s;
};
export function validateJobInput(input: any, machines: (name: string) => boolean, previous?: DeviceJob) {
    if (!input || typeof input !== "object" || Array.isArray(input))
        fail("Send a JSON object.");
    const known = ["name", "machine", "description", "kind", "argv", "cwd", "agent", "schedule", "timeout_s", "enabled", "notify", "notify_on", "owner", "catch_up", "revision"];
    const unknown = Object.keys(input).filter(key => !known.includes(key));
    if (unknown.length)
        fail(`Unknown field: ${unknown[0]}.`);
    const pick = <T>(key: string, check: (v: unknown) => T, fallback?: T): T => input[key] === undefined ? (fallback === undefined ? check(undefined) : fallback) : check(input[key]);
    const name = pick("name", v => { const s = text(v, "name", 64); if (!NAME.test(s))
        fail("Name: lowercase letters, digits, dot, dash or underscore."); return s; }, previous?.name);
    const machine = pick("machine", v => { const s = text(v, "machine", 100); if (!machines(s))
        fail("Unknown device."); return s; }, previous?.machine);
    const description = pick("description", v => text(v ?? "", "description", 500), previous?.description ?? "");
    const kind = pick("kind", v => { if (v !== "command" && v !== "agent")
        fail('kind: "command" or "agent".'); return v as "command" | "agent"; }, previous?.kind ?? "command");
    if (previous && kind !== previous.kind)
        fail("A job's kind cannot change; create a new job.");
    if (kind === "agent") {
        if (input.argv !== undefined || input.cwd !== undefined)
            fail("An agent job takes agent.cwd and agent.prompt, not argv or cwd.");
    }
    else if (input.agent !== undefined)
        fail("Only an agent job takes agent.");
    const agent = kind === "agent" ? validateAgent(input.agent, previous?.agent ?? null, name) : null;
    const argv = kind === "agent" ? [] : pick("argv", v => {
        if (!Array.isArray(v) || !v.length || v.length > 64)
            fail("argv: a program and up to 63 arguments.");
        const list = (v as unknown[]).map((part, i) => text(part, `argv[${i}]`, 4096));
        if (!path.isAbsolute(list[0]))
            fail("argv[0] must be an absolute path to the program.");
        return list;
    }, previous?.argv);
    const cwd = kind === "agent" ? null : pick("cwd", v => {
        if (v === null)
            return null;
        const s = text(v, "cwd", 1024);
        if (!path.isAbsolute(s))
            fail("cwd must be an absolute folder.");
        return s;
    }, previous?.cwd ?? null);
    let schedule: AutonomySchedule;
    try {
        schedule = pick("schedule", v => {
            const raw = v && typeof v === "object" && (v as any).kind === "interval" && (v as any).anchor === undefined ? { ...(v as object), anchor: new Date().toISOString() } : v;
            return validateSchedule(raw);
        }, previous?.schedule);
    }
    catch (e) {
        if (e instanceof JobInputError)
            throw e;
        return fail(`Schedule: ${(e as Error).message}.`);
    }
    const timeout_s = pick("timeout_s", v => {
        if (!Number.isSafeInteger(v) || (v as number) < 10 || (v as number) > MAX_TIMEOUT_S)
            fail(`timeout_s: 10 to ${MAX_TIMEOUT_S} seconds.`);
        return v as number;
    }, previous?.timeout_s ?? 600);
    const enabled = pick("enabled", v => { if (typeof v !== "boolean")
        fail("enabled must be true or false."); return v as boolean; }, previous?.enabled ?? false);
    if (previous?.agent && agent && agent.mode !== previous.agent.mode) {
        if (previous.agent.mode !== "resume" || agent.mode !== "fresh" || previous.enabled || enabled ||
            name !== previous.name || machine !== previous.machine || agent.agent_name !== previous.agent.agent_name ||
            typeof input.agent?.keep_handle !== "boolean")
            fail("An agent job's mode cannot change except from resume to fresh while disabled. Keep the job name, agent name and device, and specify agent.keep_handle explicitly.");
    }
    const notify = pick("notify", v => {
        if (v === null)
            return null;
        const s = text(v, "notify", 80);
        if (!ADDRESS.test(s))
            fail("notify: human, a handle, or project:/channel:/machine: address.");
        return s;
    }, previous ? previous.notify : "human");
    const notify_on = pick("notify_on", v => {
        if (v !== "failure" && v !== "terminal")
            fail('notify_on: "failure" or "terminal".');
        return v as "failure" | "terminal";
    }, previous?.notify_on ?? "failure");
    const owner = pick("owner", v => text(v ?? "siteowner", "owner", 64), previous?.owner ?? "siteowner");
    if ([description, cwd ?? "", ...argv, agent?.prompt ?? "", agent?.system_prompt ?? "", agent?.cwd ?? "", ...(agent?.prelaunch?.argv ?? [])].some(jobSecretShaped))
        fail("That looks like a secret (a password, key, token or PIN). Keep it in the vault (Settings → Logins) and have the job read it with `earmark secret` at run time; job definitions are visible on Owner's devices.");
    const catch_up = pick("catch_up", v => { if (v !== "skip" && v !== "once")
        fail('catch_up: "skip" or "once".'); return v as "skip" | "once"; }, previous?.catch_up ?? "skip");
    return { name, machine, description, kind, argv, cwd, agent, schedule, timeout_s, enabled, notify, notify_on, owner, catch_up };
}
let cachedReportTo: string | null | undefined;
function defaultReportTo(): string | null {
    if (cachedReportTo !== undefined)
        return cachedReportTo;
    let config: unknown;
    try {
        config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return cachedReportTo = null;
        return fail("Cannot read the hub setting agentJobReportTo. Check the configuration or specify agent.report_to.");
    }
    if (config === null || typeof config !== "object" || Array.isArray(config))
        return fail("Cannot read agentJobReportTo. The hub configuration must be a JSON object.");
    const value = "agentJobReportTo" in config ? config.agentJobReportTo : undefined;
    if (value == null)
        return cachedReportTo = null;
    if (typeof value !== "string" || !ADDRESS.test(value))
        return fail("Invalid hub setting agentJobReportTo. Provide a ledger address or null.");
    return cachedReportTo = value;
}
function validateAgent(input: any, previous: AgentSpec | null, jobName: string): AgentSpec {
    if (input === undefined && previous)
        return previous;
    if (!input || typeof input !== "object" || Array.isArray(input))
        fail("agent: an object with mode, harness, model, effort, cwd and prompt.");
    const known = ["mode", "harness", "model", "effort", "cwd", "prompt", "system_prompt", "agent_name", "report_to", "notify_siteowner", "fallback", "hours", "prelaunch", "keep_handle"];
    const unknown = Object.keys(input).filter(key => !known.includes(key));
    if (unknown.length)
        fail(`Unknown agent field: ${unknown[0]}.`);
    const v = { ...previous, ...input };
    if (v.mode !== "fresh" && v.mode !== "resume")
        fail('agent.mode: "fresh" or "resume".');
    if (v.harness !== "claude-code" && v.harness !== "codex")
        fail('agent.harness: "claude-code" or "codex".');
    if (previous && v.harness !== previous.harness)
        fail("An agent job's harness cannot change; create a new job.");
    if (typeof v.model !== "string" || !MODEL_SLUG.test(v.model))
        fail("agent.model: an explicit model name.");
    if (v.effort !== AUTO_EFFORT && !validEffort(v.harness, v.effort))
        fail(`agent.effort: ${effortError(v.harness)}, or "auto" to let Earmark choose per task.`);
    const fallback = v.fallback == null ? v.fallback : validateHarnessSpec(v.fallback);
    const cwd = text(v.cwd, "agent.cwd", 1024);
    if (!path.isAbsolute(cwd))
        fail("agent.cwd must be an absolute folder.");
    const prompt = text(v.prompt, "agent.prompt", AGENT_PROMPT_MAX);
    if (!prompt.trim())
        fail("agent.prompt is the run's instruction and cannot be empty.");
    const refusal = systemPromptError(v.system_prompt);
    if (refusal)
        fail(`agent.${refusal}`);
    const agentName = v.agent_name === undefined || v.agent_name === null ? jobName : text(v.agent_name, "agent.agent_name", 60);
    if (!agentName.trim())
        fail("agent.agent_name cannot be empty.");
    const reportTo = v.report_to === undefined ? defaultReportTo() : v.report_to === null ? null : text(v.report_to, "agent.report_to", 80);
    if (reportTo !== null && !ADDRESS.test(reportTo))
        fail("agent.report_to: a handle, human, or a project:/channel: address.");
    if (v.notify_siteowner !== undefined && typeof v.notify_siteowner !== "boolean")
        fail("agent.notify_siteowner must be true or false.");
    if (v.keep_handle !== undefined && v.keep_handle !== null && typeof v.keep_handle !== "boolean")
        fail("agent.keep_handle must be true or false.");
    if (v.keep_handle === true && v.mode !== "fresh")
        fail("agent.keep_handle is for fresh jobs; a resume job keeps its session.");
    let hours: JobHours | null | undefined = v.hours;
    if (hours !== undefined && hours !== null) {
        const parsed = parseJobHours(hours);
        if (typeof parsed === "string")
            fail(parsed);
        hours = parsed as JobHours;
    }
    let prelaunch: JobPrelaunch | null | undefined = v.prelaunch;
    if (prelaunch !== undefined && prelaunch !== null) {
        const parsed = parseJobPrelaunch(prelaunch);
        if (typeof parsed === "string")
            fail(parsed);
        prelaunch = parsed as JobPrelaunch;
    }
    return { mode: v.mode, harness: v.harness, model: v.model, effort: v.effort, cwd, prompt, system_prompt: v.system_prompt ?? null,
        agent_name: agentName.trim(), report_to: reportTo, notify_siteowner: v.notify_siteowner === true, ...(fallback === undefined ? {} : { fallback }),
        ...(hours ? { hours } : {}), ...(prelaunch ? { prelaunch } : {}), ...(v.keep_handle === true ? { keep_handle: true } : {}) };
}
export function validateHarnessSpec(input: any): HarnessSpec {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !["harness", "model", "effort"].includes(k)))
        fail("agent.fallback: an object with harness, model and effort, or null.");
    if (input.harness !== "claude-code" && input.harness !== "codex")
        fail('agent.fallback.harness: "claude-code" or "codex".');
    if (typeof input.model !== "string" || !MODEL_SLUG.test(input.model))
        fail("agent.fallback.model: an explicit model name.");
    if (!validEffort(input.harness, input.effort))
        fail(`agent.fallback.effort: ${effortError(input.harness)}.`);
    return { harness: input.harness, model: input.model, effort: input.effort };
}
export function agentRunPrompt(job: {
    name: string;
    machine: string;
    agent: AgentSpec;
}, runId: number): string {
    const { agent } = job, asks: string[] = [];
    if (agent.report_to)
        asks.push(`send ONE short report of what you did and found as a DM to ${agent.report_to} on the Earmark ledger `
            + `(if the instructions above already say where this run's result goes, send it only there instead, never to both; `
            + `messages they ask for on a block or exception still go where they say)`);
    if (agent.notify_siteowner)
        asks.push("send Owner the gist through the resident notify API (see \"Reach Owner on Telegram\" in /llms.txt)");
    return `${agent.prompt}\n\n[Earmark device job "${job.name}" on ${job.machine}, run ${runId}.${asks.length ? ` When this run is done, ${asks.join(", and ")}.` : ""}]`;
}
export function agentJobBusy(db: DB, job: DeviceJob): string | null {
    if (job.kind !== "agent")
        return null;
    const last = db.prepare("SELECT result_json FROM device_tasks WHERE job_id=? AND status='succeeded' ORDER BY id DESC LIMIT 1").get(job.id) as {
        result_json: string | null;
    } | undefined;
    let result: any = null;
    try {
        result = last?.result_json ? JSON.parse(last.result_json)?.agent : null;
    }
    catch {
        result = null;
    }
    if (!result)
        return null;
    if (result.wake_request_id) {
        const wake = db.prepare("SELECT status FROM wake_requests WHERE id=?").get(result.wake_request_id) as {
            status: string;
        } | undefined;
        if (wake && ["pending", "attempting"].includes(wake.status))
            return `The previous run's prompt is still waiting to reach the agent (wake ${result.wake_request_id}).`;
    }
    const open = previousRunPane(db, job, result);
    if (open)
        return `The previous run's agent is still open (launch ${result.launch_id}, pane ${open.id}). Close it, or use resume mode to continue one agent.`;
    return null;
}
function previousRunPane(db: DB, job: DeviceJob, result: any): {
    id?: string;
} | null {
    if (job.agent?.mode !== "fresh" || !result?.launch_id)
        return null;
    const inventory = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=?").get(job.machine) as {
        panes_json: string;
    } | undefined;
    let panes: {
        launch_id?: number;
        dead?: boolean;
        id?: string;
    }[] = [];
    try {
        panes = inventory ? JSON.parse(inventory.panes_json) : [];
    }
    catch {
        panes = [];
    }
    return panes.find(p => p.launch_id === result.launch_id && !p.dead) ?? null;
}
export const jobHoldMs = (job: DeviceJob) => { const step = jobStepMs(job), hold = missedGraceMs(job) * 2 / 3; return step ? Math.min(hold, step / 2) : hold; };
function waitForPane(db: DB, job: DeviceJob, dueSlot: string, now: number): boolean {
    if (now - Date.parse(dueSlot) >= jobHoldMs(job))
        return false;
    const last = db.prepare("SELECT result_json FROM device_tasks WHERE job_id=? AND status='succeeded' ORDER BY id DESC LIMIT 1").get(job.id) as {
        result_json: string | null;
    } | undefined;
    try {
        return !!previousRunPane(db, job, last?.result_json ? JSON.parse(last.result_json)?.agent : null);
    }
    catch {
        return false;
    }
}
function noteStuckFinishedRun(db: DB, job: DeviceJob, skippedTask: number, now: number): void {
    if (job.kind !== "agent" || job.agent?.mode !== "fresh")
        return;
    const last = db.prepare("SELECT id,result_json FROM device_tasks WHERE job_id=? AND status='succeeded' ORDER BY id DESC LIMIT 1").get(job.id) as {
        id: number;
        result_json: string | null;
    } | undefined;
    let launch: unknown = null;
    try {
        launch = last?.result_json ? JSON.parse(last.result_json)?.agent?.launch_id : null;
    }
    catch {
        launch = null;
    }
    if (!Number.isSafeInteger(launch))
        return;
    const pane = previousRunPane(db, job, { launch_id: launch });
    if (!pane?.id)
        return;
    const stray = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stray_panes'").get()
        ? db.prepare(`SELECT outcome FROM stray_panes WHERE machine=? COLLATE NOCASE AND launch_id=? AND pane_id=? AND state='open'
      ORDER BY last_seen DESC LIMIT 1`).get(job.machine, launch, pane.id) as {
            outcome: string | null;
        } | undefined : undefined;
    const reason = stray?.outcome?.replace(/^(?:skipped|failed):\s*/, "").slice(0, 60) || "no_finished_run_close_evidence";
    console.info(JSON.stringify({ event: "job_pane_retirement", job: job.id, launch, pane: pane.id, status: "skipped", reason }));
    if (db.prepare("SELECT 1 FROM device_job_stuck_notes WHERE job_id=? AND launch_id=?").get(job.id, launch))
        return;
    const resident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string | null;
        } | undefined)?.handle ?? null : null;
    if (!resident)
        return;
    const body = `Device job ${job.name} on ${job.machine} skipped a run (task ${skippedTask}): its previous run's agent remains open ` +
        `(launch ${launch}, pane ${pane.id}) and its close has not been verified (${reason}). ` +
        `Nothing more runs until that pane closes. If the agent is done, retire that pane; if not, leave it.`;
    db.transaction(() => {
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')")
            .run(resident, body).lastInsertRowid);
        recordMessage(db, id, []);
        db.prepare("INSERT INTO device_job_stuck_notes(job_id,launch_id,message_id,created_at) VALUES (?,?,?,?)").run(job.id, launch, id, new Date(now).toISOString());
    })();
}
export function learnAgentSessions(db: DB): number {
    let learned = 0;
    for (const job of listDeviceJobs(db).filter(j => j.kind === "agent" && j.agent?.mode === "resume")) {
        const runs = db.prepare(`SELECT t.result_json, l.harness FROM device_tasks t
      JOIN launches l ON l.id=json_extract(t.result_json,'$.agent.launch_id')
      WHERE t.job_id=? AND t.status='succeeded' AND l.machine=? ORDER BY t.id DESC LIMIT 50`).all(job.id, job.machine) as {
            result_json: string;
            harness: string;
        }[];
        const inventory = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=?").get(job.machine) as {
            panes_json: string;
        } | undefined;
        let panes: {
            launch_id?: number;
            session_uuid?: string;
            harness?: string;
        }[] = [];
        try {
            panes = inventory ? JSON.parse(inventory.panes_json) : [];
        }
        catch {
            panes = [];
        }
        for (const run of runs) {
            if (db.prepare("SELECT 1 FROM device_job_sessions WHERE job_id=? AND harness=?").get(job.id, run.harness))
                continue;
            if (run.harness === job.agent!.harness && job.agent_session)
                continue;
            const launch = JSON.parse(run.result_json)?.agent?.launch_id;
            const pane = panes.find(p => p.launch_id === launch && p.harness === run.harness && typeof p.session_uuid === "string" && /^[0-9a-f-]{36}$/i.test(p.session_uuid));
            if (!pane)
                continue;
            db.prepare("INSERT INTO device_job_sessions(job_id,harness,session_uuid) VALUES (?,?,?)").run(job.id, run.harness, pane.session_uuid!.toLowerCase());
            if (run.harness === job.agent!.harness)
                db.prepare("UPDATE device_jobs SET agent_session_uuid=? WHERE id=? AND agent_session_uuid IS NULL").run(pane.session_uuid!.toLowerCase(), job.id);
            learned++;
        }
    }
    return learned;
}
export function createDeviceJob(db: DB, input: unknown, actor: string, machines: (name: string) => boolean, now = Date.now()): DeviceJob {
    const job = validateJobInput(input, machines), at = new Date(now).toISOString(), id = randomUUID();
    if (db.prepare("SELECT 1 FROM device_jobs WHERE machine=? AND name=?").get(job.machine, job.name))
        fail("That device already has a job with this name.");
    db.prepare(`INSERT INTO device_jobs(id,name,machine,description,argv_json,cwd,schedule_json,timeout_s,enabled,notify,notify_on,notify_terminal_since,owner,created_by,created_at,updated_at,kind,agent_json,catch_up)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, job.name, job.machine, job.description, JSON.stringify(job.argv), job.cwd, JSON.stringify(job.schedule), job.timeout_s, job.enabled ? 1 : 0, job.notify, job.notify_on, job.notify_on === "terminal" ? at : null, job.owner, actor, at, at, job.kind, job.agent ? JSON.stringify(job.agent) : null, job.catch_up);
    auditJob(db, id, actor, "create", 1, { enabled: job.enabled }, now);
    return deviceJob(db, id)!;
}
export function previousJobHolder(db: DB, machine: string, jobId: string, beforeTask = Number.MAX_SAFE_INTEGER) {
    return db.prepare(`SELECT a.handle,a.session_uuid FROM device_tasks ot
      LEFT JOIN device_job_launches oi ON oi.task_id=ot.id
      JOIN launch_parents op ON op.launch_id=COALESCE(oi.launch_id,json_extract(ot.result_json,'$.agent.launch_id'))
      JOIN ledger_agents a ON lower(a.session_uuid)=lower(op.child_session_uuid) AND a.machine=? AND a.external=0
      WHERE ot.job_id=? AND ot.kind='job' AND ot.id<? ORDER BY ot.id DESC LIMIT 1`).get(machine, jobId, beforeTask) as {
        handle: string;
        session_uuid: string;
    } | undefined;
}
function checkFreshConversion(db: DB, old: DeviceJob, carry: boolean, now: number): void {
    if (db.prepare("SELECT 1 FROM device_tasks WHERE job_id=? AND status IN ('pending','claimed','running')").get(old.id))
        fail("Wait for the job's outstanding run to finish before switching to fresh.");
    const busy = agentJobBusy(db, old);
    if (busy)
        fail(busy);
    const saved = new Set((db.prepare("SELECT lower(session_uuid) uuid FROM device_job_sessions WHERE job_id=?").all(old.id) as {
        uuid: string;
    }[]).map(r => r.uuid));
    const primary = old.agent_session?.session_uuid.toLowerCase();
    if (primary)
        saved.add(primary);
    const ownership = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_job_launches'").get();
    if (carry && (!primary || !ownership || previousJobHolder(db, old.machine, old.id)?.session_uuid.toLowerCase() !== primary))
        fail("Automatic carry would not select the saved primary session. Check the job's earlier handles before converting.");
    const report = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(old.machine) as {
        panes_json: string;
        updated_at: string;
    } | undefined;
    let panes: unknown;
    try {
        if (report && Date.parse(report.updated_at) > now - JOB_SWITCH_REPORT_MS)
            panes = JSON.parse(report.panes_json);
    }
    catch { }
    if (!Array.isArray(panes) || panes.some(p => !p || typeof p !== "object"))
        return fail("Wait for a fresh pane report from the job's device.");
    const rows = ownership ? db.prepare(`SELECT n.launch_id,l.status FROM device_job_launches n
    LEFT JOIN launches l ON l.id=n.launch_id WHERE n.job_id=?`).all(old.id) as {
        launch_id: number;
        status: string | null;
    }[] : [];
    if (rows.some(r => r.status === "pending" || r.status === "claimed"))
        fail("Wait for the outstanding launch before switching to fresh.");
    const launches = new Set(rows.map(r => r.launch_id));
    if (panes.some(p => p.dead !== true && p.dead !== 1 &&
        (launches.has(p.launch_id) || saved.has(String(p.session_uuid).toLowerCase()))))
        fail("A previous run's pane is still open. Wait for it to close before switching to fresh.");
    const waiting = db.prepare("SELECT 1 FROM wake_requests WHERE machine=? AND session_uuid=? COLLATE NOCASE AND status IN ('pending','attempting')");
    for (const uuid of saved)
        if (waiting.get(old.machine, uuid))
            fail("Wait for the saved session's pending wake before switching to fresh.");
}
export function updateDeviceJob(db: DB, id: string, input: any, machines: (name: string) => boolean, actor: string, now = Date.now()): DeviceJob {
    return db.transaction(() => {
        const previous = deviceJob(db, id);
        if (!previous)
            fail("No such job.");
        if (input?.revision !== previous!.revision)
            fail(`This job changed (revision ${previous!.revision}). Reload it before editing.`);
        const job = validateJobInput(input, machines, previous!);
        if ((job.machine !== previous!.machine || job.name !== previous!.name) &&
            db.prepare("SELECT 1 FROM device_jobs WHERE machine=? AND name=? AND id!=?").get(job.machine, job.name, id))
            fail("That device already has a job with this name.");
        const rescheduled = JSON.stringify(job.schedule) !== JSON.stringify(previous!.schedule) || (job.enabled && !previous!.enabled);
        const converting = previous!.agent?.mode === "resume" && job.agent?.mode === "fresh";
        if (converting)
            checkFreshConversion(db, previous!, job.agent!.keep_handle === true, now);
        const resetSession = job.machine !== previous!.machine || converting;
        const notifySince = job.notify_on === "terminal"
            ? previous!.notify_on === "terminal" && job.notify === previous!.notify ? previous!.notify_terminal_since : new Date(now).toISOString()
            : null;
        db.prepare(`UPDATE device_jobs SET name=?,machine=?,description=?,argv_json=?,cwd=?,schedule_json=?,timeout_s=?,enabled=?,notify=?,notify_on=?,notify_terminal_since=?,owner=?,agent_json=?,catch_up=?,
      revision=revision+1,updated_at=?${rescheduled ? ",last_slot=NULL" : ""}${resetSession ? ",agent_session_uuid=NULL" : ""} WHERE id=?`).run(job.name, job.machine, job.description, JSON.stringify(job.argv), job.cwd, JSON.stringify(job.schedule), job.timeout_s, job.enabled ? 1 : 0, job.notify, job.notify_on, notifySince, job.owner, job.agent ? JSON.stringify(job.agent) : null, job.catch_up, new Date(now).toISOString(), id);
        if (resetSession)
            db.prepare("DELETE FROM device_job_sessions WHERE job_id=?").run(id);
        const after = deviceJob(db, id)!;
        const changed = (["name", "machine", "description", "argv", "cwd", "agent", "schedule", "timeout_s", "notify", "notify_on", "owner", "catch_up"] as const)
            .filter(key => JSON.stringify(after[key]) !== JSON.stringify(previous![key]));
        if (changed.length)
            auditJob(db, id, actor, "edit", after.revision, { changed }, now);
        if (after.enabled !== previous!.enabled)
            auditJob(db, id, actor, after.enabled ? "enable" : "disable", after.revision, null, now);
        return after;
    })();
}
export function deleteDeviceJob(db: DB, id: string, revision: unknown, actor: string): void {
    const job = deviceJob(db, id);
    if (!job)
        fail("No such job.");
    if (revision !== job!.revision)
        fail(`This job changed (revision ${job!.revision}). Reload it before deleting.`);
    db.prepare("DELETE FROM device_jobs WHERE id=? AND revision=?").run(id, revision);
    auditJob(db, id, actor, "delete", job!.revision, { name: job!.name, machine: job!.machine });
}
export function scheduleDeviceJobs(db: DB, now = Date.now()): {
    queued: number;
    skipped: number;
} {
    let queued = 0, skipped = 0;
    for (const job of listDeviceJobs(db).filter(j => j.enabled)) {
        let due;
        try {
            due = planDueSlot(job.schedule, { lastSlot: job.last_slot, now });
        }
        catch {
            continue;
        }
        if (!due)
            continue;
        if (job.last_slot === null && job.schedule.kind !== "once" && Date.parse(job.updated_at) >= Date.parse(due.dueSlot)) {
            db.prepare("UPDATE device_jobs SET last_slot=? WHERE id=?").run(due.dueSlot, job.id);
            continue;
        }
        const busy = agentJobBusy(db, job);
        if (busy) {
            if (waitForPane(db, job, due.dueSlot, now))
                continue;
            const task = skipDeviceTask(db, { machine: job.machine, jobId: job.id, slot: due.dueSlot, requestedBy: "schedule", reason: busy, now });
            db.prepare("UPDATE device_jobs SET last_slot=?,skipped_runs=skipped_runs+1 WHERE id=?").run(due.dueSlot, job.id);
            noteStuckFinishedRun(db, job, task.id, now);
            skipped++;
            continue;
        }
        const { created } = queueDeviceTask(db, { machine: job.machine, kind: "job", jobId: job.id, slot: due.dueSlot, requestedBy: "schedule", now });
        db.prepare(`UPDATE device_jobs SET last_slot=?${created ? "" : ",skipped_runs=skipped_runs+1"} WHERE id=?`).run(due.dueSlot, job.id);
        if (created)
            queued++;
        else
            skipped++;
    }
    return { queued, skipped };
}
export interface JobRunSummary {
    last: DeviceTask | null;
    consecutive_failures: number;
    next_slot: string | null;
}
const FAILED = ["failed", "lost", "refused", "expired"];
export function jobRunSummary(db: DB, job: DeviceJob, now = Date.now()): JobRunSummary {
    const runs = db.prepare("SELECT id,status FROM device_tasks WHERE job_id=? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 50").all(job.id) as {
        id: number;
        status: string;
    }[];
    let consecutive = 0;
    for (const run of runs) {
        if (!FAILED.includes(run.status))
            break;
        consecutive++;
    }
    const last = db.prepare("SELECT id FROM device_tasks WHERE job_id=? ORDER BY id DESC LIMIT 1").get(job.id) as {
        id: number;
    } | undefined;
    let next: string | null = null;
    if (job.enabled)
        next = nextSlot(job.schedule, job.last_slot, now);
    return { last: last ? deviceTask(db, last.id) : null, consecutive_failures: consecutive, next_slot: next };
}
export function nextSlot(schedule: AutonomySchedule, lastSlot: string | null, now: number): string | null {
    if (schedule.kind === "once")
        return lastSlot ? null : schedule.at;
    if (schedule.kind === "interval") {
        const anchor = Date.parse(schedule.anchor), step = schedule.seconds * 1000;
        return new Date(now < anchor ? anchor : anchor + (Math.floor((now - anchor) / step) + 1) * step).toISOString();
    }
    for (let hours = 1; hours <= 49; hours++) {
        const slot = planDueSlot(schedule, { lastSlot: null, now: now + hours * 3600000 });
        if (slot && Date.parse(slot.dueSlot) > now)
            return slot.dueSlot;
    }
    return null;
}
export interface JobCreationWarning {
    code: "device_jobs_disabled" | "device_jobs_killed";
    machine: string;
    reported_at: string;
    message: string;
}
export function jobCreationWarnings(db: DB, machine: string): JobCreationWarning[] {
    const state = jobSwitch(db, machine);
    if (!state || (state.enabled && !state.killed))
        return [];
    const message = state.killed
        ? `${machine} last reported its device job kill switch on. Runs will be refused until deviceJobs.killed is false in that device's ~/.earmark/config.json.`
        : `${machine} last reported device jobs disabled. Runs will be refused until deviceJobs.enabled is true in that device's ~/.earmark/config.json.`;
    return [{ code: state.killed ? "device_jobs_killed" : "device_jobs_disabled", machine, reported_at: state.reported_at, message }];
}
function refusalResident(db: DB): {
    handle: string;
    machine: string;
} | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
        return null;
    const profile = db.prepare("SELECT handle,machine FROM resident_profile WHERE id='resident'").get() as {
        handle: string;
        machine: string;
    } | undefined;
    return profile?.handle && profile.machine ? profile : null;
}
function ensureJobAlertSender(db: DB, machine: string): boolean {
    const sender = db.prepare("SELECT machine,harness,session_uuid,external,purpose FROM ledger_agents WHERE handle=?").get(REFUSAL_ALERT_SENDER) as {
        machine: string | null;
        harness: string | null;
        session_uuid: string | null;
        external: number;
        purpose: string | null;
    } | undefined;
    if (sender && (sender.machine !== machine || sender.harness || sender.session_uuid || sender.external || sender.purpose !== REFUSAL_ALERT_PURPOSE))
        return false;
    db.prepare(`INSERT INTO ledger_agents(handle,machine,purpose,external,last_seen) VALUES (?,?,?,0,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(REFUSAL_ALERT_SENDER, machine, REFUSAL_ALERT_PURPOSE);
    return true;
}
export function noteJobWindowOverlap(db: DB, machine: string, firstReport: number, now: number): void {
    const resident = refusalResident(db);
    if (!resident || !db.prepare("SELECT 1 FROM resident_profile WHERE id='resident' AND enabled=1").get())
        return;
    const candidates = db.prepare(`SELECT t.id,t.job_id,t.status,t.claimed_at,t.finished_at,j.name,t.result_json
    FROM device_tasks t JOIN device_jobs j ON t.job_id=j.id AND j.machine=t.machine
    WHERE t.machine=? AND t.kind='job' AND j.kind='command' AND j.enabled=1 AND t.claimed_at>=j.updated_at AND
    (t.status IN ('claimed','running') AND t.claimed_at<=? AND t.deadline_at>?)
    ORDER BY t.id DESC LIMIT 20`).all(machine, new Date(now - 300000).toISOString(), new Date(now).toISOString()) as {
        id: number;
        job_id: string;
        status: string;
        claimed_at: string;
        finished_at: string;
        name: string;
        result_json: string | null;
    }[];
    for (const task of candidates) {
        const fingerprint = "mac-job-overlap:" + machine + ":" + task.id;
        if (db.prepare("SELECT 1 FROM stuck_reports WHERE fingerprint=?").get(fingerprint))
            continue;
        let finding: string;
        {
            const history = db.prepare(`SELECT claimed_at,finished_at FROM device_tasks
        WHERE job_id=? AND machine=? AND kind='job' AND status='succeeded' AND id<?
        AND claimed_at>=(SELECT updated_at FROM device_jobs WHERE id=?) ORDER BY id DESC LIMIT 5`)
                .all(task.job_id, machine, task.id, task.job_id) as {
                claimed_at: string;
                finished_at: string;
            }[];
            const times = history.map(t => Date.parse(t.finished_at) - Date.parse(t.claimed_at)).filter(n => n > 0).sort((a, b) => a - b);
            const age = now - Date.parse(task.claimed_at);
            if (times.length < 3 || !(age >= Math.max(300000, 3 * times[Math.floor(times.length / 2)])))
                continue;
            finding = "A scheduled job has been running for " + Math.floor(age / 60000) + " minutes, much longer than usual.";
        }
        if (!ensureJobAlertSender(db, resident.machine))
            return;
        const body = `A macOS window is still visible on ${machine}. ${finding} The two may be unrelated. Check GET /api/v1/ledger/devices/tasks/${task.id}. Leave permission decisions to Owner.`;
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'note','message',?,'attention')")
            .run(REFUSAL_ALERT_SENDER, resident.handle, body).lastInsertRowid);
        recordMessage(db, id, []);
        db.prepare("INSERT INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES(?,?,?,1)").run(fingerprint, machine, now);
        return;
    }
}
function notifyOneTimeJobRefusal(db: DB, job: DeviceJob, task: DeviceTask): number | null {
    if (job.schedule.kind !== "once" || task.status !== "refused" || !task.finished_at)
        return null;
    const since = (db.prepare("SELECT v FROM meta WHERE k=?").get(REFUSAL_ALERT_SINCE) as {
        v: string;
    } | undefined)?.v;
    if (!since || task.finished_at < since)
        return null;
    const resident = refusalResident(db);
    if (!resident)
        return null;
    return db.transaction(() => {
        if (db.prepare("SELECT 1 FROM device_job_refusal_notes WHERE task_id=?").get(task.id))
            return null;
        if (!ensureJobAlertSender(db, resident.machine))
            return null;
        const body = `One-time device job ${job.name} on ${task.machine} was refused (run ${task.id}, slot ${task.slot ?? "manual"}, finished ${task.finished_at}): ` +
            `${(task.error ?? "The device refused the run.").slice(0, 300)} This slot will not retry automatically. ` +
            `Check GET /api/v1/ledger/devices/tasks/${task.id} before rescheduling.`;
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'note','message',?,'attention')")
            .run(REFUSAL_ALERT_SENDER, resident.handle, body).lastInsertRowid);
        recordMessage(db, id, []);
        db.prepare("INSERT INTO device_job_refusal_notes(task_id,message_id) VALUES (?,?)").run(task.id, id);
        return id;
    })();
}
export function notifyOneTimeJobRefusals(db: DB): number {
    const rows = db.prepare(`SELECT t.id FROM device_jobs j CROSS JOIN device_tasks t ON t.job_id=j.id
    WHERE t.kind='job' AND t.status='refused' AND t.finished_at IS NOT NULL
      AND t.finished_at>=(SELECT v FROM meta WHERE k=?)
      AND json_extract(j.schedule_json,'$.kind')='once'
      AND NOT EXISTS (SELECT 1 FROM device_job_refusal_notes n WHERE n.task_id=t.id)
    ORDER BY t.id LIMIT 100`).all(REFUSAL_ALERT_SINCE) as {
        id: number;
    }[];
    let sent = 0;
    for (const { id } of rows) {
        const task = deviceTask(db, id), job = task?.job_id ? deviceJob(db, task.job_id) : null;
        if (task && job && notifyOneTimeJobRefusal(db, job, task) !== null)
            sent++;
    }
    return sent;
}
export function notifyJobOutcome(db: DB, task: DeviceTask): number | null {
    if (task.kind !== "job" || !task.job_id || !FINAL_STATES.some(status => status === task.status))
        return null;
    const job = deviceJob(db, task.job_id);
    if (!job)
        return null;
    const refusal = notifyOneTimeJobRefusal(db, job, task);
    if (!job.notify)
        return refusal;
    const assistantNote = job.schedule.kind === "once" && task.status === "refused" && job.notify === refusalResident(db)?.handle
        ? db.prepare("SELECT message_id FROM device_job_refusal_notes WHERE task_id=?").get(task.id) as {
            message_id: number;
        } | undefined : undefined;
    if (assistantNote) {
        if (job.notify_on === "terminal")
            db.prepare("INSERT OR IGNORE INTO device_job_terminal_notes(task_id,message_id) VALUES (?,?)").run(task.id, assistantNote.message_id);
        return refusal;
    }
    if (job.notify_on === "terminal")
        return notifyTerminalJobOutcome(db, job, task) ?? refusal;
    if (!FAILED.includes(task.status))
        return refusal;
    const previous = db.prepare("SELECT status FROM device_tasks WHERE job_id=? AND finished_at IS NOT NULL AND id<? ORDER BY id DESC LIMIT 1")
        .get(job.id, task.id) as {
        status: string;
    } | undefined;
    if (previous && FAILED.includes(previous.status))
        return refusal;
    const result = (task.result ?? {}) as {
        exit_code?: unknown;
        timed_out?: unknown;
        signal?: unknown;
    };
    const outcome = task.status === "failed"
        ? result.timed_out === true ? `timed out after ${job.timeout_s}s` : typeof result.exit_code === "number" ? `exited ${result.exit_code}`
            : typeof result.signal === "string" ? `ended by ${result.signal}` : `failed${task.error ? `: ${task.error.slice(0, 200)}` : ""}`
        : task.status === "lost" ? "was lost: the device never reported it" : `was ${task.status}: ${(task.error ?? "").slice(0, 200)}`;
    const body = `Device job ${job.name} on ${job.machine} ${outcome} (run ${task.id}). Further failures stay quiet until it succeeds again. ` +
        `Runs: GET /api/v1/ledger/devices/tasks?job=${job.id}`;
    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'attention')")
        .run(job.notify, body).lastInsertRowid);
    recordMessage(db, id, []);
    return id;
}
function notifyTerminalJobOutcome(db: DB, job: DeviceJob, task: DeviceTask): number | null {
    if (!task.finished_at || !job.notify_terminal_since ||
        !(Date.parse(task.finished_at) >= Date.parse(job.notify_terminal_since)))
        return null;
    return db.transaction(() => {
        if (db.prepare("SELECT 1 FROM device_job_terminal_notes WHERE task_id=?").get(task.id))
            return null;
        const body = `Device job ${job.name} on ${task.machine} reached terminal status ${task.status} (run ${task.id}, ` +
            `slot ${task.slot ?? "manual"}, finished ${task.finished_at}). Check the primary record before acting: ` +
            `GET /api/v1/ledger/devices/tasks/${task.id}. Job: ${job.id}. This is task completion, not work qualification.`;
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'attention')")
            .run(job.notify, body).lastInsertRowid);
        recordMessage(db, id, []);
        db.prepare("INSERT INTO device_job_terminal_notes(task_id,message_id) VALUES (?,?)").run(task.id, id);
        queuePlatformWake(db, id, job.notify!);
        return id;
    })();
}
export function notifyTerminalJobOutcomes(db: DB): number {
    const rows = db.prepare(`SELECT t.id FROM device_jobs j CROSS JOIN device_tasks t ON t.job_id=j.id
    WHERE j.notify_on='terminal' AND j.notify IS NOT NULL AND j.notify_terminal_since IS NOT NULL
      AND t.kind='job' AND t.status IN ('succeeded','failed','lost','expired','refused','skipped')
      AND t.finished_at>=j.notify_terminal_since
      AND NOT EXISTS (SELECT 1 FROM device_job_terminal_notes n WHERE n.task_id=t.id)
    ORDER BY t.id LIMIT 100`).all() as {
        id: number;
    }[];
    let sent = 0;
    for (const { id } of rows) {
        const task = deviceTask(db, id);
        if (task && notifyJobOutcome(db, task) !== null)
            sent++;
    }
    return sent;
}
export function deliverAgentJobRun(db: DB, job: DeviceJob, task: DeviceTask): {
    ok: true;
    message_id: number;
    wake_request_id: number | null;
    to: string;
} | {
    ok: false;
    error: string;
} {
    if (job.kind !== "agent" || !job.agent || !job.agent_session)
        return { ok: false, error: "This job has no recorded agent session." };
    const session = job.agent_session.session_uuid;
    const agents = db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? AND machine=? AND external=0").all(session, task.machine) as {
        handle: string;
    }[];
    if (agents.length !== 1)
        return { ok: false, error: agents.length ? "More than one agent claims the job's session; nothing was sent." : "The job's agent is not registered on this device; nothing was sent." };
    const to = agents[0].handle, body = agentRunPrompt({ ...job, agent: job.agent }, task.id);
    return db.transaction(() => {
        const existing = db.prepare("SELECT id FROM ledger_messages WHERE from_handle='device-jobs' AND to_addr=? AND body=? ORDER BY id LIMIT 1").get(to, body) as {
            id: number;
        } | undefined;
        const messageId = existing?.id ?? Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority)
      VALUES('device-jobs',?,'instruction','message',?,'normal')`).run(to, body).lastInsertRowid);
        if (!existing)
            recordMessage(db, messageId, []);
        const wake = existing ? db.prepare("SELECT id FROM wake_requests WHERE message_id=? ORDER BY id LIMIT 1").get(messageId) as {
            id: number;
        } | undefined
            : queuePlatformWake(db, messageId, to);
        return { ok: true as const, message_id: messageId, wake_request_id: wake?.id ?? null, to };
    })();
}
export const JOB_SWITCH_IDLE_MS = 5 * 60000;
export const JOB_SWITCH_REPORT_MS = 90000;
export type JobModelGap = {
    session_id: string;
    configured: {
        model: string;
        effort: string | null;
    };
    running: {
        model: string;
        effort: string | null;
        source: string | null;
    };
    idle: boolean;
    last_at: string | null;
    busy: string | null;
};
const baseModel = (model: string) => model.replace(/\[[^\]]*\]$/, "").toLowerCase();
export function agentJobModelGap(db: DB, job: DeviceJob, task: DeviceTask, now = Date.now()): JobModelGap | null {
    if (job.kind !== "agent" || !job.agent || job.agent.mode !== "resume" || !job.agent_session?.session_id)
        return null;
    const session = db.prepare(`SELECT s.id,s.session_uuid,s.harness,s.last_at,m.name machine FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE s.id=? AND m.name=? AND s.harness=?`).get(job.agent_session.session_id, task.machine, job.agent.harness) as {
        id: string;
        session_uuid: string;
        harness: string;
        last_at: string | null;
        machine: string;
    } | undefined;
    if (!session)
        return null;
    const [running] = annotateAgentModels(db, [{ session_id: session.id, session_uuid: session.session_uuid, machine: session.machine, last_at: session.last_at }]);
    if (!running.model)
        return null;
    const model = resolveModelAlias(job.agent.model), effort = job.agent.effort && job.agent.effort !== AUTO_EFFORT ? job.agent.effort : null;
    const differs = baseModel(running.model) !== baseModel(model) || (effort !== null && running.effort !== null && running.effort !== effort);
    if (!differs)
        return null;
    const quiet = !session.last_at || now - Date.parse(session.last_at) >= JOB_SWITCH_IDLE_MS;
    const waiting = db.prepare(`SELECT id FROM wake_requests WHERE lower(machine)=lower(?) AND harness=? AND lower(session_uuid)=lower(?)
    AND status IN ('pending','attempting') ORDER BY id LIMIT 1`).get(session.machine, session.harness, session.session_uuid) as {
        id: number;
    } | undefined;
    const report = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(session.machine) as {
        panes_json: string;
        updated_at: string;
    } | undefined;
    const fresh = !!report && now - Date.parse(report.updated_at) <= JOB_SWITCH_REPORT_MS;
    let panes: {
        session_uuid?: unknown;
        harness?: unknown;
        dead?: unknown;
        state?: unknown;
        id?: unknown;
    }[] = [];
    try {
        const list = fresh ? JSON.parse(report!.panes_json) : [];
        panes = Array.isArray(list) ? list : [];
    }
    catch {
        panes = [];
    }
    const live = panes.filter(p => p && !p.dead && p.harness === session.harness && typeof p.session_uuid === "string"
        && p.session_uuid.toLowerCase() === session.session_uuid.toLowerCase());
    const working = live.find(p => p.state !== "idle");
    const busy = waiting ? `wake ${waiting.id} is still waiting for it`
        : !quiet ? `it was active ${Math.round((now - Date.parse(session.last_at!)) / 1000)} s ago (a switch waits for ${JOB_SWITCH_IDLE_MS / 60000} min of quiet)`
            : !fresh ? `its device has not reported its panes in the last ${JOB_SWITCH_REPORT_MS / 1000} s, so its pane is not known to be idle`
                : working ? `its pane ${String(working.id ?? "")} is reported ${String(working.state ?? "without a state")}, not idle`.replace("pane  is", "pane is")
                    : null;
    return { session_id: session.id, configured: { model, effort }, running: { model: running.model, effort: running.effort, source: running.model_source },
        idle: busy === null, last_at: session.last_at, busy };
}
export function jobRunSwitch(db: DB, taskId: number): number | null {
    return (db.prepare("SELECT switch_id FROM device_job_run_switches WHERE task_id=?").get(taskId) as {
        switch_id: number;
    } | undefined)?.switch_id ?? null;
}
export function recordJobRunSwitch(db: DB, taskId: number, switchId: number): void {
    db.prepare("INSERT OR IGNORE INTO device_job_run_switches(task_id,switch_id) VALUES (?,?)").run(taskId, switchId);
}
export function noteJobModelMismatch(db: DB, job: DeviceJob, task: DeviceTask, gap: JobModelGap, why: string, now = Date.now()): number | null {
    const resident = refusalResident(db);
    const to = job.notify && job.notify !== "human" ? job.notify : resident?.handle ?? null;
    if (!to)
        return null;
    const head = `Device job ${job.name} on ${task.machine} is set to ${gap.configured.model}${gap.configured.effort ? ` (effort ${gap.configured.effort})` : ""}, `
        + `but its open agent runs ${gap.running.model}${gap.running.effort ? ` (effort ${gap.running.effort})` : ""}.`;
    const since = new Date(now - 86400000).toISOString();
    if (db.prepare("SELECT 1 FROM ledger_messages WHERE from_handle='earmark' AND to_addr=? AND substr(body,1,?)=? AND ts>? LIMIT 1").get(to, head.length, head, since))
        return null;
    const body = `${head} Run ${task.id} went to it by mail and wake on its current model, because ${why}. The next run switches it when it is idle; `
        + `to switch now: POST /api/v1/ledger/agents/switch-model with session_id ${gap.session_id}.`;
    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')")
        .run(to, body).lastInsertRowid);
    recordMessage(db, id, []);
    return id;
}
export function agentJobEvidence(db: DB, job: DeviceJob, task: DeviceTask): {
    message_id: number;
    wake: {
        id: number;
        status: string;
        reason: string | null;
    } | null;
    active_after: boolean;
} | null {
    if (job.kind !== "agent" || !job.agent || !job.agent_session)
        return null;
    const body = agentRunPrompt({ ...job, agent: job.agent }, task.id);
    const message = db.prepare("SELECT id,ts FROM ledger_messages WHERE from_handle='device-jobs' AND body=? ORDER BY id LIMIT 1").get(body) as {
        id: number;
        ts: string;
    } | undefined;
    if (!message)
        return null;
    const wake = db.prepare("SELECT id,status,reason FROM wake_requests WHERE message_id=? ORDER BY id LIMIT 1").get(message.id) as {
        id: number;
        status: string;
        reason: string | null;
    } | undefined;
    const active = db.prepare(`SELECT 1 FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE m.name=? AND s.session_uuid=? AND s.last_at>? LIMIT 1`).get(task.machine, job.agent_session.session_uuid, message.ts);
    return { message_id: message.id, wake: wake ?? null, active_after: Boolean(active) };
}
const MISSED_GRACE_MS = 15 * 60000;
const MIN_MISSED_GRACE_MS = 2 * 60000;
const jobStepMs = (job: DeviceJob) => job.schedule.kind === "interval" ? job.schedule.seconds * 1000 : job.schedule.kind === "daily" ? 86400000 : 0;
function missedGraceMs(job: DeviceJob): number {
    const step = jobStepMs(job);
    return step ? Math.max(MIN_MISSED_GRACE_MS, Math.min(MISSED_GRACE_MS, step / 2)) : MISSED_GRACE_MS;
}
export function missedRunReason(db: DB, jobId: string, slot: string | null, machine: string, now = Date.now()): string | null {
    if (!slot)
        return null;
    const job = deviceJob(db, jobId), at = Date.parse(slot);
    if (!job || !Number.isFinite(at) || job.catch_up === "once")
        return null;
    const step = jobStepMs(job);
    if (now - at <= missedGraceMs(job))
        return null;
    const later = step ? Math.floor((now - at) / step) : 0;
    return `missed: ${machine} was offline or asleep at ${slot}${later ? ` (and ${later} later slot${later === 1 ? "" : "s"})` : ""}; the next slot runs as usual.`;
}
const PIN_NEAR_WORD = [
    /\b(?:unlock|passcode|pin|pincode|password|passwd|passphrase)\b[^\n]{0,40}?(?<!\d)(?<!\d[.:])\d{4,8}(?!\d)(?![.:]\d)/i,
    /(?<!\d)(?<!\d[.:])\d{4,8}(?!\d)(?![.:]\d)[^\n]{0,20}?\b(?:unlock|passcode|pin|pincode|password|passwd|passphrase)\b/i,
];
export function jobSecretShaped(text: string): boolean {
    return credentialShaped(text) || PIN_NEAR_WORD.some(pattern => pattern.test(text));
}
