import { readResidentDispatch } from "./resident-dispatch.js";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentProfile, type ResidentRequest } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { workAlreadyDispatched, transportFailureDetail } from "./resident-reliability.js";
import { responseDeliveryEvidence, nativeEligibility } from "./resident-delivery-evidence.js";
export const RESPONSE_DEADLINE_MS = 60000;
const RETIRED_TIMER_PREFIX = "Earmark status: no recent confirmed Resident reply or progress delivery in the last 60 seconds. Your request is still saved.";
const RETIRED_WAITING = RETIRED_TIMER_PREFIX + " Safe recovery checks will continue; this is a daemon status, not a model response.";
const RETIRED_PAUSED = RETIRED_TIMER_PREFIX + " Resident is paused; native execution remains paused.";
const RETIRED_ATTACHMENT = "Earmark status: message saved; attachment evidence is still being prepared. A Resident reply is not yet confirmed.";
const recoveryDelay = (attempt: number) => [60000, 120000, 300000, 900000][Math.min(attempt, 3)];
const noticeDelay = (count: number) => [60000, 300000, 900000, 3600000][Math.min(count, 3)];
type ResponseRow = {
    request_id: number;
    revision: string;
    received_at: number;
    deadline_at: number;
    receipt_outbox_id: number;
    last_notice_outbox_id: number | null;
    notices: number;
    last_progress_outbox_id: number;
    next_notice_at: number;
    next_recovery_at: number;
    recoveries: number;
    state: "waiting" | "complete" | "cancelled";
};
export type ResponseRecoveryDemand = {
    ownerRequestIds: number[];
    ownerNewest: number;
    workerId: null;
    oldestAt: number;
    fingerprint: string;
    responseRecovery: true;
    ownerRevisions: {
        id: number;
        revision: string;
    }[];
};
function validResponseRow(row: ResponseRow | undefined): row is ResponseRow {
    if (!row)
        return false;
    return [row.request_id, row.receipt_outbox_id, row.deadline_at, row.received_at, row.next_notice_at, row.next_recovery_at, row.recoveries, row.notices].every(Number.isSafeInteger) &&
        row.request_id > 0 && row.receipt_outbox_id >= 0 && row.recoveries >= 0 && row.notices >= 0 &&
        typeof row.revision === "string" && /^[a-f0-9]{64}$/.test(row.revision) &&
        ["waiting", "complete", "cancelled"].includes(row.state);
}
function recordBlocked(db: DB, source: "supervision" | "recovery", ids: number[], now: number): void {
    db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(`resident_response_${source}_blocked`, JSON.stringify({ checked_at: now,
        reason: ids.length ? "response_state_unknown" : null, request_ids: ids.filter(Number.isSafeInteger).slice(0, 100) }));
}
export function ensureResponseSupervisorSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_response_supervision (
    request_id INTEGER NOT NULL REFERENCES resident_requests(id), revision TEXT NOT NULL,
    received_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL, receipt_outbox_id INTEGER NOT NULL,
    last_notice_outbox_id INTEGER, notices INTEGER NOT NULL DEFAULT 0,
    last_progress_outbox_id INTEGER NOT NULL DEFAULT 0, next_notice_at INTEGER NOT NULL,
    next_recovery_at INTEGER NOT NULL, recoveries INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','complete','cancelled')),
    PRIMARY KEY(request_id,revision));
    CREATE TABLE IF NOT EXISTS resident_response_progress (
      outbox_id INTEGER PRIMARY KEY REFERENCES resident_outbox(id), request_id INTEGER NOT NULL,
      revision TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS resident_response_finals (
      request_id INTEGER NOT NULL, revision TEXT NOT NULL, outbox_id INTEGER NOT NULL REFERENCES resident_outbox(id),
      PRIMARY KEY(request_id,revision,outbox_id));
    CREATE TABLE IF NOT EXISTS resident_response_notices (outbox_id INTEGER PRIMARY KEY REFERENCES resident_outbox(id));
    CREATE TABLE IF NOT EXISTS resident_response_notice_incidents (
      request_id INTEGER NOT NULL, revision TEXT NOT NULL, incident_key TEXT NOT NULL,
      outbox_id INTEGER NOT NULL REFERENCES resident_outbox(id),
      PRIMARY KEY(request_id,revision,incident_key));
    CREATE TABLE IF NOT EXISTS resident_telegram_intakes (
      update_id INTEGER PRIMARY KEY, sender_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
      payload_json TEXT NOT NULL, received_at INTEGER NOT NULL, receipt_outbox_id INTEGER NOT NULL,
      status_outbox_id INTEGER, request_id INTEGER, cancelled INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS resident_response_due ON resident_response_supervision(state,next_recovery_at);`);
}
function ownerTelegram(r: ResidentRequest, p: ResidentProfile): boolean {
    return r.source === "telegram" && r.guest_access_token_id === null && Boolean(p.telegram_user_id && p.telegram_chat_id) &&
        r.sender_id === p.telegram_user_id && r.chat_id === p.telegram_chat_id;
}
function notice(db: DB, r: Pick<ResidentRequest, "chat_id" | "source_message_id">, body: string, now: number): number {
    const at = new Date(now).toISOString();
    const id = Number(db.prepare(`INSERT INTO resident_outbox
    (request_id,part_index,kind,body,chat_id,reply_to_message_id,not_before,created_at,updated_at)
    VALUES (NULL,0,'text',?,?,?,?,?,?)`).run(body, r.chat_id, r.source_message_id, at, at, at).lastInsertRowid);
    db.prepare("INSERT INTO resident_response_notices(outbox_id) VALUES (?)").run(id);
    return id;
}
export function prepareResidentTelegramIntake(db: DB, p: ResidentProfile, update: unknown, input: {
    updateId: number;
    senderId: string;
    chatId: string;
    messageId: number;
}, now = Date.now()): void {
    if (!p.telegram_enabled || input.senderId !== p.telegram_user_id || input.chatId !== p.telegram_chat_id)
        return;
    ensureResponseSupervisorSchema(db);
    db.transaction(() => {
        if (db.prepare("SELECT 1 FROM resident_telegram_intakes WHERE update_id=?").get(input.updateId))
            return;
        db.prepare(`INSERT INTO resident_telegram_intakes
      (update_id,sender_id,chat_id,message_id,payload_json,received_at,receipt_outbox_id) VALUES (?,?,?,?,?,?,?)`)
            .run(input.updateId, input.senderId, input.chatId, String(input.messageId), JSON.stringify(update), now, 0);
    })();
}
export function enrollResidentResponse(db: DB, r: ResidentRequest, p: ResidentProfile, now = Date.now()): void {
    if (!Number.isFinite(now) || !p.telegram_enabled || !ownerTelegram(r, p) || r.status !== "pending")
        return;
    ensureResponseSupervisorSchema(db);
    db.transaction(() => {
        const revision = residentRequestRevision(r);
        if (db.prepare("SELECT 1 FROM resident_response_supervision WHERE request_id=? AND revision=?").get(r.id, revision))
            return;
        const intake = db.prepare("SELECT * FROM resident_telegram_intakes WHERE update_id=? AND sender_id=? AND chat_id=? AND cancelled=0")
            .get(r.source_event_id, r.sender_id, r.chat_id) as {
            received_at: number;
            receipt_outbox_id: number;
            status_outbox_id: number | null;
        } | undefined;
        const receivedAt = intake?.received_at ?? now;
        const outbox = intake?.receipt_outbox_id ?? 0, deadline = receivedAt + RESPONSE_DEADLINE_MS;
        db.prepare(`INSERT INTO resident_response_supervision
      (request_id,revision,received_at,deadline_at,receipt_outbox_id,next_notice_at,next_recovery_at,last_notice_outbox_id,notices)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(r.id, revision, receivedAt, deadline, outbox, intake?.status_outbox_id ? deadline + 300000 : deadline, deadline, intake?.status_outbox_id ?? null, intake?.status_outbox_id ? 1 : 0);
        if (intake)
            db.prepare("UPDATE resident_telegram_intakes SET request_id=? WHERE update_id=?").run(r.id, r.source_event_id);
    })();
}
export function recordResponseProgressDelivery(db: DB, r: ResidentRequest, outboxId: number): void {
    ensureResponseSupervisorSchema(db);
    db.prepare("INSERT INTO resident_response_progress(outbox_id,request_id,revision) VALUES (?,?,?)")
        .run(outboxId, r.id, residentRequestRevision(r));
}
export function recordResponseFinalDeliveries(db: DB, r: ResidentRequest, outboxIds: number[]): void {
    ensureResponseSupervisorSchema(db);
    for (const id of outboxIds)
        db.prepare("INSERT OR IGNORE INTO resident_response_finals(request_id,revision,outbox_id) VALUES (?,?,?)")
            .run(r.id, residentRequestRevision(r), id);
}
function deliveredProgress(db: DB, r: ResidentRequest, revision: string, now = Date.now()): {
    id: number;
    at: number;
} | null {
    const row = responseDeliveryEvidence(db, r, revision, now).delivered_progress;
    return row && row.updated_at !== null ? { id: row.id, at: row.updated_at } : null;
}
function retire(db: DB, row: ResponseRow, state: "complete" | "cancelled", now: number) {
    db.prepare("UPDATE resident_response_supervision SET state=? WHERE request_id=? AND revision=?").run(state, row.request_id, row.revision);
    for (const id of [row.receipt_outbox_id, row.last_notice_outbox_id])
        if (id != null && id > 0)
            db.prepare("UPDATE resident_outbox SET status='failed',error='Superseded response notice.',updated_at=? WHERE id=? AND status='pending'")
                .run(new Date(now).toISOString(), id);
}
export function superviseResidentResponses(db: DB, machine: string, now = Date.now()): void {
    if (!Number.isFinite(now))
        return;
    ensureResponseSupervisorSchema(db);
    const store = new ResidentStore(db), p = store.getProfile();
    if (p.machine !== machine || !p.telegram_enabled)
        return;
    db.transaction(() => {
        db.prepare(`UPDATE resident_outbox SET status='failed',error='Superseded response notice.',updated_at=?
      WHERE status='pending' AND request_id IS NULL AND kind='text' AND body IN (?,?)
        AND id IN (SELECT outbox_id FROM resident_response_notices)
        AND id IN (SELECT receipt_outbox_id FROM resident_telegram_intakes
          UNION SELECT receipt_outbox_id FROM resident_response_supervision)`)
            .run(new Date(now).toISOString(), "Message received and saved by Earmark. A Resident reply is not yet confirmed.", "Message received and saved. Resident is paused; a full reply is waiting for it to resume.");
        db.prepare(`UPDATE resident_outbox SET status='failed',error='Withdrawn routine status notice.',updated_at=?
      WHERE status='pending' AND request_id IS NULL AND kind='text' AND body IN (?,?,?)
        AND id IN (SELECT outbox_id FROM resident_response_notices)`)
            .run(new Date(now).toISOString(), RETIRED_WAITING, RETIRED_PAUSED, RETIRED_ATTACHMENT);
        const intakes = db.prepare("SELECT * FROM resident_telegram_intakes WHERE request_id IS NULL AND cancelled=0").all() as {
            update_id: number;
            sender_id: string;
            chat_id: string;
            message_id: string;
            received_at: number;
            receipt_outbox_id: number;
            status_outbox_id: number | null;
        }[];
        for (const intake of intakes) {
            if (intake.sender_id !== p.telegram_user_id || intake.chat_id !== p.telegram_chat_id) {
                db.prepare("UPDATE resident_telegram_intakes SET cancelled=1 WHERE update_id=?").run(intake.update_id);
                for (const id of [intake.receipt_outbox_id, intake.status_outbox_id])
                    if (id != null && id > 0)
                        db.prepare("UPDATE resident_outbox SET status='failed',error='Superseded response notice.' WHERE id=? AND status='pending'").run(id);
                continue;
            }
            if (now >= intake.received_at + RESPONSE_DEADLINE_MS && intake.status_outbox_id == null) {
                db.prepare("UPDATE resident_telegram_intakes SET status_outbox_id=0 WHERE update_id=?").run(intake.update_id);
            }
        }
        const rows = db.prepare("SELECT * FROM resident_response_supervision WHERE state='waiting' ORDER BY request_id").all() as ResponseRow[];
        const blocked: number[] = [];
        let sharedTransportNotice: number | null = null;
        for (const row of rows) {
            let committedNotice: number | null = null;
            try {
                db.transaction(() => {
                    if (!validResponseRow(row))
                        throw new Error("Response state unavailable.");
                    const r = store.request(row.request_id);
                    if (!r)
                        throw new Error("Response request unavailable.");
                    if (!ownerTelegram(r, p) || r.status === "cancelled" || residentRequestRevision(r) !== row.revision) {
                        retire(db, row, "cancelled", now);
                        return;
                    }
                    const delivery = responseDeliveryEvidence(db, r, row.revision, now);
                    if (delivery.final_delivery_confirmed) {
                        retire(db, row, "complete", now);
                        return;
                    }
                    const progress = deliveredProgress(db, r, row.revision, now);
                    if (progress && progress.id !== row.last_progress_outbox_id) {
                        const deadline = Math.max(row.received_at, progress.at) + RESPONSE_DEADLINE_MS;
                        db.prepare(`UPDATE resident_response_supervision SET last_progress_outbox_id=?,deadline_at=?,
          next_notice_at=?,next_recovery_at=?,recoveries=0,notices=0 WHERE request_id=? AND revision=?`)
                            .run(progress.id, deadline, deadline, deadline, r.id, row.revision);
                        row.deadline_at = deadline;
                        row.next_notice_at = deadline;
                        row.notices = 0;
                    }
                    if (now < row.deadline_at || now < row.next_notice_at)
                        return;
                    const last = row.last_notice_outbox_id == null ? null : db.prepare("SELECT status FROM resident_outbox WHERE id=?").get(row.last_notice_outbox_id) as {
                        status: string;
                    } | undefined;
                    if (last && ["pending", "sending", "uncertain"].includes(last.status))
                        return;
                    const transport = transportFailureDetail(db, now);
                    const incidents = delivery.failures.map(f => f.key);
                    if (transport)
                        incidents.push(`native:${p.session_uuid}:${p.launch_id}:${nativeEligibility(readResidentDispatch(db), p, now).reason}`);
                    const fresh = incidents.filter(key => !db.prepare("SELECT 1 FROM resident_response_notice_incidents WHERE request_id=? AND revision=? AND incident_key=?").get(r.id, row.revision, key));
                    const uncertain = delivery.failures.some(f => f.fault === "uncertain" || f.fault === "sent_without_id" || f.status === "sending");
                    const alert = !fresh.length ? null : uncertain
                        ? "⚠️ Delivery is unconfirmed and needs checking; your request is saved."
                        : delivery.failures.length ? "⚠️ Delivery needs attention; your request is saved."
                            : transport ? "⚠️ Resident delivery is unavailable; your request is saved." : null;
                    if (!alert) {
                        db.prepare(`UPDATE resident_response_supervision SET next_notice_at=?
          WHERE request_id=? AND revision=?`).run(now + noticeDelay(row.notices), r.id, row.revision);
                        return;
                    }
                    const transportOnly = !delivery.failures.length;
                    const id = transportOnly && sharedTransportNotice !== null ? sharedTransportNotice : notice(db, r, alert, now);
                    if (transportOnly)
                        committedNotice = id;
                    for (const key of fresh)
                        db.prepare("INSERT INTO resident_response_notice_incidents(request_id,revision,incident_key,outbox_id) VALUES (?,?,?,?)")
                            .run(r.id, row.revision, key, id);
                    db.prepare(`UPDATE resident_response_supervision SET last_notice_outbox_id=?,notices=notices+1,
        next_notice_at=? WHERE request_id=? AND revision=?`).run(id, now + noticeDelay(row.notices + 1), r.id, row.revision);
                })();
                if (committedNotice !== null)
                    sharedTransportNotice = committedNotice;
            }
            catch {
                blocked.push(row.request_id);
            }
        }
        recordBlocked(db, "supervision", blocked, now);
    })();
}
export function responseRequestPending(db: DB, p: ResidentProfile, id: number, revision: string, now = Date.now(), mode: "due" | "outstanding" = "due"): boolean {
    if (!Number.isFinite(now))
        throw new Error("Response supervision clock is unavailable.");
    const current = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined;
    if (!current || ["machine", "harness", "session_uuid", "launch_id", "launch_bind_nonce_hash", "telegram_user_id", "telegram_chat_id"].some(key => current[key as keyof ResidentProfile] !== p[key as keyof ResidentProfile]))
        throw new Error("Response supervision owner changed.");
    const r = db.prepare("SELECT * FROM resident_requests WHERE id=?").get(id) as ResidentRequest | undefined;
    if (!r)
        throw new Error("Response supervision request is unavailable.");
    const row = db.prepare("SELECT * FROM resident_response_supervision WHERE request_id=? AND revision=?").get(id, revision) as ResponseRow | undefined;
    if (!validResponseRow(row))
        throw new Error("Response supervision state is unavailable.");
    if (r.status === "cancelled" || !ownerTelegram(r, p) || residentRequestRevision(r) !== revision)
        return false;
    if (responseDeliveryEvidence(db, r, revision, now).final_delivery_confirmed)
        return false;
    if (row.state !== "waiting")
        throw new Error("Response supervision state is inconsistent.");
    if (mode === "outstanding")
        return true;
    if (workAlreadyDispatched(db, p, "owner", id, revision))
        return false;
    if (r.status !== "pending")
        return false;
    const progress = deliveredProgress(db, r, revision, now);
    return now >= Math.max(row.deadline_at, (progress?.at ?? row.received_at) + RESPONSE_DEADLINE_MS);
}
export function responseRecoveryDemand(db: DB, p: ResidentProfile, now = Date.now()): ResponseRecoveryDemand | null {
    ensureResponseSupervisorSchema(db);
    if (!p.enabled || !p.telegram_enabled || !p.session_uuid || p.launch_id == null || p.launch_bind_nonce_hash)
        return null;
    const rows: ResponseRow[] = [], blocked: number[] = [];
    for (const row of db.prepare("SELECT * FROM resident_response_supervision WHERE state='waiting' AND next_recovery_at<=? ORDER BY next_recovery_at,request_id").all(now) as ResponseRow[]) {
        try {
            if (responseRequestPending(db, p, row.request_id, row.revision, now) && rows.length < 50)
                rows.push(row);
        }
        catch {
            blocked.push(row.request_id);
        }
    }
    recordBlocked(db, "recovery", blocked, now);
    if (!rows.length)
        return null;
    const ownerRevisions = rows.map(r => ({ id: r.request_id, revision: r.revision }));
    return { ownerRequestIds: rows.map(r => r.request_id), ownerNewest: Math.max(...rows.map(r => r.request_id)), workerId: null,
        oldestAt: Math.min(...rows.map(r => r.received_at)), responseRecovery: true, ownerRevisions,
        fingerprint: createHash("sha256").update(JSON.stringify([p.machine, p.harness, p.session_uuid, p.launch_id, ownerRevisions])).digest("hex") };
}
export function reserveResponseRecovery(db: DB, demand: ResponseRecoveryDemand, now = Date.now()): boolean {
    return db.transaction(() => {
        const p = new ResidentStore(db).getProfile(), current = responseRecoveryDemand(db, p, now);
        if (!current || current.fingerprint !== demand.fingerprint || JSON.stringify(current.ownerRevisions) !== JSON.stringify(demand.ownerRevisions))
            return false;
        for (const ref of current.ownerRevisions) {
            const row = db.prepare("SELECT recoveries FROM resident_response_supervision WHERE request_id=? AND revision=?").get(ref.id, ref.revision) as {
                recoveries: number;
            };
            db.prepare("UPDATE resident_response_supervision SET recoveries=recoveries+1,next_recovery_at=? WHERE request_id=? AND revision=?")
                .run(now + recoveryDelay(row.recoveries), ref.id, ref.revision);
        }
        return true;
    }).immediate();
}
