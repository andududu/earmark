import type { DB } from "./db.js";
import type { ResidentProfile, ResidentRequest } from "./resident-store.js";
import type { DispatchState } from "./resident-dispatch.js";
import { residentRequestRevision } from "./resident-replies.js";
export const DELIVERY_STALL_MS = 60000;
export const positiveDeliveryId = (value: unknown): boolean => typeof value === "string" && /^[1-9]\d*$/.test(value);
const table = (db: DB, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const at = (value: string) => { const n = Date.parse(value); return Number.isFinite(n) ? n : null; };
type Outbox = {
    id: number;
    status: string;
    remote_message_id: string | null;
    attempts: number;
    created_at: string;
    updated_at: string;
    not_before: string;
};
export type DeliveryFault = "failed" | "uncertain" | "stalled" | "sent_without_id";
export function deliveryRow(o: Outbox, now: number, since = 0) {
    const created = at(o.created_at), updated = at(o.updated_at), notBefore = at(o.not_before);
    const delivered = o.status === "sent" && positiveDeliveryId(o.remote_message_id);
    let fault: DeliveryFault | null = null;
    if (created !== null && updated !== null && created <= now && updated <= now && now >= since + DELIVERY_STALL_MS) {
        if (o.status === "failed" || o.status === "uncertain")
            fault = o.status;
        else if (o.status === "sent" && !delivered)
            fault = "sent_without_id";
        else if (o.status === "pending" && notBefore !== null && now >= Math.max(created, notBefore, since) + DELIVERY_STALL_MS)
            fault = "stalled";
        else if (o.status === "sending" && now >= Math.max(updated, since) + DELIVERY_STALL_MS)
            fault = "stalled";
    }
    return { id: o.id, status: o.status, attempts: o.attempts, created_at: created, updated_at: updated, not_before: notBefore,
        delivery_confirmed: delivered, fault };
}
export function responseDeliveryEvidence(db: DB, r: ResidentRequest, revision: string, now: number, since = 0) {
    const current = residentRequestRevision(r) === revision;
    const rows = (name: string) => current && table(db, name) ? db.prepare(`SELECT o.id,o.status,o.remote_message_id,o.attempts,o.created_at,o.updated_at,o.not_before
    FROM resident_outbox o JOIN ${name} f ON f.outbox_id=o.id
    WHERE f.request_id=? AND f.revision=? AND o.chat_id=? ORDER BY o.id`).all(r.id, revision, r.chat_id) as Outbox[] : [];
    const finals = rows("resident_response_finals").map(o => deliveryRow(o, now, since));
    const progress = rows("resident_response_progress").map(o => deliveryRow(o, now, since));
    const unbound = db.prepare(`SELECT o.id,o.status,o.remote_message_id,o.attempts,o.created_at,o.updated_at,o.not_before
    FROM resident_outbox o WHERE o.request_id=? AND o.chat_id=?
    ${table(db, "resident_response_finals") ? "AND NOT EXISTS(SELECT 1 FROM resident_response_finals f WHERE f.outbox_id=o.id)" : ""}
    ORDER BY o.id`).all(r.id, r.chat_id) as Outbox[];
    const unboundFinals = unbound.map(o => ({ ...deliveryRow(o, now, since), fault: null, revision_bound: false }));
    const receipt = current && table(db, "resident_response_supervision") ? db.prepare(`SELECT o.id,o.status,o.remote_message_id,o.attempts,o.created_at,o.updated_at,o.not_before
    FROM resident_outbox o JOIN resident_response_supervision s ON s.receipt_outbox_id=o.id
    WHERE s.request_id=? AND s.revision=? AND o.chat_id=?`).all(r.id, revision, r.chat_id) as Outbox[] : [];
    const receipts = receipt.map(o => deliveryRow(o, now, since));
    const deliveredProgress = progress.filter(o => o.delivery_confirmed && o.updated_at !== null && o.updated_at <= now)
        .sort((a, b) => b.updated_at! - a.updated_at! || b.id - a.id)[0] ?? null;
    const failures = [...finals.map(o => ({ ...o, kind: "final" })), ...progress.map(o => ({ ...o, kind: "progress" })),
        ...receipts.filter(o => o.status === "sending" || o.status === "uncertain").map(o => ({ ...o, kind: "receipt" }))].flatMap(o => {
        if (!o.fault)
            return [];
        const key = `reply:${r.id}:${revision}:${o.kind}:${o.id}:${o.fault}`;
        const notice = table(db, "resident_response_notice_incidents") ? db.prepare(`SELECT o.status,o.remote_message_id
      FROM resident_response_notice_incidents i JOIN resident_outbox o ON o.id=i.outbox_id
      WHERE i.request_id=? AND i.revision=? AND i.incident_key=? AND o.chat_id=?`)
            .get(r.id, revision, key, r.chat_id) as {
            status: string;
            remote_message_id: string | null;
        } | undefined : undefined;
        return [{ key, outbox_id: o.id, kind: o.kind, status: o.status, fault: o.fault, notice_delivery_confirmed: notice?.status === "sent" && positiveDeliveryId(notice.remote_message_id) }];
    });
    return { finals, unbound_finals: unboundFinals, progress, receipts, delivered_progress: deliveredProgress, failures,
        final_delivery_confirmed: r.status === "answered" && finals.length > 0 && finals.every(o => o.delivery_confirmed),
        state: !current ? "unknown" : failures.length ? "delivery_fault" : finals.length ? finals.every(o => o.delivery_confirmed) ? "delivered" : "queued" : r.status === "answered" ? "unknown" : "awaiting_result" };
}
const waiting = new Set(["active_turn", "transcript_not_idle", "cooldown", "awaiting_result", "no_pending", "worker_result_coalescing",
    "native_queue_accepted", "native_queue_pending", "native_queue_consumed", "native_queue_cancelled", "native_queue_isolated", "response_progress_observed", "native_work_held"]);
export function nativeEligibility(execution: DispatchState | null, p: Pick<ResidentProfile, "enabled" | "session_uuid" | "launch_id">, now: number) {
    if (!p.enabled)
        return { state: "waiting" as const, reason: "disabled" };
    const checked = execution ? Date.parse(execution.checked_at) : NaN;
    if (!execution || execution.session_uuid !== p.session_uuid || execution.launch_id !== p.launch_id || !Number.isFinite(checked) || checked > now || now - checked > 30000)
        return { state: "unknown" as const, reason: "unverified_execution" };
    if (execution.gate === "native_transport_unavailable" || execution.gate === "native_owner_unavailable")
        return { state: "fault" as const, reason: execution.gate };
    if (execution.gate === "native_turn_unconfirmed")
        return { state: "unknown" as const, reason: "native_turn_unconfirmed" };
    if (execution.active || waiting.has(execution.gate))
        return { state: "waiting" as const, reason: execution.active ? "active_turn" : execution.gate };
    return { state: "unknown" as const, reason: "unclassified_gate" };
}
