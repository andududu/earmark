import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { GUEST_ATTACHMENT_BYTES, GUEST_ATTACHMENT_FILES, readExactly, snapshotGuestAttachmentBytes, discardGuestSnapshots, type GuestAttachmentSnapshot } from "./guest-attachments.js";
import { credentialShaped } from "./wiki-upkeep.js";
type Row = Record<string, any>;
const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/webp"]);
const TEXT = new Set([".txt", ".md", ".csv", ".json"]);
const table = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export class GuestOwnerFileError extends Error {
    constructor(message: string, readonly status: 400 | 409 | 413 | 415 = 400, readonly reason = "guest_file_refused") { super(message); }
}
export const guestOwnerFileUrl = (messageId: number, uploadId: string) => `/api/v1/ledger/messages/${messageId}/guest-files/${uploadId}`;
export function guestFilesToOwner(db: DB, ids: number[]): Map<number, Row[]> {
    const out = new Map<number, Row[]>();
    if (!ids.length || !table(db, "guest_uploads"))
        return out;
    const rows = db.prepare(`SELECT u.* FROM guest_uploads u JOIN ledger_messages m ON m.id=u.message_id
    WHERE u.message_id IN (${ids.map(() => "?").join(",")}) AND m.to_addr='human' AND m.from_handle=u.guest_handle
    ORDER BY u.message_id,u.position`).all(...ids) as Row[];
    for (const u of rows)
        out.set(u.message_id, [...(out.get(u.message_id) ?? []), { id: u.id, name: u.file_name, type: u.mime_type,
                size: u.size, sha256: u.sha256, image: INLINE_IMAGES.has(u.mime_type), url: guestOwnerFileUrl(u.message_id, u.id) }]);
    return out;
}
export function guestFileToOwner(db: DB, messageId: number, uploadId: string): Row | undefined {
    if (!Number.isSafeInteger(messageId) || !/^[0-9a-f]{32}$/.test(uploadId) || !table(db, "guest_uploads"))
        return undefined;
    return db.prepare(`SELECT u.* FROM guest_uploads u JOIN ledger_messages m ON m.id=u.message_id
    WHERE u.id=? AND u.message_id=? AND m.to_addr='human' AND m.from_handle=u.guest_handle`).get(uploadId, messageId) as Row | undefined;
}
export function guestReaderKey(db: DB, handle: string, now = new Date().toISOString()): number {
    const keys = (db.prepare("SELECT id,scopes_json FROM access_tokens WHERE agent_handle=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)")
        .all(handle, now) as Row[]).filter(k => { try {
        return (JSON.parse(k.scopes_json) as unknown[]).includes("messages:read");
    }
    catch {
        return false;
    } });
    if (!keys.length)
        throw new GuestOwnerFileError("This guest has no active key that can read files. Issue one in Settings → Guests.", 409, "guest_no_reader_key");
    if (keys.length > 1)
        throw new GuestOwnerFileError("This guest has more than one active key that can read, so files cannot be bound to one. Revoke the old key first.", 409, "guest_key_ambiguous");
    return keys[0].id;
}
export function snapshotOwnerUploadsForGuest(db: DB, uploadIds: string[]): GuestAttachmentSnapshot[] {
    if (uploadIds.length > GUEST_ATTACHMENT_FILES)
        throw new GuestOwnerFileError(`Up to ${GUEST_ATTACHMENT_FILES} files go to a guest in one message.`);
    const snapshots: GuestAttachmentSnapshot[] = [];
    try {
        for (const id of uploadIds) {
            const row = db.prepare("SELECT * FROM resident_chat_uploads WHERE id=? AND message_id IS NULL").get(id) as Row | undefined;
            if (!row)
                throw new GuestOwnerFileError("An attachment is missing or already sent. Attach it again.", 409);
            const bytes = readUpload(row);
            if (!bytes)
                throw new GuestOwnerFileError(`${row.file_name} is no longer available. Attach it again.`, 409);
            if (bytes.length > GUEST_ATTACHMENT_BYTES)
                throw new GuestOwnerFileError(`${row.file_name} is over 25 MB, the most a guest gets in one file.`, 413);
            if (TEXT.has(path.extname(row.file_name).toLowerCase()) && credentialShaped(bytes.toString("utf8")))
                throw new GuestOwnerFileError(`${row.file_name} looks like it holds a password or key. Save secrets in Logins.`);
            try {
                snapshots.push(snapshotGuestAttachmentBytes(db, row.file_name, bytes));
            }
            catch (e) {
                throw new GuestOwnerFileError(`${(e as Error).message} A guest gets PDF, PNG, JPEG, GIF or WebP, or .txt, .md, .csv or .json, up to 25 MB each.`, 415);
            }
        }
        return snapshots;
    }
    catch (e) {
        discardGuestSnapshots(db, snapshots);
        throw e;
    }
}
function readUpload(row: Row): Buffer | null {
    let fd: number;
    try {
        fd = fs.openSync(row.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    }
    catch {
        return null;
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size !== row.size)
            return null;
        const bytes = readExactly(fd, stat.size);
        return bytes && createHash("sha256").update(bytes).digest("hex") === row.sha256 ? bytes : null;
    }
    catch {
        return null;
    }
    finally {
        fs.closeSync(fd);
    }
}
