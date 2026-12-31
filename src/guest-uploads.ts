import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { safeAttachmentName } from "./guest-attachments.js";
import { ImageMetadataError, sniffImage, stripImageMetadata } from "./image-metadata.js";
type Row = Record<string, any>;
export const GUEST_UPLOAD_LIMITS = { perMessage: 5, fileBytes: 10000000, dailyBytes: 25000000, dailyFiles: 50 } as const;
const DAY_MS = 86400000;
const DIRECTORY_KEY = "guest_upload_directory";
const UPLOAD_ID = /^[0-9a-f]{32}$/;
const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/webp"]);
const TEXT_TYPES: Record<string, string> = { ".txt": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown", ".csv": "text/csv" };
export class GuestUploadError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 409 | 413 | 415 | 429 | 503 = 400) { super(message); }
}
export function ensureGuestUploadSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS guest_uploads (
    id TEXT PRIMARY KEY CHECK (length(id)=32),
    access_token_id INTEGER NOT NULL, guest_handle TEXT NOT NULL,
    file_name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL CHECK (length(sha256)=64),
    path TEXT NOT NULL, message_id INTEGER REFERENCES ledger_messages(id), position INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  CREATE INDEX IF NOT EXISTS idx_guest_uploads_token ON guest_uploads(access_token_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_guest_uploads_message ON guest_uploads(message_id)`);
}
export function setGuestUploadDirectory(db: DB, directory: string): void {
    db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(DIRECTORY_KEY, path.resolve(directory));
}
export function guestUploadStore(db: DB): string | null { return storeDirectory(db); }
function storeDirectory(db: DB): string | null {
    const v = (db.prepare("SELECT v FROM meta WHERE k=?").get(DIRECTORY_KEY) as Row | undefined)?.v;
    if (typeof v !== "string" || !path.isAbsolute(v))
        return null;
    try {
        fs.mkdirSync(v, { recursive: true, mode: 0o700 });
        return fs.lstatSync(v).isDirectory() ? v : null;
    }
    catch {
        return null;
    }
}
export async function readGuestUploadBody(request: Request, max: number = GUEST_UPLOAD_LIMITS.fileBytes): Promise<Buffer | null> {
    const declared = request.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max))
        return null;
    if (!request.body)
        return Buffer.alloc(0);
    const reader = request.body.getReader(), chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        total += value.byteLength;
        if (total > max) {
            await reader.cancel().catch(() => { });
            return null;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks, total);
}
export const looksExecutable = (b: Buffer) => b.subarray(0, 2).toString("latin1") === "MZ" || b.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].some(m => b.length >= 4 && b.readUInt32BE(0) === m) ||
    b.subarray(0, 4).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d])) || /^(?:\xef\xbb\xbf)?\s*#!/.test(b.subarray(0, 64).toString("latin1"));
export const ZIP_MAGIC = ["PK\x03\x04", "PK\x05\x06", "PK\x07\x08"];
export const OTHER_ARCHIVE_MAGIC = ["Rar!", "7z\xbc\xaf", "\x1f\x8b", "BZh", "\xfd7zXZ", "MSCF", "xar!", "\x28\xb5\x2f\xfd"];
export const looksTar = (b: Buffer) => b.subarray(257, 262).toString("latin1") === "ustar";
const REFUSED: Array<[
    string,
    (b: Buffer) => boolean
]> = [
    ["an executable", looksExecutable],
    ["an archive", b => [...ZIP_MAGIC, ...OTHER_ARCHIVE_MAGIC]
            .some(m => b.subarray(0, m.length).toString("latin1") === m) || looksTar(b)],
];
export const MARKUP = /^(?:﻿)?\s*<(?:!doctype\s+html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--|\?xml|svg)[\s>/]/i;
export type PreparedUpload = {
    filename: string;
    mime: string;
    bytes: Buffer;
};
export function prepareGuestUpload(name: string, raw: Buffer): PreparedUpload {
    if (!raw.length)
        throw new GuestUploadError("The file is empty.");
    for (const [what, matches] of REFUSED)
        if (matches(raw))
            throw new GuestUploadError(`${name} looks like ${what}; those are not accepted.`, 415);
    const image = sniffImage(raw);
    if (image) {
        let stripped;
        try {
            stripped = stripImageMetadata(raw, image);
        }
        catch (e) {
            throw new GuestUploadError(e instanceof ImageMetadataError ? `${name}: ${e.message}` : `${name} could not be read.`, 415);
        }
        const ext = image === "image/png" ? ".png" : image === "image/webp" ? ".webp" : name.toLowerCase().endsWith(".jpeg") ? ".jpeg" : ".jpg";
        return { filename: safeAttachmentName(name, ext), mime: image, bytes: stripped.bytes };
    }
    if (raw.subarray(0, 5).toString("latin1") === "%PDF-")
        return { filename: safeAttachmentName(name, ".pdf"), mime: "application/pdf", bytes: raw };
    const ext = path.extname(name).toLowerCase();
    if (TEXT_TYPES[ext]) {
        let text: string;
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
        }
        catch {
            throw new GuestUploadError(`${name} is not UTF-8 text.`, 415);
        }
        if (text.includes("\0"))
            throw new GuestUploadError(`${name} is not plain text.`, 415);
        if (MARKUP.test(text))
            throw new GuestUploadError(`${name} looks like HTML or XML; send plain text, Markdown or CSV.`, 415);
        return { filename: safeAttachmentName(name, ext), mime: TEXT_TYPES[ext], bytes: raw };
    }
    throw new GuestUploadError(`${name}: send a PDF, a PNG, JPEG or WebP image, or a .txt, .md or .csv file.`, 415);
}
export function pruneGuestUploads(db: DB, now = Date.now()): void {
    const cutoff = new Date(now - DAY_MS).toISOString();
    for (const row of db.prepare("SELECT id,path FROM guest_uploads WHERE message_id IS NULL AND created_at<?").all(cutoff) as Row[]) {
        try {
            fs.rmSync(path.dirname(row.path), { recursive: true, force: true });
        }
        catch { }
        db.prepare("DELETE FROM guest_uploads WHERE id=? AND message_id IS NULL").run(row.id);
    }
}
export type StoredUpload = {
    id: string;
    name: string;
    type: string;
    size: number;
    sha256: string;
    expires_at: string;
};
export function storeGuestUpload(db: DB, key: {
    id: number;
    agent_handle: string;
}, name: string, raw: Buffer, now = Date.now()): StoredUpload {
    if (raw.length > GUEST_UPLOAD_LIMITS.fileBytes)
        throw new GuestUploadError("Files are limited to 10 MB each.", 413);
    const file = prepareGuestUpload(name, raw);
    const directory = storeDirectory(db);
    if (!directory)
        throw new GuestUploadError("File uploads are not configured on this hub.", 503);
    pruneGuestUploads(db, now);
    const since = new Date(now - DAY_MS).toISOString();
    const used = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM guest_uploads WHERE access_token_id=? AND created_at>?").get(key.id, since) as Row;
    if (used.n >= GUEST_UPLOAD_LIMITS.dailyFiles)
        throw new GuestUploadError(`This key can upload ${GUEST_UPLOAD_LIMITS.dailyFiles} files a day; try again later.`, 429);
    if (used.bytes + file.bytes.length > GUEST_UPLOAD_LIMITS.dailyBytes)
        throw new GuestUploadError("This key can upload 25 MB a day; try again later.", 429);
    const id = randomBytes(16).toString("hex"), folder = path.join(directory, id), target = path.join(folder, file.filename);
    const sha256 = createHash("sha256").update(file.bytes).digest("hex"), created = new Date(now).toISOString();
    db.prepare("INSERT INTO guest_uploads(id,access_token_id,guest_handle,file_name,mime_type,size,sha256,path,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, key.id, key.agent_handle, file.filename, file.mime, file.bytes.length, sha256, target, created);
    try {
        fs.mkdirSync(folder, { mode: 0o700 });
        const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try {
            fs.writeFileSync(fd, file.bytes);
            fs.fsyncSync(fd);
            fs.fchmodSync(fd, 0o400);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        db.prepare("DELETE FROM guest_uploads WHERE id=?").run(id);
        try {
            fs.rmSync(folder, { recursive: true, force: true });
        }
        catch { }
        throw new GuestUploadError("The file could not be saved.", 503);
    }
    return { id, name: file.filename, type: file.mime, size: file.bytes.length, sha256, expires_at: new Date(now + DAY_MS).toISOString() };
}
export function guestUploadsAvailable(db: DB, tokenId: number, ids: string[], now = Date.now()): boolean {
    const since = new Date(now - DAY_MS).toISOString();
    const row = db.prepare("SELECT 1 FROM guest_uploads WHERE id=? AND access_token_id=? AND message_id IS NULL AND created_at>?");
    return ids.every(id => UPLOAD_ID.test(id) && !!row.get(id, tokenId, since));
}
export function claimGuestUploads(db: DB, messageId: number, tokenId: number, ids: string[], now = Date.now()): void {
    const since = new Date(now - DAY_MS).toISOString();
    const claim = db.prepare("UPDATE guest_uploads SET message_id=?,position=? WHERE id=? AND access_token_id=? AND message_id IS NULL AND created_at>?");
    for (const [position, id] of ids.entries())
        if (claim.run(messageId, position, id, tokenId, since).changes !== 1)
            throw new GuestUploadError("An attachment is missing, expired or already sent. Upload it again.", 409);
}
export function guestUploadAttachments(db: DB, messageId: number): Array<Record<string, unknown>> {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_uploads'").get())
        return [];
    return (db.prepare("SELECT * FROM guest_uploads WHERE message_id=? ORDER BY position").all(messageId) as Row[])
        .map(u => ({ kind: INLINE_IMAGES.has(u.mime_type) ? "photo" : "document", uploadId: u.id, fileName: u.file_name,
        mimeType: u.mime_type, size: u.size, sha256: u.sha256, path: u.path, external: true }));
}
