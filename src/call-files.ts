import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentRequest } from "./resident-store.js";
import { residentLedgerMessage } from "./resident-api.js";
import { recordResidentReplyFiles } from "./resident-chat.js";
import { credentialShaped } from "./wiki-upkeep.js";
export const CALL_FILES_PER_SEND = 4, CALL_FILE_MAX_BYTES = 50000000;
export type CallFile = {
    id: string;
    name: string;
    kind: "image" | "video" | "document";
    from: string;
    caption: string;
    at: string;
};
type Row = {
    id: string;
    name: string;
    mime: string;
    path: string;
    from: string;
    caption: string;
    at: string;
};
const exists = (db: DB, t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const secret = (s: string) => credentialShaped(s) || /xi-api-key|password\s*[:=]/i.test(s);
const kindOf = (mime: string): CallFile["kind"] => mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : "document";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const inside = (root: string, real: string) => real === root || real.startsWith(root + path.sep);
const sameFile = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino;
function readConfined(root: string, file: string): Buffer {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const opened = fs.fstatSync(fd), real = fs.realpathSync(file);
        if (!opened.isFile() || opened.size > CALL_FILE_MAX_BYTES || !inside(root, real) || !sameFile(opened, fs.statSync(real)))
            throw new Error("not confined");
        return fs.readFileSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
}
function ownDirectory(root: string, parts: string[]): string {
    let at = root;
    for (const part of parts) {
        at = path.join(at, part);
        try {
            fs.mkdirSync(at, { mode: 0o700 });
        }
        catch (e: any) {
            if (e.code !== "EEXIST")
                throw e;
        }
        if (!fs.lstatSync(at).isDirectory() || fs.realpathSync(at) !== at)
            throw new Error("not confined");
    }
    return at;
}
function writeConfined(directory: string, name: string, bytes: Buffer): string {
    const target = path.join(directory, name);
    const check = (fd: number) => {
        const opened = fs.fstatSync(fd), real = fs.realpathSync(target);
        if (!opened.isFile() || real !== target || !sameFile(opened, fs.statSync(real)))
            throw new Error("not confined");
    };
    let fd: number;
    try {
        fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    }
    catch (e: any) {
        if (e.code !== "EEXIST")
            throw e;
        const again = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            check(again);
            if (sha(fs.readFileSync(again)) !== sha(bytes))
                throw new Error("different file");
        }
        finally {
            fs.closeSync(again);
        }
        return target;
    }
    try {
        check(fd);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    return target;
}
export function ensureCallFilesSchema(db: DB) {
    db.exec(`CREATE TABLE IF NOT EXISTS call_responder_files(ledger_message_id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL,
    digest TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(request_id, digest))`);
}
function candidates(db: DB): Row[] {
    const out: Row[] = [];
    if (exists(db, "agent_file_parts") && exists(db, "agent_file_notifications"))
        for (const r of db.prepare(`SELECT p.notification_id n, p.position pos, p.filename name, p.mime_type mime, p.path, n.sender_handle sender,
        n.body, n.created_at at FROM agent_file_parts p JOIN agent_file_notifications n ON n.id=p.notification_id
        ORDER BY n.id DESC, p.position LIMIT 300`).all() as Record<string, any>[])
            out.push({ id: `a${r.n}.${r.pos}`, name: r.name, mime: r.mime, path: r.path, from: r.sender, caption: r.body ?? "", at: r.at });
    if (exists(db, "resident_reply_files")) {
        const handle = new ResidentStore(db).getProfile().handle;
        for (const r of db.prepare(`SELECT f.message_id m, f.position pos, f.file_name name, f.mime_type mime, f.path, l.body, l.ts at
        FROM resident_reply_files f JOIN ledger_messages l ON l.id=f.message_id AND l.from_handle=? AND l.to_addr='human'
        ORDER BY f.message_id DESC, f.position LIMIT 150`).all(handle) as Record<string, any>[])
            out.push({ id: `s${r.m}.${r.pos}`, name: r.name, mime: r.mime, path: r.path, from: handle, caption: r.body ?? "", at: r.at });
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
export function findCallFiles(db: DB, query: unknown): CallFile[] {
    const words = clip(query, 80).toLowerCase().split(/\s+/).filter(Boolean);
    return candidates(db)
        .filter(r => !secret(r.name))
        .filter(r => words.every(w => `${r.name} ${secret(r.caption) ? "" : r.caption} ${r.from}`.toLowerCase().includes(w)))
        .slice(0, 8)
        .map(r => ({ id: r.id, name: r.name, kind: kindOf(r.mime), from: r.from, caption: secret(r.caption) ? "(withheld)" : clip(r.caption, 160), at: r.at }));
}
export function sendCallFiles(db: DB, storagePath: string, request: ResidentRequest, ids: unknown, note: unknown): string {
    if (!Array.isArray(ids) || !ids.length || ids.length > CALL_FILES_PER_SEND || new Set(ids).size !== ids.length || !ids.every(x => typeof x === "string"))
        return `Give one to ${CALL_FILES_PER_SEND} file ids from find_files.`;
    const text = clip(note, 300);
    if (secret(text))
        return "That note cannot be sent.";
    if (request.ledger_message_id == null)
        return "This turn cannot take files.";
    const all = candidates(db), chosen = ids.map(id => all.find(r => r.id === id));
    if (chosen.some(r => !r))
        return "Unknown file id. Use find_files first.";
    if ((chosen as Row[]).some(r => secret(r.name)))
        return "That file cannot be sent.";
    ensureCallFilesSchema(db);
    const digest = sha(JSON.stringify({ ids, text }));
    if (db.prepare("SELECT 1 FROM call_responder_files WHERE request_id=? AND digest=?").get(request.id, digest))
        return "Already in the chat.";
    const frozen: string[] = [];
    try {
        const root = fs.realpathSync(storagePath);
        const directory = ownDirectory(root, ["outgoing", String(request.id)]);
        for (const r of chosen as Row[]) {
            const bytes = readConfined(root, r.path);
            const name = path.basename(r.name).replace(/[\x00-\x1f\x7f/\\]/g, "_") || "file";
            frozen.push(writeConfined(directory, `${sha(bytes).slice(0, 16)}-${name}`, bytes));
        }
    }
    catch {
        return "A file could not be read. Tell the owner and offer to pass it to your main session.";
    }
    const handle = new ResidentStore(db).getProfile().handle;
    const names = frozen.map(f => path.basename(f).slice(17));
    db.transaction(() => {
        if (db.prepare("SELECT 1 FROM call_responder_files WHERE request_id=? AND digest=?").get(request.id, digest))
            return;
        const id = residentLedgerMessage(db, handle, "human", `${text || "Here you go."}\n\nFiles: ${names.join(", ")}`, request.ledger_message_id);
        recordResidentReplyFiles(db, id, frozen, f => path.basename(f).slice(17));
        db.prepare("INSERT INTO call_responder_files(ledger_message_id,request_id,digest,created_at) VALUES (?,?,?,?)").run(id, request.id, digest, Date.now());
    })();
    return `Put in the chat: ${names.join(", ")}.`;
}
