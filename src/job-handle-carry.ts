import type { DB } from "./db.js";
import { previousJobHolder } from "./device-jobs.js";
import { HandleRebindError, rebindHandle, type RebindRefusal } from "./handle-rebind.js";
import { ensureLaunchParentSchema } from "./launch-parents.js";
export const CARRY_WINDOW_MS = 2 * 3600000;
export const CARRY_GRACE_MS = 10 * 60000;
const RETRY: ReadonlySet<RebindRefusal> = new Set(["session_unrecorded", "old_session_live", "closure_unconfirmed", "pending_offers", "successor_not_live"]);
const has = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
export function ensureJobHandleCarrySchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS job_handle_carries (
    launch_id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, handle TEXT, outcome TEXT NOT NULL, detail TEXT,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
}
export type CarryResult = {
    launch_id: number;
    job: string;
    handle: string | null;
    outcome: string;
    detail?: string;
};
export function carryJobHandles(db: DB, now = Date.now()): CarryResult[] {
    if (!["device_job_launches", "device_jobs", "device_tasks", "device_job_dispatches", "launches", "ledger_agents"].every(t => has(db, t)))
        return [];
    ensureLaunchParentSchema(db);
    ensureJobHandleCarrySchema(db);
    const runs = db.prepare(`SELECT n.launch_id,n.task_id,n.job_id,j.name,l.machine,l.harness,lower(p.child_session_uuid) child
    FROM device_job_launches n JOIN device_jobs j ON j.id=n.job_id JOIN launches l ON l.id=n.launch_id JOIN launch_parents p ON p.launch_id=l.id
    WHERE j.kind='agent' AND json_extract(j.agent_json,'$.mode')='fresh' AND json_extract(j.agent_json,'$.keep_handle')=1
      AND l.status='launched' AND l.resume_uuid IS NULL

      AND NOT EXISTS (SELECT 1 FROM device_job_dispatches d WHERE d.task_id=n.task_id AND json_extract(d.job_json,'$.agent.mode')='resume')
      AND p.child_session_uuid IS NOT NULL AND COALESCE(l.done_at,l.created_at)>=? AND COALESCE(l.done_at,l.created_at)<=?
      AND NOT EXISTS (SELECT 1 FROM job_handle_carries c WHERE c.launch_id=n.launch_id)
      AND NOT EXISTS (SELECT 1 FROM ledger_agents a WHERE lower(a.session_uuid)=lower(p.child_session_uuid) AND a.machine=l.machine)
    ORDER BY n.launch_id LIMIT 20`).all(new Date(now - CARRY_WINDOW_MS).toISOString(), new Date(now - CARRY_GRACE_MS).toISOString()) as {
        launch_id: number;
        task_id: number;
        job_id: string;
        name: string;
        machine: string;
        harness: string;
        child: string;
    }[];
    const out: CarryResult[] = [];
    const record = (r: CarryResult) => {
        db.prepare("INSERT OR IGNORE INTO job_handle_carries(launch_id,job_id,handle,outcome,detail) VALUES (?,?,?,?,?)").run(r.launch_id, r.job, r.handle, r.outcome, r.detail ?? null);
    };
    for (const run of runs) {
        const holder = previousJobHolder(db, run.machine, run.job_id, run.task_id);
        if (!holder) {
            const r = { launch_id: run.launch_id, job: run.name, handle: null, outcome: "no_earlier_handle" };
            record(r);
            out.push(r);
            console.error(`[job-handle] launch ${run.launch_id} (${run.name}): no earlier run of this job holds a handle; nothing to carry`);
            continue;
        }
        try {
            const moved = db.transaction(() => rebindHandle(db, holder.handle, run.child, run.harness, `device-jobs:${run.name}`, run.machine, { now }))();
            const r = { launch_id: run.launch_id, job: run.name, handle: holder.handle, outcome: "moved", detail: `${moved.old_session_uuid} -> ${moved.new_session_uuid} (${moved.kind})` };
            record(r);
            out.push(r);
            console.error(`[job-handle] launch ${run.launch_id} (${run.name}): @${holder.handle} moved to its new run, ${r.detail}`);
        }
        catch (error) {
            if (!(error instanceof HandleRebindError))
                throw error;
            const r = { launch_id: run.launch_id, job: run.name, handle: holder.handle, outcome: RETRY.has(error.reason) ? "retry" : "refused", detail: `${error.reason}: ${error.message}` };
            if (r.outcome === "refused")
                record(r);
            out.push(r);
            console.error(`[job-handle] launch ${run.launch_id} (${run.name}): @${holder.handle} not moved (${r.outcome}), ${r.detail}`);
        }
    }
    return out;
}
