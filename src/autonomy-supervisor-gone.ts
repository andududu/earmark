import type { DB } from "./db.js";
import type { AutonomyStore } from "./autonomy-store.js";
import type { AutonomyJobRevision } from "./autonomy-jobs.js";
import { recordMessage } from "./team-space.js";
export const GONE_OPEN_RUNS = 2;
export const INVENTORY_FRESH_MS = 5 * 60000;
const OPEN_RUN_STATES = ["delivered", "uncertain"];
export function ensureSupervisorGoneSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_supervisor_gone(
    id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, assignment_id TEXT NOT NULL, session_uuid TEXT NOT NULL, handle TEXT NOT NULL,
    opened_at TEXT NOT NULL, note_message_id INTEGER, folded INTEGER NOT NULL DEFAULT 0, closed_at TEXT, close_reason TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS autonomy_supervisor_gone_open ON autonomy_supervisor_gone(job_id) WHERE closed_at IS NULL;`);
}
export type SupervisorGoneEpisode = {
    id: number;
    jobId: string;
    assignmentId: string;
    sessionUuid: string;
    handle: string;
    openedAt: string;
    noteMessageId: number | null;
    folded: number;
};
type Binding = {
    assignmentId: string;
    sessionUuid: string;
    handle: string;
    machine: string;
    harness: string;
};
function supervisorBinding(db: DB, store: AutonomyStore, job: AutonomyJobRevision): Binding | null {
    const assignment = store.getAssignment(job.supervisorAssignmentId);
    if (!assignment?.binding?.sessionUuid)
        return null;
    const machine = db.prepare("SELECT name FROM machines WHERE id=?").get(assignment.binding.machineId) as {
        name: string;
    } | undefined;
    return machine ? { assignmentId: assignment.assignmentId, sessionUuid: assignment.binding.sessionUuid, handle: assignment.binding.handle, machine: machine.name,
        harness: assignment.binding.harness } : null;
}
function paneState(db: DB, binding: Binding, now: number): "live" | "absent" | null {
    const row = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(binding.machine) as {
        panes_json: string;
        updated_at: string;
    } | undefined;
    if (!row || !(now - Date.parse(row.updated_at) <= INVENTORY_FRESH_MS))
        return null;
    try {
        const panes = (JSON.parse(row.panes_json) as Array<{
            session_uuid?: string;
            harness?: string;
            dead?: boolean;
        }>).filter(p => !p.dead);
        if (panes.some(p => p.session_uuid === binding.sessionUuid))
            return "live";
        if (panes.some(p => !p.session_uuid && (!p.harness || p.harness === binding.harness)))
            return null;
        return "absent";
    }
    catch {
        return null;
    }
}
function lastRunsOpen(db: DB, jobId: string): boolean {
    const states = (db.prepare("SELECT state FROM autonomy_job_runs WHERE job_id=? ORDER BY created_at DESC, run_id DESC LIMIT ?").all(jobId, GONE_OPEN_RUNS) as {
        state: string;
    }[])
        .map(r => r.state);
    return states.length === GONE_OPEN_RUNS && states.every(s => OPEN_RUN_STATES.includes(s));
}
const residentHandle = (db: DB): string | null => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
    ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string | null;
    } | undefined)?.handle ?? null : null;
const view = (r: Record<string, any>): SupervisorGoneEpisode => ({ id: r.id, jobId: r.job_id, assignmentId: r.assignment_id, sessionUuid: r.session_uuid,
    handle: r.handle, openedAt: r.opened_at, noteMessageId: r.note_message_id ?? null, folded: r.folded });
export function openSupervisorGone(db: DB, jobId: string): SupervisorGoneEpisode | null {
    ensureSupervisorGoneSchema(db);
    const row = db.prepare("SELECT * FROM autonomy_supervisor_gone WHERE job_id=? AND closed_at IS NULL").get(jobId) as Record<string, any> | undefined;
    return row ? view(row) : null;
}
export function syncSupervisorGone(db: DB, store: AutonomyStore, job: AutonomyJobRevision, now: number): SupervisorGoneEpisode | null {
    ensureSupervisorGoneSchema(db);
    const at = new Date(now).toISOString();
    const open = openSupervisorGone(db, job.jobId);
    const binding = job.launch ? null : supervisorBinding(db, store, job);
    const close = (reason: string) => { db.prepare("UPDATE autonomy_supervisor_gone SET closed_at=?,close_reason=? WHERE id=?").run(at, reason, open!.id); return null; };
    if (open) {
        if (!binding || binding.assignmentId !== open.assignmentId || binding.sessionUuid !== open.sessionUuid)
            return close("rebound");
        if (paneState(db, binding, now) === "live")
            return close("supervisor_back");
        return open;
    }
    if (!binding || !residentHandle(db) || paneState(db, binding, now) !== "absent" || !lastRunsOpen(db, job.jobId))
        return null;
    return db.transaction(() => {
        const id = Number(db.prepare(`INSERT INTO autonomy_supervisor_gone(job_id,assignment_id,session_uuid,handle,opened_at) VALUES (?,?,?,?,?)`)
            .run(job.jobId, binding.assignmentId, binding.sessionUuid, binding.handle, at).lastInsertRowid);
        const to = residentHandle(db)!;
        {
            const open = (db.prepare(`SELECT COUNT(*) n FROM autonomy_job_runs WHERE job_id=? AND state IN (${OPEN_RUN_STATES.map(() => "?").join(",")})`)
                .get(job.jobId, ...OPEN_RUN_STATES) as {
                n: number;
            }).n;
            const body = [`Autonomy job "${job.title}" (${job.jobId}): its supervisor @${binding.handle} is gone.`,
                `Its session ${binding.sessionUuid} has no live pane on ${binding.machine}, and its last ${GONE_OPEN_RUNS} runs are still unanswered (${open} open in all).`,
                "Earmark reserves no new runs for this job and folds its open runs' stall notices into this one note instead of notifying Owner per run. Nothing is resent, settled or disabled.",
                "It resumes by itself when that session has a live pane again or the job is bound to another supervisor. Disabling the job is the owner's (POST /api/v1/ledger/autonomy/jobs/:id/revisions, enabled:false, signed in)."].join("\n");
            const message = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')")
                .run(to, body).lastInsertRowid);
            recordMessage(db, message, []);
            db.prepare("UPDATE autonomy_supervisor_gone SET note_message_id=? WHERE id=?").run(message, id);
        }
        return view(db.prepare("SELECT * FROM autonomy_supervisor_gone WHERE id=?").get(id) as Record<string, any>);
    })();
}
export function foldIntoSupervisorGone(db: DB, episodeId: number): void {
    db.prepare("UPDATE autonomy_supervisor_gone SET folded=folded+1 WHERE id=?").run(episodeId);
}
