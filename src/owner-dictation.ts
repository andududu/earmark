import { ownerCredentialShaped } from "./owner-conversation.js";
import type { TrustedInternalActor } from "./trusted-internal-actor.js";
import type { DB } from "./db.js";
import { agentOriginText } from "./owner-input.js";
import { parseReply } from "./chat-reply.js";
export type DictationMode = "off" | "dry_run" | "on";
export type DictationKind = "ledger" | "resident_request";
export type DictationStatus = "pending" | "cleaned" | "unchanged" | "timeout" | "error" | "rejected" | "skipped";
export interface DictationCleanupConfig {
    mode: DictationMode;
    glossaryPath: string | null;
    timeoutMs: number;
    cleanerUrl: string | null;
}
export const DICTATION_DEFAULTS: DictationCleanupConfig = { mode: "off", glossaryPath: null, timeoutMs: 2500, cleanerUrl: null };
export const MAX_SEGMENTS = 20;
export const MAX_DICTATED_CHARS = 16000;
export const MAX_IN_FLIGHT = 2;
const MAX_EDITS = 50, MAX_EDIT_CHARS = 200, MAX_META_CHARS = 120;
export function dictationCleanupConfig(raw: unknown): DictationCleanupConfig {
    const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const mode = r.mode === "dry_run" || r.mode === "on" ? r.mode : "off";
    const text = (v: unknown) => typeof v === "string" && v.trim() && v.length <= 1024 ? v.trim() : null;
    const t = r.timeoutMs;
    const timeoutMs = typeof t === "number" && Number.isFinite(t) && t >= 100 && t <= 10000 ? Math.floor(t) : DICTATION_DEFAULTS.timeoutMs;
    return { mode, glossaryPath: text(r.glossaryPath), timeoutMs, cleanerUrl: text(r.cleanerUrl) };
}
export interface DictationSegment {
    start: number;
    end: number;
    text: string;
}
export function parseDictationClaim(raw: unknown, body: string): DictationSegment[] | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const segments = (raw as Record<string, unknown>).segments;
    if (!Array.isArray(segments) || segments.length < 1 || segments.length > MAX_SEGMENTS)
        return null;
    const out: DictationSegment[] = [];
    const reply = parseReply(body);
    let last = reply ? body.length - reply.body.length : 0, total = 0;
    for (const s of segments) {
        if (!s || typeof s !== "object" || Array.isArray(s))
            return null;
        const { start, end, text } = s as Record<string, unknown>;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || typeof text !== "string")
            return null;
        const a = start as number, b = end as number;
        if (a < last || b <= a || b > body.length || b - a !== text.length || body.slice(a, b) !== text || !text.trim())
            return null;
        if (splitsPair(body, a) || splitsPair(body, b))
            return null;
        total += text.length;
        if (total > MAX_DICTATED_CHARS)
            return null;
        out.push({ start: a, end: b, text });
        last = b;
    }
    return out;
}
function splitsPair(s: string, i: number): boolean {
    if (i <= 0 || i >= s.length)
        return false;
    const hi = s.charCodeAt(i - 1), lo = s.charCodeAt(i);
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}
export interface DictationMeta {
    model?: string;
    prompt_rev?: string;
    glossary_rev?: string;
    edits?: Array<{
        from: string;
        to: string;
    }>;
}
export interface DictationCleanContext {
    kind: DictationKind | "hold_to_dictate";
    messageId: number;
    signal: AbortSignal;
    config: DictationCleanupConfig;
    meta: DictationMeta;
}
export type DictationCleaner = (segments: string[], ctx: DictationCleanContext) => Promise<string[] | null>;
interface Settings {
    config: () => DictationCleanupConfig;
    cleaner?: DictationCleaner;
}
const settings = new WeakMap<DB, Settings>();
let defaultCleaner: DictationCleaner | null = null;
const inFlight = new WeakMap<DB, number>();
export function setDictationCleaner(cleaner: DictationCleaner | null): void { defaultCleaner = cleaner; }
export const currentDictationCleaner = (): DictationCleaner | null => defaultCleaner;
export function configureOwnerDictation(db: DB, s: {
    config: () => unknown;
    cleaner?: DictationCleaner;
}, wake?: (db: DB, id: number, explicit: boolean) => void): void {
    ensureOwnerDictationSchema(db);
    settings.set(db, { config: () => dictationCleanupConfig(s.config()), cleaner: s.cleaner });
    const stale = db.prepare("SELECT message_id,kind,wake_held FROM owner_dictation WHERE status='pending'").all() as Array<{
        message_id: number;
        kind: string;
        wake_held: number;
    }>;
    for (const row of stale) {
        db.prepare("UPDATE owner_dictation SET status='timeout',reason='restart',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE message_id=? AND status='pending'").run(row.message_id);
        if (row.wake_held && wake)
            try {
                wake(db, row.message_id, row.wake_held === 2);
            }
            catch (e) {
                console.error("earmark dictation: held wake after restart failed:", (e as Error).message);
            }
    }
}
export function dictationConfig(db: DB): DictationCleanupConfig {
    return settings.get(db)?.config() ?? DICTATION_DEFAULTS;
}
export function ensureOwnerDictationSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_dictation (
    message_id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('ledger','resident_request','for_you_answer')),
    mode TEXT NOT NULL CHECK (mode IN ('dry_run','on')),
    raw_body TEXT NOT NULL,
    cleaned_body TEXT,
    edits_json TEXT NOT NULL DEFAULT '[]',
    spans_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','cleaned','unchanged','timeout','error','rejected','skipped')),
    reason TEXT,
    wake_held INTEGER NOT NULL DEFAULT 0,
    model TEXT, prompt_rev TEXT, glossary_rev TEXT, ms INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
}
export type WakeHold = 0 | 1 | 2;
export function recordDictation(db: DB, messageId: number, kind: DictationKind, rawBody: string, claim: unknown, holdWake: WakeHold, clientBody: string = rawBody): PendingDictation | null {
    const config = dictationConfig(db);
    if (config.mode === "off" || !Number.isSafeInteger(messageId) || !rawBody.startsWith(clientBody))
        return null;
    const segments = parseDictationClaim(claim, clientBody);
    if (!segments)
        return null;
    ensureOwnerDictationSchema(db);
    const info = db.prepare(`INSERT OR IGNORE INTO owner_dictation(message_id,kind,mode,raw_body,spans_json,status,wake_held)
    VALUES (?,?,?,?,?,'pending',?)`).run(messageId, kind, config.mode, rawBody, JSON.stringify(segments.map(s => ({ start: s.start, end: s.end }))), holdWake);
    return info.changes ? { messageId, kind, rawBody, segments, holdWake, config } : null;
}
export interface PendingDictation {
    messageId: number;
    kind: DictationKind;
    rawBody: string;
    segments: DictationSegment[];
    holdWake: WakeHold;
    config: DictationCleanupConfig;
}
const bounded = (v: unknown) => typeof v === "string" && v.length && v.length <= MAX_META_CHARS ? v : null;
export function startDictationCleanup(db: DB, p: PendingDictation, releaseWake: () => void): Promise<void> {
    let released = false;
    const release = () => {
        if (released || !p.holdWake)
            return;
        released = true;
        try {
            db.prepare("UPDATE owner_dictation SET wake_held=0 WHERE message_id=?").run(p.messageId);
            releaseWake();
        }
        catch (e) {
            console.error("earmark dictation: held wake failed:", (e as Error).message);
        }
    };
    const settle = (status: DictationStatus, reason: string | null, extra: {
        cleaned?: string;
        edits?: unknown[];
        meta?: DictationMeta;
        ms?: number;
        spans?: unknown[];
    } = {}) => {
        try {
            db.prepare(`UPDATE owner_dictation SET status=?,reason=?,cleaned_body=?,edits_json=?,spans_json=COALESCE(?,spans_json),
          model=?,prompt_rev=?,glossary_rev=?,ms=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE message_id=? AND status='pending'`)
                .run(status, reason, extra.cleaned ?? null, JSON.stringify(extra.edits ?? []), extra.spans ? JSON.stringify(extra.spans) : null, bounded(extra.meta?.model), bounded(extra.meta?.prompt_rev), bounded(extra.meta?.glossary_rev), extra.ms ?? null, p.messageId);
        }
        catch (e) {
            console.error("earmark dictation: could not store a result:", (e as Error).message);
        }
    };
    const cleaner = settings.get(db)?.cleaner ?? defaultCleaner;
    if (!cleaner) {
        settle("error", "no_cleaner");
        release();
        return Promise.resolve();
    }
    const running = inFlight.get(db) ?? 0;
    if (running >= MAX_IN_FLIGHT) {
        settle("skipped", "busy");
        release();
        return Promise.resolve();
    }
    inFlight.set(db, running + 1);
    const controller = new AbortController(), meta: DictationMeta = {}, started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), p.config.timeoutMs); timer.unref?.(); });
    const call = Promise.resolve().then(() => cleaner(p.segments.map(s => s.text), { kind: p.kind, messageId: p.messageId, signal: controller.signal, config: p.config, meta }));
    return Promise.race([call, deadline]).then(result => {
        if (result === "timeout") {
            controller.abort();
            settle("timeout", null, { meta, ms: Date.now() - started });
            return;
        }
        store(result);
    }, () => settle("error", "cleaner_failed", { meta, ms: Date.now() - started })).finally(() => {
        clearTimeout(timer);
        inFlight.set(db, Math.max(0, (inFlight.get(db) ?? 1) - 1));
        release();
    });
    function store(result: string[] | null) {
        const ms = Date.now() - started;
        if (result === null)
            return settle("error", "cleaner_null", { meta, ms });
        if (!Array.isArray(result) || result.length !== p.segments.length || result.some(s => typeof s !== "string"))
            return settle("error", "invalid_output", { meta, ms });
        for (let i = 0; i < result.length; i++) {
            const raw = p.segments[i].text, out = result[i];
            if (!out.trim() || out.length > raw.length * 1.5 + 40 || (out.match(/\n/g)?.length ?? 0) > (raw.match(/\n/g)?.length ?? 0))
                return settle("rejected", "rejected_shape", { meta, ms });
        }
        let cleaned = "", at = 0;
        const spans: Array<{
            start: number;
            end: number;
            cleaned_start: number;
            cleaned_end: number;
        }> = [];
        p.segments.forEach((s, i) => {
            cleaned += p.rawBody.slice(at, s.start);
            const cs = cleaned.length;
            cleaned += result[i];
            spans.push({ start: s.start, end: s.end, cleaned_start: cs, cleaned_end: cleaned.length });
            at = s.end;
        });
        cleaned += p.rawBody.slice(at);
        if (cleaned.length > MAX_DICTATED_CHARS)
            return settle("rejected", "rejected_length", { meta, ms });
        if (cleaned === p.rawBody)
            return settle("unchanged", null, { meta, ms, spans });
        if (agentOriginText(cleaned) && !agentOriginText(p.rawBody))
            return settle("rejected", "rejected_guard", { meta, ms });
        const edits = validEdits(meta.edits) ?? p.segments.flatMap((s, i) => s.text === result[i] ? [] :
            [{ from: s.text.slice(0, MAX_EDIT_CHARS), to: result[i].slice(0, MAX_EDIT_CHARS) }]).slice(0, MAX_EDITS);
        settle("cleaned", null, { cleaned, edits, meta, ms, spans });
    }
}
function validEdits(v: unknown): Array<{
    from: string;
    to: string;
}> | null {
    if (!Array.isArray(v) || v.length > MAX_EDITS)
        return null;
    const out: Array<{
        from: string;
        to: string;
    }> = [];
    for (const e of v) {
        if (!e || typeof e !== "object")
            return null;
        const { from, to } = e as Record<string, unknown>;
        if (typeof from !== "string" || typeof to !== "string" || from.length > MAX_EDIT_CHARS || to.length > MAX_EDIT_CHARS)
            return null;
        out.push({ from, to });
    }
    return out;
}
export type DictationViewer = "owner" | "resident" | "agent" | TrustedInternalActor;
export interface DictationView {
    status: DictationStatus;
    cleaned: string | null;
    edits: Array<{
        from: string;
        to: string;
    }>;
    mode?: DictationMode;
    actor?: TrustedInternalActor;
}
export function dictationView(db: DB, messageId: number, viewer: DictationViewer): DictationView | undefined {
    return dictationViews(db, [messageId], viewer).get(messageId);
}
export function dictationViews(db: DB, messageIds: number[], viewer: DictationViewer): Map<number, DictationView> {
    const out = new Map<number, DictationView>();
    const config = dictationConfig(db);
    const ids = messageIds.filter(id => Number.isSafeInteger(id));
    if (config.mode === "off" || !ids.length)
        return out;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_dictation'").get())
        return out;
    const actor = typeof viewer === "object" && viewer.kind === "internal" ? viewer : undefined;
    const privileged = viewer === "owner" || viewer === "resident" || !!actor;
    if (!privileged && config.mode !== "on")
        return out;
    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db.prepare(`SELECT message_id,mode,status,cleaned_body,edits_json FROM owner_dictation
      WHERE message_id IN (${chunk.map(() => "?").join(",")})${privileged ? "" : " AND mode='on'"}`).all(...chunk) as Array<Record<string, any>>;
        for (const row of rows) {
            let edits: Array<{
                from: string;
                to: string;
            }> = [];
            try {
                edits = validEdits(JSON.parse(row.edits_json)) ?? [];
            }
            catch { }
            if (viewer !== "owner" && viewer !== "resident" &&
                (ownerCredentialShaped(row.cleaned_body ?? "") || edits.some(edit => ownerCredentialShaped(edit.from) || ownerCredentialShaped(edit.to))))
                continue;
            const status = row.status as DictationStatus;
            out.set(row.message_id, { status, cleaned: status === "cleaned" ? row.cleaned_body : null, edits: status === "cleaned" ? edits : [],
                ...(privileged ? { mode: row.mode as DictationMode } : {}), ...(actor ? { actor } : {}) });
        }
    }
    return out;
}
