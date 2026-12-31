import { launchPaneSession, reportedPanes } from "./launch-parents.js";
import type { DB } from "./db.js";
import { heldDeviceTask } from "./device-tasks.js";
import { dispatchedJob } from "./harness-fallback.js";
import { agentRunPrompt } from "./device-jobs.js";
export function initJobLaunchIdentity(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS device_job_launches (
    launch_id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL UNIQUE,
    job_id TEXT NOT NULL, agent_name TEXT NOT NULL)`);
}
export class JobLaunchIdentityError extends Error {
}
export interface JobLaunchOwner {
    task_id: number;
    job_id: string;
    agent_name: string;
}
export function jobLaunchOwner(db: DB, machine: string | null, b: any): JobLaunchOwner | null {
    if (b?.job_run === undefined)
        return null;
    const fail = (): never => { throw new JobLaunchIdentityError("A job launch needs its own active task claim and unchanged dispatched instructions."); };
    const ref = b.job_run;
    if (!machine || !ref || !Number.isSafeInteger(ref.id) || b.route || b.incognito || b.placement || b.parent_session || b.from || b.no_prompt || b.mode != null)
        return fail();
    const task = heldDeviceTask(db, machine, ref.id, ref.token);
    if (!task || task.kind !== "job" || !task.job_id)
        return fail();
    const job = dispatchedJob(db, task.id), agent = job?.agent;
    if (!job || job.id !== task.job_id || job.machine !== machine || job.kind !== "agent" || !agent ||
        (job.agent_session && agent.mode === "resume") ||
        b.machine !== machine || b.harness !== agent.harness || b.cwd !== agent.cwd || b.model !== agent.model ||
        b.reasoning_effort !== agent.effort || b.name !== agent.agent_name ||
        (b.system_prompt ?? null) !== agent.system_prompt || b.prompt !== agentRunPrompt({ ...job, agent }, task.id))
        return fail();
    return { task_id: task.id, job_id: job.id, agent_name: agent.agent_name };
}
export function sameJobHandleSuccessor(db: DB, machine: string, oldSession: string, oldHarness: string, target: string, harness: string): boolean {
    initJobLaunchIdentity(db);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_job_dispatches'").get())
        return false;
    return !!db.prepare(`SELECT 1 FROM device_job_launches n
    JOIN device_tasks nt ON nt.id=n.task_id AND nt.job_id=n.job_id AND nt.kind='job'
    JOIN launches nl ON nl.id=n.launch_id AND nl.status='launched'
    JOIN launch_parents np ON np.launch_id=nl.id
    JOIN device_tasks ot ON ot.job_id=n.job_id AND ot.kind='job' AND ot.id<nt.id
    JOIN device_job_dispatches od ON od.task_id=ot.id
    LEFT JOIN device_job_launches oi ON oi.task_id=ot.id
    JOIN launches ol ON ol.id=COALESCE(oi.launch_id,json_extract(ot.result_json,'$.agent.launch_id')) AND ol.status='launched'
    JOIN launch_parents op ON op.launch_id=ol.id
    WHERE nl.machine=? AND nt.machine=nl.machine AND nl.harness=? AND np.child_session_uuid=?
      AND ol.machine=nl.machine AND ot.machine=ol.machine AND ol.harness=? AND op.child_session_uuid=?
      AND json_extract(od.job_json,'$.id')=n.job_id
      AND json_extract(od.job_json,'$.kind')='agent'
      AND json_extract(od.job_json,'$.machine')=ot.machine
      AND json_extract(od.job_json,'$.agent.harness')=ol.harness
      AND ((oi.launch_id IS NOT NULL AND oi.job_id=n.job_id AND oi.agent_name=n.agent_name)
        OR (oi.launch_id IS NULL AND NOT EXISTS (SELECT 1 FROM device_job_launches claimed WHERE claimed.launch_id=ol.id)))
      AND json_extract(od.job_json,'$.agent.agent_name')=n.agent_name
      AND ol.agent_name=n.agent_name
    LIMIT 1`).get(machine, harness, target, oldHarness, oldSession);
}
export async function waitForJobChild(db: DB, machine: string, oldSession: string, target: string, harness: string, signal: AbortSignal): Promise<"retry" | "pending" | null> {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='device_job_launches'").get())
        return null;
    const candidates = () => db.prepare(`SELECT DISTINCT l.id,l.tmux_pane_id,l.harness
    FROM launch_parents previous JOIN device_job_launches old ON old.launch_id=previous.launch_id
    JOIN device_job_launches n ON n.job_id=old.job_id AND n.task_id>old.task_id AND n.agent_name=old.agent_name
    JOIN launches l ON l.id=n.launch_id JOIN launch_parents p ON p.launch_id=l.id
    WHERE previous.child_session_uuid=? AND l.machine=? AND l.harness=? AND l.agent_name=n.agent_name
      AND l.status='launched' AND l.resume_uuid IS NULL AND l.tmux_pane_id IS NOT NULL
      AND l.done_at>=? AND p.child_session_uuid IS NULL LIMIT 2`)
        .all(oldSession, machine, harness, new Date(Date.now() - 120000).toISOString()) as {
        id: number;
        tmux_pane_id: string;
        harness: string;
    }[];
    const initial = candidates();
    if (initial.length !== 1)
        return null;
    const launch = initial[0];
    const observed = db.prepare("SELECT child_session_uuid FROM launch_parents WHERE launch_id=?");
    for (let i = 0; i < 12 && !signal.aborted; i++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (signal.aborted || !db.open)
            return null;
        const row = observed.get(launch.id) as {
            child_session_uuid: string | null;
        } | undefined;
        if (!row)
            return null;
        const child = row.child_session_uuid ?? launchPaneSession(reportedPanes(db, machine), launch);
        if (child)
            return child === target ? "retry" : null;
    }
    const remaining = candidates();
    return remaining.length === 1 && remaining[0].id === launch.id ? "pending" : null;
}
