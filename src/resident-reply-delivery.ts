import type { DB } from "./db.js";
type Push = {
    device: string;
    status: string;
    accepted_at: string | null;
    shown_at: string | null;
    opened_at: string | null;
};
export type ChatReplyDelivery = {
    ledger_message_id: number;
    saved_at: string;
    notifications: Push[];
};
export type ChatDelivery = {
    request_id: number;
    replies: ChatReplyDelivery[];
    devices: {
        device: string;
        subscribed_at: string;
        last_success_at: string | null;
    }[];
    dropped_devices: {
        device: string;
        dropped_at: string;
    }[];
    seen: "opened" | "shown" | "notified" | "notification_pending" | "notification_failed" | "no_device" | "not_notified" | "no_reply";
    summary: string;
};
const has = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
function replyRows(db: DB, residentHandle: string, request: {
    id: number;
    ledger_message_id: number | null;
}) {
    const ids = new Set<number>();
    if (request.ledger_message_id != null)
        for (const r of db.prepare("SELECT id FROM ledger_messages WHERE from_handle=? AND to_addr='human' AND reply_to=?")
            .all(residentHandle, request.ledger_message_id) as {
            id: number;
        }[])
            ids.add(r.id);
    if (has(db, "resident_reply_batches"))
        for (const r of db.prepare(`SELECT b.ledger_message_id id FROM resident_reply_batches b, json_each(b.request_ids_json) j
      WHERE j.value=?`).all(request.id) as {
            id: number;
        }[])
            ids.add(r.id);
    if (has(db, "resident_progress"))
        for (const r of db.prepare(`SELECT ledger_message_id id FROM resident_progress WHERE ledger_message_id IN (${[...ids].map(() => "?").join(",")})`)
            .all(...ids) as {
            id: number;
        }[])
            ids.delete(r.id);
    if (!ids.size)
        return [];
    return db.prepare(`SELECT id,ts FROM ledger_messages WHERE id IN (${[...ids].map(() => "?").join(",")}) ORDER BY id`)
        .all(...ids) as {
        id: number;
        ts: string;
    }[];
}
export function chatDelivery(db: DB, residentHandle: string, request: {
    id: number;
    ledger_message_id: number | null;
}): ChatDelivery {
    const push = has(db, "push_deliveries") && has(db, "push_subscriptions");
    const replies: ChatReplyDelivery[] = replyRows(db, residentHandle, request).map(r => ({
        ledger_message_id: r.id, saved_at: r.ts,
        notifications: push ? db.prepare(`SELECT s.label device,d.status,d.accepted_at,d.shown_at,d.opened_at FROM push_deliveries d
      JOIN push_subscriptions s ON s.id=d.subscription_id WHERE d.source=? ORDER BY d.id`).all(`ledger:${r.id}`) as Push[] : [],
    }));
    const subs = push ? db.prepare("SELECT label,created_at,last_success_at,gone_at FROM push_subscriptions ORDER BY id").all() as {
        label: string;
        created_at: string;
        last_success_at: string | null;
        gone_at: string | null;
    }[] : [];
    const devices = subs.filter(s => !s.gone_at).map(s => ({ device: s.label, subscribed_at: s.created_at, last_success_at: s.last_success_at }));
    const live = new Set(devices.map(d => d.device));
    const dropped = subs.filter(s => s.gone_at && !live.has(s.label)).map(s => ({ device: s.label, dropped_at: s.gone_at! }));
    const latest = replies.at(-1);
    const n = latest?.notifications ?? [];
    const cursor = has(db, "meta") ? Number((db.prepare("SELECT v FROM meta WHERE k='push_ledger_cursor'").get() as {
        v: string;
    } | undefined)?.v ?? NaN) : NaN;
    const seen: ChatDelivery["seen"] = !latest ? "no_reply" : n.some(x => x.opened_at) ? "opened" : n.some(x => x.shown_at) ? "shown"
        : n.some(x => x.status === "accepted") ? "notified" : n.some(x => x.status === "pending" || x.status === "sending") ? "notification_pending"
            : n.length ? "notification_failed" : !devices.length ? "no_device"
                : Number.isFinite(cursor) && cursor >= latest.ledger_message_id ? "not_notified" : "notification_pending";
    const names = (f: (x: Push) => unknown) => [...new Set(n.filter(f).map(x => x.device))].join(", ");
    const parts = [!latest ? "No reply to this request is saved in Owner's chat."
            : `Saved in Owner's chat (ledger ${latest.ledger_message_id}, ${latest.saved_at}).`];
    if (latest)
        parts.push(seen === "opened" ? `They opened its notification on ${names(x => x.opened_at)}.`
            : seen === "shown" ? `Its notification was shown on ${names(x => x.shown_at)}, not opened.`
                : seen === "notified" ? `The notification reached ${names(x => x.status === "accepted")}; no shown or opened receipt yet.`
                    : seen === "notification_pending" ? "The notification is not sent yet."
                        : seen === "notification_failed" ? `The notification failed on ${names(() => true)}, so nothing told them.`
                            : seen === "not_notified" ? "No notification was made for it (Resident replies may be switched off in their notification settings), so nothing told them."
                                : "No device gets notifications, so nothing told them.");
    if (dropped.length)
        parts.push(`Not subscribed any more: ${dropped.map(d => `${d.device} (dropped ${d.dropped_at.slice(0, 10)})`).join(", ")}.`);
    if (latest && seen !== "opened")
        parts.push("Reading the chat directly leaves no record on the hub.");
    return { request_id: request.id, replies, devices, dropped_devices: dropped, seen, summary: parts.join(" ") };
}
