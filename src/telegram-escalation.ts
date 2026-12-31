import type { DB } from "./db.js";
import { ensureForYouUpdatesSchema } from "./for-you-updates.js";
export const TELEGRAM_ESCALATION_MS = 10 * 60000;
const MAX_TEXT = 3500;
type Profile = {
    telegram_enabled: boolean | number;
    telegram_chat_id: string | null;
};
type Row = {
    id: number;
    update_id: number;
    body: string;
    chat_id: string;
    due_at: number;
};
export function ensureTelegramEscalationSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_escalations (
    id INTEGER PRIMARY KEY,
    update_id INTEGER NOT NULL UNIQUE REFERENCES for_you_updates(id),
    body TEXT NOT NULL, chat_id TEXT NOT NULL,
    due_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','sent','seen_first')),
    outbox_id INTEGER REFERENCES resident_outbox(id), settled_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_telegram_escalations_due ON telegram_escalations(state, due_at);`);
}
export function holdForTelegram(db: DB, profile: Profile, updateId: number, text: string, now = Date.now(), delayMs = TELEGRAM_ESCALATION_MS): {
    id: number;
    due_at: number;
} | null {
    if (!profile.telegram_enabled || !profile.telegram_chat_id)
        return null;
    ensureForYouUpdatesSchema(db);
    ensureTelegramEscalationSchema(db);
    db.prepare(`INSERT INTO telegram_escalations(update_id,body,chat_id,due_at,created_at) VALUES (?,?,?,?,?)
    ON CONFLICT(update_id) DO NOTHING`).run(updateId, Array.from(text).slice(0, MAX_TEXT).join(""), profile.telegram_chat_id, now + delayMs, now);
    return db.prepare("SELECT id,due_at FROM telegram_escalations WHERE update_id=?").get(updateId) as {
        id: number;
        due_at: number;
    };
}
export function telegramEscalationPass(db: DB, now = Date.now()): {
    sent: number;
    seenFirst: number;
} {
    ensureForYouUpdatesSchema(db);
    ensureTelegramEscalationSchema(db);
    return db.transaction(() => {
        const due = db.prepare(`SELECT id,update_id FROM telegram_escalations
      WHERE state='waiting' AND due_at<=? ORDER BY due_at,id`).all(now) as Row[];
        return settleBatch(db, due, now);
    }).immediate();
}
export function settleEscalation(db: DB, row: Pick<Row, "id" | "update_id">, now = Date.now()): "sent" | "seen_first" | "already" {
    return db.transaction(() => {
        const result = settleBatch(db, [row], now);
        return result.sent ? "sent" : result.seenFirst ? "seen_first" : "already";
    }).immediate();
}
const TELEGRAM_TEXT_LIMIT = 4096;
function settleBatch(db: DB, rows: Pick<Row, "id">[], now: number): {
    sent: number;
    seenFirst: number;
} {
    let sent = 0, seenFirst = 0;
    const chats = new Map<string, {
        body: string;
        ids: number[];
    }[]>();
    for (const row of rows) {
        const current = db.prepare("SELECT update_id,body,chat_id FROM telegram_escalations WHERE id=? AND state='waiting'").get(row.id) as Pick<Row, "update_id" | "body" | "chat_id"> | undefined;
        if (!current)
            continue;
        const update = db.prepare("SELECT state FROM for_you_updates WHERE id=?").get(current.update_id) as {
            state: string;
        } | undefined;
        if (!update || update.state !== "unseen") {
            db.prepare("UPDATE telegram_escalations SET state='seen_first',settled_at=? WHERE id=? AND state='waiting'").run(now, row.id);
            seenFirst++;
            continue;
        }
        if (db.prepare("UPDATE telegram_escalations SET state='sent',settled_at=? WHERE id=? AND state='waiting'").run(now, row.id).changes !== 1)
            continue;
        sent++;
        const parts = chats.get(current.chat_id) ?? [];
        const last = parts.at(-1);
        if (last && Array.from(last.body + "\n\n" + current.body).length <= TELEGRAM_TEXT_LIMIT) {
            last.body += "\n\n" + current.body;
            last.ids.push(row.id);
        }
        else
            parts.push({ body: current.body, ids: [row.id] });
        chats.set(current.chat_id, parts);
    }
    const at = new Date(now).toISOString();
    for (const [chatId, parts] of chats)
        for (const part of parts) {
            const outbox = Number(db.prepare(`INSERT INTO resident_outbox(request_id,part_index,kind,body,chat_id,not_before,created_at,updated_at)
      VALUES (NULL,0,'text',?,?,?,?,?)`).run(part.body, chatId, at, at, at).lastInsertRowid);
            for (const id of part.ids)
                db.prepare("UPDATE telegram_escalations SET outbox_id=? WHERE id=?").run(outbox, id);
        }
    return { sent, seenFirst };
}
