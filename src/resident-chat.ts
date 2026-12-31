import fs from "node:fs";
import { canReadOwnerChatAttachment, ensureOwnerChatAttachmentSchema, ownerChatWrite } from "./owner-chat-attachments.js";
import { GuestUploadError, readGuestUploadBody } from "./guest-uploads.js";
import { freeDiskBytes, OWNER_UPLOAD_LIMITS, prepareOwnerUpload, readOwnerUploadBody } from "./owner-uploads.js";
import { replyBody } from "./chat-reply.js";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentRequest } from "./resident-store.js";
import { readResidentDispatch } from "./resident-dispatch.js";
import { residentRequestRevision } from "./resident-replies.js";
import { withinFolder } from "./ignore.js";
import { serveStoredFile, type StoredFile } from "./agent-files.js";
import { savedIdle } from "./runtime.js";
import { transcriptFile } from "./tmux-runtime.js";
import { mountMessageSpeech, speechMessage, type MessageSpeech } from "./message-speech.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { DICTATION_AUDIO_FORMAT, DICTATION_MODEL, DICTATION_SAMPLE_RATE, DICTATION_SOCKET, DictationError, dictationLimiter, dictationMessage, mintDictationToken, type DictationKey } from "./dictation.js";
type Row = Record<string, any>;
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export const RESIDENT_CHAT_API = "/api/v1/ledger/resident/chat";
export const CHAT_UPLOADS_API = "/api/v1/ledger/chat/uploads";
const UPLOADS_API = "/api/v1/ledger/resident/uploads";
export const DICTATION_TOKEN_API = "/api/v1/ledger/resident/dictation/token";
const FRESH_MS = 15000;
export const UPLOAD_LIMIT = 10 * 1024 * 1024;
export const UPLOADS_PER_MESSAGE = OWNER_UPLOAD_LIMITS.perMessage;
const UNCLAIMED_COUNT = 50, UNCLAIMED_BYTES = 1000000000, UNCLAIMED_MS = 86400000;
export const OWNER_UPLOADS_PER_DAY = 500, OWNER_UPLOAD_BYTES_PER_DAY = 1000000000;
const TRANSCRIPT_BUSY_MS = 10000;
const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const UPLOAD_ID = /^[a-f0-9]{32}$/;
export type ChatReceipt = "sent" | "delivered" | "seen" | "answered" | "closed" | "replaced";
export interface ChatAttachment {
    index: number;
    name: string;
    type: string;
    size: number | null;
    image: boolean;
    video?: boolean;
    url: string | null;
    error?: string;
}
export interface ChatMessageState {
    ledger_message_id: number;
    request_id: number;
    source: "earmark" | "telegram";
    receipt: ChatReceipt;
    seen_at: string | null;
    answered_at: string | null;
    reply_ids: number[];
    attachments: ChatAttachment[];
    reply_files?: Array<{
        message_id: number;
        attachments: ChatAttachment[];
    }>;
    relay?: ForYouRelay;
}
export interface ForYouRelay {
    for_you: number;
    asker: string;
    asker_name: string;
    answer: string;
}
export type AssistantStateKind = "paused" | "offline" | "working" | "queued" | "waiting" | "idle" | "unknown";
export interface AssistantState {
    kind: AssistantStateKind;
    label: string;
    detail: string | null;
    pending: number;
    checked_at: string | null;
}
const exists = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const iso = (ms: unknown) => Number.isSafeInteger(ms) ? new Date(ms as number).toISOString() : null;
const firstLine = (text: string, max = 60) => {
    const line = replyBody(text).split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? "";
    const points = Array.from(line);
    return points.length > max ? points.slice(0, max - 1).join("") + "…" : line;
};
export function ensureResidentChatSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_chat_uploads (
    id TEXT PRIMARY KEY, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL,
    sha256 TEXT NOT NULL, path TEXT NOT NULL, message_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
    db.exec(`CREATE TABLE IF NOT EXISTS resident_reply_files (
    message_id INTEGER NOT NULL, position INTEGER NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (message_id, position))`);
    ensureOwnerChatAttachmentSchema(db);
    db.exec("CREATE INDEX IF NOT EXISTS idx_resident_chat_uploads_message ON resident_chat_uploads(message_id)");
}
export function residentChatAttachments(db: DB, messageId: number): Array<Record<string, unknown>> {
    if (!exists(db, "resident_chat_uploads"))
        return [];
    return (db.prepare("SELECT * FROM resident_chat_uploads WHERE message_id=? ORDER BY rowid").all(messageId) as Row[])
        .map(u => ({ kind: INLINE_IMAGES.has(u.mime_type) ? "photo" : "document", uploadId: u.id, fileName: u.file_name,
        mimeType: u.mime_type, size: u.size, sha256: u.sha256, path: u.path }));
}
const REPLY_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime" };
function replyType(name: string, bytes: Buffer): string {
    const type = REPLY_TYPES[path.extname(name).toLowerCase()];
    const head = bytes.subarray(0, 12);
    const ok = type === "image/png" ? head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        : type === "image/jpeg" ? head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
            : type === "image/webp" ? head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP"
                : type?.startsWith("video/") ? head.subarray(4, 8).toString("latin1") === "ftyp" : false;
    return ok ? type : "application/octet-stream";
}
export function recordResidentReplyFiles(db: DB, messageId: number, files: string[], nameOf: (file: string) => string): void {
    ensureResidentChatSchema(db);
    const insert = db.prepare("INSERT INTO resident_reply_files(message_id,position,file_name,mime_type,size,sha256,path) VALUES (?,?,?,?,?,?,?)");
    files.forEach((file, position) => {
        const bytes = fs.readFileSync(file), name = nameOf(file);
        insert.run(messageId, position, name, replyType(name, bytes), bytes.length, createHash("sha256").update(bytes).digest("hex"), file);
    });
}
function replyFileRows(db: DB, messageIds: number[], has = (name: string) => exists(db, name)): Row[] {
    if (!messageIds.length)
        return [];
    const slots = messageIds.map(() => "?").join(",");
    const rows = has("resident_reply_files") ? db.prepare(`SELECT *, 'outgoing' storage FROM resident_reply_files WHERE message_id IN (${slots}) ORDER BY message_id,position`).all(...messageIds) as Row[] : [];
    if (has("resident_owner_notification_parts")) {
        const notifications = db.prepare(`SELECT n.ledger_message_id message_id,p.position,p.filename file_name,p.size,p.sha256,p.snapshot_path path
      FROM resident_owner_notifications n JOIN resident_owner_notification_parts p ON p.notification_id=n.id
      JOIN ledger_messages m ON m.id=n.ledger_message_id AND m.from_handle=n.sender_handle AND m.to_addr='human'
      WHERE n.ledger_message_id IN (${slots}) AND p.snapshot_path IS NOT NULL ORDER BY n.ledger_message_id,p.position`).all(...messageIds) as Row[];
        for (const r of notifications) {
            if (rows.some(row => row.message_id === r.message_id && row.position === r.position))
                continue;
            let type = "application/octet-stream";
            try {
                const fd = fs.openSync(r.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
                try {
                    const head = Buffer.alloc(12);
                    const length = fs.readSync(fd, head, 0, head.length, 0);
                    type = replyType(r.file_name, head.subarray(0, length));
                }
                finally {
                    fs.closeSync(fd);
                }
            }
            catch { }
            rows.push({ ...r, mime_type: type, storage: "owner-notifications" });
        }
    }
    return rows;
}
function replyFilesOf(db: DB, messageIds: number[], has: (name: string) => boolean): NonNullable<ChatMessageState["reply_files"]> {
    const rows = replyFileRows(db, messageIds, has);
    const out = new Map<number, ChatAttachment[]>();
    for (const r of rows) {
        const list = out.get(r.message_id) ?? out.set(r.message_id, []).get(r.message_id)!;
        list.push({ index: r.position, name: r.file_name, type: r.mime_type, size: r.size, image: r.mime_type.startsWith("image/"),
            video: r.mime_type.startsWith("video/"), url: `${RESIDENT_CHAT_API}/reply-files/${r.message_id}/${r.position}` });
    }
    return [...out].map(([message_id, attachments]) => ({ message_id, attachments }));
}
export function claimResidentChatUploads(db: DB, messageId: number, ids: string[], recipient?: {
    handle: string;
    machine: string | null;
    session_uuid: string | null;
}): void {
    if (!ids.length)
        return;
    const claim = db.prepare("UPDATE resident_chat_uploads SET message_id=?,recipient_handle=?,recipient_machine=?,recipient_session=? WHERE id=? AND message_id IS NULL AND created_at>?");
    const since = new Date(Date.now() - UNCLAIMED_MS).toISOString();
    for (const id of ids)
        if (claim.run(messageId, recipient?.handle ?? null, recipient?.machine ?? null, recipient?.session_uuid ?? null, id, since).changes !== 1)
            throw new Error("upload_unavailable");
}
export function residentChatUploadsAvailable(db: DB, ids: string[]): boolean {
    if (!exists(db, "resident_chat_uploads"))
        return false;
    const row = db.prepare("SELECT 1 FROM resident_chat_uploads WHERE id=? AND message_id IS NULL AND created_at>?");
    const since = new Date(Date.now() - UNCLAIMED_MS).toISOString();
    return ids.every(id => UPLOAD_ID.test(id) && !!row.get(id, since));
}
function ownerRequest(r: ResidentRequest, p: Row) {
    if (r.guest_access_token_id != null || r.ledger_message_id == null)
        return false;
    if (r.source === "earmark")
        return r.sender_id === "human";
    return r.source === "telegram" && r.chat_id === p.telegram_chat_id && r.sender_id === p.telegram_user_id;
}
function seenAt(db: DB, r: ResidentRequest, revision: string, p: Row, has: (name: string) => boolean): number | null {
    const marks: number[] = [];
    if (has("resident_request_reads")) {
        const read = db.prepare("SELECT revision,read_at FROM resident_request_reads WHERE request_id=?").get(r.id) as Row | undefined;
        if (read && read.revision === revision && Number.isSafeInteger(read.read_at))
            marks.push(read.read_at);
    }
    if (has("resident_dispatch_receipts") && has("resident_dispatch_work")) {
        const receipt = db.prepare(`SELECT r.read_at FROM resident_dispatch_receipts r
      JOIN resident_dispatch_work w ON w.dispatch_id=r.id
      WHERE w.kind='owner' AND w.ref_id=? AND w.revision=? AND r.machine=? AND r.session_uuid=?
        AND r.launch_id=? AND r.binding_sha256 IS NOT NULL AND r.native_state!='cancelled' AND r.read_at IS NOT NULL
      ORDER BY r.read_at LIMIT 1`).get(r.id, revision, p.machine, p.session_uuid, p.launch_id) as Row | undefined;
        if (receipt && Number.isSafeInteger(receipt.read_at))
            marks.push(receipt.read_at);
    }
    return marks.length ? Math.min(...marks) : null;
}
function nativelyAccepted(db: DB, r: ResidentRequest, revision: string, p: Row, has: (name: string) => boolean): boolean {
    if (!has("resident_dispatch_receipts") || !has("resident_dispatch_work"))
        return false;
    return !!db.prepare(`SELECT 1 FROM resident_dispatch_receipts d JOIN resident_dispatch_work w ON w.dispatch_id=d.id
    WHERE w.kind='owner' AND w.ref_id=? AND w.revision=? AND d.machine=? AND d.session_uuid=? AND d.launch_id=?
      AND d.binding_sha256 IS NOT NULL AND (d.native_state IN ('accepted','consumed') OR d.native_at IS NOT NULL) LIMIT 1`)
        .get(r.id, revision, p.machine, p.session_uuid, p.launch_id);
}
function steeredInto(db: DB, r: ResidentRequest, revision: string, p: Row, has: (name: string) => boolean): boolean {
    if (!has("resident_claude_steers"))
        return false;
    try {
        return !!db.prepare("SELECT 1 FROM resident_claude_steers WHERE request_id=? AND revision=? AND session_uuid=? AND state IN ('queued','observed') LIMIT 1")
            .get(r.id, revision, p.session_uuid);
    }
    catch {
        return false;
    }
}
function attachmentsOf(r: ResidentRequest): ChatAttachment[] {
    return (r.attachments as Row[]).map((a, index) => {
        const type = typeof a?.mimeType === "string" ? a.mimeType : a?.kind === "photo" ? "image/jpeg" : "application/octet-stream";
        const name = typeof a?.fileName === "string" ? a.fileName.replace(/^[0-9a-f-]{36}-/, "") : "attachment";
        const available = typeof a?.path === "string" && !a?.error;
        return { index, name, type, size: Number.isSafeInteger(a?.size) ? a.size : null, image: INLINE_IMAGES.has(type),
            url: available ? `/api/v1/ledger/resident/requests/${r.id}/attachments/${index}` : null,
            ...(a?.error ? { error: "Not downloaded." } : {}) };
    });
}
export interface ResidentChatHost {
    machine?: string;
    transcriptHome?: string;
}
const missing = new Map<string, number>();
function claudeBusy(p: Row, host: ResidentChatHost, now: number): boolean | null {
    if (p.harness !== "claude-code" || !p.session_uuid || !host.machine || p.machine !== host.machine)
        return null;
    const key = `${host.transcriptHome ?? ""}:${p.session_uuid}`;
    if ((missing.get(key) ?? 0) > now)
        return null;
    try {
        if (!transcriptFile("claude-code", p.session_uuid, host.transcriptHome)) {
            missing.set(key, now + 60000);
            return null;
        }
        return !savedIdle("claude-code", p.session_uuid, TRANSCRIPT_BUSY_MS, host.transcriptHome);
    }
    catch {
        return null;
    }
}
function pageRelays(db: DB, ids: number[], handle: string, has: (name: string) => boolean) {
    const result = new Map<number, Row>();
    if (!ids.length || !has("for_you_questions"))
        return result;
    const wanted = new Set(ids);
    const rows = db.prepare(`WITH page AS (SELECT value FROM json_each(@ids))
    SELECT id,asker,answer,assistant_message_id,answer_message_id FROM for_you_questions
    WHERE answer IS NOT NULL AND (assistant_message_id IN page OR (answer_message_id IN page AND asker=@handle))
    ${has("for_you_turns") ? `UNION ALL
    SELECT t.question_id,q.asker,t.answer,t.assistant_message_id,t.answer_message_id
    FROM for_you_turns t JOIN for_you_questions q ON q.id=t.question_id
    WHERE t.answer IS NOT NULL AND (t.assistant_message_id IN page OR (t.answer_message_id IN page AND q.asker=@handle))` : ""}`)
        .all({ ids: JSON.stringify(ids), handle }) as Row[];
    for (const row of rows) {
        for (const id of [row.assistant_message_id, row.asker === handle ? row.answer_message_id : null]) {
            if (wanted.has(id) && !result.has(id))
                result.set(id, row);
        }
    }
    return result;
}
export function residentChatState(db: DB, options: {
    now?: number;
    limit?: number;
    host?: ResidentChatHost;
} = {}): {
    handle: string;
    state: AssistantState;
    messages: ChatMessageState[];
    reply_files?: ChatMessageState["reply_files"];
} {
    const store = new ResidentStore(db), p = store.getProfile() as unknown as Row, now = options.now ?? Date.now();
    const limit = Math.max(1, Math.min(200, options.limit ?? 60));
    const requests = (db.prepare("SELECT id FROM resident_requests WHERE guest_access_token_id IS NULL AND ledger_message_id IS NOT NULL ORDER BY id DESC LIMIT ?")
        .all(limit) as Row[]).map(row => store.request(row.id)!).filter(r => r && ownerRequest(r, p));
    const schema = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all() as Row[]).map(row => row.name));
    const has = (name: string) => schema.has(name);
    const byParent = has("idx_ledger_messages_reply") ? "INDEXED BY idx_ledger_messages_reply" : "";
    const replies = db.prepare(`SELECT id FROM ledger_messages ${byParent}
    WHERE reply_to=? AND from_handle=? AND to_addr='human' ORDER BY id`);
    const relays = pageRelays(db, requests.map(r => r.ledger_message_id!), p.handle, has);
    const nameOf = (handle: string): string => {
        try {
            return (db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?").get(handle) as Row | undefined)?.display_name || handle;
        }
        catch {
            return handle;
        }
    };
    const messages = requests.reverse().map(r => {
        const revision = residentRequestRevision(r), seen = seenAt(db, r, revision, p, has);
        const receipt: ChatReceipt = r.status === "answered" ? "answered"
            : r.status === "cancelled" ? (r.dismissed_at ? "closed" : "replaced") : seen !== null ? "seen"
                : steeredInto(db, r, revision, p, has) || nativelyAccepted(db, r, revision, p, has) ? "delivered" : "sent";
        const reply_ids = (replies.all(r.ledger_message_id, p.handle) as Row[]).map(x => x.id), reply_files = replyFilesOf(db, reply_ids, has);
        return { ledger_message_id: r.ledger_message_id!, request_id: r.id, source: r.source as "earmark" | "telegram", receipt,
            seen_at: iso(seen), answered_at: r.answered_at, reply_ids,
            attachments: attachmentsOf(r), ...(reply_files.length ? { reply_files } : {}), ...relay(r) };
    });
    function relay(r: ResidentRequest): {
        relay?: ForYouRelay;
    } {
        const q = relays.get(r.ledger_message_id!);
        return q ? { relay: { for_you: q.id, asker: q.asker, asker_name: nameOf(q.asker), answer: q.answer } } : {};
    }
    const sent = (db.prepare("SELECT id FROM ledger_messages WHERE from_handle=? AND to_addr='human' AND topic!='status' ORDER BY id DESC LIMIT 100").all(p.handle) as Row[]).map(r => r.id);
    const reply_files = replyFilesOf(db, sent, has);
    return { handle: p.handle, state: assistantState(db, store, p, now, options.host ?? {}), messages, ...(reply_files.length ? { reply_files } : {}) };
}
export function residentActivity(db: DB, host: ResidentChatHost = {}, now = Date.now()): AssistantStateKind {
    const store = new ResidentStore(db);
    return assistantState(db, store, store.getProfile() as unknown as Row, now, host).kind;
}
const BUSY_GATES = new Set(["active_turn", "transcript_not_idle"]);
function observedBusy(dispatch: {
    active: boolean;
    gate: string;
    evidence: Record<string, unknown>;
}): boolean {
    return dispatch.active || BUSY_GATES.has(dispatch.gate) || dispatch.evidence?.saved_idle === false || dispatch.evidence?.turn === "active";
}
export const WORKING_DETAIL_MS = 2 * 3600000;
function assistantState(db: DB, store: ResidentStore, p: Row, now: number, host: ResidentChatHost): AssistantState {
    const pending = (db.prepare("SELECT id FROM resident_requests WHERE status='pending' AND guest_access_token_id IS NULL ORDER BY id LIMIT 50")
        .all() as Row[]).map(row => store.request(row.id)!).filter(r => r && ownerRequest(r, p));
    const dispatch = readResidentDispatch(db);
    const age = dispatch ? now - Date.parse(dispatch.checked_at) : Infinity;
    const fresh = !!dispatch && dispatch.session_uuid === p.session_uuid && dispatch.launch_id === p.launch_id && age >= 0 && age < FRESH_MS;
    const base = { pending: pending.length, checked_at: dispatch?.checked_at ?? null };
    if (!p.enabled)
        return { kind: "paused", label: "Paused", detail: null, ...base };
    if (!p.session_uuid)
        return { kind: "offline", label: "Not running", detail: null, ...base };
    const busy = fresh && observedBusy(dispatch!) ? true : claudeBusy(p, host, now);
    const latest = (db.prepare("SELECT id FROM resident_requests WHERE status='pending' AND guest_access_token_id IS NULL ORDER BY id DESC LIMIT 50")
        .all() as Row[]).map(row => store.request(row.id)!).find(r => r && ownerRequest(r, p));
    const recent = latest && now - Date.parse(latest.created_at) <= WORKING_DETAIL_MS;
    if (busy)
        return { kind: "working", label: "Working", detail: recent ? firstLine(latest.body) : null, ...base };
    if (pending.length)
        return { kind: "queued", label: pending.length === 1 ? `${p.name || "Resident"} has 1 of your messages to answer`
                : `${p.name || "Resident"} has ${pending.length} of your messages to answer`, detail: null, ...base };
    if (!fresh && busy !== false)
        return { kind: "unknown", label: "Status unknown", detail: null, ...base };
    const last = db.prepare(`SELECT from_handle,kind,body FROM ledger_messages WHERE id=(SELECT MAX(id) FROM (
      SELECT MAX(id) id FROM ledger_messages WHERE from_handle='human' AND to_addr=?
      UNION ALL SELECT MAX(id) FROM ledger_messages WHERE from_handle=? AND to_addr='human'))`).get(p.handle, p.handle) as Row | undefined;
    if (last && last.from_handle === p.handle && (last.kind === "question" || /\?\s*$/.test(String(last.body))))
        return { kind: "waiting", label: `${p.name || "Resident"} asked you something`, detail: null, ...base };
    return { kind: "idle", label: "Idle", detail: null, ...base };
}
const safeName = (name: string) => Array.from(name.replace(/[\x00-\x1f\x7f/\\:]/g, "_").replace(/^\.+/, "_")).slice(0, 120).join("") || "attachment";
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
export function pruneResidentChatUploads(db: DB, now = Date.now()): void {
    const cutoff = new Date(now - UNCLAIMED_MS).toISOString();
    for (const row of db.prepare("SELECT id,path FROM resident_chat_uploads WHERE message_id IS NULL AND created_at<?").all(cutoff) as Row[]) {
        try {
            fs.rmSync(path.dirname(row.path), { recursive: true, force: true });
        }
        catch { }
        db.prepare("DELETE FROM resident_chat_uploads WHERE id=? AND message_id IS NULL").run(row.id);
    }
}
export function mountResidentChat(app: Hono, db: DB, auth: Auth, options: {
    storagePath: string;
    machine?: string;
    browserOriginPolicy?: () => BrowserOriginPolicy;
    transcriptHome?: string;
    ownDevices?: () => string[];
    dictation?: DictationKey;
    dictationFetch?: typeof fetch;
    dictationAllowed?: () => boolean;
    dictationLanguages?: () => {
        model_id: string;
        languages: string[];
    } | undefined;
    speech?: MessageSpeech;
    uploadFreeBytes?: (directory: string) => number | null;
}): void {
    ensureResidentChatSchema(db);
    const store = new ResidentStore(db);
    const owner = (c: any) => { const a = auth(c); return a.ok && a.machine === null; };
    const ownerWrite = (c: any) => ownerChatWrite(c, db, auth(c), options.browserOriginPolicy, true);
    const csrfFor = (c: any) => {
        const principal = ownerBrowserSession(c, db);
        return principal && options.browserOriginPolicy && verifiedBrowserOrigin(c, options.browserOriginPolicy()) ? browserCsrf(principal) : null;
    };
    const denied = (c: any) => c.json({ error: "Sign in to Earmark." }, 403);
    app.get(RESIDENT_CHAT_API, c => {
        if (!owner(c))
            return denied(c);
        const limit = Number(c.req.query("limit") ?? 60);
        c.header("Cache-Control", "no-store");
        let speech: {
            available: boolean;
            reason: string | null;
        } = { available: false, reason: "Read aloud is not set up on this hub." };
        try {
            if (options.speech) {
                const { available, reason } = options.speech.settings();
                speech = { available, reason };
            }
        }
        catch {
            speech = { available: false, reason: speechMessage("voice_unavailable") };
        }
        return c.json({ ...residentChatState(db, { limit: Number.isSafeInteger(limit) ? limit : 60,
                host: { machine: options.machine, transcriptHome: options.transcriptHome } }), csrf_token: csrfFor(c),
            dictation: options.dictation?.ready() ?? { available: false, reason: "Dictation is not set up on this hub." },
            speech });
    });
    const allowDictation = options.dictationAllowed ?? dictationLimiter();
    app.post(DICTATION_TOKEN_API, async (c) => {
        if (!ownerWrite(c))
            return c.json({ error: "Dictate from the signed-in dashboard." }, 403);
        c.header("Cache-Control", "no-store");
        const ready = options.dictation?.ready();
        if (!options.dictation || !ready?.available)
            return c.json({ error: ready?.reason ?? "Dictation is not set up on this hub.", reason: "not_configured" }, 503);
        if (!allowDictation())
            return c.json({ error: "Too many dictations just now. Try again in a few minutes.", reason: "local_rate_limited" }, 429);
        let key: string;
        try {
            key = await options.dictation.open();
        }
        catch (e) {
            const reason = e instanceof DictationError ? e.reason : "key_unavailable";
            return c.json({ error: dictationMessage(reason), reason }, 503);
        }
        try {
            const token = await mintDictationToken(key, options.dictationFetch);
            const model = options.dictationLanguages?.() ?? { model_id: DICTATION_MODEL };
            return c.json({ token, url: DICTATION_SOCKET, ...model, audio_format: DICTATION_AUDIO_FORMAT, sample_rate: DICTATION_SAMPLE_RATE });
        }
        catch (e) {
            const reason = e instanceof DictationError ? e.reason : "eleven_unavailable";
            return c.json({ error: dictationMessage(reason), reason }, 502);
        }
    });
    if (options.speech)
        mountMessageSpeech(app, options.speech, { owner, ownerWrite, csrfFor });
    app.get(CHAT_UPLOADS_API, c => {
        if (!owner(c))
            return denied(c);
        c.header("Cache-Control", "no-store");
        return c.json({ csrf_token: csrfFor(c) });
    });
    const freeBytes = options.uploadFreeBytes ?? freeDiskBytes;
    const uploadLog = (line: string) => console.log(`earmark owner-upload: ${line}`);
    const uploadFile = async (c: any) => {
        const agentChat = c.req.path === CHAT_UPLOADS_API, where = agentChat ? "agent chat" : "Resident chat";
        const rawBody = /^application\/octet-stream(?:;|$)/i.test(c.req.header("content-type") ?? "");
        const refuse = (status: 400 | 403 | 413 | 415 | 429 | 507, error: string, why: string) => {
            uploadLog(`refused ${where} upload (${status}): ${why}`);
            return c.json({ error }, status);
        };
        const canUpload = () => ownerChatWrite(c, db, auth(c), options.browserOriginPolicy, !agentChat, rawBody ? "bytes" : "json");
        const NOT_OWNER = "Attach files from the signed-in dashboard.";
        if (!canUpload())
            return refuse(403, NOT_OWNER, "not an owner write");
        const incoming = path.join(options.storagePath, "incoming", "earmark");
        const lowDisk = (adding: number) => { const free = freeBytes(incoming); return free !== null && free - adding < OWNER_UPLOAD_LIMITS.diskFloorBytes; };
        const LOW_DISK = "The hub has under 5 GB of disk space free, so it is not taking new attachments. Free some space, then try again.";
        if (lowDisk(0))
            return refuse(507, LOW_DISK, "under the free-disk floor");
        let name: string, type: string, bytes: Buffer;
        if (rawBody) {
            const claimed = c.req.query("name"), claimedType = String(c.req.query("type") ?? "").toLowerCase();
            if (typeof claimed !== "string" || !claimed.trim())
                return refuse(400, "Supply the file name as ?name=.", "no name");
            const body = await readOwnerUploadBody(c.req.raw, OWNER_UPLOAD_LIMITS.fileBytes);
            if (body === null)
                return refuse(413, "Files are limited to 100 MB each.", "over 100 MB");
            if (!canUpload())
                return refuse(403, NOT_OWNER, "not an owner write after the body");
            name = safeName(claimed.trim());
            type = MIME.test(claimedType) ? claimedType : "application/octet-stream";
            bytes = body;
        }
        else {
            const raw = await readGuestUploadBody(c.req.raw, Math.ceil(UPLOAD_LIMIT / 3) * 4 + 4096);
            const JSON_LIMIT = "Files sent as JSON are limited to 10 MB; reload the dashboard to send up to 100 MB.";
            if (raw === null)
                return refuse(413, JSON_LIMIT, "JSON body over 10 MB");
            if (!canUpload())
                return refuse(403, NOT_OWNER, "not an owner write after the body");
            let b: any;
            try {
                b = JSON.parse(raw.toString("utf8"));
            }
            catch {
                return refuse(400, "Send JSON.", "not JSON");
            }
            if (!b || typeof b.name !== "string" || !b.name.trim() || typeof b.data !== "string" || (b.type !== undefined && typeof b.type !== "string"))
                return refuse(400, "Supply name, type and base64 data.", "malformed JSON upload");
            type = MIME.test(String(b.type ?? "").toLowerCase()) ? String(b.type).toLowerCase() : "application/octet-stream";
            if (b.data.length > Math.ceil(UPLOAD_LIMIT / 3) * 4 + 4)
                return refuse(413, JSON_LIMIT, "JSON data over 10 MB");
            bytes = Buffer.from(b.data, "base64");
            if (bytes.length > UPLOAD_LIMIT)
                return refuse(413, JSON_LIMIT, "JSON data over 10 MB");
            if (bytes.length && bytes.toString("base64") !== b.data)
                return refuse(400, "Invalid base64 data.", "invalid base64");
            name = safeName(b.name.trim());
        }
        if (!bytes.length)
            return refuse(400, "The file is empty.", "empty");
        if (agentChat) {
            try {
                const prepared = prepareOwnerUpload(name, bytes);
                name = prepared.filename;
                type = prepared.mime;
                bytes = prepared.bytes;
            }
            catch (e) {
                if (e instanceof GuestUploadError)
                    return refuse(e.status as 400 | 415, e.message, `type check: ${e.message.replace(name, "<name>")}`);
                throw e;
            }
        }
        const used = db.prepare("SELECT COUNT(*) n,COALESCE(SUM(size),0) bytes FROM resident_chat_uploads WHERE created_at>?")
            .get(new Date(Date.now() - UNCLAIMED_MS).toISOString()) as Row;
        if (used.n >= OWNER_UPLOADS_PER_DAY || used.bytes + bytes.length > OWNER_UPLOAD_BYTES_PER_DAY)
            return refuse(429, "Daily attachment limit reached (500 files or 1 GB in 24 hours).", "daily allowance");
        if (lowDisk(bytes.length))
            return refuse(507, LOW_DISK, "this file would pass the free-disk floor");
        pruneResidentChatUploads(db);
        const held = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM resident_chat_uploads WHERE message_id IS NULL").get() as Row;
        if (held.n >= UNCLAIMED_COUNT || held.bytes + bytes.length > UNCLAIMED_BYTES)
            return refuse(429, "Too many unsent attachments. Send or remove some first.", "unsent allowance");
        const id = randomBytes(16).toString("hex");
        const directory = path.join(options.storagePath, "incoming", "earmark", id);
        const file = path.join(directory, name);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        db.prepare("INSERT INTO resident_chat_uploads(id,file_name,mime_type,size,sha256,path,agent_safe) VALUES (?,?,?,?,?,?,?)").run(id, name, type, bytes.length, sha256, file, c.req.path === CHAT_UPLOADS_API ? 1 : 0);
        try {
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o400 });
        }
        catch {
            db.prepare("DELETE FROM resident_chat_uploads WHERE id=?").run(id);
            try {
                fs.rmSync(directory, { recursive: true, force: true });
            }
            catch { }
            uploadLog(`failed ${where} upload (500): the file could not be written`);
            return c.json({ error: "The file could not be saved." }, 500);
        }
        uploadLog(`stored ${where} upload ${id}: ${type}, ${bytes.length} bytes, ${rawBody ? "raw" : "JSON"}`);
        return c.json({ ok: true, id, name, type, size: bytes.length });
    };
    app.post(UPLOADS_API, uploadFile);
    app.post(CHAT_UPLOADS_API, uploadFile);
    app.get("/api/v1/ledger/messages/:message/owner-attachments/:upload", c => {
        const caller = auth(c);
        if (!caller.ok)
            return denied(c);
        if (caller.machine && ![options.machine, ...(options.ownDevices?.() ?? [])].includes(caller.machine))
            return denied(c);
        const message = Number(c.req.param("message")), id = c.req.param("upload");
        if (!Number.isSafeInteger(message) || !UPLOAD_ID.test(id))
            return c.json({ error: "Not found." }, 404);
        const row = db.prepare(`SELECT u.* FROM resident_chat_uploads u JOIN ledger_messages m ON m.id=u.message_id
      WHERE u.id=? AND u.message_id=? AND m.from_handle='human' AND m.to_addr=u.recipient_handle`).get(id, message) as Row | undefined;
        const first = (value: string | undefined) => value?.split("?")[0] || undefined;
        const reader = { machine: caller.machine, session: first(c.req.query("session")), handle: first(c.req.query("from") ?? c.req.query("handle")) };
        if (caller.machine && !reader.session)
            return c.json({ error: "Not found. An agent downloads Owner's attachments with ?from=<your-handle>&session=<your-session-id>, as in the url the message lists for you." }, 404);
        if (!row || !canReadOwnerChatAttachment(db, row, reader))
            return c.json({ error: "Not found." }, 404);
        const response = serveStoredFile(c, { path: row.path, filename: row.file_name, mime_type: row.mime_type, sha256: row.sha256 } as StoredFile, path.join(options.storagePath, "incoming", "earmark"));
        response.headers.set("Cache-Control", "no-store");
        return response;
    });
    app.get(RESIDENT_CHAT_API + "/reply-files/:message/:position", c => {
        if (!owner(c))
            return denied(c);
        const message = Number(c.req.param("message")), position = Number(c.req.param("position"));
        const p = store.getProfile() as unknown as Row;
        if (!Number.isSafeInteger(message) || !Number.isSafeInteger(position) || !exists(db, "resident_reply_files"))
            return c.json({ error: "Not found." }, 404);
        if (!db.prepare("SELECT 1 FROM ledger_messages WHERE id=? AND from_handle=? AND to_addr='human'").get(message, p.handle))
            return c.json({ error: "Not found." }, 404);
        const row = replyFileRows(db, [message]).find(r => r.position === position);
        if (!row)
            return c.json({ error: "Not found." }, 404);
        return serveStoredFile(c, { path: row.path, mime_type: row.mime_type, filename: row.file_name, sha256: row.sha256 } as StoredFile, path.join(options.storagePath, row.storage));
    });
    app.get("/api/v1/ledger/resident/requests/:id/attachments/:index", c => {
        if (!owner(c))
            return denied(c);
        const request = store.request(Number(c.req.param("id")));
        const index = Number(c.req.param("index"));
        const p = store.getProfile() as unknown as Row;
        if (!request || !ownerRequest(request, p) || !Number.isSafeInteger(index))
            return c.json({ error: "Not found." }, 404);
        const item = (request.attachments as Row[])[index];
        if (!item || typeof item.path !== "string")
            return c.json({ error: "Not found." }, 404);
        let bytes: Buffer;
        try {
            const real = fs.realpathSync(item.path);
            if (!withinFolder(real, fs.realpathSync(options.storagePath)))
                return c.json({ error: "Not found." }, 404);
            bytes = fs.readFileSync(real);
        }
        catch {
            return c.json({ error: "Not found." }, 404);
        }
        const type = typeof item.mimeType === "string" ? item.mimeType : item.kind === "photo" ? "image/jpeg" : "";
        const inline = INLINE_IMAGES.has(type);
        const name = (typeof item.fileName === "string" ? item.fileName : "attachment").replace(/^[0-9a-f-]{36}-/, "");
        c.header("Content-Type", inline ? type : "application/octet-stream");
        c.header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
        c.header("X-Content-Type-Options", "nosniff");
        c.header("Content-Security-Policy", "default-src 'none'; sandbox");
        c.header("Cache-Control", "private, max-age=86400");
        return c.body(new Uint8Array(bytes));
    });
}
