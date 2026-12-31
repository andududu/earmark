import { ownerRunMark } from "./owner-runs.js";
import type { DB } from "./db.js";
import { dueNudges, ensureDelegationSchema, type NativeBindingSnapshot, type NudgeTarget } from "./delegation-completions.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
export const REMINDER_AFTER_MS = 15 * 60000;
export const REMINDERS_PER_PASS = 20;
const SCHEMA = `CREATE TABLE IF NOT EXISTS delegation_reminders (
  obligation_id INTEGER PRIMARY KEY,
  parent_handle TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  wake_request_id INTEGER,
  created_at TEXT NOT NULL
)`;
type Bound = NativeBindingSnapshot & {
    handle: string;
};
const STOPPED_GOAL = new Set(["paused", "cancelled", "accepted"]);
function goalStopped(db: DB, autonomyRefJson: string | null): boolean {
    if (autonomyRefJson === null)
        return false;
    let goalId: unknown;
    try {
        goalId = (JSON.parse(autonomyRefJson) as {
            goalId?: unknown;
        }).goalId;
    }
    catch {
        return true;
    }
    if (typeof goalId !== "string" || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_goals'").get())
        return true;
    const row = db.prepare(`SELECT r.state FROM autonomy_goals g JOIN autonomy_goal_revisions r
    ON r.goal_id=g.goal_id AND r.revision=g.current_revision WHERE g.goal_id=?`).get(goalId) as {
        state: string;
    } | undefined;
    return !row || STOPPED_GOAL.has(row.state);
}
function boundParents(db: DB): Bound[] {
    const rows = db.prepare(`SELECT handle, machine, harness, session_uuid FROM ledger_agents
    WHERE external=0 AND machine IS NOT NULL AND harness IN ('codex','claude-code') AND session_uuid IS NOT NULL`)
        .all() as {
        handle: string;
        machine: string;
        harness: string;
        session_uuid: string;
    }[];
    return rows.filter(r => !privateAgent(db, r.handle) && !ignoredSession(db, r.machine, r.session_uuid))
        .map(r => ({ handle: r.handle, machine: r.machine, harness: r.harness, sessionUuid: r.session_uuid,
        launchId: null, incarnation: null, verified: ["machine"], attested: ["harness", "sessionUuid"] }));
}
function reminderBody(t: NudgeTarget, revision: number): string {
    return [
        `Review owed: @${t.childHandle} reported a result (message #${t.resultMessageId}) to your request #${t.parentRequestId}, and it has not been reviewed.`,
        "Read the result, then record your decision (accepted, changes_requested or blocked):",
        `POST /api/v1/ledger/delegation/disposition {"parent_handle":"${t.parentHandle}","session":"<your session UUID>","child_handle":"${t.childHandle}",` +
            `"parent_request_id":${t.parentRequestId},"result_message_id":${t.resultMessageId},"result_hash":"${t.resultHash}","expect_revision":${revision},"disposition":"accepted"}`,
        "If the review has changed since, the disposition answers 409: read the review row again for its current revision.",
        "This reminder is sent once. Reading it is not a decision; only a disposition closes the review.",
        "The child's identity is a machine-attested registry claim, not proof: review the result itself.",
    ].join("\n");
}
export type ReminderPassResult = {
    reminded: Array<{
        obligationId: number;
        messageId: number;
        wakeRequestId: number | null;
    }>;
};
export function runDelegationReminderPass(db: DB, options: {
    now?: number;
    afterMs?: number;
    limit?: number;
    wake?: typeof queuePlatformWake;
} = {}): ReminderPassResult {
    ensureDelegationSchema(db);
    db.exec(SCHEMA);
    if (!db.prepare("SELECT 1 FROM delegation_obligations WHERE needs_review=1 LIMIT 1").get())
        return { reminded: [] };
    const now = options.now ?? Date.now(), limit = options.limit ?? REMINDERS_PER_PASS, wake = options.wake ?? queuePlatformWake;
    const bound = boundParents(db), result: ReminderPassResult = { reminded: [] };
    const resident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string;
        } | undefined)?.handle : null;
    const sent = db.prepare("SELECT 1 FROM delegation_reminders WHERE obligation_id=?");
    let after: number | undefined;
    do {
        const page = dueNudges(db, { now, boundParents: bound, minimumAgeMs: options.afterMs ?? REMINDER_AFTER_MS, limit: 100, after });
        for (const target of page.rows) {
            if (result.reminded.length >= limit)
                return result;
            if (target.parentHandle === resident && ownerRunMark(db, target.childHandle, now))
                continue;
            if (sent.get(target.id))
                continue;
            const done = db.transaction(() => {
                if (sent.get(target.id))
                    return null;
                const live = db.prepare("SELECT needs_review, revision, autonomy_ref_json FROM delegation_obligations WHERE id=?").get(target.id) as {
                    needs_review: number;
                    revision: number;
                    autonomy_ref_json: string | null;
                } | undefined;
                if (live?.needs_review !== 1 || goalStopped(db, live.autonomy_ref_json))
                    return null;
                const messageId = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')")
                    .run(target.parentHandle, reminderBody(target, live.revision)).lastInsertRowid);
                recordMessage(db, messageId, []);
                const request = wake(db, messageId, target.parentHandle);
                db.prepare("INSERT INTO delegation_reminders(obligation_id,parent_handle,message_id,wake_request_id,created_at) VALUES(?,?,?,?,?)")
                    .run(target.id, target.parentHandle, messageId, request?.id ?? null, new Date(now).toISOString());
                return { obligationId: target.id, messageId, wakeRequestId: request?.id ?? null };
            })();
            if (done)
                result.reminded.push(done);
        }
        after = page.nextAfter ?? undefined;
    } while (after !== undefined);
    return result;
}
