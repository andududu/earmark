import fs from "node:fs";
import path from "node:path";
import type { Statement } from "better-sqlite3";
import type { DB } from "./db.js";
import type { EarmarkConfig, IngestBatch, SessionMeta } from "./types.js";
import { ConversationReader } from "./conversation-reader.js";
import { conversationHash, initialConversationContext, normalizeConversationRecord, type ConversationContext } from "./conversation-normalize.js";
import type { ConversationMessage } from "./conversation-types.js";
import type { SessionPathEvidence } from "./path-evidence.js";
export type ConversationPathEvidence = (session: SessionMeta) => SessionPathEvidence | null;
type CaptureDecision = "capture" | "excluded" | "held" | "pending";
const evidenceKey = (sessionKey: string, cwd: string | null) => `${sessionKey}\n${cwd ?? ""}`;
type Pins = {
    identity: string;
    size: number;
    modified: string;
    prefixLength: number;
    prefixHash: string;
    tailStart: number;
    tailLength: number;
    tailHash: string;
};
type Cursor = {
    offset: number;
    state_json: string | null;
    pins_json: string | null;
    scanned_offset: number;
    coverage: string;
    leading_identity_checked: number | null;
};
const harnessOf = (file: string) => path.basename(file).startsWith("rollout-") || file.includes(`${path.sep}.codex${path.sep}`) ? "codex" : "claude-code";
const REPAIR_RECORDS = 32, REPAIR_BYTES = 1024 * 1024;
const HELD_PAGE = 64;
const LIVE_SLOTS = 2;
const LIVE_WINDOW_MS = 6 * 3600000;
const BLOCK = 512;
function sourcePins(file: string, offset: number, previous?: Pins): Pins {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile() || st.size > BigInt(Number.MAX_SAFE_INTEGER))
            throw Error("Unsupported conversation source");
        const size = Number(st.size), identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
        const hashAt = (start: number, length: number) => {
            const bytes = Buffer.alloc(length);
            if (fs.readSync(fd, bytes, 0, length, start) !== length)
                throw Error("Conversation source changed");
            return conversationHash(bytes);
        };
        const prefixLength = previous ? previous.prefixLength : Math.min(BLOCK, size);
        const tailStart = previous ? previous.tailStart : Math.max(0, offset - BLOCK);
        const tailLength = previous ? previous.tailLength : Math.min(BLOCK, offset);
        if (size < prefixLength || size < tailStart + tailLength)
            throw Error("Conversation source truncated");
        return { identity, size, modified: `${st.mtimeNs}:${st.ctimeNs}`, prefixLength, prefixHash: hashAt(0, prefixLength),
            tailStart, tailLength, tailHash: hashAt(tailStart, tailLength) };
    }
    finally {
        fs.closeSync(fd);
    }
}
const samePins = (a: Pins, b: Pins) => a.identity === b.identity && b.size >= a.size &&
    a.prefixHash === b.prefixHash && a.tailHash === b.tailHash;
export class ConversationArchiveCollector {
    private reader = new ConversationReader();
    private next = 0;
    private nextHeld = 0;
    private partialFiles = new Set<string>();
    hasBacklog = false;
    progress = 0;
    private statements = new Map<string, Statement<unknown[]>>();
    private prepared(sql: string): Statement<unknown[]> {
        let statement = this.statements.get(sql);
        if (!statement)
            this.statements.set(sql, statement = this.db.prepare(sql));
        return statement;
    }
    constructor(private db: DB, private cfg: EarmarkConfig, private sink: (batch: IngestBatch) => Promise<unknown>, private isExcluded: (s: SessionMeta) => boolean, private evidence?: ConversationPathEvidence) {
        db.exec(`CREATE TABLE IF NOT EXISTS conversation_cursors (
      file TEXT PRIMARY KEY, offset INTEGER NOT NULL DEFAULT 0, state_json TEXT, pins_json TEXT,
      scanned_offset INTEGER NOT NULL DEFAULT 0, coverage TEXT NOT NULL DEFAULT 'pending'
    )`);
        try {
            db.exec("ALTER TABLE conversation_cursors ADD COLUMN leading_identity_checked INTEGER");
        }
        catch { }
    }
    private session(context: ConversationContext, ts: string | null, evidence?: SessionPathEvidence | null, cwd = context.cwd): SessionMeta {
        return { sessionKey: `${context.harness}:${context.sessionUuid}`, harness: context.harness,
            sessionUuid: context.sessionUuid!, cwd, gitRemote: null, gitBranch: null,
            title: null, firstPrompt: null, promptSamples: [], prompts: [], tail: [],
            startedAt: null, lastAt: ts, modelMain: null, ...(evidence === undefined ? {} : { pathEvidence: evidence }) };
    }
    private decide(context: ConversationContext): CaptureDecision {
        if (context.harness === "claude-code" && context.metadataSeen && !context.identityInvalid && context.sessionUuid && context.cwd === null)
            return "pending";
        if (!context.metadataSeen || context.identityInvalid || !context.sessionUuid || !context.cwd || !path.isAbsolute(context.cwd))
            return "excluded";
        const session = this.session(context, null);
        if (this.isExcluded(session))
            return "excluded";
        if (!this.evidence)
            return "capture";
        const key = evidenceKey(session.sessionKey, session.cwd);
        if (!this.decisions.has(key))
            this.decisions.set(key, this.evidence(session));
        const observed = this.decisions.get(key);
        return observed?.status === "resolved" && observed.identity !== null ? "capture" : "held";
    }
    private decisions = new Map<string, SessionPathEvidence | null>();
    refresh(sessionKeys: readonly string[]): number {
        if (!sessionKeys.length)
            return 0;
        const wanted = new Set(sessionKeys);
        let cleared = 0;
        for (const row of this.db.prepare("SELECT file,state_json,coverage FROM conversation_cursors WHERE state_json IS NOT NULL")
            .all() as {
            file: string;
            state_json: string;
            coverage: string;
        }[]) {
            if (row.coverage === "excluded")
                continue;
            let context: ConversationContext;
            try {
                context = JSON.parse(row.state_json) as ConversationContext;
            }
            catch {
                continue;
            }
            if (!context.sessionUuid || !wanted.has(`${context.harness}:${context.sessionUuid}`))
                continue;
            this.db.prepare("DELETE FROM conversation_cursors WHERE file=?").run(row.file);
            this.reader.forget(row.file);
            this.partialFiles.delete(row.file);
            cleared++;
        }
        return cleared;
    }
    private allowed(context: ConversationContext): boolean { return this.decide(context) === "capture"; }
    private needsLeadingRepair(file: string, cursor: Cursor): boolean {
        return harnessOf(file) === "claude-code" && cursor.offset > 0 && cursor.leading_identity_checked == null;
    }
    private repairLeadingIdentity(file: string, initial: () => ConversationContext): {
        reset: boolean;
        bytes: number;
    } {
        this.reader.forget(file);
        let probe;
        try {
            probe = this.reader.read(file, 0, { maxBytes: REPAIR_BYTES, maxRecords: REPAIR_RECORDS });
        }
        finally {
            this.reader.forget(file);
        }
        const context = initial();
        let waited = false;
        for (const row of probe.records) {
            const normalized = normalizeConversationRecord(row.record, context, { sourceId: "", generation: "", start: row.start, end: row.end, sha256: row.sha256, coverage: row.coverage });
            if (context.identityInvalid || context.metadataSeen && (context.cwd !== null || normalized.length))
                break;
            if (context.metadataSeen)
                waited = true;
        }
        const decision = waited && !context.identityInvalid && context.cwd !== null ? this.decide(context) : "excluded";
        if (decision !== "capture" && decision !== "held") {
            this.db.prepare("UPDATE conversation_cursors SET leading_identity_checked=1 WHERE file=?").run(file);
            return { reset: false, bytes: probe.scannedBytes };
        }
        this.db.prepare("DELETE FROM conversation_cursors WHERE file=?").run(file);
        this.partialFiles.delete(file);
        return { reset: true, bytes: probe.scannedBytes };
    }
    private capturedEvidence(context: ConversationContext, cwd: string, scope: {
        sourceId: string;
        generation: string;
        start: number;
        end: number;
    }): SessionPathEvidence | null | undefined {
        if (!this.evidence || !context.sessionUuid)
            return undefined;
        const observed = this.decisions.get(evidenceKey(`${context.harness}:${context.sessionUuid}`, cwd));
        return observed ? { ...observed, capture: scope } : null;
    }
    async pass(files: string[], snapshotEnds?: ReadonlyMap<string, number>): Promise<number> {
        this.hasBacklog = false;
        this.decisions.clear();
        if (this.cfg.conversation?.enabled !== true || !files.length)
            return 0;
        let bytes = 16 * 1024 * 1024, count = 0;
        const heldSources: string[] = [];
        const candidates = [...files].sort().filter(file => {
            if (this.prepared("SELECT 1 FROM sqlite_master WHERE name='ignored_files'").get() &&
                this.prepared("SELECT 1 FROM ignored_files WHERE file=?").get(file))
                return false;
            const cur = this.prepared("SELECT * FROM conversation_cursors WHERE file=?").get(file) as Cursor | undefined;
            if (!cur)
                return true;
            if (this.needsLeadingRepair(file, cur))
                return true;
            try {
                const st = fs.lstatSync(file, { bigint: true }), pins: Pins | null = cur.pins_json ? JSON.parse(cur.pins_json) : null;
                const unchanged = pins && pins.identity === `${st.dev}:${st.ino}:${st.birthtimeNs}` && pins.modified === `${st.mtimeNs}:${st.ctimeNs}` &&
                    pins.size === Number(st.size);
                const end = Math.min(Number(st.size), snapshotEnds?.get(file) ?? Infinity);
                if (unchanged && (cur.coverage === "identity_conflict" || end <= cur.offset ||
                    cur.coverage === "partial_record" && end <= cur.scanned_offset))
                    return false;
                if (unchanged && cur.coverage === "held") {
                    heldSources.push(file);
                    return false;
                }
            }
            catch { }
            return true;
        });
        const from = this.nextHeld % Math.max(1, heldSources.length), page = [...heldSources.slice(from), ...heldSources.slice(0, from)].slice(0, HELD_PAGE);
        this.nextHeld = (from + page.length) % Math.max(1, heldSources.length);
        for (const file of page) {
            const row = this.prepared("SELECT state_json FROM conversation_cursors WHERE file=?").get(file) as {
                state_json: string | null;
            } | undefined;
            let context: ConversationContext | null = null;
            try {
                context = row?.state_json ? JSON.parse(row.state_json) : null;
            }
            catch { }
            if (context && this.decide(context) === "held")
                continue;
            this.db.prepare("DELETE FROM conversation_cursors WHERE file=? AND coverage='held'").run(file);
            candidates.push(file);
        }
        candidates.sort();
        for (const file of this.partialFiles)
            if (!candidates.includes(file))
                this.partialFiles.delete(file);
        const now = Date.now(), live = new Set(candidates.filter(file => !this.partialFiles.has(file)).flatMap(file => {
            try {
                const at = fs.lstatSync(file).mtimeMs;
                return now - at < LIVE_WINDOW_MS ? [{ file, at }] : [];
            }
            catch {
                return [];
            }
        }).sort((a, b) => b.at - a.at || (a.file < b.file ? -1 : 1)).slice(0, LIVE_SLOTS).map(source => source.file));
        const start = this.next % Math.max(1, candidates.length);
        const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
        const ordered = [...this.partialFiles, ...live, ...rotated.filter(f => !this.partialFiles.has(f) && !live.has(f))].slice(0, 16);
        const head = ordered.filter(f => this.partialFiles.has(f) || live.has(f)).length, fresh = ordered.length - head;
        const past = (reached: number) => reached <= 0 ? start
            : (start + rotated.indexOf(ordered[head + reached - 1]) + 1) % Math.max(1, candidates.length);
        this.next = past(fresh);
        this.hasBacklog = candidates.length > ordered.length;
        for (let n = 0; n < ordered.length; n++) {
            if (bytes <= 0) {
                this.hasBacklog = true;
                this.next = past(n - head);
                break;
            }
            const file = ordered[n];
            try {
                if (this.prepared("SELECT 1 FROM sqlite_master WHERE name='ignored_files'").get() && this.prepared("SELECT 1 FROM ignored_files WHERE file=?").get(file)) {
                    this.db.prepare("DELETE FROM conversation_cursors WHERE file=?").run(file);
                    this.reader.forget(file);
                    continue;
                }
                let cursor = this.prepared("SELECT * FROM conversation_cursors WHERE file=?").get(file) as Cursor | undefined;
                if (cursor?.coverage === "held")
                    cursor = undefined;
                const harness = harnessOf(file);
                const initial = () => ({ ...initialConversationContext(harness), expectedSessionUuid: harness === "codex" ?
                        path.basename(file).match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i)?.[1].toLowerCase() ?? null : null });
                if (cursor && this.needsLeadingRepair(file, cursor)) {
                    const repair = this.repairLeadingIdentity(file, initial);
                    bytes -= repair.bytes;
                    if (repair.reset)
                        cursor = undefined;
                }
                let offset = cursor?.offset ?? 0, context: ConversationContext;
                try {
                    context = cursor?.state_json ? JSON.parse(cursor.state_json) : initial();
                }
                catch {
                    context = initial();
                    offset = 0;
                    this.reader.forget(file);
                }
                if (context.metadataSeen && !context.identityInvalid && !this.allowed(context) && this.decide(context) !== "pending") {
                    if (this.decide(context) === "held") {
                        this.reader.forget(file);
                        this.partialFiles.delete(file);
                        continue;
                    }
                    this.db.prepare("DELETE FROM conversation_cursors WHERE file=?").run(file);
                    this.reader.forget(file);
                    continue;
                }
                let previous: Pins | undefined;
                try {
                    previous = cursor?.pins_json ? JSON.parse(cursor.pins_json) : undefined;
                }
                catch { }
                let observed: Pins;
                try {
                    observed = sourcePins(file, offset, previous);
                }
                catch (error) {
                    if (offset > 0)
                        console.error(`earmark: conversation cursor for ${file} reset from ${offset} to 0: ${error instanceof Error ? error.message : String(error)}`);
                    offset = 0;
                    previous = undefined;
                    context = initial();
                    this.reader.forget(file);
                    observed = sourcePins(file, 0);
                }
                if (previous && !samePins(previous, observed)) {
                    if (offset > 0)
                        console.error(`earmark: conversation cursor for ${file} reset from ${offset} to 0: ${previous.identity !== observed.identity ? "source identity changed" : observed.size < previous.size ? "file shrank" : "content pins changed"}`);
                    offset = 0;
                    context = initial();
                    this.reader.forget(file);
                }
                if (context.identityInvalid)
                    continue;
                if (observed.size === offset && cursor) {
                    if (previous && previous.modified !== observed.modified)
                        this.db.prepare("UPDATE conversation_cursors SET pins_json=? WHERE file=?").run(JSON.stringify(observed), file);
                    continue;
                }
                const maxBytes = Math.min(4 * 1024 * 1024, bytes);
                const result = this.reader.read(file, offset, { maxBytes, maxRecords: 256, endOffset: snapshotEnds?.get(file) });
                bytes -= Math.min(maxBytes, Math.max(0, observed.size - offset));
                if (result.reset)
                    context = initial();
                const sourceId = conversationHash(file), generation = conversationHash(result.generation);
                let lastAt: string | null = null, coverage = result.partial ? "partial_record" : result.backlog ? "backlog" : "complete";
                let excluded = false, held = false;
                const segments: {
                    cwd: string;
                    messages: ConversationMessage[];
                    start: number;
                    end: number;
                    lastAt: string | null;
                }[] = [];
                for (const row of result.records) {
                    const normalized = normalizeConversationRecord(row.record, context, {
                        sourceId, generation, start: row.start, end: row.end, sha256: row.sha256, coverage: row.coverage,
                    });
                    if (context.identityInvalid) {
                        segments.length = 0;
                        coverage = "identity_conflict";
                        break;
                    }
                    if (context.metadataSeen && !this.allowed(context)) {
                        const decision = this.decide(context);
                        if (decision === "pending" && !normalized.length)
                            continue;
                        if (decision === "held")
                            held = true;
                        else
                            excluded = true;
                        segments.length = 0;
                        break;
                    }
                    if (row.coverage !== "complete")
                        coverage = row.coverage;
                    if (!this.allowed(context) || context.cwd === null)
                        continue;
                    let segment = segments.at(-1);
                    if (!segment || segment.cwd !== context.cwd) {
                        segment = { cwd: context.cwd, messages: [], start: row.start, end: row.end, lastAt: null };
                        segments.push(segment);
                    }
                    for (const message of normalized) {
                        segment.messages.push(message);
                        segment.lastAt = message.ts ?? segment.lastAt;
                    }
                    segment.end = row.end;
                    lastAt = segment.lastAt ?? lastAt;
                }
                const captured = segments.filter(segment => segment.messages.length);
                const pins = sourcePins(file, result.offset);
                if (pins.identity !== observed.identity || pins.size < observed.size ||
                    pins.size === observed.size && pins.modified !== observed.modified) {
                    this.reader.forget(file);
                    continue;
                }
                if (held) {
                    this.reader.forget(file);
                    this.partialFiles.delete(file);
                    if (offset === 0)
                        this.db.prepare(`INSERT INTO conversation_cursors(file,offset,state_json,pins_json,scanned_offset,coverage,leading_identity_checked)
          VALUES (?,0,?,?,0,'held',1) ON CONFLICT(file) DO UPDATE SET offset=0,state_json=excluded.state_json,
          pins_json=excluded.pins_json,scanned_offset=0,coverage='held',leading_identity_checked=1`).run(file, JSON.stringify(context), JSON.stringify(pins));
                    continue;
                }
                if (captured.length && !excluded)
                    for (const segment of captured) {
                        await this.sink({ machineName: this.cfg.machineName, events: [],
                            sessions: [this.session(context, segment.lastAt, this.capturedEvidence(context, segment.cwd, { sourceId, generation, start: segment.start, end: segment.end }), segment.cwd)],
                            conversationSchemaVersion: 1, conversation: segment.messages });
                        count += segment.messages.length;
                    }
                this.db.prepare(`INSERT INTO conversation_cursors(file,offset,state_json,pins_json,scanned_offset,coverage,leading_identity_checked)
        VALUES (?,?,?,?,?,?,1) ON CONFLICT(file) DO UPDATE SET offset=excluded.offset,state_json=excluded.state_json,
        pins_json=excluded.pins_json,scanned_offset=excluded.scanned_offset,coverage=excluded.coverage,leading_identity_checked=1`)
                    .run(file, result.offset, context.identityInvalid ? JSON.stringify({ ...initial(), metadataSeen: true, identityInvalid: true }) :
                    !excluded && (this.allowed(context) || this.decide(context) === "pending") ? JSON.stringify(context) : null, JSON.stringify(pins), result.scannedOffset, excluded ? "excluded" : coverage);
                if (excluded)
                    this.reader.forget(file);
                if (result.partial && result.backlog && !excluded && !context.identityInvalid)
                    this.partialFiles.add(file);
                else
                    this.partialFiles.delete(file);
                this.hasBacklog ||= result.backlog && !excluded && !context.identityInvalid;
                this.progress += result.scannedBytes;
            }
            catch {
                this.reader.forget(file);
                this.partialFiles.delete(file);
                this.db.prepare(`INSERT INTO conversation_cursors(file,coverage) VALUES (?,'source_unavailable')
          ON CONFLICT(file) DO UPDATE SET coverage='source_unavailable'`).run(file);
            }
        }
        return count;
    }
}
