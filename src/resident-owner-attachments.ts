import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ResidentStore } from "./resident-store.js";
import { ignoredSession, withinFolder } from "./ignore.js";
import { readExactly, safeAttachmentName } from "./guest-attachments.js";
import { recordMessage } from "./team-space.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type Frozen = {
    filename: string;
    sha256: string;
    size: number;
    snapshot_path: string;
};
type Batch = {
    id: number;
    machine: string;
    sender_handle: string;
    content_hash: string;
    chat_id: string;
    ledger_message_id: number;
};
const BASE = "/api/v1/ledger/resident/notify-files";
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const NOFOLLOW = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
class Fault extends Error {
    constructor(message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 503 = 400) { super(message); }
}
function freeze(candidate: unknown, roots: string[], directory: string, position: number): Frozen {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate))
        throw new Fault("Use absolute outgoing file paths.");
    const named = fs.lstatSync(candidate);
    if (named.isSymbolicLink())
        throw new Fault("Outgoing files cannot be symlinks.");
    const real = path.join(fs.realpathSync(path.dirname(candidate)), path.basename(candidate));
    if (!roots.some(root => { try {
        return withinFolder(real, fs.realpathSync(root));
    }
    catch {
        return false;
    } }))
        throw new Fault("Put outgoing files in an allowed output folder.");
    const fd = fs.openSync(real, NOFOLLOW);
    let bytes: Buffer | null;
    try {
        const before = fs.fstatSync(fd);
        if (!before.isFile() || before.dev !== named.dev || before.ino !== named.ino || before.size < 1 || before.size > 50000000)
            throw new Fault("Outgoing files must be non-empty regular files up to 50 MB.");
        bytes = readExactly(fd, before.size);
        const after = fs.fstatSync(fd);
        if (!bytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
            throw new Fault("Outgoing file changed while it was read.");
    }
    finally {
        fs.closeSync(fd);
    }
    const filename = safeAttachmentName(real, path.extname(real).toLowerCase());
    const folder = path.join(directory, String(position));
    fs.mkdirSync(folder, { mode: 0o700 });
    const snapshot_path = path.join(folder, filename), out = fs.openSync(snapshot_path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
        fs.writeFileSync(out, bytes);
        fs.fsyncSync(out);
        fs.fchmodSync(out, 0o400);
    }
    finally {
        fs.closeSync(out);
    }
    const d = fs.openSync(folder, fs.constants.O_RDONLY);
    try {
        fs.fsyncSync(d);
    }
    finally {
        fs.closeSync(d);
    }
    return { filename, size: bytes.length, sha256: digest(bytes), snapshot_path };
}
export function ownerNotificationFile(db: DB, outboxId: number): {
    snapshot_path: string;
    size: number;
    sha256: string;
} | undefined {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_owner_notification_parts'").get())
        return;
    return db.prepare("SELECT snapshot_path,size,sha256 FROM resident_owner_notification_parts WHERE outbox_id=? AND sha256 IS NOT NULL").get(outboxId) as any;
}
function status(db: DB, batch: Batch, reused = false) {
    const rows = db.prepare(`SELECT p.position,p.filename,p.sha256,p.size,p.outbox_id,o.kind,o.status,o.remote_message_id
    FROM resident_owner_notification_parts p JOIN resident_outbox o ON o.id=p.outbox_id WHERE p.notification_id=? ORDER BY p.position`).all(batch.id) as any[];
    const deliveries = rows.map(({ remote_message_id, outbox_id, ...r }) => {
        const confirmed = r.status === "sent" && /^[1-9]\d*$/.test(remote_message_id ?? "");
        return { ...r, delivery_id: outbox_id, delivery_confirmed: confirmed, telegram_message_id: confirmed ? remote_message_id : null };
    });
    const confirmed = deliveries.length > 0 && deliveries.every(r => r.delivery_confirmed);
    const state = confirmed ? "sent" : deliveries.some(r => r.status === "uncertain" || r.status === "sent" && !r.delivery_confirmed) ? "uncertain" :
        deliveries.some(r => r.status === "failed") ? "failed" : deliveries.some(r => r.status === "sending") ? "sending" : "pending";
    return { ok: true, id: batch.id, notification_type: "owner_attachments", ledger_message_id: batch.ledger_message_id, status: state, delivery_confirmed: confirmed, deliveries, reused };
}
export function mountOwnerAttachmentNotifications(app: Hono, db: DB, auth: Auth, options: {
    machine: string;
    storagePath: string;
    outgoingRoots?: string[];
}) {
    const store = new ResidentStore(db);
    db.exec(`CREATE TABLE IF NOT EXISTS resident_owner_notifications(
    id INTEGER PRIMARY KEY,machine TEXT NOT NULL,sender_handle TEXT NOT NULL,client_request_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,chat_id TEXT NOT NULL,ledger_message_id INTEGER NOT NULL REFERENCES ledger_messages(id),
    UNIQUE(sender_handle,client_request_id));
    CREATE TABLE IF NOT EXISTS resident_owner_notification_parts(
    notification_id INTEGER NOT NULL REFERENCES resident_owner_notifications(id),position INTEGER NOT NULL,
    outbox_id INTEGER UNIQUE NOT NULL REFERENCES resident_outbox(id),filename TEXT,sha256 TEXT,size INTEGER,snapshot_path TEXT,
    PRIMARY KEY(notification_id,position));`);
    const bound = (c: any) => {
        const a = auth(c), p = store.getProfile();
        if (!a.ok)
            throw new Fault("Authentication required.", 401);
        const sender = db.prepare("SELECT machine,session_uuid,harness,external FROM ledger_agents WHERE handle=?").get(p.handle) as any;
        if (a.machine !== options.machine || a.machine !== p.machine || !p.session_uuid || c.req.header("x-earmark-resident-session") !== p.session_uuid ||
            !sender || sender.machine !== p.machine || sender.session_uuid !== p.session_uuid || sender.harness !== p.harness || sender.external !== 0 || ignoredSession(db, p.machine, p.session_uuid))
            throw new Fault("Use Resident's bound native session.", 403);
        return p;
    };
    const fail = (c: any, e: unknown) => e instanceof Fault ? c.json({ ok: false, error: e.message }, e.status) : c.json({ ok: false, error: "An attachment notification could not be saved; check its saved UUID before retrying." }, 400);
    app.post(BASE, async (c) => {
        let directory: string | undefined, keep = false;
        try {
            bound(c);
            const b = await c.req.json().catch(() => null), p = bound(c);
            if (!b || Array.isArray(b) || Object.keys(b).some(k => !["request_id", "body", "files"].includes(k)) ||
                typeof b.request_id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(b.request_id) ||
                typeof (b.body ?? "") !== "string" || [...(b.body ?? "")].length > 3500 || !Array.isArray(b.files) || b.files.length < 1 || b.files.length > 10 || new Set(b.files).size !== b.files.length)
                throw new Fault("Supply a saved request UUID, optional caption and one to ten distinct file paths.");
            const root = path.join(options.storagePath, "owner-notifications");
            fs.mkdirSync(root, { recursive: true, mode: 0o700 });
            if (fs.lstatSync(root).isSymbolicLink())
                throw new Fault("Attachment storage is unavailable.");
            directory = fs.mkdtempSync(path.join(fs.realpathSync(root), "batch-"));
            const roots = options.outgoingRoots ?? [path.join(os.homedir(), "Desktop"), path.join(os.homedir(), "Downloads"), path.join(p.cwd, "output")];
            const files: Frozen[] = b.files.map((f: unknown, i: number) => freeze(f, roots, directory!, i));
            if (files.reduce((n, f) => n + f.size, 0) > 100000000)
                throw new Fault("An attachment batch must be at most 100 MB.");
            const d = fs.openSync(directory, fs.constants.O_RDONLY);
            try {
                fs.fsyncSync(d);
            }
            finally {
                fs.closeSync(d);
            }
            const parent = fs.openSync(path.dirname(directory), fs.constants.O_RDONLY);
            try {
                fs.fsyncSync(parent);
            }
            finally {
                fs.closeSync(parent);
            }
            const text = b.body ?? "", requestId = b.request_id.toLowerCase(), hash = digest(JSON.stringify({ body: text, files: files.map(({ filename, sha256, size }) => ({ filename, sha256, size })) }));
            const saved = db.transaction(() => {
                const current = bound(c);
                if (current.session_uuid !== p.session_uuid)
                    throw new Fault("Resident's binding changed. Read its status again.", 409);
                const previous = db.prepare("SELECT * FROM resident_owner_notifications WHERE sender_handle=? AND client_request_id=?").get(p.handle, requestId) as Batch | undefined;
                if (previous) {
                    if (previous.machine !== current.machine || previous.chat_id !== current.telegram_chat_id || previous.content_hash !== hash)
                        throw new Fault("This UUID belongs to another immutable attachment notification.", 409);
                    return { batch: previous, reused: true };
                }
                for (const table of ["resident_notifications", "resident_ledger_notifications", "agent_file_notifications"]) {
                    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) && db.prepare(`SELECT 1 FROM ${table} WHERE sender_handle=? AND client_request_id=?`).get(p.handle, requestId))
                        throw new Fault("This UUID already belongs to another notification.", 409);
                }
                if (!current.telegram_enabled || !current.telegram_token_file || !current.telegram_user_id || current.telegram_chat_id !== current.telegram_user_id ||
                    !/^[1-9]\d{0,15}$/.test(current.telegram_chat_id ?? "") || !Number.isSafeInteger(Number(current.telegram_chat_id)))
                    throw new Fault("The owner Telegram connection is disabled or unavailable.", 503);
                const message = text + (text ? "\n\n" : "") + "Files: " + files.map(f => f.filename).join(", ");
                const ledger = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES(?,'human','note',?,'message','attention')").run(p.handle, message).lastInsertRowid);
                recordMessage(db, ledger, []);
                const id = Number(db.prepare("INSERT INTO resident_owner_notifications(machine,sender_handle,client_request_id,content_hash,chat_id,ledger_message_id) VALUES(?,?,?,?,?,?)").run(p.machine, p.handle, requestId, hash, current.telegram_chat_id, ledger).lastInsertRowid);
                const parts = [...(text.trim() ? [{ kind: "text", body: text, file: null }] : []), ...files.map(file => ({ kind: "file", body: null, file }))];
                for (const [position, part] of parts.entries()) {
                    const outbox = Number(db.prepare("INSERT INTO resident_outbox(request_id,part_index,kind,body,file_path,chat_id) VALUES(NULL,?,?,?,?,?)").run(position, part.kind, part.body, part.file?.snapshot_path ?? null, current.telegram_chat_id).lastInsertRowid);
                    db.prepare("INSERT INTO resident_outbox_groups(outbox_id,group_key) VALUES(?,?)").run(outbox, `owner-files:${id}`);
                    db.prepare("INSERT INTO resident_owner_notification_parts(notification_id,position,outbox_id,filename,sha256,size,snapshot_path) VALUES(?,?,?,?,?,?,?)").run(id, position, outbox, part.file?.filename ?? null, part.file?.sha256 ?? null, part.file?.size ?? null, part.file?.snapshot_path ?? null);
                }
                return { batch: db.prepare("SELECT * FROM resident_owner_notifications WHERE id=?").get(id) as Batch, reused: false };
            }).immediate();
            keep = !saved.reused;
            return c.json(status(db, saved.batch, saved.reused));
        }
        catch (e) {
            return fail(c, e);
        }
        finally {
            if (directory && !keep) {
                try {
                    const refs = db.prepare("SELECT snapshot_path FROM resident_owner_notification_parts WHERE snapshot_path IS NOT NULL").all() as {
                        snapshot_path: string;
                    }[];
                    if (!refs.some(r => withinFolder(r.snapshot_path, directory!)))
                        fs.rmSync(directory, { recursive: true, force: true });
                }
                catch { }
            }
        }
    });
    app.get(BASE + "/:id", c => {
        try {
            const p = bound(c), id = Number(c.req.param("id"));
            if (!Number.isSafeInteger(id) || id < 1)
                throw new Fault("Use a valid attachment notification ID.");
            const batch = db.prepare("SELECT * FROM resident_owner_notifications WHERE id=? AND sender_handle=? AND machine=?").get(id, p.handle, p.machine) as Batch | undefined;
            if (!batch)
                throw new Fault("Attachment notification not found.", 404);
            return c.json(status(db, batch));
        }
        catch (e) {
            return fail(c, e);
        }
    });
}
