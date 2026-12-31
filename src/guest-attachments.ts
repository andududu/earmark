import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { withinFolder } from "./ignore.js";
import { sanitizeVideo, VideoMetadataError } from "./video-metadata.js";
type Row = Record<string, any>;
export const GUEST_ATTACHMENT_FILES = 5;
export const GUEST_ATTACHMENT_BYTES = 25000000;
export const GUEST_VIDEO_BYTES = 50000000;
const ftyp = (b: Buffer) => b.length >= 16 && b.toString("latin1", 4, 8) === "ftyp";
const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov"]);
export const isGuestVideoName = (name: string) => VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase());
const capFor = (extension: string) => VIDEO_EXTENSIONS.has(extension) ? GUEST_VIDEO_BYTES : GUEST_ATTACHMENT_BYTES;
const capText = (extension: string) => VIDEO_EXTENSIONS.has(extension) ? "50 MB for a video" : "25 MB";
const DIRECTORY_KEY = "guest_attachment_directory";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (b: Buffer) => { try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return !b.includes(0);
}
catch {
    return false;
} };
const starts = (b: Buffer, ...bytes: number[]) => b.length >= bytes.length && bytes.every((v, i) => b[i] === v);
const NO_FOLLOW = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const TYPES: Record<string, {
    mime: string;
    matches: (b: Buffer) => boolean;
}> = {
    ".pdf": { mime: "application/pdf", matches: b => b.subarray(0, 5).toString("latin1") === "%PDF-" },
    ".png": { mime: "image/png", matches: b => starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
    ".jpg": { mime: "image/jpeg", matches: b => starts(b, 0xff, 0xd8, 0xff) },
    ".jpeg": { mime: "image/jpeg", matches: b => starts(b, 0xff, 0xd8, 0xff) },
    ".gif": { mime: "image/gif", matches: b => ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")) },
    ".webp": { mime: "image/webp", matches: b => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
    ".txt": { mime: "text/plain; charset=utf-8", matches: utf8 },
    ".md": { mime: "text/markdown; charset=utf-8", matches: utf8 },
    ".csv": { mime: "text/csv; charset=utf-8", matches: utf8 },
    ".json": { mime: "application/json", matches: utf8 },
    ".mp4": { mime: "video/mp4", matches: ftyp },
    ".m4v": { mime: "video/mp4", matches: ftyp },
    ".mov": { mime: "video/quicktime", matches: ftyp },
};
export interface GuestAttachmentSnapshot {
    filename: string;
    mime: string;
    size: number;
    sha256: string;
    created: boolean;
}
export interface GuestAttachment {
    id: string;
    filename: string;
    mime: string;
    size: number;
    sha256: string;
}
export function ensureGuestAttachmentSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS guest_attachments (
    id TEXT PRIMARY KEY CHECK (length(id)=32),
    message_id INTEGER NOT NULL REFERENCES ledger_messages(id),
    position INTEGER NOT NULL,
    recipient_handle TEXT NOT NULL,
    request_id INTEGER NOT NULL,
    access_token_id INTEGER NOT NULL,
    filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL CHECK (length(sha256)=64),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    downloads INTEGER NOT NULL DEFAULT 0, first_downloaded_at TEXT, last_downloaded_at TEXT,
    UNIQUE(message_id,position));
  CREATE INDEX IF NOT EXISTS idx_guest_attachments_message ON guest_attachments(message_id);
  CREATE TABLE IF NOT EXISTS guest_addenda (
    request_id INTEGER NOT NULL REFERENCES resident_requests(id),
    client_request_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    ledger_message_id INTEGER NOT NULL REFERENCES ledger_messages(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(request_id,client_request_id))`);
    const columns = new Set((db.prepare("PRAGMA table_info(guest_attachments)").all() as Row[]).map(c => c.name));
    if (!columns.has("purged_at"))
        db.exec("ALTER TABLE guest_attachments ADD COLUMN purged_at TEXT");
    if (!columns.has("purged_by"))
        db.exec("ALTER TABLE guest_attachments ADD COLUMN purged_by TEXT");
}
export function setGuestAttachmentDirectory(db: DB, directory: string): void {
    db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(DIRECTORY_KEY, path.resolve(directory));
}
function storeDirectory(db: DB, create = false): string | null {
    const v = (db.prepare("SELECT v FROM meta WHERE k=?").get(DIRECTORY_KEY) as Row | undefined)?.v;
    if (typeof v !== "string" || !path.isAbsolute(v))
        return null;
    if (create)
        fs.mkdirSync(v, { recursive: true, mode: 0o700 });
    try {
        return fs.lstatSync(v).isDirectory() ? v : null;
    }
    catch {
        return null;
    }
}
export function readExactly(fd: number, size: number): Buffer | null {
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
        const n = fs.readSync(fd, bytes, offset, size - offset, offset);
        if (n === 0)
            return null;
        offset += n;
    }
    return fs.readSync(fd, Buffer.alloc(1), 0, 1, size) === 0 ? bytes : null;
}
export function safeAttachmentName(name: string, extension: string): string {
    let value = Array.from(path.basename(name).normalize("NFC").replace(/[\x00-\x1f\x7f/\\"]/g, "_").trim()).slice(0, 180).join("");
    if (!value || value.startsWith("."))
        value = "attachment" + extension;
    return value.toLowerCase().endsWith(extension) ? value : value + extension;
}
export function snapshotGuestAttachment(db: DB, candidate: unknown, roots: string[]): GuestAttachmentSnapshot {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate))
        throw new Error("Only absolute file paths are supported.");
    const named = fs.lstatSync(candidate);
    if (named.isSymbolicLink())
        throw new Error("Outgoing files cannot be symlinks.");
    const real = path.join(fs.realpathSync(path.dirname(candidate)), path.basename(candidate));
    if (!roots.some(root => { try {
        return withinFolder(real, fs.realpathSync(root));
    }
    catch {
        return false;
    } }))
        throw new Error("Put outgoing files in Desktop, Downloads or Resident's output folder.");
    const extension = path.extname(real).toLowerCase(), type = TYPES[extension];
    if (!type)
        throw new Error(`Guest attachments support ${Object.keys(TYPES).join(", ")} files.`);
    const fd = fs.openSync(real, NO_FOLLOW);
    let bytes: Buffer | null;
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino)
            throw new Error("Outgoing files must be regular files.");
        if (stat.size < 1 || stat.size > capFor(extension))
            throw new Error(`Guest attachments must be non-empty regular files up to ${capText(extension)}.`);
        bytes = readExactly(fd, stat.size);
    }
    finally {
        fs.closeSync(fd);
    }
    if (!bytes)
        throw new Error("Guest attachment changed size while it was read.");
    return storeSnapshot(db, real, extension, bytes);
}
export function snapshotGuestAttachmentBytes(db: DB, name: string, bytes: Buffer): GuestAttachmentSnapshot {
    const extension = path.extname(name).toLowerCase();
    if (!TYPES[extension] || VIDEO_EXTENSIONS.has(extension))
        throw new Error(`Guest attachments support ${Object.keys(TYPES).filter(e => !VIDEO_EXTENSIONS.has(e)).join(", ")} files.`);
    if (bytes.length < 1 || bytes.length > GUEST_ATTACHMENT_BYTES)
        throw new Error("Guest attachments must be non-empty files up to 25 MB.");
    return storeSnapshot(db, name, extension, bytes);
}
function storeSnapshot(db: DB, real: string, extension: string, bytes: Buffer): GuestAttachmentSnapshot {
    const type = TYPES[extension];
    if (!type.matches(bytes))
        throw new Error(`${path.basename(real)} is not a valid ${extension.slice(1)} file.`);
    let mime = type.mime;
    if (VIDEO_EXTENSIONS.has(extension)) {
        try {
            const video = sanitizeVideo(bytes, { anyCodec: true, onlyMediaTracks: true, strictBoxes: true });
            bytes = video.bytes;
            mime = video.mime;
            if (mime === "video/quicktime")
                extension = ".mov";
            else if (extension === ".mov")
                extension = ".mp4";
        }
        catch (e) {
            throw new Error(`${path.basename(real)}: ${e instanceof VideoMetadataError ? e.message : "the video could not be read."}`);
        }
    }
    const directory = storeDirectory(db, true);
    if (!directory)
        throw new Error("Guest attachments are not configured on this hub.");
    const digest = sha256(bytes);
    let created = false;
    if (readBlob(directory, digest, bytes.length) === null) {
        const temporary = path.join(directory, `.${digest}.${randomBytes(8).toString("hex")}.tmp`);
        const out = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try {
            fs.writeFileSync(out, bytes);
            fs.fsyncSync(out);
        }
        finally {
            fs.closeSync(out);
        }
        fs.renameSync(temporary, path.join(directory, digest));
        created = true;
    }
    return { filename: safeAttachmentName(real, extension), mime, size: bytes.length, sha256: digest, created };
}
export function discardGuestSnapshots(db: DB, snapshots: GuestAttachmentSnapshot[]): void {
    const directory = storeDirectory(db);
    if (!directory)
        return;
    for (const s of snapshots) {
        if (!s.created || db.prepare("SELECT 1 FROM guest_attachments WHERE sha256=? AND purged_at IS NULL").get(s.sha256))
            continue;
        try {
            fs.unlinkSync(path.join(directory, s.sha256));
        }
        catch { }
    }
}
function readBlob(directory: string, digest: string, size: number): Buffer | null {
    if (!/^[0-9a-f]{64}$/.test(digest))
        return null;
    let fd: number;
    try {
        fd = fs.openSync(path.join(directory, digest), NO_FOLLOW);
    }
    catch {
        return null;
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size !== size)
            return null;
        const bytes = readExactly(fd, size);
        return bytes && sha256(bytes) === digest ? bytes : null;
    }
    finally {
        fs.closeSync(fd);
    }
}
export function recordGuestAttachments(db: DB, messageId: number, recipient: string, requestId: number, tokenId: number, snapshots: GuestAttachmentSnapshot[]): GuestAttachment[] {
    const insert = db.prepare(`INSERT INTO guest_attachments(id,message_id,position,recipient_handle,request_id,access_token_id,filename,mime,size,sha256)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
    return snapshots.map((s, position) => {
        const id = randomBytes(16).toString("hex");
        insert.run(id, messageId, position, recipient, requestId, tokenId, s.filename, s.mime, s.size, s.sha256);
        return { id, filename: s.filename, mime: s.mime, size: s.size, sha256: s.sha256 };
    });
}
export function attachmentsByMessage(db: DB, ids: number[], view: {
    guestTokenId?: number;
} = {}): Map<number, Row[]> {
    const result = new Map<number, Row[]>();
    if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_attachments'").get())
        return result;
    const guest = view.guestTokenId !== undefined;
    const rows = db.prepare(`SELECT id,message_id,filename,mime,size,sha256,access_token_id,downloads,first_downloaded_at,last_downloaded_at,purged_at,purged_by
    FROM guest_attachments WHERE message_id IN (${ids.map(() => "?").join(",")}) ${guest ? "AND access_token_id=?" : ""}
    ORDER BY message_id,position`).all(...ids, ...(guest ? [view.guestTokenId] : [])) as Row[];
    for (const { message_id, access_token_id, downloads, first_downloaded_at, last_downloaded_at, purged_at, purged_by, ...a } of rows)
        result.set(message_id, [...(result.get(message_id) ?? []), guest
                ? (purged_at ? { ...a, purged: true } : { ...a, download_path: `/api/v1/ledger/messages/${message_id}/attachments/${a.id}` })
                : { ...a, access_token_id, downloads, first_downloaded_at, last_downloaded_at, ...(purged_at ? { purged_at, purged_by } : {}) }]);
    return result;
}
export function guestAttachmentDownload(db: DB, messageId: number, attachmentId: string, recipient: string, tokenId: number): {
    attachment: GuestAttachment;
    bytes: Buffer | null;
    purged: boolean;
} | null {
    if (!/^[0-9a-f]{32}$/.test(attachmentId) || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_attachments'").get())
        return null;
    const row = db.prepare(`SELECT id,filename,mime,size,sha256,purged_at FROM guest_attachments
    WHERE id=? AND message_id=? AND recipient_handle=? AND access_token_id=?`).get(attachmentId, messageId, recipient, tokenId) as Row | undefined;
    if (!row)
        return null;
    const { purged_at, ...a } = row as GuestAttachment & {
        purged_at: string | null;
    };
    if (purged_at)
        return { attachment: a, bytes: null, purged: true };
    const directory = storeDirectory(db);
    return { attachment: a, bytes: directory ? readBlob(directory, a.sha256, a.size) : null, purged: false };
}
export function recordGuestDownload(db: DB, attachmentId: string): void {
    db.prepare(`UPDATE guest_attachments SET downloads=downloads+1,last_downloaded_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    first_downloaded_at=COALESCE(first_downloaded_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE id=?`).run(attachmentId);
}
export function attachmentHeaders(a: GuestAttachment): Record<string, string> {
    const ascii = a.filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_");
    return { "content-type": a.mime, "content-length": String(a.size),
        "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
        "x-content-type-options": "nosniff", "cache-control": "no-store", etag: `"${a.sha256}"`, "accept-ranges": "none",
        "content-security-policy": "sandbox; default-src 'none'" };
}
export type GuestAttachmentPurge = {
    outcome: "purged" | "already_purged" | "unknown";
    blob?: "removed" | "absent" | "kept_shared" | "refused";
    shared_with?: number;
    attachment?: {
        id: string;
        message_id: number;
        recipient_handle: string;
        filename: string;
        mime: string;
        size: number;
        sha256: string;
        created_at: string;
        downloads: number;
        purged_at: string;
        purged_by: string;
    };
};
function unlinkBlob(db: DB, digest: string): "removed" | "absent" | "refused" {
    if (!/^[0-9a-f]{64}$/.test(digest))
        return "refused";
    const directory = storeDirectory(db);
    if (!directory) {
        const recorded = (db.prepare("SELECT v FROM meta WHERE k=?").get(DIRECTORY_KEY) as Row | undefined)?.v;
        try {
            if (typeof recorded === "string")
                fs.lstatSync(recorded);
            else
                return "absent";
        }
        catch {
            return "absent";
        }
        return "refused";
    }
    let real: string;
    try {
        real = fs.realpathSync(directory);
    }
    catch {
        return "absent";
    }
    const target = path.join(real, digest);
    if (path.dirname(target) !== real || !withinFolder(target, real))
        return "refused";
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(target);
    }
    catch {
        return "absent";
    }
    if (stat.isSymbolicLink() || !stat.isFile())
        return "refused";
    try {
        fs.unlinkSync(target);
        return "removed";
    }
    catch (e: any) {
        return e?.code === "ENOENT" ? "absent" : "refused";
    }
}
export function purgeGuestAttachment(db: DB, attachmentId: string, by: string): GuestAttachmentPurge {
    if (!/^[0-9a-f]{32}$/.test(attachmentId) || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_attachments'").get())
        return { outcome: "unknown" };
    const select = db.prepare(`SELECT id,message_id,recipient_handle,filename,mime,size,sha256,created_at,downloads,purged_at,purged_by
    FROM guest_attachments WHERE id=?`);
    const { row, first } = db.transaction(() => {
        const current = select.get(attachmentId) as Row | undefined;
        if (!current || current.purged_at)
            return { row: current, first: false };
        db.prepare("UPDATE guest_attachments SET purged_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),purged_by=? WHERE id=? AND purged_at IS NULL").run(by, attachmentId);
        return { row: select.get(attachmentId) as Row, first: true };
    })() as {
        row: Row | undefined;
        first: boolean;
    };
    if (!row)
        return { outcome: "unknown" };
    const shared = (db.prepare("SELECT COUNT(*) n FROM guest_attachments WHERE sha256=? AND purged_at IS NULL").get(row.sha256) as Row).n as number;
    const blob = shared > 0 ? "kept_shared" : unlinkBlob(db, row.sha256);
    return { outcome: first ? "purged" : "already_purged", blob, shared_with: shared,
        attachment: { id: row.id, message_id: row.message_id, recipient_handle: row.recipient_handle, filename: row.filename, mime: row.mime,
            size: row.size, sha256: row.sha256, created_at: row.created_at, downloads: row.downloads, purged_at: row.purged_at, purged_by: row.purged_by } };
}
