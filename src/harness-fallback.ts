import type { DB } from "./db.js";
import { JobInputError, type DeviceJob } from "./device-jobs.js";
export interface HarnessFallback {
    machine: string;
    enabled: boolean;
    active: boolean;
    since: string | null;
    until: string | null;
    reason: string;
    set_by: string | null;
}
export function harnessFallback(db: DB, machine: string, now = Date.now()): HarnessFallback {
    const row = db.prepare("SELECT * FROM device_harness_fallback WHERE machine=?").get(machine) as (Omit<HarnessFallback, "enabled" | "active"> & {
        enabled: number;
    }) | undefined;
    return row ? { ...row, enabled: row.enabled === 1, active: row.enabled === 1 && (!row.until || Date.parse(row.until) > now) }
        : { machine, enabled: false, active: false, since: null, until: null, reason: "", set_by: null };
}
export function setHarnessFallback(db: DB, machine: string, input: any, actor: string, now = Date.now()): HarnessFallback {
    const fail = (message: string): never => { throw new JobInputError(message); };
    if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.enabled !== "boolean")
        fail("enabled must be true or false.");
    if (Object.keys(input).some(k => !["enabled", "until", "reason"].includes(k)))
        fail("Unknown harness fallback field.");
    if (input.until != null && (typeof input.until !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(input.until) || !Number.isFinite(Date.parse(input.until))))
        fail("until must be an ISO timestamp with a time zone, or null.");
    if (input.enabled && input.until && Date.parse(input.until) <= now)
        fail("until must be in the future.");
    if (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 500 || /[\x00-\x1f\x7f]/.test(input.reason)))
        fail("reason: up to 500 characters.");
    return db.transaction(() => {
        const before = harnessFallback(db, machine, now), at = new Date(now).toISOString();
        db.prepare(`INSERT INTO device_harness_fallback(machine,enabled,since,until,reason,set_by) VALUES (?,?,?,?,?,?)
      ON CONFLICT(machine) DO UPDATE SET enabled=excluded.enabled,since=excluded.since,until=excluded.until,reason=excluded.reason,set_by=excluded.set_by`)
            .run(machine, +input.enabled, at, input.until ? new Date(input.until).toISOString() : null, input.reason ?? "", actor);
        const after = harnessFallback(db, machine, now);
        db.prepare("INSERT INTO device_harness_fallback_audit(machine,at,actor,action,detail_json) VALUES (?,?,?,?,?)")
            .run(machine, at, actor, input.enabled ? "enable" : "disable", JSON.stringify({ before, after }));
        return after;
    })();
}
export function expireHarnessFallbacks(db: DB, now = Date.now()): number {
    return db.transaction(() => {
        const rows = db.prepare("SELECT machine FROM device_harness_fallback WHERE enabled=1 AND until<=?").all(new Date(now).toISOString()) as {
            machine: string;
        }[];
        for (const { machine } of rows) {
            db.prepare("UPDATE device_harness_fallback SET enabled=0 WHERE machine=?").run(machine);
            db.prepare("INSERT INTO device_harness_fallback_audit(machine,at,actor,action,detail_json) VALUES (?,?,?,'expire',?)")
                .run(machine, new Date(now).toISOString(), "system:expiry", JSON.stringify(harnessFallback(db, machine, now)));
        }
        return rows.length;
    })();
}
export function effectiveJob(db: DB, job: DeviceJob, now = Date.now()): DeviceJob {
    if (!job.agent?.fallback || !harnessFallback(db, job.machine, now).active)
        return job;
    const agent = { ...job.agent, ...job.agent.fallback };
    const saved = db.prepare("SELECT session_uuid FROM device_job_sessions WHERE job_id=? AND harness=?").get(job.id, agent.harness) as {
        session_uuid: string;
    } | undefined;
    const uuid = agent.harness === job.agent.harness ? job.agent_session?.session_uuid : saved?.session_uuid;
    const session = uuid ? db.prepare(`SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE m.name=? AND s.harness=? AND s.session_uuid=?`).get(job.machine, agent.harness, uuid) as {
        id: string;
    } | undefined : null;
    return { ...job, agent, agent_session: uuid ? { session_uuid: uuid, session_id: session?.id ?? null } : null };
}
export function snapshotJobDispatch(db: DB, taskId: number, job: DeviceJob, now = Date.now()): DeviceJob {
    db.prepare("INSERT OR IGNORE INTO device_job_dispatches(task_id,job_json) VALUES (?,?)").run(taskId, JSON.stringify(effectiveJob(db, job, now)));
    return dispatchedJob(db, taskId)!;
}
export function dispatchedJob(db: DB, taskId: number): DeviceJob | null {
    const row = db.prepare("SELECT job_json FROM device_job_dispatches WHERE task_id=?").get(taskId) as {
        job_json: string;
    } | undefined;
    return row ? JSON.parse(row.job_json) : null;
}
