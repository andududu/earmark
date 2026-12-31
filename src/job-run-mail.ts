import type { DB } from "./db.js";
import { deviceJob, nextSlot } from "./device-jobs.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
export const HELD_MAIL_MAX_AGE_MS = 7 * 24 * 3600000;
export function ensureJobRunMailSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS job_run_held_mail (
    message_id INTEGER NOT NULL, job_id TEXT NOT NULL, from_launch INTEGER NOT NULL, to_handle TEXT NOT NULL,
    held_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    forwarded_to TEXT, forward_id INTEGER, forwarded_at TEXT, PRIMARY KEY(message_id, job_id))`);
}
const has = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
export interface FinishedJobRun {
    job_id: string;
    job_name: string;
    launch_id: number;
    task_id: number;
    next_slot: string | null;
    contact: string | null;
}
export function freshJobRunOf(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}, now = Date.now()): FinishedJobRun | null {
    if (!["device_job_launches", "device_jobs", "launches", "launch_parents"].every(t => has(db, t)))
        return null;
    const run = db.prepare(`SELECT n.job_id, n.launch_id, n.task_id FROM device_job_launches n
      JOIN device_jobs j ON j.id=n.job_id JOIN launches l ON l.id=n.launch_id JOIN launch_parents p ON p.launch_id=n.launch_id
    WHERE lower(p.child_session_uuid)=lower(?) AND l.machine=? COLLATE NOCASE AND l.harness=? AND l.resume_uuid IS NULL
      AND j.kind='agent' AND json_extract(j.agent_json,'$.mode')='fresh'
    ORDER BY n.launch_id DESC LIMIT 1`).get(target.session_uuid, target.machine, target.harness) as {
        job_id: string;
        launch_id: number;
        task_id: number;
    } | undefined;
    if (!run)
        return null;
    const job = deviceJob(db, run.job_id);
    if (!job)
        return null;
    const single = (address: string | null | undefined) => address && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(address) && address !== "human" ? address : null;
    return { job_id: job.id, job_name: job.name, launch_id: run.launch_id, task_id: run.task_id,
        next_slot: job.enabled ? nextSlot(job.schedule, job.last_slot, now) : null,
        contact: single(job.agent?.report_to) ?? single(job.notify) };
}
export function holdForNextRun(db: DB, run: FinishedJobRun, row: {
    id: number;
    message_id: number;
    to_handle: string;
}): void {
    ensureJobRunMailSchema(db);
    db.prepare("INSERT OR IGNORE INTO job_run_held_mail(message_id,job_id,from_launch,to_handle) VALUES (?,?,?,?)")
        .run(row.message_id, run.job_id, run.launch_id, row.to_handle);
    db.prepare(`UPDATE wake_requests SET status='unavailable',reason='job_run_finished',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id=? AND status='pending'`).run(row.id);
    console.info(`[job-run-mail] message #${row.message_id} to @${row.to_handle}: run ${run.task_id} of job ${run.job_name} has finished; ` +
        `held for its next run (${run.next_slot ?? "none scheduled"}), wake ${row.id} closed`);
}
export function finishedRunText(run: FinishedJobRun, fallbackContact: string | null): string {
    const contact = run.contact ?? fallbackContact;
    const sooner = contact ? `contact @${contact}` : "contact the job's owner";
    const when = run.next_slot ? `${run.next_slot.slice(0, 16).replace("T", " ")} UTC` : null;
    return `that agent was run ${run.task_id} of the scheduled job ${run.job_name}, which has finished. A finished job run is not revived. ` +
        (when ? `The job's next run starts ${when} as a new agent, and Earmark will pass this message to it once it is running. For anything sooner, ${sooner}.`
            : `The job has no further run scheduled, so nothing will pick this message up: ${sooner}.`);
}
export interface ForwardResult {
    job: string;
    handle: string;
    messages: number[];
    note_id: number;
}
export function forwardJobRunMail(db: DB, now = Date.now()): ForwardResult[] {
    if (!has(db, "job_run_held_mail") || !["device_job_launches", "launches", "launch_parents", "ledger_agents"].every(t => has(db, t)))
        return [];
    const since = new Date(now - HELD_MAIL_MAX_AGE_MS).toISOString();
    const expired = db.prepare("UPDATE job_run_held_mail SET forwarded_at=? WHERE forwarded_at IS NULL AND held_at<?").run(new Date(now).toISOString(), since);
    if (expired.changes)
        console.info(`[job-run-mail] ${expired.changes} held message(s) dropped after a week with no later run`);
    const held = db.prepare(`SELECT h.message_id, h.job_id, h.from_launch, m.from_handle FROM job_run_held_mail h
    JOIN ledger_messages m ON m.id=h.message_id WHERE h.forwarded_at IS NULL ORDER BY h.message_id`).all() as {
        message_id: number;
        job_id: string;
        from_launch: number;
        from_handle: string;
    }[];
    const out: ForwardResult[] = [];
    for (const jobId of [...new Set(held.map(h => h.job_id))]) {
        const rows = held.filter(h => h.job_id === jobId);
        const after = Math.min(...rows.map(r => r.from_launch));
        const next = db.prepare(`SELECT a.handle, l.machine, l.harness, p.child_session_uuid session_uuid FROM device_job_launches n
        JOIN launches l ON l.id=n.launch_id JOIN launch_parents p ON p.launch_id=n.launch_id
        JOIN ledger_agents a ON lower(a.session_uuid)=lower(p.child_session_uuid) AND a.machine=l.machine COLLATE NOCASE AND a.external=0
      WHERE n.job_id=? AND n.launch_id>? AND p.child_session_uuid IS NOT NULL ORDER BY n.launch_id DESC LIMIT 1`).get(jobId, after) as {
            handle: string;
            machine: string;
            harness: string;
            session_uuid: string;
        } | undefined;
        if (!next || !liveSession(db, next))
            continue;
        const job = deviceJob(db, jobId);
        const list = rows.map(r => `#${r.message_id} from @${r.from_handle}`).join(", ");
        const body = `Mail for an earlier run of your job ${job?.name ?? jobId} that had finished before it could read it: ${list}. ` +
            `Read each with GET /api/v1/ledger/messages/<id> and answer its sender if it still needs an answer.`;
        const id = db.transaction(() => {
            const noteId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority)
        VALUES('earmark',?,'note','message',?,'normal')`).run(next.handle, body).lastInsertRowid);
            recordMessage(db, noteId, []);
            queuePlatformWake(db, noteId, next.handle);
            const mark = db.prepare("UPDATE job_run_held_mail SET forwarded_to=?,forward_id=?,forwarded_at=? WHERE message_id=? AND job_id=? AND forwarded_at IS NULL");
            for (const r of rows)
                mark.run(next.handle, noteId, new Date(now).toISOString(), r.message_id, jobId);
            return noteId;
        })();
        console.info(`[job-run-mail] job ${job?.name ?? jobId}: ${rows.length} held message(s) passed to @${next.handle} in note #${id}`);
        out.push({ job: job?.name ?? jobId, handle: next.handle, messages: rows.map(r => r.message_id), note_id: id });
    }
    return out;
}
function liveSession(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): boolean {
    return !!db.prepare(`SELECT 1 FROM tmux_inventory t, json_each(t.panes_json) p
      WHERE lower(t.machine)=lower(?) AND t.updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')
        AND lower(json_extract(p.value,'$.session_uuid'))=lower(?) AND json_extract(p.value,'$.harness')=? AND json_extract(p.value,'$.dead')=0`)
        .get(target.machine, target.session_uuid, target.harness);
}
