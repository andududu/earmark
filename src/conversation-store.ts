import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { CONVERSATION_MAX_BATCH, CONVERSATION_MAX_TEXT_BYTES, type ConversationMessage } from "./conversation-types.js";
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FIELDS = ["schemaVersion", "key", "revision", "sessionKey", "sessionUuid", "harness", "nativeId", "parentId", "turnId", "subagentId", "parentSessionUuid", "ts", "role", "kind", "text", "contentHash", "contentBytes", "bodyStatus", "origin", "authority", "provenance"];
const PROVENANCE_FIELDS = ["sourceId", "generation", "start", "end", "recordSha256", "representation", "retained", "coverage"];
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
function invalid(field: string): never { throw new Error(`Invalid conversation ${field}`); }
function object(value: unknown, fields: string[], field: string): asserts value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value))
        invalid(field);
    const keys = Object.keys(value);
    if (keys.length !== fields.length || keys.some(key => !fields.includes(key)))
        invalid(`${field} fields`);
}
function string(value: unknown, field: string, max = 4096): asserts value is string {
    if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > max || value.includes("\0"))
        invalid(field);
}
function integer(value: unknown, field: string, min = 0): asserts value is number {
    if (!Number.isSafeInteger(value) || (value as number) < min)
        invalid(field);
}
function oneOf(value: unknown, values: readonly string[], field: string) {
    if (typeof value !== "string" || !values.includes(value))
        invalid(field);
}
function hash(value: unknown, field: string) { if (typeof value !== "string" || !HASH.test(value))
    invalid(field); }
function uuid(value: unknown, field: string) { if (typeof value !== "string" || !UUID.test(value))
    invalid(field); }
function validate(value: unknown): ConversationMessage {
    object(value, FIELDS, "message");
    if (value.schemaVersion !== 1 || value.authority !== "archive_only")
        invalid("schemaVersion/authority");
    hash(value.key, "key");
    hash(value.revision, "revision");
    string(value.sessionKey, "sessionKey");
    uuid(value.sessionUuid, "sessionUuid");
    oneOf(value.harness, ["codex", "claude-code"], "harness");
    if (value.sessionKey !== `${value.harness}:${value.sessionUuid}`)
        invalid("sessionKey identity");
    for (const field of ["nativeId", "parentId", "turnId", "subagentId"])
        if (value[field] !== null) {
            string(value[field], field, 256);
            if (/[\x00-\x1f\x7f-\x9f]/u.test(value[field] as string))
                invalid(`${field} printable`);
        }
    if (value.parentSessionUuid !== null)
        uuid(value.parentSessionUuid, "parentSessionUuid");
    if (value.ts !== null && (typeof value.ts !== "string" || value.ts.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value.ts) || !Number.isFinite(Date.parse(value.ts))))
        invalid("ts");
    if (value.ts !== null && new Date(value.ts as string).toISOString().slice(0, 19) !== (value.ts as string).slice(0, 19))
        invalid("ts calendar date");
    oneOf(value.role, ["user", "assistant", "tool"], "role");
    oneOf(value.kind, ["message", "tool_call", "tool_result", "context", "gap"], "kind");
    oneOf(value.origin, ["native_user_unverified", "native_assistant", "subagent", "automation", "harness_context", "unknown"], "origin");
    oneOf(value.bodyStatus, ["complete", "redacted", "source_reference", "unavailable"], "bodyStatus");
    hash(value.contentHash, "contentHash");
    integer(value.contentBytes, "contentBytes");
    if (value.bodyStatus === "complete") {
        if (value.contentBytes > CONVERSATION_MAX_TEXT_BYTES)
            invalid("contentBytes bound");
        if (typeof value.text !== "string" || Buffer.byteLength(value.text, "utf8") !== value.contentBytes || sha256(value.text) !== value.contentHash)
            invalid("text/hash/bytes");
    }
    else if (value.bodyStatus === "redacted") {
        if (value.text !== null && (typeof value.text !== "string" || Buffer.byteLength(value.text, "utf8") > CONVERSATION_MAX_TEXT_BYTES))
            invalid("redacted text");
    }
    else if (value.text !== null)
        invalid("noncomplete text");
    object(value.provenance, PROVENANCE_FIELDS, "provenance");
    const p = value.provenance;
    hash(p.sourceId, "sourceId");
    hash(p.generation, "generation");
    integer(p.start, "start");
    integer(p.end, "end");
    if (p.end < p.start)
        invalid("source range");
    hash(p.recordSha256, "recordSha256");
    oneOf(p.representation, ["canonical", "legacy", "claude", "gap"], "representation");
    if (typeof p.retained !== "boolean")
        invalid("retained");
    string(p.coverage, "coverage", 1024);
    return Object.fromEntries(FIELDS.map(key => [key, key === "provenance"
            ? Object.fromEntries(PROVENANCE_FIELDS.map(field => [field, p[field]])) : value[key]])) as unknown as ConversationMessage;
}
export function validateConversationMessages(messages: unknown): ConversationMessage[] {
    if (!Array.isArray(messages) || messages.length > CONVERSATION_MAX_BATCH)
        invalid("batch bound");
    return Array.from(messages, validate);
}
export function ensureConversationSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_messages (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER NOT NULL, session_uuid TEXT NOT NULL, harness TEXT NOT NULL,
    role TEXT NOT NULL, content_hash TEXT NOT NULL, ts_ms INTEGER, subagent_id TEXT, parent_session_uuid TEXT, payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS conversation_messages_session ON conversation_messages(machine_id,session_uuid,sequence);
  CREATE INDEX IF NOT EXISTS conversation_messages_pair ON conversation_messages(machine_id,session_uuid,harness,role,content_hash,ts_ms);
  CREATE TABLE IF NOT EXISTS conversation_aliases (
    machine_id INTEGER NOT NULL, session_uuid TEXT NOT NULL, harness TEXT NOT NULL,
    namespace TEXT NOT NULL, identifier TEXT NOT NULL, revision TEXT NOT NULL,
    message_sequence INTEGER NOT NULL REFERENCES conversation_messages(sequence), immutable_json TEXT NOT NULL,
    PRIMARY KEY(machine_id,session_uuid,harness,namespace,identifier,revision)
  );
  CREATE TABLE IF NOT EXISTS conversation_observations (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    message_sequence INTEGER NOT NULL REFERENCES conversation_messages(sequence),
    observation_hash TEXT NOT NULL, representation TEXT NOT NULL, payload_json TEXT NOT NULL,
    UNIQUE(message_sequence,observation_hash)
  );
  CREATE INDEX IF NOT EXISTS conversation_observations_message ON conversation_observations(message_sequence,representation);`);
}
function identities(message: ConversationMessage): Array<[
    string,
    string
]> {
    const ids: Array<[
        string,
        string
    ]> = [["key", message.key]];
    if (message.nativeId !== null)
        ids.push(["native", message.nativeId]);
    return ids;
}
function immutableJson(message: ConversationMessage) {
    const { role, kind, contentHash, contentBytes, nativeId } = message;
    return JSON.stringify({ role, kind, contentHash, contentBytes, nativeId });
}
export function storeConversationMessages(db: DB, machineId: number, messages: ConversationMessage[]): {
    schemaVersion: 1;
    accepted: number;
    inserted: number;
    duplicates: number;
} {
    integer(machineId, "machineId", 1);
    const batch = validateConversationMessages(messages);
    return db.transaction(() => {
        ensureConversationSchema(db);
        const find = db.prepare(`SELECT message_sequence,immutable_json FROM conversation_aliases
      WHERE machine_id=? AND session_uuid=? AND harness=? AND namespace=? AND identifier=? AND revision=?`);
        const seen = db.prepare(`SELECT 1 FROM conversation_aliases WHERE machine_id=? AND session_uuid=? AND harness=? AND namespace=? AND identifier=? LIMIT 1`);
        const insertMessage = db.prepare(`INSERT INTO conversation_messages(machine_id,session_uuid,harness,role,content_hash,ts_ms,subagent_id,parent_session_uuid,payload_json) VALUES (?,?,?,?,?,?,?,?,?)`);
        const insertAlias = db.prepare(`INSERT OR IGNORE INTO conversation_aliases(machine_id,session_uuid,harness,namespace,identifier,revision,message_sequence,immutable_json) VALUES (?,?,?,?,?,?,?,?)`);
        const insertObservation = db.prepare(`INSERT OR IGNORE INTO conversation_observations(message_sequence,observation_hash,representation,payload_json) VALUES (?,?,?,?)`);
        const pair = db.prepare(`SELECT m.sequence FROM conversation_messages m
      WHERE m.machine_id=? AND m.session_uuid=? AND m.harness=? AND m.role=? AND m.content_hash=? AND ABS(m.ts_ms-?)<=2000
      AND m.subagent_id IS ? AND m.parent_session_uuid IS ?
      AND EXISTS (SELECT 1 FROM conversation_observations o WHERE o.message_sequence=m.sequence AND o.representation=?)
      AND NOT EXISTS (SELECT 1 FROM conversation_observations o WHERE o.message_sequence=m.sequence AND o.representation=?)
      ORDER BY ABS(m.ts_ms-?),m.sequence LIMIT 1`);
        let inserted = 0;
        for (const message of batch) {
            const scope = [machineId, message.sessionUuid, message.harness];
            const ids = identities(message);
            let sequence: number | undefined;
            for (const [namespace, identifier] of ids) {
                const existing = find.get(...scope, namespace, identifier, message.revision) as {
                    message_sequence: number;
                    immutable_json: string;
                } | undefined;
                if (existing) {
                    if (existing.immutable_json !== immutableJson(message) || (sequence !== undefined && sequence !== existing.message_sequence))
                        invalid("conflicting immutable identity");
                    sequence = existing.message_sequence;
                }
            }
            const representation = message.provenance.representation;
            const ts = message.ts === null ? null : Date.parse(message.ts);
            if (sequence === undefined && ts !== null && (representation === "legacy" || representation === "canonical") &&
                !ids.some(([namespace, identifier]) => seen.get(...scope, namespace, identifier))) {
                const paired = pair.get(...scope, message.role, message.contentHash, ts, message.subagentId, message.parentSessionUuid, representation === "legacy" ? "canonical" : "legacy", representation, ts) as {
                    sequence: number;
                } | undefined;
                sequence = paired?.sequence;
            }
            const json = JSON.stringify(message);
            if (sequence === undefined) {
                sequence = Number(insertMessage.run(...scope, message.role, message.contentHash, ts, message.subagentId, message.parentSessionUuid, json).lastInsertRowid);
                inserted++;
            }
            for (const [namespace, identifier] of ids)
                insertAlias.run(...scope, namespace, identifier, message.revision, sequence, immutableJson(message));
            insertObservation.run(sequence, sha256(json), representation, json);
        }
        return { schemaVersion: 1 as const, accepted: batch.length, inserted, duplicates: batch.length - inserted };
    })();
}
export type ArchivedConversationMessage = ConversationMessage & {
    sequence: number;
    observations: ConversationMessage[];
    observationsCount: number;
    observationsTruncated: boolean;
};
export const CONVERSATION_MAX_READ_BYTES = 32 * 1024 * 1024;
export const CONVERSATION_MAX_READ_OBSERVATIONS = 20;
export function forgetConversationSession(db: DB, machineId: number, sessionUuid: string): number {
    integer(machineId, "machineId", 1);
    uuid(sessionUuid, "sessionUuid");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_messages'").get())
        return 0;
    return db.transaction(() => {
        db.prepare(`DELETE FROM conversation_observations WHERE message_sequence IN
      (SELECT sequence FROM conversation_messages WHERE machine_id=? AND session_uuid=?)`).run(machineId, sessionUuid);
        db.prepare("DELETE FROM conversation_aliases WHERE machine_id=? AND session_uuid=?").run(machineId, sessionUuid);
        return db.prepare("DELETE FROM conversation_messages WHERE machine_id=? AND session_uuid=?").run(machineId, sessionUuid).changes;
    })();
}
export function readConversationMessages(db: DB, machineId: number, sessionUuid: string, options: {
    limit?: number;
    before?: number;
    includeObservations?: boolean;
    harness?: "codex" | "claude-code";
} = {}): ArchivedConversationMessage[] {
    integer(machineId, "machineId", 1);
    uuid(sessionUuid, "sessionUuid");
    if (options.harness !== undefined && !["codex", "claude-code"].includes(options.harness))
        invalid("harness");
    const limit = options.limit ?? 50;
    integer(limit, "limit", 1);
    if (limit > 100)
        invalid("limit bound");
    if (options.before !== undefined)
        integer(options.before, "before", 1);
    if (options.includeObservations !== undefined && typeof options.includeObservations !== "boolean")
        invalid("includeObservations");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_messages'").get())
        return [];
    const rows = db.prepare(`SELECT sequence,payload_json FROM conversation_messages WHERE machine_id=? AND session_uuid=? AND sequence<? AND (? IS NULL OR harness=?) ORDER BY sequence DESC LIMIT ?`)
        .iterate(machineId, sessionUuid, options.before ?? Number.MAX_SAFE_INTEGER, options.harness ?? null, options.harness ?? null, limit) as IterableIterator<{
        sequence: number;
        payload_json: string;
    }>;
    const count = db.prepare("SELECT count(*) AS n FROM conversation_observations WHERE message_sequence=?");
    const observations = db.prepare("SELECT payload_json FROM conversation_observations WHERE message_sequence=? ORDER BY sequence LIMIT ?");
    const result: ArchivedConversationMessage[] = [];
    let bytes = 2;
    for (const row of rows) {
        const observationsCount = (count.get(row.sequence) as {
            n: number;
        }).n;
        const archived: ArchivedConversationMessage = { ...JSON.parse(row.payload_json) as ConversationMessage, sequence: row.sequence,
            observations: [], observationsCount, observationsTruncated: observationsCount > 0 };
        let rowBytes = Buffer.byteLength(JSON.stringify(archived), "utf8");
        const separatorBytes = result.length > 0 ? 1 : 0;
        if (bytes + separatorBytes + rowBytes > CONVERSATION_MAX_READ_BYTES)
            break;
        if (options.includeObservations) {
            for (const observation of observations.iterate(row.sequence, CONVERSATION_MAX_READ_OBSERVATIONS) as IterableIterator<{
                payload_json: string;
            }>) {
                const truncated = archived.observations.length + 1 < observationsCount;
                const observationBytes = Buffer.byteLength(observation.payload_json, "utf8") + (archived.observations.length > 0 ? 1 : 0);
                const metadataBytes = archived.observationsTruncated && !truncated ? 1 : 0;
                if (bytes + separatorBytes + rowBytes + observationBytes + metadataBytes > CONVERSATION_MAX_READ_BYTES)
                    break;
                archived.observations.push(JSON.parse(observation.payload_json) as ConversationMessage);
                archived.observationsTruncated = truncated;
                rowBytes += observationBytes + metadataBytes;
            }
        }
        result.push(archived);
        bytes += separatorBytes + rowBytes;
    }
    return result;
}
