import type { Hono } from "hono";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { senderSessionRefusal, noteSenderRefusal } from "./ledger-sender.js";
import { ResidentStore, type ResidentOutboxStatus } from "./resident-store.js";
import { recordMessage } from "./team-space.js";
import { agentFileReplyContext, agentFileRequestTaken } from "./agent-files.js";
import { ensureForYouUpdatesSchema } from "./for-you-updates.js";
import { admitUrgentTelegram, URGENT_CAP_REASON, URGENT_CAP_SUFFIX } from "./urgent-telegram-budget.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 503;
type Sender = {
    handle: string;
    machine: string;
    display_name: string | null;
    session_uuid: string | null;
    harness: string | null;
    external: number;
};
type Notice = {
    id: number;
    machine: string;
    sender_handle: string;
    display_name: string;
    body: string;
    body_hash: string;
    ledger_message_id: number;
    outbox_id: number;
    status: ResidentOutboxStatus;
    error: string | null;
    remote_message_id: string | null;
};
const BASE = "/api/v1/ledger/resident/notify";
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESERVED = new Set(["human", "siteowner", "earmark", "all"]);
const SELECT_NOTICE = `SELECT n.*,o.status,o.error,o.remote_message_id FROM resident_notifications n JOIN resident_outbox o ON o.id=n.outbox_id`;
type LocalNotice = {
    id: number;
    machine: string;
    sender_handle: string;
    body_hash: string;
    ledger_message_id: number;
    urgent_reason: string | null;
    update_id: number | null;
};
const localResult = (n: LocalNotice, reused: boolean) => ({ ok: true, id: `ledger-${n.id}`, ledger_message_id: n.ledger_message_id,
    delivery_id: null, status: "available", delivery_channel: "earmark", delivery_confirmed: false, reply_available: true, reused,
    ...(n.urgent_reason ? { urgent: false, reason: n.urgent_reason, update_id: n.update_id } : {}) });
export function notificationProofStatus(value: any): string {
    const numeric = Number.isSafeInteger(value?.id) && value.id > 0;
    const local = typeof value?.id === "string" && /^ledger-[1-9]\d*$/.test(value.id);
    if (!numeric && !local || !["pending", "sending", "sent", "available", "uncertain", "failed"].includes(value.status))
        throw Error("notification_protocol");
    if (value.status === "sent" && (!numeric || value.delivery_confirmed !== true))
        return "uncertain";
    if (value.status === "available" && (!local || value.delivery_channel !== "earmark" || value.reply_available !== true))
        return "uncertain";
    return value.status;
}
export class NotificationFault extends Error {
    constructor(message: string, readonly status: ErrorStatus) { super(message); }
}
function result(notice: Notice, reused: boolean) {
    const error = notice.error ? notice.status === "uncertain"
        ? "Delivery is unconfirmed. Inspect Telegram before explicitly retrying."
        : notice.status === "failed" ? "Telegram delivery failed. Check Resident's transport status."
            : "Telegram delivery is waiting to retry." : undefined;
    return { ok: true, id: notice.id, ledger_message_id: notice.ledger_message_id,
        delivery_id: notice.outbox_id, status: notice.status, reused,
        delivery_confirmed: notice.status === "sent" && /^[1-9]\d*$/.test(notice.remote_message_id ?? ""), ...(error ? { error } : {}) };
}
export function ensureResidentNotificationSchema(db: DB): void {
    ensureForYouUpdatesSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS resident_notifications (
    id INTEGER PRIMARY KEY,
    machine TEXT NOT NULL,
    sender_handle TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    body TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    ledger_message_id INTEGER NOT NULL UNIQUE REFERENCES ledger_messages(id),
    outbox_id INTEGER NOT NULL UNIQUE REFERENCES resident_outbox(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(sender_handle,client_request_id)
  )`);
    db.exec(`CREATE TABLE IF NOT EXISTS resident_ledger_notifications(
    id INTEGER PRIMARY KEY,machine TEXT NOT NULL,sender_handle TEXT NOT NULL,
    client_request_id TEXT NOT NULL,body_hash TEXT NOT NULL,
    ledger_message_id INTEGER NOT NULL UNIQUE REFERENCES ledger_messages(id),
    UNIQUE(sender_handle,client_request_id))`);
    try {
        db.exec("ALTER TABLE resident_ledger_notifications ADD COLUMN urgent_reason TEXT");
    }
    catch { }
    try {
        db.exec("ALTER TABLE resident_ledger_notifications ADD COLUMN update_id INTEGER REFERENCES for_you_updates(id)");
    }
    catch { }
}
export type ResidentNotificationInput = {
    from: string;
    requestId: string;
    body: string;
    channel: "telegram" | "earmark";
    callerMachine: string;
    residentSession?: string | null;
};
export function queueResidentNotification(db: DB, store: ResidentStore, hubMachine: string, input: ResidentNotificationInput) {
    const { from, requestId, channel, callerMachine } = input;
    const bodyHash = createHash("sha256").update(input.body).digest("hex");
    const sender = db.prepare("SELECT handle,machine,display_name,session_uuid,harness,external FROM ledger_agents WHERE handle=?")
        .get(from) as Sender | undefined;
    if (!sender || RESERVED.has(from) || sender.machine !== callerMachine || sender.external !== 0 ||
        (sender.session_uuid && ignoredSession(db, sender.machine, sender.session_uuid)))
        throw new NotificationFault("Use your own registered, non-external sender on this machine.", 403);
    const profile = store.getProfile();
    if (from === profile.handle && (!profile.session_uuid || callerMachine !== profile.machine ||
        sender.session_uuid !== profile.session_uuid || sender.harness !== profile.harness ||
        input.residentSession !== profile.session_uuid))
        throw new NotificationFault("Resident notifications require its bound resident session.", 403);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_owner_notifications'").get() &&
        db.prepare("SELECT 1 FROM resident_owner_notifications WHERE sender_handle=? AND client_request_id=?").get(from, requestId))
        throw new NotificationFault("This request ID already belongs to an attachment notification.", 409);
    if (agentFileRequestTaken(db, from, requestId))
        throw new NotificationFault("This request ID already belongs to a file notification.", 409);
    const previous = db.prepare(`${SELECT_NOTICE} WHERE n.sender_handle=? AND n.client_request_id=?`)
        .get(from, requestId) as Notice | undefined;
    if (previous) {
        if (channel !== "telegram")
            throw new NotificationFault("This request ID already belongs to a different delivery channel.", 409);
        if (previous.machine !== callerMachine)
            throw new NotificationFault("This request ID belongs to the sender's earlier device.", 409);
        if (previous.body_hash !== bodyHash)
            throw new NotificationFault("This request ID already has different text.", 409);
        return result(previous, true);
    }
    const previousLocal = db.prepare("SELECT * FROM resident_ledger_notifications WHERE sender_handle=? AND client_request_id=?")
        .get(from, requestId) as LocalNotice | undefined;
    if (previousLocal) {
        if (channel !== (previousLocal.urgent_reason ? "telegram" : "earmark") || previousLocal.machine !== callerMachine || previousLocal.body_hash !== bodyHash)
            throw new NotificationFault("This request ID belongs to another immutable notification.", 409);
        return localResult(previousLocal, true);
    }
    const displayName = sender.display_name?.trim() || sender.handle;
    if (Array.from(displayName).length > 40 || /[\x00-\x1f\x7f\u2028\u2029]/.test(displayName))
        throw new NotificationFault("The registered sender needs a valid single-line display name.", 403);
    if (channel === "earmark") {
        const ledgerId = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES(?,'human','note',?,'message','attention')")
            .run(from, input.body).lastInsertRowid);
        recordMessage(db, ledgerId, []);
        const id = Number(db.prepare("INSERT INTO resident_ledger_notifications(machine,sender_handle,client_request_id,body_hash,ledger_message_id) VALUES(?,?,?,?,?)")
            .run(callerMachine, from, requestId, bodyHash, ledgerId).lastInsertRowid);
        return localResult(db.prepare("SELECT * FROM resident_ledger_notifications WHERE id=?").get(id) as LocalNotice, false);
    }
    if (!profile.telegram_enabled)
        throw new NotificationFault("Telegram is disabled; the notification was not queued.", 503);
    if (profile.machine !== hubMachine || !profile.telegram_token_file || !profile.telegram_user_id ||
        !profile.telegram_chat_id || profile.telegram_chat_id !== profile.telegram_user_id ||
        !/^[1-9]\d{0,15}$/.test(profile.telegram_chat_id) || !Number.isSafeInteger(Number(profile.telegram_chat_id)))
        throw new NotificationFault("Resident's owner Telegram connection is not configured.", 503);
    if (!admitUrgentTelegram(db, callerMachine, from)) {
        ensureForYouUpdatesSchema(db);
        const title = "Notification from " + displayName;
        const updateId = Number(db.prepare(`INSERT INTO for_you_updates(sender,machine,session_uuid,title,body,category,urgent,fingerprint,created_at,urgent_reason)
      VALUES (?,?,?,?,?,'other',0,?,?,?)`).run(from, callerMachine, sender.session_uuid, title, input.body + URGENT_CAP_SUFFIX, createHash("sha256").update(JSON.stringify(["notify", from, requestId])).digest("hex"), Date.now(), URGENT_CAP_REASON).lastInsertRowid);
        const ledgerId = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES(?,'human','note',?,'message','attention')")
            .run(from, `Update #${updateId} in Earmark (${URGENT_CAP_REASON})`).lastInsertRowid);
        recordMessage(db, ledgerId, []);
        const id = Number(db.prepare(`INSERT INTO resident_ledger_notifications(machine,sender_handle,client_request_id,body_hash,ledger_message_id,urgent_reason,update_id)
      VALUES (?,?,?,?,?,?,?)`).run(callerMachine, from, requestId, bodyHash, ledgerId, URGENT_CAP_REASON, updateId).lastInsertRowid);
        return localResult(db.prepare("SELECT * FROM resident_ledger_notifications WHERE id=?").get(id) as LocalNotice, false);
    }
    const ledgerId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority)
    VALUES (?,'human','note',?,'message','attention')`).run(sender.handle, input.body).lastInsertRowid);
    recordMessage(db, ledgerId, []);
    const deliveryId = Number(db.prepare(`INSERT INTO resident_outbox(request_id,part_index,kind,body,chat_id)
    VALUES (NULL,0,'text',?,?)`).run(`${displayName} (@${sender.handle})\n\n${input.body}`, profile.telegram_chat_id).lastInsertRowid);
    const id = Number(db.prepare(`INSERT INTO resident_notifications(machine,sender_handle,client_request_id,display_name,body,body_hash,ledger_message_id,outbox_id)
    VALUES (?,?,?,?,?,?,?,?)`).run(callerMachine, sender.handle, requestId, displayName, input.body, bodyHash, ledgerId, deliveryId).lastInsertRowid);
    return result(db.prepare(`${SELECT_NOTICE} WHERE n.id=?`).get(id) as Notice, false);
}
export function residentOwnerNotifier(db: DB, hubMachine: string) {
    let store: ResidentStore | null = null;
    return (input: ResidentNotificationInput) => {
        ensureResidentNotificationSchema(db);
        if (!store)
            store = new ResidentStore(db);
        return queueResidentNotification(db, store, hubMachine, input);
    };
}
export function mountResidentNotifications(app: Hono, db: DB, auth: Auth, options: {
    machine: string;
}): void {
    const store = new ResidentStore(db);
    ensureResidentNotificationSchema(db);
    const fail = (c: any, error: unknown) => error instanceof NotificationFault
        ? c.json({ ok: false, error: error.message }, error.status)
        : c.json({ ok: false, error: "The notification could not be saved." }, 500);
    app.post(BASE, async (c) => {
        const caller = auth(c);
        if (!caller.ok)
            return fail(c, new NotificationFault("Authentication required.", 401));
        if (!caller.machine)
            return fail(c, new NotificationFault("Use a registered fleet sender and its machine credential.", 403));
        const body = await c.req.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).some(key => !["from", "session", "request_id", "body", "delivery_channel", "urgent"].includes(key)) ||
            (body.delivery_channel !== undefined && !["telegram", "earmark"].includes(body.delivery_channel)) ||
            (body.urgent !== undefined && typeof body.urgent !== "boolean") ||
            typeof body.from !== "string" || !HANDLE.test(body.from.toLowerCase()) ||
            typeof body.request_id !== "string" || !UUID.test(body.request_id) ||
            typeof body.body !== "string" || !body.body.trim() || Array.from(body.body).length > 3500)
            return fail(c, new NotificationFault("Supply only from, a UUID request_id and 1–3500 text characters.", 400));
        const current = auth(c);
        if (!current.ok || current.machine !== caller.machine)
            return fail(c, new NotificationFault("Authentication required.", 401));
        const from = body.from.toLowerCase(), requestId = body.request_id.toLowerCase();
        const refusal = senderSessionRefusal(db, current.machine!, from, body.session, c.req.header("x-earmark-resident-session"));
        if (refusal) {
            noteSenderRefusal(db, current.machine!, from, refusal);
            return c.json({ ok: false, ...refusal }, 403);
        }
        const channel = body.urgent === true ? (body.delivery_channel ?? "telegram") : "earmark";
        try {
            const response = db.transaction(() => {
                const notice = queueResidentNotification(db, store, options.machine, { from, requestId, body: body.body, channel,
                    callerMachine: caller.machine!, residentSession: c.req.header("x-earmark-resident-session") ?? null });
                if (channel === "telegram" && !notice.reused)
                    db.prepare("UPDATE ledger_agents SET last_seen=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE handle=?").run(from);
                return notice;
            }).immediate();
            return c.json(response);
        }
        catch (error) {
            return fail(c, error);
        }
    });
    app.get(BASE + "/:id", c => {
        const caller = auth(c);
        if (!caller.ok)
            return fail(c, new NotificationFault("Authentication required.", 401));
        const raw = c.req.param("id") ?? "", id = Number(raw);
        if (/^ledger-[1-9]\d*$/.test(raw)) {
            const localId = Number(raw.slice(7));
            if (!Number.isSafeInteger(localId))
                return fail(c, new NotificationFault("Use a valid notification ID.", 400));
            const local = db.prepare("SELECT * FROM resident_ledger_notifications WHERE id=?").get(localId) as LocalNotice | undefined;
            if (!local)
                return fail(c, new NotificationFault("Notification not found.", 404));
            if (caller.machine && caller.machine !== local.machine)
                return fail(c, new NotificationFault("Use the issuing machine or operator dashboard.", 403));
            return c.json(localResult(local, false));
        }
        if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id))
            return fail(c, new NotificationFault("Use a valid notification ID.", 400));
        const notice = db.prepare(`${SELECT_NOTICE} WHERE n.id=?`).get(id) as Notice | undefined;
        if (!notice)
            return fail(c, new NotificationFault("Notification not found.", 404));
        if (caller.machine && caller.machine !== notice.machine)
            return fail(c, new NotificationFault("Use the issuing machine or operator dashboard to inspect this notification.", 403));
        return c.json(result(notice, false));
    });
}
export function notificationReplyContext(db: DB, chatId: string, remoteMessageId: string | number): {
    handle: string;
    displayName: string;
    body: string;
    ledgerMessageId: number;
} | null {
    if (typeof chatId !== "string" || !chatId ||
        !(typeof remoteMessageId === "string" || (Number.isSafeInteger(remoteMessageId) && Number(remoteMessageId) > 0)))
        return null;
    const messageId = String(remoteMessageId);
    if (!/^[1-9]\d*$/.test(messageId) || !Number.isSafeInteger(Number(messageId)))
        return null;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_notifications'").get())
        return null;
    const rows = db.prepare(`SELECT n.sender_handle handle,n.display_name displayName,n.body,n.ledger_message_id ledgerMessageId
    FROM resident_notifications n JOIN resident_outbox o ON o.id=n.outbox_id
    WHERE o.status='sent' AND o.chat_id=? AND o.remote_message_id=? LIMIT 2`).all(chatId, messageId) as Array<{
        handle: string;
        displayName: string;
        body: string;
        ledgerMessageId: number;
    }>;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_owner_notification_parts'").get())
        rows.push(...db.prepare(`SELECT n.sender_handle handle,COALESCE(a.display_name,n.sender_handle) displayName,m.body,n.ledger_message_id ledgerMessageId
      FROM resident_owner_notifications n JOIN resident_owner_notification_parts p ON p.notification_id=n.id
      JOIN resident_outbox o ON o.id=p.outbox_id JOIN ledger_messages m ON m.id=n.ledger_message_id
      LEFT JOIN ledger_agents a ON a.handle=n.sender_handle
      WHERE o.status='sent' AND o.chat_id=? AND o.remote_message_id=? LIMIT 2`).all(chatId, messageId) as typeof rows);
    rows.push(...agentFileReplyContext(db, chatId, messageId));
    return rows.length === 1 ? rows[0] : null;
}
