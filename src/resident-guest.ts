import type { DB } from "./db.js";
import type { GuestAccess } from "./access-tokens.js";
import { effectiveGuestAccess, residentGuestContact } from "./guest-policy.js";
import { ResidentStore, type ResidentRequest } from "./resident-store.js";
import { guestUploadAttachments } from "./guest-uploads.js";
type Row = Record<string, any>;
export class GuestResidentError extends Error {
    constructor(message: string, readonly status: 403 | 409 = 403) { super(message); }
}
function activeGuest(db: DB, id: number): GuestAccess | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_tokens'").get())
        return null;
    const row = db.prepare(`SELECT t.*,a.external FROM access_tokens t JOIN ledger_agents a ON a.handle=t.agent_handle
    WHERE t.id=?`).get(id) as Row | undefined;
    if (!row || row.external !== 1 || row.revoked_at || (row.expires_at && row.expires_at <= new Date().toISOString()))
        return null;
    try {
        const access = effectiveGuestAccess(db, { id: row.id, agent_handle: row.agent_handle,
            scopes: JSON.parse(row.scopes_json), channels: JSON.parse(row.channels_json), peers: JSON.parse(row.peers_json) });
        return access.scopes.includes("messages:write") && access.peers.length === 1 ? access : null;
    }
    catch {
        return null;
    }
}
export function captureGuestResidentMessage(db: DB, messageId: number, admitted: GuestAccess): void {
    const access = activeGuest(db, admitted.id), resident = residentGuestContact(db);
    if (!access || access.agent_handle !== admitted.agent_handle || !resident || access.peers[0] !== resident.handle)
        throw new GuestResidentError("This guest's access to Resident is no longer available.");
    const message = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(messageId) as Row | undefined;
    if (!message || message.from_handle !== access.agent_handle || message.to_addr !== resident.handle)
        throw new GuestResidentError("Guest requests must stay in their own conversation with Resident.");
    if (message.topic === "status")
        return;
    new ResidentStore(db).enqueue({ source: "earmark", source_event_id: `guest:${messageId}`,
        guest_access_token_id: access.id, sender_id: access.agent_handle,
        body: message.body, ledger_message_id: messageId, attachments: guestUploadAttachments(db, messageId) });
}
export function guestReplyRecipient(db: DB, request: ResidentRequest): string | null {
    if (request.guest_access_token_id == null)
        return null;
    const access = activeGuest(db, request.guest_access_token_id), resident = residentGuestContact(db);
    const original = request.ledger_message_id == null ? undefined
        : db.prepare("SELECT from_handle,to_addr,topic FROM ledger_messages WHERE id=?").get(request.ledger_message_id) as Row | undefined;
    if (!access || !resident || request.source !== "earmark" || request.sender_id !== access.agent_handle ||
        !original || original.from_handle !== access.agent_handle || original.to_addr !== resident.handle || original.topic === "status")
        throw new GuestResidentError("This external request is no longer authorized for a reply.", 409);
    return access.agent_handle;
}
export function cancelInvalidGuestRequests(db: DB): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_requests'").get())
        return;
    if (!(db.prepare("PRAGMA table_info(resident_requests)").all() as Row[]).some(r => r.name === "guest_access_token_id"))
        return;
    const pending = db.prepare("SELECT * FROM resident_requests WHERE status='pending' AND guest_access_token_id IS NOT NULL").all() as ResidentRequest[];
    const cancel = db.prepare("UPDATE resident_requests SET status='cancelled' WHERE id=? AND status='pending'");
    db.transaction(() => {
        for (const request of pending) {
            try {
                guestReplyRecipient(db, request);
            }
            catch (e) {
                if (!(e instanceof GuestResidentError))
                    throw e;
                cancel.run(request.id);
            }
        }
    })();
}
export function guestRequestsFor(db: DB, messageIds: number[]): Map<number, number> {
    const found = new Map<number, number>();
    const ids = [...new Set(messageIds.filter(id => Number.isSafeInteger(id)))].slice(0, 500);
    if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_requests'").get())
        return found;
    const rows = db.prepare(`SELECT id,ledger_message_id FROM resident_requests WHERE source='earmark' AND guest_access_token_id IS NOT NULL
    AND source_event_id IN (${ids.map(() => "?").join(",")})`).all(...ids.map(id => `guest:${id}`)) as {
        id: number;
        ledger_message_id: number;
    }[];
    for (const r of rows)
        found.set(r.ledger_message_id, r.id);
    return found;
}
