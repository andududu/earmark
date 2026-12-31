import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { ignoredSession, withinFolder } from "./ignore.js";
import { safeAttachmentName } from "./guest-attachments.js";
import { credentialShaped } from "./wiki-upkeep.js";
import { ResidentStore } from "./resident-store.js";
import { recordMessage } from "./team-space.js";
import { ImageMetadataError, sniffImage, stripImageMetadata } from "./image-metadata.js";
import { sanitizeVideo, VideoMetadataError } from "./video-metadata.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type Row = Record<string, any>;
export const AGENT_FILES_API = "/api/v1/ledger/agent-files";
export const AGENT_FILE_LIMITS = { files: 10, fileBytes: 10000000, batchBytes: 25000000, perDay: 20, body: 3500,
    videoBytes: 50000000, videoBatchBytes: 60000000 } as const;
const PHOTO_LIMIT = { bytes: 10000000, sides: 10000, ratio: 20 };
const CAPTION_LIMIT = 1024;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESERVED = new Set(["human", "siteowner", "earmark", "all"]);
const INLINE = new Set(["image/png", "image/jpeg", "image/webp"]);
const VIDEO = new Set(["video/mp4", "video/quicktime"]);
const VIEWABLE = new Set(["application/pdf", "text/plain", "text/markdown"]);
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export class Fault extends Error {
    constructor(message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503 = 400) { super(message); }
}
export function ensureAgentFilesSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_file_notifications(
    id INTEGER PRIMARY KEY, machine TEXT NOT NULL, sender_handle TEXT NOT NULL, client_request_id TEXT NOT NULL,
    content_hash TEXT NOT NULL, delivery_channel TEXT NOT NULL CHECK(delivery_channel IN ('telegram','earmark')),
    body TEXT NOT NULL, chat_id TEXT, text_outbox_id INTEGER REFERENCES resident_outbox(id),
    ledger_message_id INTEGER NOT NULL UNIQUE REFERENCES ledger_messages(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(sender_handle, client_request_id));
  CREATE INDEX IF NOT EXISTS idx_agent_file_notifications_sender ON agent_file_notifications(sender_handle, created_at);
  CREATE TABLE IF NOT EXISTS agent_file_parts(
    notification_id INTEGER NOT NULL REFERENCES agent_file_notifications(id), position INTEGER NOT NULL,
    filename TEXT NOT NULL, mime_type TEXT NOT NULL, telegram_kind TEXT NOT NULL CHECK(telegram_kind IN ('photo','document')),
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, width INTEGER, height INTEGER,
    outbox_id INTEGER UNIQUE REFERENCES resident_outbox(id), PRIMARY KEY(notification_id, position));`);
    if (!(db.prepare("PRAGMA table_info(agent_file_parts)").all() as Row[]).some(c => c.name === "original_sha256"))
        db.exec("ALTER TABLE agent_file_parts ADD COLUMN original_sha256 TEXT");
}
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function agentFileRequestTaken(db: DB, sender: string, requestId: string): boolean {
    return hasTable(db, "agent_file_notifications") &&
        !!db.prepare("SELECT 1 FROM agent_file_notifications WHERE sender_handle=? AND client_request_id=?").get(sender, requestId);
}
export type AgentFileDelivery = {
    path: string;
    size: number;
    sha256: string;
    kind: "photo" | "document";
    notification_id: number;
    position: number;
};
export function agentFileOutbox(db: DB, outboxId: number): AgentFileDelivery | undefined {
    if (!hasTable(db, "agent_file_parts"))
        return;
    return db.prepare(`SELECT path,size,sha256,telegram_kind kind,notification_id,position FROM agent_file_parts WHERE outbox_id=?`)
        .get(outboxId) as AgentFileDelivery | undefined;
}
export function agentPhotoSiblings(db: DB, part: AgentFileDelivery): number[] {
    return (db.prepare(`SELECT p.outbox_id id FROM agent_file_parts p JOIN resident_outbox o ON o.id=p.outbox_id
    WHERE p.notification_id=? AND p.position>? AND p.telegram_kind='photo' AND o.status='pending' ORDER BY p.position LIMIT 9`)
        .all(part.notification_id, part.position) as {
        id: number;
    }[]).map(r => r.id);
}
function senderFor(db: DB, machine: string, ownDevices: string[], b: Row): Row {
    if (!ownDevices.includes(machine))
        throw new Fault("Agent files are only for agents on Owner's own devices.", 403);
    const handle = typeof b.from === "string" ? b.from.toLowerCase() : "";
    const agent = HANDLE.test(handle) && !RESERVED.has(handle)
        ? db.prepare("SELECT handle,machine,display_name,session_uuid,external FROM ledger_agents WHERE handle=?").get(handle) as Row | undefined : undefined;
    if (!agent || agent.external !== 0 || agent.machine !== machine)
        throw new Fault("Use your own registered, non-external handle on this machine (from).", 403);
    if (agent.session_uuid && (typeof b.session !== "string" || b.session.toLowerCase() !== agent.session_uuid.toLowerCase()))
        throw new Fault("Send your registered session UUID (session).", 403);
    if (agent.session_uuid && ignoredSession(db, machine, agent.session_uuid))
        throw new Fault("This session is excluded from earmark.", 403);
    const name = String(agent.display_name ?? "").trim() || agent.handle;
    if (Array.from(name).length > 40 || /[\x00-\x1f\x7f\u2028\u2029]/.test(name))
        throw new Fault("The registered sender needs a valid single-line display name.", 403);
    return { ...agent, name };
}
export type Upload = {
    name: string;
    bytes: Buffer;
    sha256: string;
};
export type Prepared = {
    filename: string;
    mime: string;
    kind: "photo" | "document";
    bytes: Buffer;
    width: number | null;
    height: number | null;
};
function parseBody(b: unknown): {
    from: string;
    requestId: string;
    body: string;
    channel: "telegram" | "earmark";
    uploads: Upload[];
} {
    if (!b || typeof b !== "object" || Array.isArray(b))
        throw new Fault("Send a JSON object.");
    const o = b as Row;
    if (Object.keys(o).some(k => !["from", "session", "request_id", "body", "files", "delivery_channel"].includes(k)))
        throw new Fault("Supply only from, session, request_id, body, files and delivery_channel.");
    if (typeof o.request_id !== "string" || !UUID.test(o.request_id))
        throw new Fault("request_id must be a saved UUID.");
    if (o.body !== undefined && (typeof o.body !== "string" || Array.from(o.body).length > AGENT_FILE_LIMITS.body))
        throw new Fault(`body is optional text up to ${AGENT_FILE_LIMITS.body} characters.`);
    if (o.delivery_channel !== undefined && !["telegram", "earmark"].includes(o.delivery_channel))
        throw new Fault("delivery_channel is telegram or earmark.");
    if (!Array.isArray(o.files) || o.files.length < 1 || o.files.length > AGENT_FILE_LIMITS.files)
        throw new Fault(`files is a list of 1 to ${AGENT_FILE_LIMITS.files} { name, data } objects.`);
    let total = 0;
    const uploads = o.files.map((f: unknown) => {
        const file = f as Row;
        if (!file || typeof file !== "object" || Array.isArray(file) || Object.keys(file).some(k => !["name", "type", "data"].includes(k)) ||
            typeof file.name !== "string" || !file.name.trim() || file.name.length > 180 || typeof file.data !== "string" ||
            (file.type !== undefined && typeof file.type !== "string"))
            throw new Fault("Each file is { name, data (base64), optional type }.");
        if (file.data.length > Math.ceil(AGENT_FILE_LIMITS.videoBytes / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data))
            throw new Fault(file.data.length > AGENT_FILE_LIMITS.videoBytes ? "Files are limited to 10 MB each (50 MB for a video)." : "File data must be base64.", file.data.length > AGENT_FILE_LIMITS.videoBytes ? 413 : 400);
        const bytes = Buffer.from(file.data, "base64");
        if (!bytes.length)
            throw new Fault("Files cannot be empty.");
        if (bytes.length > AGENT_FILE_LIMITS.videoBytes)
            throw new Fault("Files are limited to 10 MB each (50 MB for a video).", 413);
        total += bytes.length;
        return { name: file.name.trim(), bytes, sha256: digest(bytes) };
    });
    if (total > AGENT_FILE_LIMITS.videoBatchBytes)
        throw new Fault("A batch is limited to 25 MB (60 MB with a video).", 413);
    return { from: typeof o.from === "string" ? o.from.toLowerCase() : "", requestId: o.request_id.toLowerCase(), body: o.body ?? "",
        channel: o.delivery_channel ?? "earmark", uploads };
}
const TEXT_TYPES: Record<string, string> = { ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain" };
export function prepare(upload: Upload): Prepared {
    if (upload.bytes.length >= 12 && upload.bytes.toString("latin1", 4, 8) === "ftyp") {
        try {
            const v = sanitizeVideo(upload.bytes);
            return { filename: safeAttachmentName(upload.name, v.mime === "video/quicktime" ? ".mov" : ".mp4"), mime: v.mime, kind: "document", bytes: v.bytes, width: v.width, height: v.height };
        }
        catch (e) {
            throw new Fault(e instanceof VideoMetadataError ? `${upload.name}: ${e.message}` : `${upload.name} could not be read.`, 415);
        }
    }
    if (upload.bytes.length > AGENT_FILE_LIMITS.fileBytes)
        throw new Fault("Files are limited to 10 MB each (50 MB for a video).", 413);
    const image = sniffImage(upload.bytes);
    if (image) {
        let stripped;
        try {
            stripped = stripImageMetadata(upload.bytes, image);
        }
        catch (e) {
            throw new Fault(e instanceof ImageMetadataError ? `${upload.name}: ${e.message}` : `${upload.name} could not be read.`, 415);
        }
        const lower = upload.name.toLowerCase();
        const ext = image === "image/png" ? ".png" : image === "image/webp" ? ".webp" : lower.endsWith(".jpeg") ? ".jpeg" : ".jpg";
        const { width, height } = stripped;
        const photo = image !== "image/webp" && stripped.bytes.length <= PHOTO_LIMIT.bytes && width + height <= PHOTO_LIMIT.sides &&
            Math.max(width, height) / Math.min(width, height) <= PHOTO_LIMIT.ratio;
        return { filename: safeAttachmentName(upload.name, ext), mime: image, kind: photo ? "photo" : "document", bytes: stripped.bytes, width, height };
    }
    if (upload.bytes.subarray(0, 5).toString("latin1") === "%PDF-")
        return { filename: safeAttachmentName(upload.name, ".pdf"), mime: "application/pdf", kind: "document", bytes: upload.bytes, width: null, height: null };
    const ext = path.extname(upload.name).toLowerCase();
    if (TEXT_TYPES[ext]) {
        let text: string;
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(upload.bytes);
        }
        catch {
            throw new Fault(`${upload.name} is not UTF-8 text.`, 415);
        }
        if (text.includes("\0"))
            throw new Fault(`${upload.name} is not plain text.`, 415);
        if (credentialShaped(text))
            throw new Fault(`${upload.name} looks like it contains a password or key. Never send secrets.`, 400);
        return { filename: safeAttachmentName(upload.name, ext), mime: TEXT_TYPES[ext], kind: "document", bytes: upload.bytes, width: null, height: null };
    }
    throw new Fault(`${upload.name}: send PNG, JPEG or WebP images, MP4/MOV video, PDF, Markdown or plain text.`, 415);
}
export function writeBatch(root: string, files: Prepared[]): {
    directory: string;
    paths: string[];
} {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink())
        throw new Fault("Attachment storage is unavailable.", 503);
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(root), "batch-"));
    const paths = files.map((file, i) => {
        const target = path.join(directory, `${i}-${file.filename}`);
        const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try {
            fs.writeFileSync(fd, file.bytes);
            fs.fsyncSync(fd);
            fs.fchmodSync(fd, 0o400);
        }
        finally {
            fs.closeSync(fd);
        }
        return target;
    });
    for (const folder of [directory, path.dirname(directory)]) {
        const fd = fs.openSync(folder, fs.constants.O_RDONLY);
        try {
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    return { directory, paths };
}
function status(db: DB, n: Row, reused: boolean) {
    const parts = db.prepare(`SELECT p.position,p.filename,p.mime_type,p.telegram_kind,p.size,p.sha256,p.original_sha256,p.outbox_id,o.status,o.remote_message_id
    FROM agent_file_parts p LEFT JOIN resident_outbox o ON o.id=p.outbox_id WHERE p.notification_id=? ORDER BY p.position`).all(n.id) as Row[];
    const text = n.text_outbox_id ? db.prepare("SELECT id outbox_id,status,remote_message_id FROM resident_outbox WHERE id=?").get(n.text_outbox_id) as Row : null;
    const files = parts.map(p => ({ position: p.position, name: p.filename, type: p.mime_type, size: p.size, sha256: p.sha256, original_sha256: p.original_sha256 ?? null, cleaned: p.original_sha256 ? p.original_sha256 !== p.sha256 : null,
        ...(n.delivery_channel === "telegram" ? { telegram: p.telegram_kind } : {}) }));
    const base = { ok: true, id: n.id, ledger_message_id: n.ledger_message_id, delivery_channel: n.delivery_channel, files, reused };
    if (n.delivery_channel === "earmark")
        return { ...base, status: "available", delivery_confirmed: false };
    const rows: Row[] = [...(text ? [{ ...text, kind: "text" }] : []), ...parts.map(p => ({ ...p, kind: p.telegram_kind }))];
    const deliveries = rows.map(r => {
        const confirmed = r.status === "sent" && /^[1-9]\d*$/.test(r.remote_message_id ?? "");
        return { delivery_id: r.outbox_id, kind: r.kind, ...(r.position !== undefined ? { position: r.position } : {}), status: r.status, delivery_confirmed: confirmed };
    });
    const confirmed = deliveries.length > 0 && deliveries.every(r => r.delivery_confirmed);
    const state = confirmed ? "sent" : deliveries.some(r => r.status === "uncertain" || (r.status === "sent" && !r.delivery_confirmed)) ? "uncertain"
        : deliveries.some(r => r.status === "failed") ? "failed" : deliveries.some(r => r.status === "sending") ? "sending" : "pending";
    return { ...base, status: state, delivery_confirmed: confirmed, deliveries,
        ...(state === "uncertain" ? { error: "Delivery is unconfirmed. Inspect Telegram before explicitly retrying." }
            : state === "failed" ? { error: "Telegram delivery failed. Check Resident's transport status." } : {}) };
}
export const agentFilePointer = (id: number, count: number) => `Files for Owner: ${count === 1 ? "1 file" : `${count} files`}. Read them in Earmark: GET ${AGENT_FILES_API}/${id}`;
const captionFor = (name: string, handle: string, body: string) => `${name} (@${handle})${body.trim() ? `\n\n${body}` : ""}`;
export function mountAgentFiles(app: Hono, db: DB, auth: Auth, options: {
    machine: string;
    storagePath: string;
    ownDevices: () => string[];
    now?: () => number;
}): void {
    ensureAgentFilesSchema(db);
    const store = new ResidentStore(db);
    const root = path.join(options.storagePath, "agent-files");
    const now = options.now ?? Date.now;
    const fail = (c: any, e: unknown) => e instanceof Fault ? c.json({ ok: false, error: e.message }, e.status)
        : c.json({ ok: false, error: "The file notification could not be saved; check its saved UUID before retrying." }, 500);
    const owner = (c: any) => { const a = auth(c); return a.ok && a.machine === null; };
    const limit = bodyLimit({ maxSize: Math.ceil(AGENT_FILE_LIMITS.videoBatchBytes / 3) * 4 + 64000,
        onError: c => c.json({ ok: false, error: "A batch is limited to 25 MB (60 MB with a video)." }, 413) });
    const credentialed = async (c: any, next: () => Promise<void>) => {
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ ok: false, error: "Authentication required." }, 401);
        if (!caller.machine)
            return c.json({ ok: false, error: "Send from an agent with its machine credential." }, 403);
        await next();
    };
    app.post(AGENT_FILES_API, credentialed, limit, async (c) => {
        let directory: string | undefined, keep = false;
        try {
            const caller = auth(c);
            if (!caller.ok)
                throw new Fault("Authentication required.", 401);
            if (!caller.machine)
                throw new Fault("Send from an agent with its machine credential.", 403);
            const raw = await c.req.json().catch(() => null);
            const input = parseBody(raw);
            const current = auth(c);
            if (!current.ok || current.machine !== caller.machine)
                throw new Fault("Authentication required.", 401);
            const sender = senderFor(db, caller.machine, options.ownDevices(), raw as Row);
            const hash = digest(JSON.stringify({ body: input.body, channel: input.channel, files: input.uploads.map(u => ({ name: u.name, sha256: u.sha256 })) }));
            const existing = () => db.prepare("SELECT * FROM agent_file_notifications WHERE sender_handle=? AND client_request_id=?").get(sender.handle, input.requestId) as Row | undefined;
            const replay = (previous: Row) => {
                if (previous.machine !== caller.machine)
                    throw new Fault("This request ID belongs to the sender's earlier device.", 409);
                if (previous.content_hash !== hash)
                    throw new Fault("This request ID already has different files or text.", 409);
                return status(db, previous, true);
            };
            const previous = existing();
            if (previous)
                return c.json(replay(previous));
            for (const table of ["resident_notifications", "resident_ledger_notifications", "resident_owner_notifications"])
                if (hasTable(db, table) && db.prepare(`SELECT 1 FROM ${table} WHERE sender_handle=? AND client_request_id=?`).get(sender.handle, input.requestId))
                    throw new Fault("This request ID already belongs to another notification.", 409);
            if (credentialShaped(input.body))
                throw new Fault("That looks like it contains a password or key. Never send secrets to Owner this way.", 400);
            const since = new Date(now() - 86400000).toISOString();
            const sent = (db.prepare("SELECT COUNT(*) n FROM agent_file_notifications WHERE sender_handle=? AND created_at>?").get(sender.handle, since) as {
                n: number;
            }).n;
            if (sent >= AGENT_FILE_LIMITS.perDay)
                throw new Fault(`You can send ${AGENT_FILE_LIMITS.perDay} file notifications a day; try again later.`, 429);
            const files = input.uploads.map(prepare);
            const videos = files.filter(f => VIDEO.has(f.mime));
            if (videos.length && input.channel !== "earmark")
                throw new Fault('Video is shown in Earmark, not Telegram: send with "delivery_channel":"earmark".', 400);
            if (files.filter(f => !VIDEO.has(f.mime)).reduce((n, f) => n + f.bytes.length, 0) > AGENT_FILE_LIMITS.batchBytes)
                throw new Fault("A batch is limited to 25 MB apart from video.", 413);
            if (new Set(files.map(f => f.filename)).size !== files.length)
                throw new Fault("Give each file a different name.");
            const written = writeBatch(root, files);
            directory = written.directory;
            const saved = db.transaction(() => {
                const raced = existing();
                if (raced)
                    return replay(raced);
                const p = store.getProfile();
                if (input.channel === "telegram") {
                    if (!p.telegram_enabled)
                        throw new Fault("Telegram is disabled; the notification was not queued.", 503);
                    if (p.machine !== options.machine || !p.telegram_token_file || !p.telegram_user_id || !p.telegram_chat_id ||
                        p.telegram_chat_id !== p.telegram_user_id || !/^[1-9]\d{0,15}$/.test(p.telegram_chat_id))
                        throw new Fault("Resident's owner Telegram connection is not configured.", 503);
                }
                const ledger = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES(?,'human','note','Files for Owner.','message','attention')")
                    .run(sender.handle).lastInsertRowid);
                const chat = input.channel === "telegram" ? p.telegram_chat_id : null;
                const id = Number(db.prepare(`INSERT INTO agent_file_notifications(machine,sender_handle,client_request_id,content_hash,delivery_channel,body,chat_id,ledger_message_id,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(caller.machine, sender.handle, input.requestId, hash, input.channel, input.body, chat, ledger, new Date(now()).toISOString()).lastInsertRowid);
                db.prepare("UPDATE ledger_messages SET body=? WHERE id=?").run(agentFilePointer(id, files.length), ledger);
                recordMessage(db, ledger, []);
                let outbox = (_: number) => null as number | null, textOutbox: number | null = null;
                if (chat) {
                    const caption = captionFor(sender.name, sender.handle, input.body);
                    const fits = Array.from(caption).length <= CAPTION_LIMIT;
                    const order = [...files.keys()].sort((a, b) => Number(files[a].kind !== "photo") - Number(files[b].kind !== "photo") || a - b);
                    const insert = db.prepare("INSERT INTO resident_outbox(request_id,part_index,kind,body,file_path,chat_id) VALUES(NULL,?,?,?,?,?)");
                    const group = db.prepare("INSERT INTO resident_outbox_groups(outbox_id,group_key) VALUES(?,?)");
                    let index = 0;
                    if (!fits) {
                        textOutbox = Number(insert.run(index++, "text", caption, null, chat).lastInsertRowid);
                        group.run(textOutbox, `agent-files:${id}`);
                    }
                    const ids = new Map<number, number>();
                    for (const [n, i] of order.entries()) {
                        const row = Number(insert.run(index++, "file", n === 0 && fits ? caption : null, written.paths[i], chat).lastInsertRowid);
                        group.run(row, `agent-files:${id}`);
                        ids.set(i, row);
                    }
                    outbox = i => ids.get(i) ?? null;
                }
                if (textOutbox)
                    db.prepare("UPDATE agent_file_notifications SET text_outbox_id=? WHERE id=?").run(textOutbox, id);
                const part = db.prepare(`INSERT INTO agent_file_parts(notification_id,position,filename,mime_type,telegram_kind,size,sha256,path,width,height,outbox_id,original_sha256)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
                for (const [i, f] of files.entries())
                    part.run(id, i, f.filename, f.mime, f.kind, f.bytes.length, digest(f.bytes), written.paths[i], f.width, f.height, outbox(i), input.uploads[i].sha256);
                db.prepare("UPDATE ledger_agents SET last_seen=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE handle=?").run(sender.handle);
                keep = true;
                return status(db, db.prepare("SELECT * FROM agent_file_notifications WHERE id=?").get(id) as Row, false);
            }).immediate();
            return c.json(saved);
        }
        catch (e) {
            keep = false;
            return fail(c, e);
        }
        finally {
            if (directory && !keep) {
                try {
                    const refs = db.prepare("SELECT path FROM agent_file_parts WHERE path LIKE ?").all(directory + "%") as {
                        path: string;
                    }[];
                    if (!refs.some(r => withinFolder(r.path, directory!)))
                        fs.rmSync(directory, { recursive: true, force: true });
                }
                catch { }
            }
        }
    });
    app.get(AGENT_FILES_API, c => {
        if (!owner(c))
            return c.json({ error: "Sign in to Earmark." }, 403);
        const peer = String(c.req.query("peer") ?? "").toLowerCase();
        if (peer && !HANDLE.test(peer))
            return c.json({ error: "Use a valid agent handle." }, 400);
        const rows = db.prepare(`SELECT id,sender_handle,ledger_message_id,body,created_at FROM agent_file_notifications
      WHERE (?='' OR sender_handle=?) ORDER BY id DESC LIMIT 100`).all(peer, peer) as Row[];
        const parts = db.prepare("SELECT position,filename,mime_type,size,width,height FROM agent_file_parts WHERE notification_id=? ORDER BY position");
        c.header("Cache-Control", "no-store");
        return c.json({ notifications: rows.map(n => ({ id: n.id, from: n.sender_handle, ledger_message_id: n.ledger_message_id, body: n.body, created_at: n.created_at,
                files: (parts.all(n.id) as Row[]).map(p => ({ position: p.position, name: p.filename, type: p.mime_type, size: p.size,
                    width: p.width, height: p.height, image: INLINE.has(p.mime_type), video: VIDEO.has(p.mime_type), url: `${AGENT_FILES_API}/${n.id}/files/${p.position}` })) })) });
    });
    app.get(AGENT_FILES_API + "/:id", c => {
        const caller = auth(c);
        if (!caller.ok)
            return fail(c, new Fault("Authentication required.", 401));
        const id = Number(c.req.param("id"));
        if (!Number.isSafeInteger(id) || id < 1)
            return fail(c, new Fault("Use a valid notification ID."));
        const n = db.prepare("SELECT * FROM agent_file_notifications WHERE id=?").get(id) as Row | undefined;
        if (!n)
            return fail(c, new Fault("Notification not found.", 404));
        if (caller.machine && caller.machine !== n.machine)
            return fail(c, new Fault("Use the sending machine or the dashboard.", 403));
        return c.json(status(db, n, false));
    });
    app.get(AGENT_FILES_API + "/:id/files/:position", c => {
        if (!owner(c))
            return c.json({ error: "Sign in to Earmark." }, 403);
        const part = db.prepare("SELECT * FROM agent_file_parts WHERE notification_id=? AND position=?")
            .get(Number(c.req.param("id")), Number(c.req.param("position"))) as Row | undefined;
        if (!part)
            return c.json({ error: "Not found." }, 404);
        return serveStoredFile(c, part as StoredFile, root, { view: c.req.query("view") === "1" });
    });
}
const verified = new Map<string, number>();
export type StoredFile = {
    path: string;
    mime_type: string;
    filename: string;
    sha256: string;
};
export function serveStoredFile(c: any, part: StoredFile, root: string, options: {
    view?: boolean;
} = {}): Response {
    let real: string, size: number;
    try {
        real = fs.realpathSync(part.path);
        if (!withinFolder(real, fs.realpathSync(root)))
            return c.json({ error: "Not found." }, 404);
        if (verified.get(real) === undefined) {
            const whole = fs.readFileSync(real);
            if (digest(whole) !== part.sha256)
                return c.json({ error: "Not found." }, 404);
            verified.set(real, whole.length);
        }
        size = verified.get(real)!;
    }
    catch {
        return c.json({ error: "Not found." }, 404);
    }
    const video = VIDEO.has(part.mime_type), view = !!options.view && VIEWABLE.has(part.mime_type), inline = INLINE.has(part.mime_type) || video || view;
    c.header("Content-Type", view && part.mime_type !== "application/pdf" ? "text/plain; charset=utf-8" : inline ? part.mime_type : "application/octet-stream");
    c.header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(part.filename)}`);
    c.header("X-Content-Type-Options", "nosniff");
    if (view) {
        c.header("X-Frame-Options", "SAMEORIGIN");
        c.header("Content-Security-Policy", part.mime_type === "application/pdf" ? "frame-ancestors 'self'" : "default-src 'none'; sandbox; frame-ancestors 'self'");
    }
    else
        c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("Cache-Control", "private, max-age=86400");
    c.header("Accept-Ranges", video ? "bytes" : "none");
    let start = 0, end = size - 1, partial = false;
    const range = video ? c.req.header("range") : undefined;
    if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!m || (!m[1] && !m[2])) {
            c.header("Content-Range", `bytes */${size}`);
            return c.body(null, 416);
        }
        if (!m[1]) {
            start = Math.max(0, size - Number(m[2]));
        }
        else {
            start = Number(m[1]);
            if (m[2])
                end = Math.min(end, Number(m[2]));
        }
        if (start > end || start >= size) {
            c.header("Content-Range", `bytes */${size}`);
            return c.body(null, 416);
        }
        partial = true;
    }
    const out = Buffer.alloc(end - start + 1);
    const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        fs.readSync(fd, out, 0, out.length, start);
    }
    finally {
        fs.closeSync(fd);
    }
    c.header("Content-Length", String(out.length));
    if (partial)
        c.header("Content-Range", `bytes ${start}-${end}/${size}`);
    return c.body(new Uint8Array(out), partial ? 206 : 200);
}
export function agentFileReplyContext(db: DB, chatId: string, messageId: string): Array<{
    handle: string;
    displayName: string;
    body: string;
    ledgerMessageId: number;
}> {
    if (!hasTable(db, "agent_file_notifications"))
        return [];
    return db.prepare(`SELECT n.sender_handle handle,COALESCE(NULLIF(a.display_name,''),n.sender_handle) displayName,
      CASE WHEN trim(n.body)<>'' THEN n.body||char(10)||char(10) ELSE '' END||'Files: '||(SELECT group_concat(filename,', ') FROM (SELECT filename FROM agent_file_parts WHERE notification_id=n.id ORDER BY position)) body,
      n.ledger_message_id ledgerMessageId
    FROM agent_file_notifications n JOIN resident_outbox o ON o.id=n.text_outbox_id OR o.id IN (SELECT outbox_id FROM agent_file_parts WHERE notification_id=n.id)
    LEFT JOIN ledger_agents a ON a.handle=n.sender_handle
    WHERE o.status='sent' AND o.chat_id=? AND o.remote_message_id=? LIMIT 2`).all(chatId, messageId) as any[];
}
