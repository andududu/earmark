import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { AutonomyStore } from "./autonomy-store.js";
import { AutonomyJobStore } from "./autonomy-jobs.js";
import { runCompletion } from "./autonomy-runtime.js";
import { OWNER_NOTICE_INTERVAL_MS, type OwnerNotification } from "./autonomy-runtime-api.js";
import { foldIntoSupervisorGone, syncSupervisorGone } from "./autonomy-supervisor-gone.js";
export const STALL_NOTICES_PER_PASS = 5;
export const STOP_HELD_NOTICE_ATTEMPTS = 6;
export type StallNotice = {
    runId: string;
    cause: string;
    channel: "telegram" | "earmark" | null;
    status: string;
    reason: string | null;
};
const requestId = (runId: string, kind = "autonomy-stall:") => {
    const h = createHash("sha256").update(kind + runId).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const cut = (text: string, max: number) => {
    const chars = Array.from(text.replace(/\s+/g, " ").trim());
    return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
};
export function ensureStallNoticeSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_stall_notices(run_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, cause TEXT NOT NULL,
    channel TEXT, status TEXT NOT NULL, notice_id TEXT, reason TEXT, created_at TEXT NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_stop_notices(run_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, cause TEXT NOT NULL,
    channel TEXT, status TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL)`);
}
export function notifyStalledRuns(db: DB, options: {
    ownerNotification: OwnerNotification;
    now?: () => number;
    log?: (line: string) => void;
}): StallNotice[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_job_runs'").get())
        return [];
    ensureStallNoticeSchema(db);
    const now = options.now ?? Date.now, at = now(), jobs = new AutonomyJobStore(db), store = new AutonomyStore(db);
    const open = db.prepare(`SELECT run_id FROM autonomy_job_runs r WHERE state IN ('delivered','uncertain')
    AND NOT EXISTS (SELECT 1 FROM autonomy_stall_notices s WHERE s.run_id=r.run_id) ORDER BY updated_at LIMIT 100`).all() as Array<{
        run_id: string;
    }>;
    const settleNotices = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_owner_notices'").get());
    const sent: StallNotice[] = [];
    for (const { run_id } of open) {
        if (sent.length >= STALL_NOTICES_PER_PASS)
            break;
        try {
            const notice = noticeFor(run_id);
            if (notice)
                sent.push(notice);
        }
        catch (error) {
            (options.log ?? (line => console.error(line)))(`autonomy: stall notice for run ${run_id} failed: ${(error as Error).message}`);
        }
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_run_stops'").get()) {
        const held = db.prepare(`SELECT s.run_id, s.state, s.attempts FROM autonomy_run_stops s
      WHERE ((s.state='deferred' AND s.attempts>=?) OR s.state='unknown')
      AND NOT EXISTS (SELECT 1 FROM autonomy_stop_notices n WHERE n.run_id=s.run_id) ORDER BY s.created_at LIMIT 100`)
            .all(STOP_HELD_NOTICE_ATTEMPTS) as Array<{
            run_id: string;
            state: string;
            attempts: number;
        }>;
        for (const row of held) {
            if (sent.length >= STALL_NOTICES_PER_PASS)
                break;
            try {
                const notice = stopHeldNotice(row);
                if (notice)
                    sent.push(notice);
            }
            catch (error) {
                (options.log ?? (line => console.error(line)))(`autonomy: stop notice for run ${row.run_id} failed: ${(error as Error).message}`);
            }
        }
    }
    return sent;
    function noticeFor(run_id: string): StallNotice | null {
        const run = jobs.getRun(run_id), job = run ? jobs.getJob(run.jobId) : null;
        if (!run || !job)
            return null;
        const stall = runCompletion(db, run, at).stall;
        if (!stall)
            return null;
        const gone = syncSupervisorGone(db, store, job, at);
        if (gone) {
            db.prepare("INSERT INTO autonomy_stall_notices(run_id,goal_id,cause,channel,status,notice_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?)")
                .run(run.runId, job.goalId, stall.cause, null, "folded", null, `supervisor_gone:${gone.id}`, new Date(at).toISOString());
            foldIntoSupervisorGone(db, gone.id);
            return null;
        }
        const goal = store.getGoal(job.goalId);
        const body = [`Autonomy run stalled: ${cut(job.title, 120)}${goal ? ` (goal: ${cut(goal.title, 120)})` : ""}.`,
            `Run ${run.runId}, slot ${run.dueSlot}, state ${run.state}.`,
            `Cause: ${stall.cause}. ${cut(stall.detail, 900)}`,
            `Stalled since ${stall.since}. Earmark will not resend, revive or stop anything for this; the supervisor or you decide. Full detail is on the run in Earmark.`].join("\n");
        const result = deliver(job, run.runId, stall.cause, body, requestId(run.runId));
        db.prepare("INSERT INTO autonomy_stall_notices(run_id,goal_id,cause,channel,status,notice_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?)")
            .run(run.runId, job.goalId, result.cause, result.channel, result.status, null, result.reason, new Date(at).toISOString());
        return result;
    }
    function stopHeldNotice(row: {
        run_id: string;
        state: string;
        attempts: number;
    }): StallNotice | null {
        const run = jobs.getRun(row.run_id), job = run ? jobs.getJob(run.jobId) : null;
        if (!run || !job)
            return null;
        const goal = store.getGoal(job.goalId);
        const cause = row.state === "unknown" ? "stop_outcome_unknown" : "stop_deferred";
        const why = row.state === "unknown"
            ? "A device took the stop request and its outcome is unknown. Earmark never repeats an uncertain stop."
            : `The device declined ${row.attempts} stop requests (busy, an unsent draft, or recent activity). Earmark keeps asking every 30 minutes and never forces it.`;
        const body = [`Autonomy job held: ${cut(job.title, 120)}${goal ? ` (goal: ${cut(goal.title, 120)})` : ""}.`,
            `Run ${run.runId}, slot ${run.dueSlot}, closed as ${run.state}; its session is still open.`,
            `Cause: ${cause}. ${why}`,
            "No new run starts until that session is stopped or its pane is gone. Close it yourself, or leave it; full detail is on the run in Earmark."].join("\n");
        const result = deliver(job, run.runId, cause, body, requestId(run.runId, "autonomy-stop-held:"));
        db.prepare("INSERT INTO autonomy_stop_notices(run_id,goal_id,cause,channel,status,reason,created_at) VALUES(?,?,?,?,?,?,?)")
            .run(run.runId, job.goalId, result.cause, result.channel, result.status, result.reason, new Date(at).toISOString());
        return result;
    }
    function deliver(job: {
        goalId: string;
        notifierHandle: string;
    }, runId: string, cause: string, body: string, reqId: string): StallNotice {
        const notifier = db.prepare("SELECT a.handle, a.machine, a.session_uuid FROM ledger_agents a WHERE a.handle=?").get(job.notifierHandle) as {
            handle: string;
            machine: string;
            session_uuid: string | null;
        } | undefined;
        const since = new Date(at - OWNER_NOTICE_INTERVAL_MS).toISOString();
        const recent = db.prepare("SELECT 1 FROM autonomy_stall_notices WHERE goal_id=? AND channel='telegram' AND created_at>?").get(job.goalId, since) ||
            db.prepare("SELECT 1 FROM autonomy_stop_notices WHERE goal_id=? AND channel='telegram' AND created_at>?").get(job.goalId, since) ||
            (settleNotices && db.prepare("SELECT 1 FROM autonomy_owner_notices WHERE goal_id=? AND channel='telegram' AND created_at>?").get(job.goalId, since));
        let channel: "telegram" | "earmark" = recent ? "earmark" : "telegram";
        let reason: string | null = recent ? "rate_bounded" : null;
        let result: StallNotice;
        if (!notifier)
            result = { runId, cause, channel: null, status: "not_queued", reason: "notifier_unregistered" };
        else {
            const attempt = (via: "telegram" | "earmark") => db.transaction(() => options.ownerNotification({ from: notifier.handle,
                callerMachine: notifier.machine, residentSession: notifier.session_uuid ?? "", requestId: reqId, body, channel: via }))();
            const refusal = (error: unknown) => {
                const status = (error as {
                    status?: unknown;
                })?.status;
                return status === 403 ? "sender_unavailable" : status === 409 ? "request_conflict" : "notification_unavailable";
            };
            try {
                const notice = attempt(channel);
                result = { runId, cause, channel, status: notice.status, reason };
            }
            catch (error) {
                if (channel === "telegram" && (error as {
                    status?: unknown;
                })?.status === 503) {
                    channel = "earmark";
                    reason = "telegram_unavailable";
                    try {
                        const notice = attempt(channel);
                        result = { runId, cause, channel, status: notice.status, reason };
                    }
                    catch (again) {
                        result = { runId, cause, channel: null, status: "not_queued", reason: refusal(again) };
                    }
                }
                else
                    result = { runId, cause, channel: null, status: "not_queued", reason: refusal(error) };
            }
        }
        return result;
    }
}
