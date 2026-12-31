import type { DB } from "./db.js";
import { ensureForYouSchema, forYouApplyStep, FOR_YOU_APPLY_WITHIN_MS, type ForYouReason } from "./for-you.js";
import { ignoredSession } from "./ignore.js";
import { residentHandles } from "./owner-conversation.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
export const FOR_YOU_REMINDER_AFTER_MS = FOR_YOU_APPLY_WITHIN_MS;
export const FOR_YOU_REMINDER_BACKLOG_MS = 48 * 3600000;
export const FOR_YOU_REMINDERS_PER_PASS = 20;
export const FOR_YOU_REMINDER_SKIP_REASONS: readonly ForYouReason[] = ["credentials", "money", "accounts"];
const INVENTORY_FRESH_MS = 15 * 60000;
export type ForYouReminderMode = "off" | "dry_run" | "on";
export type ForYouReminderConfig = {
    mode: ForYouReminderMode;
    afterMs: number;
    backlogMs: number;
    perPass: number;
};
export function forYouReminderConfig(raw: unknown): ForYouReminderConfig {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const num = (v: unknown, min: number, max: number, fallback: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
    const mode: ForYouReminderMode = r.mode === "on" || r.mode === "dry_run" ? r.mode : "off";
    const afterMs = num(r.afterHours, 1, 72, FOR_YOU_REMINDER_AFTER_MS / 3600000) * 3600000;
    const backlogMs = Math.max(afterMs, num(r.backlogHours, 1, 720, FOR_YOU_REMINDER_BACKLOG_MS / 3600000) * 3600000);
    return { mode, afterMs, backlogMs, perPass: Math.floor(num(r.perPass, 1, 100, FOR_YOU_REMINDERS_PER_PASS)) };
}
const SCHEMA = `CREATE TABLE IF NOT EXISTS for_you_reminders (
  question_id INTEGER NOT NULL, turn INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('dry_run','on')),
  to_handle TEXT NOT NULL, message_id INTEGER, wake_request_id INTEGER, created_at INTEGER NOT NULL,
  PRIMARY KEY (question_id, turn, mode))`;
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
type Card = {
    id: number;
    asker: string;
    reason: string;
    turn: number;
    answered_at: number;
    answer_message_id: number | null;
    revision: number;
};
type Asker = {
    handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
};
function liveAsker(db: DB, now: number): (handle: string) => Asker | null {
    const inventories = new Map<string, Array<Record<string, unknown>>>();
    const panes = (machine: string) => {
        if (!inventories.has(machine)) {
            const row = tableExists(db, "tmux_inventory") ? db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
                panes_json: string;
                updated_at: string;
            } | undefined : undefined;
            let list: unknown = null;
            if (row && now - Date.parse(row.updated_at) <= INVENTORY_FRESH_MS)
                try {
                    list = JSON.parse(row.panes_json);
                }
                catch { }
            inventories.set(machine, Array.isArray(list) ? list : []);
        }
        return inventories.get(machine)!;
    };
    const stopping = tableExists(db, "kills") ? db.prepare(`SELECT 1 FROM kills WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?)
    AND status IN ('pending','claimed') LIMIT 1`) : null;
    const agent = db.prepare("SELECT handle,machine,harness,session_uuid,external FROM ledger_agents WHERE handle=?");
    return handle => {
        const a = agent.get(handle) as (Asker & {
            external: number;
        }) | undefined;
        if (!a || a.external || !a.machine || !a.session_uuid || !["codex", "claude-code"].includes(a.harness ?? ""))
            return null;
        if (ignoredSession(db, a.machine, a.session_uuid) || stopping?.get(a.machine, a.session_uuid))
            return null;
        const sid = a.session_uuid.toLowerCase();
        const live = panes(a.machine).some(p => p && p.dead !== true && typeof p.session_uuid === "string" &&
            p.session_uuid.toLowerCase() === sid && (!p.harness || p.harness === a.harness));
        return live ? { handle: a.handle, machine: a.machine, harness: a.harness, session_uuid: a.session_uuid } : null;
    };
}
const age = (ms: number) => ms >= 86400000 ? `${Math.floor(ms / 86400000)} d` : `${Math.floor(ms / 3600000)} h`;
function reminderBody(card: Card, revision: number, now: number): string {
    return [
        `For you #${card.id}${card.turn ? ` (turn ${card.turn})` : ""}: Owner answered ${age(now - card.answered_at)} ago, and the card is not marked applied or resolved yet.`,
        `Read their answer: GET /api/v1/ledger/for-you/${card.id} (its next_step says the same).`,
        forYouApplyStep(card.id, revision),
        "If it no longer applies to your work, POST /resolved with a note saying why, or tell Resident.",
        "This reminder is sent once. Reading it is not applying it; only your mark moves the card.",
    ].join("\n");
}
export type ForYouReminderPassResult = {
    mode: ForYouReminderMode;
    reminded: Array<{
        questionId: number;
        turn: number;
        toHandle: string;
        messageId: number | null;
        wakeRequestId: number | null;
    }>;
    skipped: Array<{
        questionId: number;
        turn: number;
        reason: "sensitive" | "resident" | "not_live" | "no_answer_message";
    }>;
};
export function runForYouReminderPass(db: DB, options: {
    config?: ForYouReminderConfig;
    now?: number;
    wake?: typeof queuePlatformWake;
} = {}): ForYouReminderPassResult {
    const config = options.config ?? forYouReminderConfig(undefined);
    const result: ForYouReminderPassResult = { mode: config.mode, reminded: [], skipped: [] };
    if (config.mode === "off" || !tableExists(db, "for_you_questions"))
        return result;
    const now = options.now ?? Date.now(), wake = options.wake ?? queuePlatformWake, mode = config.mode;
    ensureForYouSchema(db);
    const due = db.prepare(`SELECT id,asker,reason,turn,answered_at,answer_message_id,revision FROM for_you_questions
    WHERE state='answered' AND answered_at IS NOT NULL AND answered_at<=? AND answered_at>=? ORDER BY answered_at, id`)
        .all(now - config.afterMs, now - config.backlogMs) as Card[];
    if (!due.length)
        return result;
    db.exec(SCHEMA);
    const recorded = db.prepare("SELECT 1 FROM for_you_reminders WHERE question_id=? AND turn=? AND mode=?");
    const residents = new Set(residentHandles(db).map(h => h.toLowerCase()));
    const live = liveAsker(db, now);
    for (const card of due) {
        if (result.reminded.length >= config.perPass)
            break;
        if (recorded.get(card.id, card.turn, mode))
            continue;
        const skip = (reason: ForYouReminderPassResult["skipped"][number]["reason"]) => { result.skipped.push({ questionId: card.id, turn: card.turn, reason }); };
        if ((FOR_YOU_REMINDER_SKIP_REASONS as readonly string[]).includes(card.reason)) {
            skip("sensitive");
            continue;
        }
        if (residents.has(card.asker.toLowerCase())) {
            skip("resident");
            continue;
        }
        if (!card.answer_message_id) {
            skip("no_answer_message");
            continue;
        }
        const asker = live(card.asker);
        if (!asker) {
            skip("not_live");
            continue;
        }
        const done = db.transaction(() => {
            if (recorded.get(card.id, card.turn, mode))
                return null;
            const now_ = db.prepare("SELECT state,turn,answered_at,revision FROM for_you_questions WHERE id=?").get(card.id) as {
                state: string;
                turn: number;
                answered_at: number | null;
                revision: number;
            } | undefined;
            if (now_?.state !== "answered" || now_.turn !== card.turn || now_.answered_at !== card.answered_at)
                return null;
            let messageId: number | null = null, wakeRequestId: number | null = null;
            if (mode === "on") {
                messageId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority,reply_to)
          VALUES('earmark',?,'note','message',?,'normal',?)`).run(asker.handle, reminderBody(card, now_.revision, now), card.answer_message_id).lastInsertRowid);
                recordMessage(db, messageId, []);
                wakeRequestId = wake(db, messageId, asker.handle)?.id ?? null;
            }
            db.prepare("INSERT INTO for_you_reminders(question_id,turn,mode,to_handle,message_id,wake_request_id,created_at) VALUES (?,?,?,?,?,?,?)")
                .run(card.id, card.turn, mode, asker.handle, messageId, wakeRequestId, now);
            return { questionId: card.id, turn: card.turn, toHandle: asker.handle, messageId, wakeRequestId };
        })();
        if (done)
            result.reminded.push(done);
    }
    return result;
}
