import type { DB } from "./db.js";
import { readResidentDispatch } from "./resident-dispatch.js";
import { residentRequestRevision } from "./resident-replies.js";
import { safeTelegramDiagnostic, type TelegramFailureDiagnostic } from "./resident-telegram-diagnostics.js";
export interface ResidentProfile {
    id: "resident";
    enabled: boolean;
    handle: string;
    name: string;
    takeover_handle: boolean;
    machine: string;
    harness: "codex" | "claude-code" | "antigravity";
    model: string | null;
    reasoning_effort: string | null;
    cwd: string;
    session_uuid: string | null;
    launch_id: number | null;
    launch_bind_nonce_hash: string | null;
    telegram_enabled: boolean;
    telegram_token_file: string | null;
    telegram_user_id: string | null;
    telegram_chat_id: string | null;
    telegram_offset: number | null;
    last_error: string | null;
    runtime_last_wake_at: string | null;
    runtime_last_wake_request_id: number | null;
    runtime_wake_uncertain: boolean;
    updated_at: string;
}
export type ResidentProfilePatch = Partial<Omit<ResidentProfile, "id" | "updated_at">>;
export type ResidentRequestSource = "telegram" | "earmark" | "schedule";
export interface ResidentRequestInput {
    source: ResidentRequestSource;
    source_event_id: string;
    source_message_key?: string | null;
    sender_id?: string | null;
    chat_id?: string | null;
    source_message_id?: string | null;
    body: string;
    attachments?: unknown[];
    ledger_message_id?: number | null;
    guest_access_token_id?: number | null;
    edited?: boolean;
}
export interface ResidentRequest {
    id: number;
    source: ResidentRequestSource;
    source_event_id: string;
    source_message_key: string | null;
    sender_id: string | null;
    chat_id: string | null;
    source_message_id: string | null;
    body: string;
    attachments_json: string;
    attachments: unknown[];
    ledger_message_id: number | null;
    guest_access_token_id: number | null;
    status: "pending" | "answered" | "cancelled";
    reply_hash: string | null;
    created_at: string;
    answered_at: string | null;
    dismissed_at?: string | null;
    dismissed_by?: string | null;
    dismissed_reason?: string | null;
}
export interface ResidentOutboxPart {
    kind: "text" | "file";
    chat_id: string;
    body?: string | null;
    file_path?: string | null;
    reply_to_message_id?: string | null;
}
export type ResidentOutboxStatus = "pending" | "sending" | "sent" | "failed" | "uncertain";
export interface ResidentOutbox {
    id: number;
    request_id: number | null;
    part_index: number;
    kind: "text" | "file";
    body: string | null;
    file_path: string | null;
    chat_id: string;
    reply_to_message_id: string | null;
    status: ResidentOutboxStatus;
    attempts: number;
    not_before: string;
    remote_message_id: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
}
export type ResidentSavedOwnerReply = Pick<ResidentOutbox, "id" | "request_id" | "part_index" | "kind" | "body" | "status" | "created_at">;
export interface ResidentEnqueueResult {
    request: ResidentRequest;
    created: boolean;
}
export interface ResidentDeliveryFailure {
    uncertain: boolean;
    retryAfterSeconds?: number;
    diagnostic?: TelegramFailureDiagnostic;
}
type Time = Date | string | number;
const PROFILE_FIELDS = new Set([
    "enabled", "handle", "name", "takeover_handle", "machine", "harness", "model", "reasoning_effort", "cwd",
    "session_uuid", "launch_id", "launch_bind_nonce_hash", "telegram_enabled", "telegram_token_file",
    "telegram_user_id", "telegram_chat_id", "telegram_offset", "last_error", "runtime_last_wake_at",
    "runtime_last_wake_request_id", "runtime_wake_uncertain",
]);
const BOOLEAN_FIELDS = new Set(["enabled", "takeover_handle", "telegram_enabled", "runtime_wake_uncertain"]);
const PROFILE_TABLE = (table: string): string => `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY CHECK (id = 'resident'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  handle TEXT NOT NULL DEFAULT 'resident',
  name TEXT NOT NULL DEFAULT 'Resident',
  takeover_handle INTEGER NOT NULL DEFAULT 0 CHECK (takeover_handle IN (0,1)),
  machine TEXT NOT NULL DEFAULT '',
  harness TEXT NOT NULL DEFAULT 'codex' CHECK (harness IN ('codex','claude-code','antigravity')),
  model TEXT,
  reasoning_effort TEXT,
  cwd TEXT NOT NULL DEFAULT '',
  session_uuid TEXT,
  launch_id INTEGER,
  launch_bind_nonce_hash TEXT,
  telegram_enabled INTEGER NOT NULL DEFAULT 0 CHECK (telegram_enabled IN (0,1)),
  telegram_token_file TEXT,
  telegram_user_id TEXT,
  telegram_chat_id TEXT,
  telegram_offset INTEGER CHECK (telegram_offset IS NULL OR telegram_offset >= 0),
  last_error TEXT,
  runtime_last_wake_at TEXT,
  runtime_last_wake_request_id INTEGER,
  runtime_wake_uncertain INTEGER NOT NULL DEFAULT 0 CHECK (runtime_wake_uncertain IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);`;
const SCHEMA = `
${PROFILE_TABLE("resident_profile")}
INSERT OR IGNORE INTO resident_profile(id) VALUES ('resident');
CREATE TABLE IF NOT EXISTS resident_requests (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('telegram','earmark','schedule')),
  source_event_id TEXT NOT NULL,
  source_message_key TEXT,
  sender_id TEXT,
  chat_id TEXT,
  source_message_id TEXT,
  body TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json) AND json_type(attachments_json) = 'array'),
  ledger_message_id INTEGER,
  guest_access_token_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','answered','cancelled')),
  reply_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  answered_at TEXT,
  UNIQUE(source, source_event_id)
);
CREATE INDEX IF NOT EXISTS idx_resident_requests_pending ON resident_requests(status,id);
CREATE INDEX IF NOT EXISTS idx_resident_requests_message ON resident_requests(source,source_message_key,status);


CREATE INDEX IF NOT EXISTS idx_resident_requests_ledger_status ON resident_requests(ledger_message_id,status);
CREATE TABLE IF NOT EXISTS resident_outbox (
  id INTEGER PRIMARY KEY,
  request_id INTEGER REFERENCES resident_requests(id),
  part_index INTEGER NOT NULL CHECK (part_index >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('text','file')),
  body TEXT,
  file_path TEXT,
  chat_id TEXT NOT NULL,
  reply_to_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','uncertain')),
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  remote_message_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((kind = 'text' AND body IS NOT NULL) OR (kind = 'file' AND file_path IS NOT NULL)),
  UNIQUE(request_id,part_index)
);
CREATE INDEX IF NOT EXISTS idx_resident_outbox_due ON resident_outbox(status,not_before,id);
CREATE INDEX IF NOT EXISTS idx_resident_outbox_chat ON resident_outbox(chat_id,id,status);
CREATE TABLE IF NOT EXISTS resident_response_notices (
  outbox_id INTEGER PRIMARY KEY REFERENCES resident_outbox(id)
);
CREATE TABLE IF NOT EXISTS resident_telegram_send_limits (chat_id TEXT PRIMARY KEY,until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS resident_outbox_groups (
  outbox_id INTEGER PRIMARY KEY REFERENCES resident_outbox(id), group_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS resident_outbox_group_members ON resident_outbox_groups(group_key,outbox_id);
CREATE TABLE IF NOT EXISTS resident_delivery_diagnostics (
  outbox_id INTEGER NOT NULL REFERENCES resident_outbox(id), attempt INTEGER NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), PRIMARY KEY(outbox_id,attempt)
);
CREATE TABLE IF NOT EXISTS resident_guard_send_owners(
  outbox_id INTEGER PRIMARY KEY REFERENCES resident_outbox(id),attempt INTEGER NOT NULL,
  owner_pid INTEGER NOT NULL,owner_started_at TEXT NOT NULL,owner_nonce TEXT NOT NULL
);
`;
function timestamp(now: Time = new Date()): string {
    const date = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(date.getTime()))
        throw new Error("Invalid resident timestamp.");
    return date.toISOString();
}
function limitValue(limit: number): number {
    if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error("Invalid resident result limit.");
    return Math.min(limit, 1000);
}
export function residentDismissalPreview(request: {
    id: number;
    source: string;
    body: string;
    guest_access_token_id: number | null;
}): {
    source: string;
    first_line: string;
} {
    return request.guest_access_token_id != null ? { source: "guest", first_line: `external guest request #${request.id}` }
        : { source: request.source, first_line: residentFirstLine(request.body) };
}
export function residentFirstLine(body: string): string {
    const line = body.split("\n").map(part => part.trim()).find(Boolean) ?? "";
    const points = Array.from(line);
    return points.length > 80 ? points.slice(0, 79).join("") + "…" : line;
}
export class ResidentDismissError extends Error {
    constructor(message: string, readonly status: 404 | 409) { super(message); }
}
function decodeRequest(row: unknown): ResidentRequest | null {
    if (!row)
        return null;
    const request = row as Omit<ResidentRequest, "attachments">;
    return { ...request, attachments: JSON.parse(request.attachments_json) as unknown[] };
}
export class ResidentStore {
    typingStatus(now = Date.now()) {
        const p = this.getProfile();
        const pending = (this.db.prepare("SELECT COUNT(*) n FROM resident_requests WHERE source='telegram' AND status='pending' AND chat_id=? AND sender_id=?")
            .get(p.telegram_chat_id, p.telegram_user_id) as {
            n: number;
        }).n;
        const last = this.db.prepare("SELECT v FROM meta WHERE k='resident_telegram_typing_at'").get() as {
            v: string;
        } | undefined;
        const dispatch = readResidentDispatch(this.db), age = dispatch ? now - Date.parse(dispatch.checked_at) : Infinity;
        const activity = Boolean(dispatch?.active && dispatch.session_uuid === p.session_uuid && dispatch.launch_id === p.launch_id && age >= 0 && age < 15000);
        return { eligible: Boolean(p.enabled && p.telegram_enabled && p.session_uuid && p.telegram_token_file &&
                p.telegram_chat_id && p.telegram_user_id && !p.last_error && !p.runtime_wake_uncertain && pending && activity),
            pending_owner_requests: pending, last_sent_at: last?.v ?? null, verified_activity: activity };
    }
    constructor(private readonly db: DB) {
        if (db.readonly)
            return;
        db.transaction(() => {
            db.exec(SCHEMA);
            const profileSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() as {
                sql: string;
            }).sql;
            if (!profileSql.includes("'antigravity'")) {
                const cols = (db.prepare("PRAGMA table_info(resident_profile)").all() as {
                    name: string;
                }[]).map(c => c.name).join(",");
                let scratch = "resident_profile_rebuild", suffix = 0;
                while (db.prepare("SELECT 1 FROM sqlite_master WHERE name=? COLLATE NOCASE").get(scratch))
                    scratch = `resident_profile_rebuild_${++suffix}`;
                db.exec(`${PROFILE_TABLE(scratch).replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE")}
          INSERT INTO ${scratch}(${cols}) SELECT ${cols} FROM resident_profile;
          DROP TABLE resident_profile;ALTER TABLE ${scratch} RENAME TO resident_profile;`);
            }
            const columns = db.prepare("PRAGMA table_info(resident_requests)").all() as {
                name: string;
            }[];
            if (!columns.some(column => column.name === "guest_access_token_id"))
                db.exec("ALTER TABLE resident_requests ADD COLUMN guest_access_token_id INTEGER");
            for (const column of ["dismissed_at", "dismissed_by", "dismissed_reason"])
                if (!columns.some(existing => existing.name === column))
                    db.exec(`ALTER TABLE resident_requests ADD COLUMN ${column} TEXT`);
        })();
    }
    getProfile(): ResidentProfile {
        const row = this.db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile;
        return { ...row, enabled: Boolean(row.enabled), takeover_handle: Boolean(row.takeover_handle), telegram_enabled: Boolean(row.telegram_enabled),
            runtime_wake_uncertain: Boolean(row.runtime_wake_uncertain) };
    }
    patchProfile(patch: ResidentProfilePatch): ResidentProfile {
        const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
        for (const [key, value] of entries) {
            if (!PROFILE_FIELDS.has(key))
                throw new Error("Unknown resident profile field.");
            if (BOOLEAN_FIELDS.has(key) && typeof value !== "boolean")
                throw new Error("Invalid resident profile boolean.");
            if (key === "telegram_offset" && value !== null && (!Number.isSafeInteger(value) || Number(value) < 0)) {
                throw new Error("Invalid Telegram offset.");
            }
        }
        if (entries.length) {
            const fields = entries.map(([key]) => key === "telegram_offset"
                ? "telegram_offset=CASE WHEN ? IS NULL THEN telegram_offset ELSE MAX(COALESCE(telegram_offset,0),?) END"
                : `${key}=?`);
            const values = entries.flatMap(([key, value]) => key === "telegram_offset" ? [value, value]
                : [BOOLEAN_FIELDS.has(key) ? Number(value) : value]);
            this.db.prepare(`UPDATE resident_profile SET ${fields.join(",")}, updated_at=? WHERE id='resident'`)
                .run(...values, timestamp());
        }
        return this.getProfile();
    }
    enqueue(input: ResidentRequestInput): ResidentEnqueueResult {
        return this.db.transaction(() => this.insertRequest(input))();
    }
    enqueueWithOffset(input: ResidentRequestInput | null, offset: number): ResidentEnqueueResult | null {
        if (!Number.isSafeInteger(offset) || offset < 0)
            throw new Error("Invalid Telegram offset.");
        return this.db.transaction(() => {
            const result = input ? this.insertRequest(input) : null;
            this.patchProfile({ telegram_offset: offset });
            return result;
        })();
    }
    private insertRequest(input: ResidentRequestInput): ResidentEnqueueResult {
        if (!input.source_event_id || !Array.isArray(input.attachments ?? []))
            throw new Error("Invalid resident request.");
        if (input.guest_access_token_id != null && (!Number.isSafeInteger(input.guest_access_token_id) || input.guest_access_token_id < 1))
            throw new Error("Invalid guest access token ID.");
        const result = this.db.prepare(`INSERT INTO resident_requests
      (source,source_event_id,source_message_key,sender_id,chat_id,source_message_id,body,attachments_json,ledger_message_id,guest_access_token_id)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,source_event_id) DO NOTHING`)
            .run(input.source, input.source_event_id, input.source_message_key ?? null, input.sender_id ?? null, input.chat_id ?? null, input.source_message_id ?? null, input.body, JSON.stringify(input.attachments ?? []), input.ledger_message_id ?? null, input.guest_access_token_id ?? null);
        const request = decodeRequest(this.db.prepare("SELECT * FROM resident_requests WHERE source=? AND source_event_id=?")
            .get(input.source, input.source_event_id))!;
        if (result.changes && input.edited && input.source_message_key) {
            this.db.prepare(`UPDATE resident_requests SET status='cancelled'
        WHERE source=? AND source_message_key=? AND status='pending' AND id<?`)
                .run(input.source, input.source_message_key, request.id);
        }
        return { request, created: result.changes > 0 };
    }
    request(id: number): ResidentRequest | null {
        return decodeRequest(this.db.prepare("SELECT * FROM resident_requests WHERE id=?").get(id));
    }
    dismissRequest(requestId: number, by: string, reason: string): {
        request: ResidentRequest;
        already: boolean;
    } {
        if (!by || !reason)
            throw new Error("A dismissal needs who and why.");
        return this.db.transaction(() => {
            const request = this.request(requestId);
            if (!request)
                throw new ResidentDismissError("Unknown resident request.", 404);
            if (request.status === "cancelled" && request.dismissed_at)
                return { request, already: true };
            if (request.status !== "pending")
                throw new ResidentDismissError("Only a pending request can be dismissed.", 409);
            this.db.prepare(`UPDATE resident_requests SET status='cancelled',dismissed_at=?,dismissed_by=?,dismissed_reason=?
        WHERE id=? AND status='pending'`).run(timestamp(), by, reason, requestId);
            return { request: this.request(requestId)!, already: false };
        })();
    }
    recentDismissals(limit = 20): {
        id: number;
        source: string;
        first_line: string;
        dismissed_by: string | null;
        dismissed_reason: string | null;
        dismissed_at: string;
    }[] {
        return (this.db.prepare(`SELECT id,source,body,guest_access_token_id,dismissed_by,dismissed_reason,dismissed_at FROM resident_requests
      WHERE dismissed_at IS NOT NULL ORDER BY dismissed_at DESC,id DESC LIMIT ?`).all(limit) as any[])
            .map(row => ({ id: row.id, ...residentDismissalPreview(row), dismissed_by: row.dismissed_by,
            dismissed_reason: row.dismissed_reason, dismissed_at: row.dismissed_at }));
    }
    pendingRequests(limit = 50): ResidentRequest[] {
        return this.db.prepare("SELECT * FROM resident_requests WHERE status='pending' ORDER BY guest_access_token_id IS NOT NULL,id LIMIT ?")
            .all(limitValue(limit)).map(row => decodeRequest(row)!);
    }
    completeRequest(requestId: number, replyHash: string, parts: ResidentOutboxPart[], onComplete?: (request: ResidentRequest, createdOutboxIds: number[]) => unknown): ResidentOutbox[] {
        if (!replyHash)
            throw new Error("A resident reply hash is required.");
        return this.db.transaction(() => {
            const request = this.request(requestId);
            if (!request)
                throw new Error("Resident request not found.");
            if (request.status === "answered") {
                if (request.reply_hash === replyHash)
                    return this.outboxForRequest(requestId);
                if (!(request.reply_hash ?? "").startsWith("responder:") || replyHash.startsWith("responder:"))
                    throw new Error("Resident request already has a different reply. To add to it, send a follow-up (POST /api/v1/ledger/resident/follow-up, resident-agent follow-up).");
            }
            else if (request.status !== "pending")
                throw new Error("Resident request is no longer pending.");
            const now = timestamp();
            const insert = this.db.prepare(`INSERT INTO resident_outbox
        (request_id,part_index,kind,body,file_path,chat_id,reply_to_message_id,not_before,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
            const first = (this.db.prepare("SELECT COALESCE(MAX(part_index)+1,0) n FROM resident_outbox WHERE request_id=?").get(requestId) as {
                n: number;
            }).n;
            const createdOutboxIds = parts.map((part, index) => Number(insert.run(requestId, first + index, part.kind, part.body ?? null, part.file_path ?? null, part.chat_id, part.reply_to_message_id ?? null, now, now, now).lastInsertRowid));
            this.db.prepare("UPDATE resident_requests SET status='answered',reply_hash=?,answered_at=COALESCE(answered_at,?) WHERE id=?")
                .run(replyHash, now, requestId);
            if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_response_finals'").get())
                for (const outboxId of createdOutboxIds)
                    this.db.prepare("INSERT OR IGNORE INTO resident_response_finals(request_id,revision,outbox_id) VALUES (?,?,?)")
                        .run(requestId, residentRequestRevision(request), outboxId);
            const callbackResult = onComplete?.(this.request(requestId)!, [...createdOutboxIds]);
            if (callbackResult && typeof (callbackResult as {
                then?: unknown;
            }).then === "function") {
                throw new Error("Resident completion callback must be synchronous.");
            }
            return this.outboxForRequest(requestId);
        })();
    }
    outboxForRequest(requestId: number): ResidentOutbox[] {
        return this.db.prepare("SELECT * FROM resident_outbox WHERE request_id=? ORDER BY part_index")
            .all(requestId) as ResidentOutbox[];
    }
    recentOutbox(limit = 50): ResidentOutbox[] {
        return this.db.prepare("SELECT * FROM resident_outbox ORDER BY id DESC LIMIT ?")
            .all(limitValue(limit)) as ResidentOutbox[];
    }
    outboxCounts(): Record<ResidentOutboxStatus, number> {
        const counts: Record<ResidentOutboxStatus, number> = { pending: 0, sending: 0, sent: 0, failed: 0, uncertain: 0 };
        const rows = this.db.prepare("SELECT status,COUNT(*) AS count FROM resident_outbox GROUP BY status")
            .all() as {
            status: ResidentOutboxStatus;
            count: number;
        }[];
        for (const row of rows)
            counts[row.status] = row.count;
        return counts;
    }
    claimNextOutbox(now: Time = new Date()): ResidentOutbox | null {
        const at = timestamp(now);
        return this.db.transaction(() => {
            const row = this.db.prepare(`SELECT candidate.* FROM resident_outbox candidate
        WHERE candidate.status='pending' AND candidate.not_before<=?
        AND NOT EXISTS (SELECT 1 FROM resident_telegram_send_limits l WHERE l.chat_id=candidate.chat_id AND l.until>?)
        AND NOT EXISTS (SELECT 1 FROM resident_outbox sending
          WHERE sending.chat_id=candidate.chat_id AND sending.status='sending')
        AND NOT EXISTS (SELECT 1 FROM resident_outbox earlier WHERE earlier.chat_id=candidate.chat_id
          AND earlier.id<candidate.id AND (
            (earlier.status IN ('uncertain','failed') AND (earlier.request_id=candidate.request_id OR EXISTS (
              SELECT 1 FROM resident_outbox_groups a JOIN resident_outbox_groups b ON a.group_key=b.group_key
              WHERE a.outbox_id=earlier.id AND b.outbox_id=candidate.id)))
            OR (earlier.status='pending'
              AND NOT (earlier.not_before>? AND EXISTS (SELECT 1 FROM resident_response_notices n WHERE n.outbox_id=candidate.id))
              AND NOT EXISTS (
              SELECT 1 FROM resident_outbox held WHERE held.chat_id=earlier.chat_id
                AND (held.request_id=earlier.request_id OR EXISTS (
                  SELECT 1 FROM resident_outbox_groups a JOIN resident_outbox_groups b ON a.group_key=b.group_key
                  WHERE a.outbox_id=held.id AND b.outbox_id=earlier.id))
                AND held.id<earlier.id AND held.status IN ('uncertain','failed')))))
        ORDER BY candidate.id LIMIT 1`).get(at, Date.parse(at), at) as ResidentOutbox | undefined;
            if (!row)
                return null;
            this.db.prepare("UPDATE resident_outbox SET status='sending',attempts=attempts+1,error=NULL,updated_at=? WHERE id=? AND status='pending'")
                .run(at, row.id);
            return this.outbox(row.id);
        }).immediate();
    }
    claimWith(lead: ResidentOutbox, ids: number[], now: Time = new Date()): ResidentOutbox[] {
        const at = timestamp(now);
        return this.db.transaction(() => {
            const claimed: ResidentOutbox[] = [];
            for (const id of ids) {
                const changed = this.db.prepare(`UPDATE resident_outbox SET status='sending',attempts=attempts+1,error=NULL,updated_at=?
          WHERE id=? AND status='pending' AND chat_id=? AND id>?`).run(at, id, lead.chat_id, lead.id).changes;
                if (changed)
                    claimed.push(this.outbox(id)!);
            }
            return claimed;
        }).immediate();
    }
    claimGuardNotification(id: number, owner: {
        pid: number;
        startedAt: string;
        nonce: string;
    }, now: Time = new Date()): ResidentOutbox | null {
        const at = timestamp(now);
        return this.db.transaction(() => {
            const row = this.db.prepare(`SELECT o.* FROM resident_outbox o JOIN resident_notifications n ON n.outbox_id=o.id
        WHERE o.id=? AND n.sender_handle='resident-health-guard' AND o.request_id IS NULL AND o.kind='text'
          AND o.status='pending' AND o.not_before<=? AND NOT EXISTS
          (SELECT 1 FROM resident_telegram_send_limits l WHERE l.chat_id=o.chat_id AND l.until>?)`)
                .get(id, at, Date.parse(at)) as ResidentOutbox | undefined;
            if (!row)
                return null;
            const changed = this.db.prepare("UPDATE resident_outbox SET status='sending',attempts=attempts+1,error=NULL,updated_at=? WHERE id=? AND status='pending'").run(at, id).changes;
            if (!changed)
                return null;
            const claimed = this.outbox(id)!;
            this.db.prepare(`INSERT INTO resident_guard_send_owners VALUES(?,?,?,?,?) ON CONFLICT(outbox_id) DO UPDATE SET
        attempt=excluded.attempt,owner_pid=excluded.owner_pid,owner_started_at=excluded.owner_started_at,owner_nonce=excluded.owner_nonce`)
                .run(id, claimed.attempts, owner.pid, owner.startedAt, owner.nonce);
            return claimed;
        }).immediate();
    }
    interruptedGuardNotification(id: number, attempt: number, nonce: string): void {
        this.db.prepare(`UPDATE resident_outbox SET status='uncertain',error='Independent notification send was interrupted; delivery is unknown.',updated_at=?
      WHERE id=? AND status='sending' AND attempts=? AND EXISTS(SELECT 1 FROM resident_guard_send_owners o
        WHERE o.outbox_id=resident_outbox.id AND o.attempt=? AND o.owner_nonce=?)`)
            .run(timestamp(), id, attempt, attempt, nonce);
    }
    success(id: number, messageId: string, now: Time = new Date(), expectedAttempt?: number): ResidentOutbox {
        if (!messageId)
            throw new Error("A remote message ID is required.");
        const changed = this.db.prepare(`UPDATE resident_outbox SET status='sent',remote_message_id=?,error=NULL,updated_at=?
      WHERE id=? AND (status='sending' OR (status='uncertain' AND attempts=?))
      AND (? IS NULL OR attempts=?)`).run(messageId, timestamp(now), id, expectedAttempt ?? null, expectedAttempt ?? null, expectedAttempt ?? null).changes;
        if (!changed)
            throw new Error("Resident delivery is not sending.");
        return this.outbox(id)!;
    }
    fail(id: number, safeError: string, options: ResidentDeliveryFailure, now: Time = new Date()): ResidentOutbox {
        const at = timestamp(now), retry = options.retryAfterSeconds;
        if (retry !== undefined && (!Number.isFinite(retry) || retry < 0))
            throw new Error("Invalid delivery retry delay.");
        const status = options.uncertain ? "uncertain" : retry === undefined ? "failed" : "pending";
        const notBefore = status === "pending" ? timestamp(Date.parse(at) + retry! * 1000) : at;
        const error = safeError.replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, "[redacted]")
            .replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 1000);
        return this.db.transaction(() => {
            const changed = this.db.prepare(`UPDATE resident_outbox SET status=?,error=?,not_before=?,updated_at=?
        WHERE id=? AND status='sending'`).run(status, error, notBefore, at, id).changes;
            if (!changed)
                throw new Error("Resident delivery is not sending.");
            const delivery = this.outbox(id)!, diagnostic = safeTelegramDiagnostic(options.diagnostic);
            if (diagnostic) {
                this.db.prepare(`INSERT INTO resident_delivery_diagnostics(outbox_id,attempt,payload_json) VALUES (?,?,?)
          ON CONFLICT(outbox_id,attempt) DO UPDATE SET payload_json=excluded.payload_json`).run(id, delivery.attempts, JSON.stringify(diagnostic));
                this.db.prepare("DELETE FROM resident_delivery_diagnostics WHERE outbox_id=? AND attempt<?").run(id, delivery.attempts - 3);
            }
            return delivery;
        })();
    }
    deliveryDiagnostic(id: number): {
        attempt: number;
        detail: TelegramFailureDiagnostic;
    } | null {
        const row = this.db.prepare("SELECT attempt,payload_json FROM resident_delivery_diagnostics WHERE outbox_id=? ORDER BY attempt DESC LIMIT 1").get(id) as {
            attempt: number;
            payload_json: string;
        } | undefined;
        if (!row)
            return null;
        try {
            const detail = safeTelegramDiagnostic(JSON.parse(row.payload_json));
            return detail ? { attempt: row.attempt, detail } : null;
        }
        catch {
            return null;
        }
    }
    savedOwnerReply(id: number): ResidentSavedOwnerReply | null {
        const p = this.getProfile();
        const saved = this.db.prepare(`SELECT o.id,o.request_id,o.part_index,o.kind,o.body,o.status,o.created_at
      FROM resident_outbox o JOIN resident_requests r ON r.id=o.request_id
      WHERE o.id=? AND o.status='uncertain' AND r.status='answered' AND r.source='telegram' AND r.guest_access_token_id IS NULL
        AND r.sender_id=? AND r.chat_id=? AND o.chat_id=?`).get(id, p.telegram_user_id, p.telegram_chat_id, p.telegram_chat_id) as ResidentSavedOwnerReply | undefined;
        return saved ?? null;
    }
    recoverInterruptedSends(): number {
        return this.db.prepare(`UPDATE resident_outbox SET status='uncertain',
      error='Delivery interrupted; the remote message may already exist.',updated_at=? WHERE status='sending'`)
            .run(timestamp()).changes;
    }
    retryUncertain(id: number): ResidentOutbox {
        const now = timestamp();
        const changed = this.db.prepare(`UPDATE resident_outbox SET status='pending',error=NULL,not_before=?,updated_at=?
      WHERE id=? AND status='uncertain'`).run(now, now, id).changes;
        if (!changed)
            throw new Error("Resident delivery is not uncertain.");
        return this.outbox(id)!;
    }
    private outbox(id: number): ResidentOutbox | null {
        return (this.db.prepare("SELECT * FROM resident_outbox WHERE id=?").get(id) as ResidentOutbox | undefined) ?? null;
    }
}
