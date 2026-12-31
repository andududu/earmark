import type { DB } from "./db.js";
import type { ResidentRequest } from "./resident-store.js";
export const FOLLOW_UPS_PER_REQUEST = 10;
export type FollowUpPart = {
    kind: "text" | "file";
    chat_id: string;
    body?: string;
    file_path?: string;
    reply_to_message_id?: string | null;
};
export type ResidentFollowUp = {
    id: number;
    request_id: number;
    client_request_id: string;
    content_hash: string;
    ledger_message_id: number;
    outbox_ids_json: string;
    created_at: string;
};
export class FollowUpError extends Error {
    constructor(message: string, public status: 400 | 404 | 409) { super(message); }
}
export function ensureFollowUpSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_followups(
    id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL REFERENCES resident_requests(id), client_request_id TEXT NOT NULL,
    content_hash TEXT NOT NULL, ledger_message_id INTEGER NOT NULL, outbox_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(request_id, client_request_id))`);
}
export function followUpRefusal(request: ResidentRequest | null): FollowUpError | null {
    if (!request)
        return new FollowUpError("Unknown Resident request.", 404);
    if (request.guest_access_token_id != null)
        return new FollowUpError("Follow-ups are for Owner's own requests. For an external guest, send files with guest-addendum.", 409);
    if (request.status === "pending")
        return new FollowUpError("This request has no reply yet. Send the reply first.", 409);
    if (request.status !== "answered")
        return new FollowUpError("This request was closed without a reply.", 409);
    if ((request.reply_hash ?? "").startsWith("responder:"))
        return new FollowUpError("Only the call answerer has spoken on this request. Send your answer as the reply.", 409);
    return null;
}
export function priorFollowUp(db: DB, requestId: number, clientRequestId: string): ResidentFollowUp | null {
    ensureFollowUpSchema(db);
    return (db.prepare("SELECT * FROM resident_followups WHERE request_id=? AND client_request_id=?").get(requestId, clientRequestId) as ResidentFollowUp | undefined) ?? null;
}
export function recordFollowUp(db: DB, request: ResidentRequest, clientRequestId: string, contentHash: string, parts: FollowUpPart[], send: () => number): {
    followUp: ResidentFollowUp;
    reused: boolean;
} {
    ensureFollowUpSchema(db);
    const prior = priorFollowUp(db, request.id, clientRequestId);
    if (prior) {
        if (prior.content_hash !== contentHash)
            throw new FollowUpError("This client_request_id was already used for a different follow-up.", 409);
        return { followUp: prior, reused: true };
    }
    const refusal = followUpRefusal(request);
    if (refusal)
        throw refusal;
    const count = (db.prepare("SELECT COUNT(*) n FROM resident_followups WHERE request_id=?").get(request.id) as {
        n: number;
    }).n;
    if (count >= FOLLOW_UPS_PER_REQUEST)
        throw new FollowUpError(`This request already has ${FOLLOW_UPS_PER_REQUEST} follow-ups. Start a new message to Owner instead.`, 409);
    const ledgerId = send();
    const finalsTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_response_finals'").get();
    const answered = (db.prepare(`SELECT id FROM resident_outbox WHERE request_id=?
    ${finalsTable ? "UNION SELECT outbox_id FROM resident_response_finals WHERE request_id=?" : ""} ORDER BY 1`)
        .all(...(finalsTable ? [request.id, request.id] : [request.id])) as {
        id: number;
    }[]).map(r => r.id);
    const existing = answered.length ? db.prepare(`SELECT group_key FROM resident_outbox_groups WHERE outbox_id IN (${answered.map(() => "?").join(",")})
    AND group_key LIKE 'follow-up:%' ORDER BY outbox_id LIMIT 1`).get(...answered) as {
        group_key: string;
    } | undefined : undefined;
    const group = existing?.group_key ?? `follow-up:request:${request.id}`;
    const join = db.prepare("INSERT OR IGNORE INTO resident_outbox_groups(outbox_id,group_key) VALUES (?,?)");
    for (const id of answered)
        join.run(id, group);
    const insert = db.prepare(`INSERT INTO resident_outbox(request_id,part_index,kind,body,file_path,chat_id,reply_to_message_id)
    VALUES (NULL,?,?,?,?,?,?)`);
    const outboxIds = parts.map((part, index) => {
        const id = Number(insert.run(index, part.kind, part.body ?? null, part.file_path ?? null, part.chat_id, part.reply_to_message_id ?? null).lastInsertRowid);
        join.run(id, group);
        return id;
    });
    const id = Number(db.prepare(`INSERT INTO resident_followups(request_id,client_request_id,content_hash,ledger_message_id,outbox_ids_json)
    VALUES (?,?,?,?,?)`).run(request.id, clientRequestId, contentHash, ledgerId, JSON.stringify(outboxIds)).lastInsertRowid);
    return { followUp: db.prepare("SELECT * FROM resident_followups WHERE id=?").get(id) as ResidentFollowUp, reused: false };
}
export function followUpsFor(db: DB, requestId: number): ResidentFollowUp[] {
    ensureFollowUpSchema(db);
    return db.prepare("SELECT * FROM resident_followups WHERE request_id=? ORDER BY id").all(requestId) as ResidentFollowUp[];
}
