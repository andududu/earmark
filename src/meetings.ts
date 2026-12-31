import { MeetingRetries, type RecordingRetry } from "./meeting-retry.js";
import type { RefusedRecording } from "./meeting-refusals.js";
import { MeetingRefusals } from "./meeting-refusals.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import type { DictationKey } from "./dictation.js";
import { ELEVEN_HOST } from "./resident-call-audio-eleven.js";
import type { KnowledgeStore } from "./knowledge.js";
import { recordMessage } from "./team-space.js";
import { DICTATION_SOCKET, DictationError } from "./dictation.js";
import { liveLanguages } from "./meeting-live-stream.js";
import { liveWithoutEcho, withoutEcho, withoutEchoText } from "./meeting-echo.js";
const MB = 1024 * 1024;
export interface MeetingsConfig {
    enabled: boolean;
    maxSeconds: number;
    retainAudioHours: number;
    maxMeetingBytes: number;
    sttModel: string;
    wikiNotes: boolean;
    liveTranscript: boolean;
    notesFromAssistant: boolean;
    languages: string[];
}
export const MEETINGS_DEFAULTS: MeetingsConfig = { enabled: false, maxSeconds: 3 * 3600, retainAudioHours: 24, maxMeetingBytes: 1024 * MB, sttModel: "scribe_v2", wikiNotes: false, liveTranscript: false, notesFromAssistant: false, languages: [] };
export function meetingsConfig(raw: unknown): MeetingsConfig {
    const d = MEETINGS_DEFAULTS;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return { ...d, languages: [] };
    const r = raw as Record<string, unknown>;
    const int = (v: unknown, min: number, max: number, fallback: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? v as number : fallback;
    return { enabled: r.enabled === true, maxSeconds: int(r.maxSeconds, 60, 6 * 3600, d.maxSeconds),
        retainAudioHours: int(r.retainAudioHours, 0, 24 * 30, d.retainAudioHours),
        maxMeetingBytes: int(r.maxMeetingBytes, MB, 4096 * MB, d.maxMeetingBytes),
        sttModel: typeof r.sttModel === "string" && /^[a-z0-9_]{3,40}$/.test(r.sttModel) ? r.sttModel : d.sttModel,
        wikiNotes: r.wikiNotes === true, liveTranscript: r.liveTranscript === true, notesFromAssistant: r.notesFromAssistant === true, languages: liveLanguages(r.languages) };
}
export const TRACKS = ["me", "others"] as const;
export type Track = typeof TRACKS[number];
export const MEETING_RATE = 16000;
export const MEETING_LIVE_MODEL = "scribe_v3_live";
export const CHUNK_MAX_BYTES = 120 * MEETING_RATE * 2;
export const MAX_CHUNKS = 6 * 3600 / 5;
export const START_TTL_MS = 60000;
const STARTING_GRACE_MS = 3 * 60000;
const SILENT_DEVICE_MS = 6 * 3600000;
const LIVE_WITHIN_MS = 60000;
const FAILED_AUDIO_DAYS = 7;
const LIVE_QUEUE_MAX = 64;
export const MY_NOTES_MAX = 20000;
export const LIVE_TOKENS_PER_MEETING = 80;
const PARTIAL_FRESH_MS = 15000;
const PARTIAL_ECHO_MS = 15000;
const LIVE_TEXT_MAX = 4000;
const STREAM_QUIET_MS = 120000;
const STT_TIMEOUT_MS = 30 * 60000, STT_MAX_RESPONSE = 64 * MB;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STOP_REASONS = ["user", "signal", "max_seconds", "sleep", "logout", "error", "remote"];
const ACTIVE = "('requested','starting','recording')";
export type MeetingStatus = "requested" | "starting" | "recording" | "uploading" | "transcribing" | "done" | "failed" | "expired" | "declined";
export interface MeetingRow {
    id: string;
    machine: string;
    title: string;
    status: MeetingStatus;
    origin: "menu" | "owner" | "assistant";
    owner_ref: string | null;
    requested_at: string;
    claim_deadline: string | null;
    claimed_at: string | null;
    started_at: string | null;
    stopped_at: string | null;
    stop_requested_at: string | null;
    stop_reason: string | null;
    last_seen_at: string | null;
    chunks: number;
    audio_bytes: number;
    audio_deleted_at: string | null;
    transcribed_at: string | null;
    stt_model: string | null;
    error: string | null;
}
export interface MeetingSegment {
    seq: number;
    channel: Track;
    speaker: string | null;
    start_ms: number;
    end_ms: number;
    text: string;
}
export interface SttWord {
    text: string;
    start: number;
    end: number;
    speaker: string | null;
    type: string;
}
export type Transcriber = (track: Track, file: string, model: string) => Promise<SttWord[]>;
export class MeetingSttError extends Error {
    constructor(readonly reason: string) { super(reason); this.name = "MeetingSttError"; }
}
export function ensureMeetingsSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY, machine TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('requested','starting','recording','uploading','transcribing','done','failed','expired','declined')),
    origin TEXT NOT NULL CHECK (origin IN ('menu','owner','assistant')), owner_ref TEXT,
    requested_at TEXT NOT NULL, claim_deadline TEXT, claimed_at TEXT, started_at TEXT, stopped_at TEXT,
    stop_requested_at TEXT, stop_reason TEXT, last_seen_at TEXT,
    chunks INTEGER NOT NULL DEFAULT 0, audio_bytes INTEGER NOT NULL DEFAULT 0, audio_deleted_at TEXT,
    transcribed_at TEXT, stt_model TEXT, error TEXT);
  CREATE INDEX IF NOT EXISTS meetings_machine_status ON meetings(machine, status);
  CREATE TABLE IF NOT EXISTS meeting_chunks (
    meeting_id TEXT NOT NULL, track TEXT NOT NULL CHECK (track IN ('me','others')), seq INTEGER NOT NULL,
    bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (meeting_id, track, seq));
  CREATE TABLE IF NOT EXISTS meeting_segments (
    meeting_id TEXT NOT NULL, seq INTEGER NOT NULL, channel TEXT NOT NULL CHECK (channel IN ('me','others')),
    speaker TEXT, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (meeting_id, seq));
  CREATE TABLE IF NOT EXISTS meeting_notes (
    meeting_id TEXT PRIMARY KEY, summary TEXT NOT NULL, decisions_json TEXT NOT NULL, actions_json TEXT NOT NULL,
    author TEXT NOT NULL, wiki_path TEXT, wiki_version TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meeting_live_pieces (
    meeting_id TEXT NOT NULL, track TEXT NOT NULL CHECK (track IN ('me','others')), seq INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('done','silent','failed','dropped')), error TEXT, at TEXT NOT NULL, PRIMARY KEY (meeting_id, track, seq));
  CREATE TABLE IF NOT EXISTS meeting_live_segments (
    meeting_id TEXT NOT NULL, track TEXT NOT NULL CHECK (track IN ('me','others')), seq INTEGER NOT NULL, idx INTEGER NOT NULL,
    speaker TEXT, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (meeting_id, track, seq, idx));
  CREATE TABLE IF NOT EXISTS meeting_my_notes (meeting_id TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meeting_summary_asks (meeting_id TEXT PRIMARY KEY, message_id INTEGER NOT NULL, to_handle TEXT NOT NULL, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meeting_live_streams (meeting_id TEXT PRIMARY KEY, tokens INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL)`);
}
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const clean = (v: unknown, max: number): string => Array.from((typeof v === "string" ? v : "").replace(CONTROL, " ").replace(/\s+/g, " ").trim()).slice(0, max).join("");
const cleanLines = (v: string): string => v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
export function buildSegments(tracks: Partial<Record<Track, SttWord[]>>): MeetingSegment[] {
    const out: Omit<MeetingSegment, "seq">[] = [];
    for (const channel of TRACKS) {
        let cur: {
            speaker: string | null;
            start: number;
            end: number;
            text: string;
            lastWord: boolean;
        } | null = null;
        const flush = () => { if (cur && cur.text.trim())
            out.push({ channel, speaker: cur.speaker, start_ms: Math.round(cur.start * 1000), end_ms: Math.round(cur.end * 1000), text: cur.text.replace(/\s+/g, " ").trim() }); cur = null; };
        for (const w of tracks[channel] ?? []) {
            if (w.type === "spacing") {
                if (cur) {
                    cur.text += w.text;
                    cur.lastWord = false;
                }
                continue;
            }
            if (w.type !== "word")
                continue;
            if (cur && (cur.speaker !== w.speaker || w.start - cur.end > 1.2 || w.end - cur.start > 30))
                flush();
            if (!cur)
                cur = { speaker: w.speaker, start: w.start, end: w.end, text: "", lastWord: false };
            cur.text += (cur.lastWord ? " " : "") + w.text;
            cur.lastWord = true;
            cur.end = Math.max(cur.end, w.end);
        }
        flush();
    }
    out.sort((a, b) => a.start_ms - b.start_ms || (a.channel === b.channel ? 0 : a.channel === "me" ? -1 : 1));
    return out.map((s, i) => ({ seq: i + 1, ...s }));
}
export function elevenTranscriber(key: DictationKey, fetcher: typeof fetch = fetch): Transcriber {
    return async (track, file, model) => {
        let secret: string;
        try {
            secret = (await key.open()).trim();
        }
        catch {
            throw new MeetingSttError("eleven_key_unavailable");
        }
        if (!secret)
            throw new MeetingSttError("eleven_key_unavailable");
        const form = new FormData();
        form.set("model_id", model);
        form.set("file_format", "pcm_s16le_16");
        form.set("timestamps_granularity", "word");
        form.set("tag_audio_events", "false");
        if (track === "others")
            form.set("diarize", "true");
        form.set("file", await fs.openAsBlob(file), `${track}.pcm`);
        let response: Response;
        try {
            response = await fetcher(`${ELEVEN_HOST}/v1/speech-to-text`, { method: "POST", redirect: "error", body: form,
                signal: AbortSignal.timeout(STT_TIMEOUT_MS), headers: { "xi-api-key": secret, accept: "application/json" } });
        }
        catch {
            throw new MeetingSttError("eleven_unreachable");
        }
        if (response.status === 401 || response.status === 403)
            throw new MeetingSttError("eleven_unauthorized");
        if (response.status === 429)
            throw new MeetingSttError("eleven_rate_limited");
        if (response.status === 402)
            throw new MeetingSttError("eleven_quota");
        if (!response.ok)
            throw new MeetingSttError(`eleven_http_${response.status}`);
        let text: string;
        try {
            text = await response.text();
        }
        catch {
            throw new MeetingSttError("eleven_unreachable");
        }
        if (text.length > STT_MAX_RESPONSE)
            throw new MeetingSttError("eleven_response_too_large");
        let body: any;
        try {
            body = JSON.parse(text);
        }
        catch {
            throw new MeetingSttError("eleven_bad_response");
        }
        if (!body || !Array.isArray(body.words))
            throw new MeetingSttError("eleven_bad_response");
        const words: SttWord[] = [];
        for (const w of body.words) {
            if (!w || typeof w.text !== "string" || typeof w.type !== "string")
                continue;
            const start = Number(w.start), end = Number(w.end);
            if (w.type === "word" && (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start))
                continue;
            words.push({ text: w.text.slice(0, 200), type: w.type, start: Number.isFinite(start) ? start : 0, end: Number.isFinite(end) ? end : 0,
                speaker: typeof w.speaker_id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(w.speaker_id) ? w.speaker_id : null });
        }
        return words;
    };
}
export const meetingSttMessage = (reason: string): string => ({
    eleven_key_unavailable: "The ElevenLabs key is not saved or cannot be opened on the hub.",
    eleven_unauthorized: "ElevenLabs refused the saved key.",
    eleven_rate_limited: "ElevenLabs is rate limiting transcription.",
    eleven_quota: "The ElevenLabs account has no quota left.",
    eleven_unreachable: "ElevenLabs could not be reached.",
} as Record<string, string>)[reason] ?? `ElevenLabs transcription failed (${reason}).`;
export interface MeetingsOptions {
    dir: string;
    config: () => MeetingsConfig;
    recordingDevices: () => string[];
    transcriber: Transcriber | null;
    realtimeToken?: (() => Promise<string>) | null;
    now?: () => number;
    refusalMonotonic?: () => number;
    log?: (line: string) => void;
}
type Result<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    status: 400 | 404 | 409 | 413 | 503;
    error: string;
    extra?: Record<string, unknown>;
};
const fail = (status: 400 | 404 | 409 | 413 | 503, error: string, extra?: Record<string, unknown>): Result<never> => ({ ok: false, status, error, extra });
interface LiveJob {
    id: string;
    track: Track;
    seq: number;
    offsetMs: number;
}
export class Meetings {
    readonly refusals: MeetingRefusals;
    private readonly recordingRetries: MeetingRetries;
    private readonly inFlight = new Set<string>();
    private readonly liveQueue: LiveJob[] = [];
    private readonly partials = new Map<string, {
        text: string;
        at: number;
    }>();
    private liveRunning: Promise<void> | null = null;
    constructor(private readonly db: DB, private readonly o: MeetingsOptions) {
        ensureMeetingsSchema(db);
        this.refusals = new MeetingRefusals(db, o.now, o.refusalMonotonic, (_machine, id) => this.enabled() && !this.row(id), r => this.refreshRecordingRetry(r), r => this.discardUnacceptedRetry(r));
        this.recordingRetries = new MeetingRetries(db, () => this.enabled(), () => this.o.config().maxMeetingBytes, r => this.prepareRecordingRetry(r), o.refusalMonotonic);
        db.prepare("UPDATE meetings SET status='failed', error=? WHERE status='transcribing'").run("Transcription was interrupted by a hub restart. Retry it.");
    }
    private holdsRecordingAudio(meeting: MeetingRow): boolean {
        if (meeting.audio_deleted_at || meeting.audio_bytes <= 0)
            return false;
        const pieces = this.db.prepare("SELECT track,seq,bytes FROM meeting_chunks WHERE meeting_id=?").all(meeting.id) as {
            track: string;
            seq: number;
            bytes: number;
        }[];
        if (!pieces.length)
            return false;
        return pieces.every(piece => {
            try {
                const file = path.join(this.dirOf(meeting.id), `${piece.track}-${String(piece.seq).padStart(6, "0")}.pcm`);
                const stat = fs.lstatSync(file);
                return stat.isFile() && piece.bytes > 0 && stat.size === piece.bytes;
            }
            catch {
                return false;
            }
        });
    }
    private refreshRecordingRetry(r: RefusedRecording): void {
        const meeting = r.retry_id ? this.row(r.retry_id) : null;
        r.retry_transcribed = meeting?.machine === r.machine && meeting.status === "done";
        const expired = r.choice === "delete" && ["timeout", "unseen_timeout"].includes(r.delete_reason ?? "") && !r.applied;
        if (!r.retry_uploaded || (r.choice === "delete" && !expired))
            return;
        const held = meeting?.machine === r.machine && ["done", "transcribing", "failed"].includes(meeting.status) && this.holdsRecordingAudio(meeting);
        if (held)
            return;
        const loss = randomUUID();
        this.db.prepare("UPDATE meeting_refusals SET retry_uploaded=0,retry_accepted=0,retry_missing=1,retry_loss_id=?,retry_loss_seen=0,choice=?,delete_reason=? WHERE machine=? AND id=?")
            .run(loss, expired ? "pending" : r.choice, expired ? null : r.delete_reason, r.machine, r.id);
        Object.assign(r, { retry_uploaded: 0, retry_accepted: 0, retry_missing: 1, retry_loss_id: loss, retry_loss_seen: 0, ...(expired ? { choice: "pending" as const, delete_reason: null } : {}) });
        this.recordingRetries.deferAfterLoss(r);
    }
    private discardUnacceptedRetry(r: RefusedRecording): void {
        if (!r.retry_id || r.retry_accepted)
            return;
        const meeting = this.row(r.retry_id);
        if (!meeting || meeting.machine !== r.machine || meeting.owner_ref !== `refused:${r.id}` || meeting.status === "done" || this.inFlight.has(meeting.id))
            return;
        try {
            fs.rmSync(this.dirOf(meeting.id), { recursive: true, force: true });
        }
        catch {
            this.o.log?.("meetings: incomplete retry cleanup will be tried again");
            return;
        }
        this.db.transaction(() => {
            for (const table of ["meeting_segments", "meeting_chunks", "meeting_notes", "meeting_live_segments", "meeting_live_pieces", "meeting_my_notes", "meeting_summary_asks", "meeting_live_streams"])
                this.db.prepare(`DELETE FROM ${table} WHERE meeting_id=?`).run(meeting.id);
            this.db.prepare("DELETE FROM meetings WHERE id=?").run(meeting.id);
        })();
    }
    refused(machine: string, b: Record<string, unknown>): (RefusedRecording & {
        retry?: RecordingRetry;
    }) | null {
        this.sweep();
        const r = this.refusals.report(machine, b);
        if (!r || b.retry_protocol !== 1)
            return r;
        const retry = this.recordingRetries.consider(r, b);
        return { ...this.refusals.status(machine, r.id)!, retry };
    }
    private prepareRecordingRetry(r: RefusedRecording): boolean {
        if (!r.retry_id || !this.enabled())
            return false;
        const ownerRef = `refused:${r.id}`;
        let existing = this.row(r.retry_id);
        const original = this.row(r.id);
        if (!r.partial_only && original?.machine === r.machine && ["done", "transcribing"].includes(original.status)) {
            this.db.prepare("UPDATE meeting_refusals SET retry_id=? WHERE machine=? AND id=?").run(original.id, r.machine, r.id);
            if (this.holdsRecordingAudio(original))
                this.db.prepare("UPDATE meeting_refusals SET retry_uploaded=1,retry_accepted=1,retry_missing=0,retry_loss_id=NULL,retry_loss_seen=0,retry_id=? WHERE machine=? AND id=?").run(original.id, r.machine, r.id);
            return false;
        }
        if (!existing && !r.partial_only && (!original || original.machine === r.machine)) {
            r.retry_id = r.id;
            existing = original;
            this.db.prepare("UPDATE meeting_refusals SET retry_id=? WHERE machine=? AND id=?").run(r.id, r.machine, r.id);
        }
        if (existing && (existing.machine !== r.machine || (r.retry_id !== r.id && existing.owner_ref !== ownerRef)))
            return false;
        if (existing && ["done", "transcribing"].includes(existing.status)) {
            if (this.holdsRecordingAudio(existing))
                this.db.prepare("UPDATE meeting_refusals SET retry_uploaded=1,retry_accepted=1,retry_missing=0,retry_loss_id=NULL,retry_loss_seen=0 WHERE machine=? AND id=?").run(r.machine, r.id);
            return false;
        }
        if (existing && this.inFlight.has(existing.id))
            return false;
        if (!existing)
            this.db.prepare(`INSERT INTO meetings(id,machine,title,status,origin,owner_ref,requested_at,started_at,stopped_at,last_seen_at)
      VALUES(?,?,?,'uploading','menu',?,?,?,?,?)`).run(r.retry_id, r.machine, r.partial_only ? "Recovered recording ending" : "Recovered recording", ownerRef, this.iso(), r.recorded_at, new Date(Date.parse(r.recorded_at) + r.duration_ms).toISOString(), this.iso());
        else {
            if (existing.audio_deleted_at || (existing.status === "failed" && !this.holdsRecordingAudio(existing))) {
                this.db.prepare("DELETE FROM meeting_chunks WHERE meeting_id=?").run(r.retry_id);
                this.db.prepare("UPDATE meetings SET audio_bytes=0,chunks=0 WHERE id=?").run(r.retry_id);
            }
            this.db.prepare("UPDATE meetings SET status='uploading',audio_deleted_at=NULL,error=NULL,last_seen_at=? WHERE id=?").run(this.iso(), r.retry_id);
        }
        return true;
    }
    private recordingRetryGuard(machine: string, target: string): Result<never> | null {
        const link = this.db.prepare("SELECT machine,id FROM meeting_refusals WHERE machine=? AND retry_id=?").get(machine, target) as {
            machine: string;
            id: string;
        } | undefined;
        if (!link)
            return null;
        const r = this.refusals.status(link.machine, link.id)!;
        if (machine !== r.machine || r.choice === "delete" || r.retry_removed || r.retry_error)
            return fail(409, "This local recording is no longer awaiting upload.");
        if (!this.enabled())
            return fail(503, "Meeting notetaking is off on this hub.");
        return null;
    }
    private now(): number { return this.o.now?.() ?? Date.now(); }
    private iso(ms = this.now()): string { return new Date(ms).toISOString(); }
    private dirOf(id: string): string { return path.join(this.o.dir, id); }
    enabled(): boolean { return this.o.config().enabled; }
    row(id: string): MeetingRow | null {
        return UUID.test(id) ? (this.db.prepare("SELECT * FROM meetings WHERE id=?").get(id) as MeetingRow | undefined) ?? null : null;
    }
    view(r: MeetingRow) {
        const live = r.status === "recording" && !!r.last_seen_at && this.now() - Date.parse(r.last_seen_at) <= LIVE_WITHIN_MS;
        return { ...r, live };
    }
    list(activeOnly: boolean, limit = 50) {
        this.sweep();
        const rows = this.db.prepare(`SELECT * FROM meetings ${activeOnly ? `WHERE status IN ${ACTIVE}` : ""} ORDER BY requested_at DESC LIMIT ?`).all(limit) as MeetingRow[];
        return rows.map(r => this.view(r));
    }
    detail(id: string) {
        const r = this.row(id);
        if (!r)
            return null;
        const notes = this.db.prepare("SELECT summary,decisions_json,actions_json,author,wiki_path,updated_at FROM meeting_notes WHERE meeting_id=?").get(id) as {
            summary: string;
            decisions_json: string;
            actions_json: string;
            author: string;
            wiki_path: string | null;
            updated_at: string;
        } | undefined;
        const mine = this.db.prepare("SELECT text,updated_at FROM meeting_my_notes WHERE meeting_id=?").get(id) as {
            text: string;
            updated_at: string;
        } | undefined;
        return { meeting: this.view(r),
            segments: this.db.prepare("SELECT seq,channel,speaker,start_ms,end_ms,text FROM meeting_segments WHERE meeting_id=? ORDER BY seq").all(id) as MeetingSegment[],
            notes: notes ? { summary: notes.summary, decisions: JSON.parse(notes.decisions_json) as string[], action_items: JSON.parse(notes.actions_json) as string[],
                author: notes.author, wiki_path: notes.wiki_path, updated_at: notes.updated_at } : null,
            my_notes: mine ? { text: mine.text, updated_at: mine.updated_at } : null,
            live: this.live(id) };
    }
    live(id: string) {
        const stored = this.db.prepare("SELECT track,start_ms,end_ms,text FROM meeting_live_segments WHERE meeting_id=? ORDER BY start_ms, CASE track WHEN 'me' THEN 0 ELSE 1 END, seq, idx").all(id) as {
            track: Track;
            start_ms: number;
            end_ms: number;
            text: string;
        }[];
        const rows = liveWithoutEcho(stored);
        const counts = { done: 0, silent: 0, failed: 0, dropped: 0 } as Record<string, number>;
        for (const c of this.db.prepare("SELECT state, COUNT(*) AS n FROM meeting_live_pieces WHERE meeting_id=? GROUP BY state").all(id) as {
            state: string;
            n: number;
        }[])
            counts[c.state] = c.n;
        const last = this.db.prepare("SELECT error FROM meeting_live_pieces WHERE meeting_id=? AND state='failed' ORDER BY at DESC LIMIT 1").get(id) as {
            error: string | null;
        } | undefined;
        const partial: Partial<Record<Track, string>> = {};
        for (const t of TRACKS) {
            const p = this.partials.get(`${id}:${t}`);
            if (p && this.now() - p.at <= PARTIAL_FRESH_MS && p.text)
                partial[t] = p.text;
        }
        if (partial.me) {
            const latest = Math.max(0, ...stored.slice(-40).map(s => s.end_ms));
            const call = stored.slice(-40).filter(s => s.track === "others" && s.end_ms >= latest - PARTIAL_ECHO_MS).map(s => s.text);
            const text = withoutEchoText(partial.me, [...call, partial.others ?? ""].join(" "));
            if (text)
                partial.me = text;
            else
                delete partial.me;
        }
        return { segments: rows.map((s, i) => ({ seq: i + 1, channel: s.track, speaker: null, start_ms: s.start_ms, end_ms: s.end_ms, text: s.text })) as MeetingSegment[],
            pieces: { ...counts, waiting: this.liveQueue.filter(j => j.id === id).length }, last_error: last?.error ?? null,
            mode: this.streaming(id) ? "stream" as const : stored.length || Object.values(counts).some(Boolean) ? "pieces" as const : null, partial };
    }
    sweep(): void {
        const now = this.now();
        this.db.prepare("UPDATE meetings SET status='expired', error='The Mac did not pick the start up in time.' WHERE status='requested' AND claim_deadline<=?").run(this.iso(now));
        this.db.prepare("UPDATE meetings SET status='failed', error='The Mac did not start the recorder.' WHERE status='starting' AND claimed_at<=?").run(this.iso(now - STARTING_GRACE_MS));
        this.db.prepare("UPDATE meetings SET status='failed', stopped_at=COALESCE(stopped_at,last_seen_at), error='The Mac stopped reporting.' WHERE status IN ('recording','uploading') AND COALESCE(last_seen_at,started_at,requested_at)<=?")
            .run(this.iso(now - SILENT_DEVICE_MS));
        const retain = this.o.config().retainAudioHours * 3600000;
        const stale = this.db.prepare(`SELECT id FROM meetings WHERE audio_deleted_at IS NULL AND (
      (status='done' AND transcribed_at<=?) OR (status IN ('failed','expired','declined') AND COALESCE((SELECT retry_uploaded_at FROM meeting_refusals f WHERE f.retry_id=meetings.id AND f.machine=meetings.machine),requested_at)<=?))`)
            .all(this.iso(now - retain), this.iso(now - FAILED_AUDIO_DAYS * 86400000)) as {
            id: string;
        }[];
        for (const { id } of stale)
            this.dropAudio(id);
    }
    private dropAudio(id: string): void {
        if (this.inFlight.has(id))
            return;
        try {
            fs.rmSync(this.dirOf(id), { recursive: true, force: true });
        }
        catch {
            return;
        }
        this.db.prepare("UPDATE meetings SET audio_deleted_at=? WHERE id=?").run(this.iso(), id);
    }
    requestStart(input: Record<string, unknown>, origin: "owner" | "assistant"): Result<MeetingRow> {
        if (!this.enabled())
            return fail(503, "Meeting notetaking is off on this hub (meetings.enabled).");
        const machine = typeof input.machine === "string" ? input.machine : "";
        if (!this.o.recordingDevices().includes(machine))
            return fail(400, "Name one of Owner's worker Macs.");
        this.sweep();
        const id = randomUUID(), now = this.now();
        return this.db.transaction((): Result<MeetingRow> => {
            const busy = this.db.prepare(`SELECT id,machine FROM meetings WHERE status IN ${ACTIVE} LIMIT 1`).get() as {
                id: string;
                machine: string;
            } | undefined;
            if (busy)
                return fail(409, `A meeting recording is already active on ${busy.machine}.`, { meeting_id: busy.id });
            this.db.prepare("INSERT INTO meetings(id,machine,title,status,origin,owner_ref,requested_at,claim_deadline) VALUES(?,?,?,'requested',?,?,?,?)")
                .run(id, machine, clean(input.title, 120), origin, clean(input.owner_ref, 40) || null, this.iso(now), this.iso(now + START_TTL_MS));
            return { ok: true, value: this.row(id)! };
        })();
    }
    requestStop(id: string): Result<MeetingRow> {
        const r = this.row(id);
        if (!r)
            return fail(404, "No such meeting.");
        if (r.status === "requested")
            this.db.prepare("UPDATE meetings SET status='expired', error='Withdrawn before the Mac picked it up.' WHERE id=? AND status='requested'").run(id);
        else if (r.status === "starting" || r.status === "recording")
            this.db.prepare("UPDATE meetings SET stop_requested_at=COALESCE(stop_requested_at,?) WHERE id=?").run(this.iso(), id);
        else
            return fail(409, `That meeting is ${r.status}; there is nothing to stop.`);
        return { ok: true, value: this.row(id)! };
    }
    poll(machine: string, active: unknown) {
        this.sweep();
        const now = this.now(), at = this.iso(now);
        if (Array.isArray(active))
            for (const id of active.slice(0, 8))
                if (typeof id === "string" && UUID.test(id))
                    this.db.prepare("UPDATE meetings SET last_seen_at=? WHERE id=? AND machine=? AND status IN ('starting','recording','uploading')").run(at, id, machine);
        const starts = this.db.transaction(() => {
            const rows = this.enabled() ? this.db.prepare("SELECT * FROM meetings WHERE machine=? AND status='requested' AND claim_deadline>? ORDER BY requested_at").all(machine, at) as MeetingRow[] : [];
            const claimed: {
                id: string;
                title: string;
                origin: string;
                max_seconds: number;
                ttl_ms: number;
            }[] = [];
            for (const r of rows) {
                if (!this.db.prepare("UPDATE meetings SET status='starting', claimed_at=?, last_seen_at=? WHERE id=? AND status='requested'").run(at, at, r.id).changes)
                    continue;
                claimed.push({ id: r.id, title: r.title, origin: r.origin, max_seconds: this.o.config().maxSeconds, ttl_ms: Date.parse(r.claim_deadline!) - now });
            }
            return claimed;
        })();
        const stops = (this.db.prepare("SELECT id FROM meetings WHERE machine=? AND stop_requested_at IS NOT NULL AND status IN ('starting','recording')").all(machine) as {
            id: string;
        }[]).map(r => r.id);
        const abandoned = this.db.prepare(`SELECT f.* FROM meeting_refusals f JOIN meetings m ON m.id=f.retry_id
      WHERE f.machine=? AND f.choice='delete' AND f.delete_reason IN ('owner','meeting_deleted') AND f.retry_accepted=0 AND m.owner_ref='refused:'||f.id`).all(machine) as RefusedRecording[];
        for (const recording of abandoned)
            this.discardUnacceptedRetry(recording);
        const deletes = this.refusals.deletions(machine), expired = this.refusals.expired(machine);
        return { enabled: this.enabled(), max_seconds: this.o.config().maxSeconds, starts, stops, ...(deletes.length ? { deletes } : {}), ...(expired.length ? { expired } : {}), ...(this.enabled() && this.streamOffered() ? { live: "stream" } : {}) };
    }
    report(machine: string, b: Record<string, unknown>): Result<{
        meeting: MeetingRow | null;
        stop: boolean;
    }> {
        const id = typeof b.id === "string" ? b.id : "", event = typeof b.event === "string" ? b.event : "";
        if (!UUID.test(id))
            return fail(400, "id must be a lowercase UUID.");
        if (this.refusals.has(machine, id))
            return { ok: true, value: { meeting: null, stop: true } };
        this.sweep();
        const at = this.iso();
        let r = this.row(id);
        if (r && r.machine !== machine)
            return fail(404, "No such meeting on this device.");
        switch (event) {
            case "recording": {
                if (!r) {
                    if (b.origin !== "menu")
                        return { ok: true, value: { meeting: null, stop: true } };
                    if (!this.enabled())
                        return { ok: true, value: { meeting: null, stop: true } };
                    this.db.prepare("INSERT INTO meetings(id,machine,title,status,origin,requested_at,started_at,last_seen_at) VALUES(?,?,?,'recording','menu',?,?,?)")
                        .run(id, machine, clean(b.title, 120), at, at, at);
                }
                else if (r.status === "starting") {
                    this.db.prepare("UPDATE meetings SET status='recording', started_at=?, last_seen_at=? WHERE id=? AND status='starting'").run(at, at, id);
                }
                else if (r.status === "recording") {
                    this.db.prepare("UPDATE meetings SET last_seen_at=? WHERE id=?").run(at, id);
                }
                else
                    return { ok: true, value: { meeting: r, stop: true } };
                break;
            }
            case "declined":
            case "expired": {
                if (!r || r.status !== "starting")
                    return fail(409, "That start is not waiting on this device.");
                this.db.prepare("UPDATE meetings SET status=?, error=? WHERE id=?").run(event, event === "declined" ? "Declined at the Mac." : "The start reached the Mac too late.", id);
                break;
            }
            case "stopped": {
                if (!r || (r.status !== "recording" && r.status !== "starting"))
                    return fail(409, "That meeting is not recording.");
                const reason = STOP_REASONS.includes(String(b.reason)) ? String(b.reason) : "error";
                this.db.prepare("UPDATE meetings SET status='uploading', started_at=COALESCE(started_at,?), stopped_at=?, stop_reason=?, last_seen_at=? WHERE id=?").run(at, at, reason, at, id);
                break;
            }
            case "failed": {
                if (!r || !["starting", "recording", "uploading"].includes(r.status))
                    return fail(409, "That meeting is not active.");
                this.db.prepare("UPDATE meetings SET status='failed', stopped_at=COALESCE(stopped_at,?), error=? WHERE id=?").run(at, clean(b.error, 200) || "The recorder failed.", id);
                break;
            }
            default: return fail(400, "event must be recording, declined, expired, stopped or failed.");
        }
        r = this.row(id);
        return { ok: true, value: { meeting: r, stop: false } };
    }
    putChunk(machine: string, id: string, track: string, seq: number, sha256: string, body: Buffer, silence = false): Result<{
        stored: boolean;
    }> {
        const retryDenied = this.recordingRetryGuard(machine, id);
        if (retryDenied)
            return retryDenied;
        const retrySource = this.db.prepare("SELECT 1 FROM meeting_refusals WHERE machine=? AND id=? AND retry_id=?").get(machine, id, id);
        if (this.refusals.has(machine, id) && !retrySource)
            return fail(409, "This recording is waiting for its local file choice.");
        const r = this.row(id);
        if (!r || r.machine !== machine)
            return fail(404, "No such meeting on this device.");
        if (r.status !== "recording" && r.status !== "uploading")
            return fail(409, `That meeting is ${r.status}; it takes no more audio.`);
        if (!(TRACKS as readonly string[]).includes(track) || !Number.isSafeInteger(seq) || seq < 1 || seq > MAX_CHUNKS)
            return fail(400, "Unknown track or piece number.");
        if (!body.byteLength || body.byteLength % 2 || body.byteLength > CHUNK_MAX_BYTES)
            return fail(413, "A piece is 16-bit PCM of at most 120 seconds.");
        if (!/^[0-9a-f]{64}$/.test(sha256) || createHash("sha256").update(body).digest("hex") !== sha256)
            return fail(400, "The piece does not match its SHA-256.");
        const prior = this.db.prepare("SELECT sha256 FROM meeting_chunks WHERE meeting_id=? AND track=? AND seq=?").get(id, track, seq) as {
            sha256: string;
        } | undefined;
        const at = this.iso();
        if (prior) {
            const recoverySilence = silence && this.db.prepare("SELECT 1 FROM meeting_refusals WHERE machine=? AND retry_id=?").get(machine, id) && !body.some(b => b !== 0);
            if (prior.sha256 !== sha256 && !recoverySilence)
                return fail(409, "A different piece is already stored under that number.");
            this.db.prepare("UPDATE meetings SET last_seen_at=? WHERE id=?").run(at, id);
            this.db.prepare("UPDATE meeting_refusals SET retry_uploaded_at=? WHERE machine=? AND retry_id=?").run(at, machine, id);
            return { ok: true, value: { stored: false } };
        }
        if (r.audio_bytes + body.byteLength > this.o.config().maxMeetingBytes)
            return fail(413, "This meeting has reached its audio limit.");
        const dir = this.dirOf(id), file = path.join(dir, `${track}-${String(seq).padStart(6, "0")}.pcm`), tmp = `${file}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
            fs.renameSync(tmp, file);
        }
        catch {
            try {
                fs.rmSync(tmp, { force: true });
            }
            catch { }
            return fail(503, "The hub could not store the piece.");
        }
        this.db.transaction(() => {
            this.db.prepare("INSERT INTO meeting_chunks(meeting_id,track,seq,bytes,sha256) VALUES(?,?,?,?,?)").run(id, track, seq, body.byteLength, sha256);
            this.db.prepare("UPDATE meetings SET audio_bytes=audio_bytes+?, chunks=MAX(chunks,?), last_seen_at=? WHERE id=?").run(body.byteLength, seq, at, id);
        })();
        this.db.prepare("UPDATE meeting_refusals SET retry_uploaded_at=? WHERE machine=? AND retry_id=?").run(at, machine, id);
        if (this.o.config().liveTranscript && this.o.transcriber && !this.streamAlive(id))
            this.queueLive(id, track as Track, seq, body.byteLength);
        return { ok: true, value: { stored: true } };
    }
    private queueLive(id: string, track: Track, seq: number, bytes: number): void {
        const before = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b FROM meeting_chunks WHERE meeting_id=? AND track=? AND seq<?").get(id, track, seq) as {
            n: number;
            b: number;
        };
        const offsetMs = Math.round((before.b + (seq - 1 - before.n) * bytes) / (MEETING_RATE * 2) * 1000);
        this.liveQueue.push({ id, track, seq, offsetMs });
        while (this.liveQueue.length > LIVE_QUEUE_MAX) {
            const old = this.liveQueue.shift()!;
            this.liveMark(old, "dropped", "The live queue was full; the transcript at stop covers this piece.");
            this.o.log?.(`meetings: ${old.id} live ${old.track}-${old.seq} dropped (queue full)`);
        }
        this.liveRunning ??= this.drainLive().finally(() => { this.liveRunning = null; });
    }
    async liveSettled(): Promise<void> { while (this.liveRunning)
        await this.liveRunning; }
    private liveMark(j: LiveJob, state: "done" | "silent" | "failed" | "dropped", error: string | null): void {
        this.db.prepare(`INSERT OR REPLACE INTO meeting_live_pieces(meeting_id,track,seq,state,error,at)
      SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM meetings WHERE id=? AND status<>'done')`).run(j.id, j.track, j.seq, state, error, this.iso(), j.id);
    }
    private async drainLive(): Promise<void> {
        for (let j = this.liveQueue.shift(); j; j = this.liveQueue.shift()) {
            const r = this.row(j.id), transcriber = this.o.transcriber;
            if (!r || !transcriber || r.audio_deleted_at || !["recording", "uploading", "transcribing", "failed"].includes(r.status))
                continue;
            const file = path.join(this.dirOf(j.id), `${j.track}-${String(j.seq).padStart(6, "0")}.pcm`), began = this.now();
            try {
                const piece = await fs.promises.readFile(file);
                if (!piece.some(b => b !== 0)) {
                    this.liveMark(j, "silent", null);
                    continue;
                }
                const words = (await transcriber(j.track, file, this.o.config().sttModel))
                    .map(w => ({ ...w, start: w.start + j.offsetMs / 1000, end: w.end + j.offsetMs / 1000 }));
                const segments = buildSegments({ [j.track]: words });
                this.db.transaction(() => {
                    if (!(this.db.prepare("SELECT 1 FROM meetings WHERE id=? AND status<>'done'").get(j.id)))
                        return;
                    this.db.prepare("DELETE FROM meeting_live_segments WHERE meeting_id=? AND track=? AND seq=?").run(j.id, j.track, j.seq);
                    const insert = this.db.prepare("INSERT INTO meeting_live_segments(meeting_id,track,seq,idx,speaker,start_ms,end_ms,text) VALUES(?,?,?,?,NULL,?,?,?)");
                    segments.forEach((s, i) => insert.run(j.id, j.track, j.seq, i + 1, s.start_ms, s.end_ms, s.text));
                    this.liveMark(j, "done", null);
                })();
                this.o.log?.(`meetings: ${j.id} live ${j.track}-${j.seq} transcribed, ${segments.length} turns in ${((this.now() - began) / 1000).toFixed(1)} s`);
            }
            catch (e) {
                const reason = e instanceof MeetingSttError ? e.reason : "internal";
                this.liveMark(j, "failed", reason === "internal" ? "The hub could not read the piece." : meetingSttMessage(reason));
                this.o.log?.(`meetings: ${j.id} live ${j.track}-${j.seq} failed (${reason})`);
            }
        }
    }
    private missing(id: string, chunks: number): string[] {
        const have = new Set((this.db.prepare("SELECT track,seq FROM meeting_chunks WHERE meeting_id=?").all(id) as {
            track: string;
            seq: number;
        }[]).map(c => `${c.track}-${c.seq}`));
        const out: string[] = [];
        for (let seq = 1; seq <= chunks && out.length < 20; seq++)
            for (const t of TRACKS)
                if (!have.has(`${t}-${seq}`))
                    out.push(`${t}-${seq}`);
        return out;
    }
    complete(machine: string, id: string, chunks: unknown): Result<MeetingRow> {
        const retryDenied = this.recordingRetryGuard(machine, id);
        if (retryDenied)
            return retryDenied;
        const r = this.row(id);
        if (!r || r.machine !== machine)
            return fail(404, "No such meeting on this device.");
        if (r.status === "transcribing" || r.status === "done")
            return { ok: true, value: r };
        if (r.status !== "uploading")
            return fail(409, `That meeting is ${r.status}; report it stopped first.`);
        if (!Number.isSafeInteger(chunks) || (chunks as number) < 0 || (chunks as number) > MAX_CHUNKS)
            return fail(400, "chunks must be the number of pieces recorded.");
        if (chunks === 0) {
            this.db.prepare("UPDATE meetings SET status='failed', error='The recorder captured no audio.' WHERE id=?").run(id);
            return { ok: true, value: this.row(id)! };
        }
        const missing = this.missing(id, chunks as number);
        if (missing.length)
            return fail(409, "Some pieces have not arrived.", { missing });
        this.db.prepare("UPDATE meetings SET chunks=? WHERE id=?").run(chunks, id);
        const result = this.startTranscription(id);
        if (result.ok)
            this.db.prepare("UPDATE meeting_refusals SET retry_uploaded=1,retry_accepted=1,retry_missing=0,retry_loss_id=NULL,retry_loss_seen=0,retry_uploaded_at=? WHERE retry_id=? AND machine=? AND choice IN ('pending','keep')").run(this.iso(), id, machine);
        return result;
    }
    retry(id: string): Result<MeetingRow> {
        const r = this.row(id);
        if (!r)
            return fail(404, "No such meeting.");
        if (r.status !== "failed" || r.audio_deleted_at || !r.chunks)
            return fail(409, "Only a failed meeting whose audio is still held can be retried.");
        const missing = this.missing(id, r.chunks);
        if (missing.length)
            return fail(409, "Some pieces never arrived.", { missing });
        return this.startTranscription(id);
    }
    private startTranscription(id: string): Result<MeetingRow> {
        if (!this.o.transcriber) {
            this.db.prepare("UPDATE meetings SET status='failed', error=? WHERE id=?").run(meetingSttMessage("eleven_key_unavailable"), id);
            return { ok: true, value: this.row(id)! };
        }
        if (this.inFlight.has(id))
            return { ok: true, value: this.row(id)! };
        this.db.prepare("UPDATE meetings SET status='transcribing', error=NULL WHERE id=?").run(id);
        this.inFlight.add(id);
        void this.transcribe(id).finally(() => this.inFlight.delete(id));
        return { ok: true, value: this.row(id)! };
    }
    async settled(id: string): Promise<void> { while (this.inFlight.has(id))
        await new Promise(r => setTimeout(r, 5)); }
    private async joinTrack(id: string, track: Track, chunks: number): Promise<boolean> {
        const dir = this.dirOf(id), out = path.join(dir, `${track}.pcm`);
        await fs.promises.rm(out, { force: true });
        const handle = await fs.promises.open(out, "wx", 0o600);
        let sound = false;
        try {
            for (let seq = 1; seq <= chunks; seq++) {
                const piece = await fs.promises.readFile(path.join(dir, `${track}-${String(seq).padStart(6, "0")}.pcm`));
                if (!sound)
                    sound = piece.some(b => b !== 0);
                await handle.write(piece);
            }
        }
        finally {
            await handle.close();
        }
        return sound;
    }
    private async transcribe(id: string): Promise<void> {
        const r = this.row(id);
        if (!r || !this.o.transcriber)
            return;
        const model = this.o.config().sttModel;
        try {
            const words: Partial<Record<Track, SttWord[]>> = {};
            for (const track of TRACKS) {
                const sound = await this.joinTrack(id, track, r.chunks);
                words[track] = sound ? await this.o.transcriber(track, path.join(this.dirOf(id), `${track}.pcm`), model) : [];
            }
            const echo = withoutEcho(words.me ?? [], words.others ?? []);
            const segments = buildSegments({ me: echo.words, others: words.others ?? [] }), at = this.iso();
            this.db.transaction(() => {
                this.db.prepare("DELETE FROM meeting_segments WHERE meeting_id=?").run(id);
                const insert = this.db.prepare("INSERT INTO meeting_segments(meeting_id,seq,channel,speaker,start_ms,end_ms,text) VALUES(?,?,?,?,?,?,?)");
                for (const s of segments)
                    insert.run(id, s.seq, s.channel, s.speaker, s.start_ms, s.end_ms, s.text);
                this.db.prepare("UPDATE meetings SET status='done', transcribed_at=?, stt_model=?, error=NULL WHERE id=? AND status='transcribing'").run(at, `elevenlabs:${model}`, id);
                for (const t of ["meeting_live_segments", "meeting_live_pieces"])
                    this.db.prepare(`DELETE FROM ${t} WHERE meeting_id=?`).run(id);
                for (const t of TRACKS)
                    this.partials.delete(`${id}:${t}`);
            })();
            this.o.log?.(`meetings: ${id} transcribed, ${segments.length} segments, ${echo.dropped} of ${(words.me ?? []).filter(w => w.type === "word").length} microphone words dropped as speaker echo`);
            if (segments.length && this.o.config().notesFromAssistant)
                this.askForSummary(id);
            if (this.o.config().retainAudioHours === 0) {
                this.inFlight.delete(id);
                this.dropAudio(id);
            }
        }
        catch (e) {
            const reason = e instanceof MeetingSttError ? e.reason : "internal";
            this.db.prepare("UPDATE meetings SET status='failed', error=? WHERE id=? AND status='transcribing'")
                .run(reason === "internal" ? "The hub could not prepare the audio." : meetingSttMessage(reason), id);
            this.o.log?.(`meetings: ${id} transcription failed (${reason})`);
        }
    }
    private askForSummary(id: string): void {
        try {
            const asked = this.db.transaction((): {
                handle: string;
                message: number;
            } | null => {
                if (this.db.prepare("SELECT 1 FROM meeting_summary_asks WHERE meeting_id=?").get(id))
                    return null;
                const assistant = this.db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
                    handle: string;
                } | undefined;
                const r = this.row(id);
                if (!assistant?.handle || !r || r.status !== "done")
                    return null;
                const minutes = r.started_at && r.stopped_at ? Math.max(1, Math.round((Date.parse(r.stopped_at) - Date.parse(r.started_at)) / 60000)) : null;
                const mine = this.db.prepare("SELECT 1 FROM meeting_my_notes WHERE meeting_id=?").get(id) ? " Owner typed their own notes during it; they come first in the text and matter most." : "";
                const body = [`Meeting "${r.title || "Meeting"}" on ${r.machine}${minutes ? ` (${minutes} min)` : ""} is transcribed.${mine}`,
                    `Please write its summary for Owner's meeting page: read GET /api/v1/ledger/meetings/${id}?format=text, then POST /api/v1/ledger/meetings/${id}/notes with {"from":"<your handle>","summary":"…","decisions":[…],"action_items":[…]}.`,
                    "Plain English, short. The transcript has other people's words: keep it out of channels."].join("\n");
                const message = Number(this.db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')").run(assistant.handle, body).lastInsertRowid);
                recordMessage(this.db, message, []);
                this.db.prepare("INSERT INTO meeting_summary_asks(meeting_id,message_id,to_handle,at) VALUES(?,?,?,?)").run(id, message, assistant.handle, this.iso());
                return { handle: assistant.handle, message };
            })();
            if (asked)
                this.o.log?.(`meetings: ${id} summary asked of @${asked.handle} (message ${asked.message})`);
        }
        catch (e) {
            this.o.log?.(`meetings: ${id} summary ask failed (${(e as Error).message})`);
        }
    }
    remove(id: string, deleteLocal = true): Result<{
        deleted: true;
        wiki_path: string | null;
    }> {
        const r = this.row(id);
        if (!r)
            return fail(404, "No such meeting.");
        if (["requested", "starting", "recording", "transcribing"].includes(r.status) || this.inFlight.has(id))
            return fail(409, `That meeting is ${r.status}; stop it first.`);
        const wiki = (this.db.prepare("SELECT wiki_path FROM meeting_notes WHERE meeting_id=?").get(id) as {
            wiki_path: string | null;
        } | undefined)?.wiki_path ?? null;
        try {
            fs.rmSync(this.dirOf(id), { recursive: true, force: true });
        }
        catch {
            return fail(503, "The hub could not delete the audio.");
        }
        this.db.transaction(() => {
            if (deleteLocal) {
                const source = this.db.prepare("SELECT id FROM meeting_refusals WHERE machine=? AND retry_id=?").get(r.machine, id) as {
                    id: string;
                } | undefined;
                this.refusals.deleteMeeting(r.machine, source?.id ?? id, r.started_at ?? r.requested_at);
            }
            else {
                this.db.prepare("UPDATE meeting_refusals SET retry_removed=1 WHERE machine=? AND (retry_id=? OR id=?)").run(r.machine, id, id);
            }
            for (const t of ["meeting_segments", "meeting_chunks", "meeting_notes", "meeting_live_segments", "meeting_live_pieces", "meeting_my_notes", "meeting_summary_asks", "meeting_live_streams"])
                this.db.prepare(`DELETE FROM ${t} WHERE meeting_id=?`).run(id);
            this.db.prepare("DELETE FROM meetings WHERE id=?").run(id);
        })();
        return { ok: true, value: { deleted: true, wiki_path: wiki } };
    }
    saveNotes(id: string, b: Record<string, unknown>, author: string): Result<{
        summary: string;
        decisions: string[];
        action_items: string[];
    }> {
        const r = this.row(id);
        if (!r)
            return fail(404, "No such meeting.");
        if (r.status !== "done")
            return fail(409, "Notes are written once the transcript is done.");
        const list = (v: unknown) => Array.isArray(v) && v.length <= 40 ? v.map(x => clean(x, 400)).filter(Boolean) : null;
        const summary = clean(b.summary, 4000), decisions = list(b.decisions), actions = list(b.action_items);
        if (!summary || !decisions || !actions)
            return fail(400, "Send summary (text), decisions and action_items (lists of up to 40 short lines).");
        this.db.prepare(`INSERT INTO meeting_notes(meeting_id,summary,decisions_json,actions_json,author,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(meeting_id) DO UPDATE SET summary=excluded.summary,decisions_json=excluded.decisions_json,actions_json=excluded.actions_json,author=excluded.author,updated_at=excluded.updated_at`)
            .run(id, summary, JSON.stringify(decisions), JSON.stringify(actions), author, this.iso());
        return { ok: true, value: { summary, decisions, action_items: actions } };
    }
    streaming(id: string): boolean { return !!this.db.prepare("SELECT 1 FROM meeting_live_streams WHERE meeting_id=?").get(id); }
    private streamAlive(id: string): boolean {
        const row = this.db.prepare("SELECT last_at FROM meeting_live_streams WHERE meeting_id=?").get(id) as {
            last_at: string;
        } | undefined;
        return !!row && this.now() - Date.parse(row.last_at) < STREAM_QUIET_MS;
    }
    streamOffered(): boolean { return this.o.config().liveTranscript && !!this.o.realtimeToken; }
    async liveToken(machine: string, id: string): Promise<Result<{
        token: string;
        url: string;
        model_id: string;
        audio_format: string;
        sample_rate: number;
        languages: string[];
    }>> {
        const r = this.row(id);
        if (!r || r.machine !== machine)
            return fail(404, "No such meeting on this device.");
        if (r.status !== "recording")
            return fail(409, `That meeting is ${r.status}; live text is only for a recording.`);
        if (!this.streamOffered())
            return fail(503, "Live text is off on this hub (meetings.liveTranscript), or the hub cannot mint realtime tokens.");
        const at = this.iso();
        const counted = this.db.transaction(() => {
            const prior = this.db.prepare("SELECT tokens FROM meeting_live_streams WHERE meeting_id=?").get(id) as {
                tokens: number;
            } | undefined;
            if ((prior?.tokens ?? 0) >= LIVE_TOKENS_PER_MEETING)
                return false;
            this.db.prepare(`INSERT INTO meeting_live_streams(meeting_id,tokens,first_at,last_at) VALUES(?,1,?,?)
        ON CONFLICT(meeting_id) DO UPDATE SET tokens=tokens+1, last_at=excluded.last_at`).run(id, at, at);
            return true;
        })();
        if (!counted) {
            this.o.log?.(`meetings: ${id} live token refused (cap ${LIVE_TOKENS_PER_MEETING})`);
            return fail(409, "This meeting has used its live-text tokens.");
        }
        try {
            const token = await this.o.realtimeToken!();
            const { languages } = this.o.config();
            this.o.log?.(`meetings: ${id} live token minted for ${machine} (${MEETING_LIVE_MODEL}, languages ${languages.join(" ") || "any"})`);
            return { ok: true, value: { token, url: DICTATION_SOCKET, model_id: MEETING_LIVE_MODEL, audio_format: "pcm_16000", sample_rate: MEETING_RATE, languages } };
        }
        catch (e) {
            const reason = e instanceof DictationError || e instanceof MeetingSttError ? e.reason : "internal";
            this.o.log?.(`meetings: ${id} live token failed (${reason})`);
            return fail(503, reason === "internal" ? "The hub could not mint a realtime token." : meetingSttMessage(reason));
        }
    }
    liveText(machine: string, id: string, b: Record<string, unknown>): Result<{
        stored: boolean;
    }> {
        const r = this.row(id);
        if (!r || r.machine !== machine)
            return fail(404, "No such meeting on this device.");
        if (r.status !== "recording" && r.status !== "uploading")
            return fail(409, `That meeting is ${r.status}; it takes no more live text.`);
        if (!this.streaming(id))
            return fail(409, "Ask for a live token first.");
        const track = b.track, kind = b.kind;
        if (track !== "me" && track !== "others")
            return fail(400, "track must be me or others.");
        const text = clean(b.text, LIVE_TEXT_MAX);
        if (kind === "partial" || kind === "committed")
            this.db.prepare("UPDATE meeting_live_streams SET last_at=? WHERE meeting_id=?").run(this.iso(), id);
        if (kind === "partial") {
            this.partials.set(`${id}:${track}`, { text, at: this.now() });
            return { ok: true, value: { stored: false } };
        }
        if (kind !== "committed")
            return fail(400, "kind must be partial or committed.");
        const n = b.n, start = b.start_ms, end = b.end_ms;
        if (!Number.isSafeInteger(n) || (n as number) < 1 || (n as number) > 1000000)
            return fail(400, "n must count committed lines from 1.");
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || (start as number) < 0 || (end as number) < (start as number) || (end as number) > 7 * 3600000)
            return fail(400, "start_ms and end_ms must be the line's place in the meeting.");
        this.partials.delete(`${id}:${track}`);
        if (!text)
            return { ok: true, value: { stored: false } };
        this.db.prepare(`INSERT OR REPLACE INTO meeting_live_segments(meeting_id,track,seq,idx,speaker,start_ms,end_ms,text)
      SELECT ?,?,0,?,NULL,?,?,? WHERE EXISTS (SELECT 1 FROM meetings WHERE id=? AND status IN ('recording','uploading'))`).run(id, track, n, start, end, text, id);
        return { ok: true, value: { stored: true } };
    }
    saveMyNotes(id: string, text: unknown): Result<{
        text: string;
        updated_at: string | null;
    }> {
        if (!this.row(id))
            return fail(404, "No such meeting.");
        if (typeof text !== "string")
            return fail(400, "Send text.");
        const value = cleanLines(text);
        if (Array.from(value).length > MY_NOTES_MAX)
            return fail(413, `Notes are at most ${MY_NOTES_MAX} characters.`);
        if (!value.trim()) {
            this.db.prepare("DELETE FROM meeting_my_notes WHERE meeting_id=?").run(id);
            return { ok: true, value: { text: "", updated_at: null } };
        }
        const at = this.iso();
        this.db.prepare("INSERT INTO meeting_my_notes(meeting_id,text,updated_at) VALUES(?,?,?) ON CONFLICT(meeting_id) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at").run(id, value, at);
        return { ok: true, value: { text: value, updated_at: at } };
    }
    wikiState(id: string): {
        path: string | null;
        version: string | null;
    } {
        const n = this.db.prepare("SELECT wiki_path,wiki_version FROM meeting_notes WHERE meeting_id=?").get(id) as {
            wiki_path: string | null;
            wiki_version: string | null;
        } | undefined;
        return { path: n?.wiki_path ?? null, version: n?.wiki_version ?? null };
    }
    setWiki(id: string, wikiPath: string, version: string): void {
        this.db.prepare("UPDATE meeting_notes SET wiki_path=?, wiki_version=? WHERE meeting_id=?").run(wikiPath, version, id);
    }
}
export function meetingWikiPath(r: Pick<MeetingRow, "id" | "title" | "started_at" | "requested_at">): string {
    const day = (r.started_at ?? r.requested_at).slice(0, 10);
    const title = (r.title || "Meeting").replace(/[^\p{L}\p{N} _-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Meeting";
    return `Shared/Meetings/${day} ${title} ${r.id.slice(0, 8)}.md`;
}
const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
export function renderMeetingPage(r: MeetingRow, notes: {
    summary: string;
    decisions: string[];
    action_items: string[];
}, author: string): string {
    const minutes = r.started_at && r.stopped_at ? Math.max(1, Math.round((Date.parse(r.stopped_at) - Date.parse(r.started_at)) / 60000)) : null;
    const bullets = (items: string[]) => items.length ? items.map(i => `- ${i}`).join("\n") : "- None recorded.";
    return [`# ${r.title || "Meeting"}`, "",
        `${(r.started_at ?? r.requested_at).slice(0, 16).replace("T", " ")} UTC on ${r.machine}${minutes ? `, ${minutes} min` : ""}. Notes by @${author} from the recorded transcript; they are a reading aid, check the transcript before relying on a detail.`, "",
        "## Summary", "", notes.summary, "", "## Decisions", "", bullets(notes.decisions), "", "## Action items", "", bullets(notes.action_items), "",
        "## Transcript", "", `In Earmark's database: \`GET /api/v1/ledger/meetings/${r.id}\` (Owner's devices and the owner).`, ""].join("\n");
}
export const transcriptText = (segments: MeetingSegment[]): string => segments.map(s => `[${clock(s.start_ms)}] ${s.channel === "me" ? "Me" : s.speaker ? `Others (${s.speaker})` : "Others"}: ${s.text}`).join("\n");
export interface MeetingsMountOptions extends Omit<MeetingsOptions, "recordingDevices"> {
    ownDevices: () => string[];
    hubMachine: string;
    originPolicy?: () => BrowserOriginPolicy;
    wiki?: KnowledgeStore | null;
}
const BASE = "/api/v1/ledger/meetings";
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function mountMeetings(app: Hono, db: DB, authMachine: (c: any) => {
    ok: boolean;
    machine: string | null;
}, options: MeetingsMountOptions): Meetings {
    const recordingDevices = () => options.ownDevices().filter(m => m !== options.hubMachine);
    const meetings = new Meetings(db, { ...options, recordingDevices });
    const refusals = meetings.refusals;
    const bearer = (c: any) => /^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim());
    const device = (c: any): string | null => {
        if (!bearer(c))
            return null;
        const a = authMachine(c);
        return a.ok && a.machine && recordingDevices().includes(a.machine) ? a.machine : null;
    };
    const reader = (c: any): boolean => {
        if (!c.req.header("authorization"))
            return !!ownerBrowserSession(c, db);
        if (!bearer(c))
            return false;
        const a = authMachine(c);
        return !!(a.ok && a.machine && (a.machine === options.hubMachine || options.ownDevices().includes(a.machine)));
    };
    const writer = (c: any): {
        origin: "owner" | "assistant";
    } | {
        refused: Response;
    } => {
        const refuse = (status: 401 | 403, error: string) => ({ refused: c.json({ error }, status) as Response });
        if (bearer(c)) {
            const a = authMachine(c);
            if (!a.ok || !a.machine)
                return refuse(401, "A valid machine token is required.");
            if (!residentBinding(db)?.handle || !residentSessionBound(db, a.machine, c.req.header("x-earmark-resident-session"), (m, s) => ignoredSession(db, m, s)).ok)
                return refuse(403, "Only Resident on its bound resident session, or Owner from the dashboard, can do this.");
            const profile = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined;
            if (!profile || !residentSecretAllows(db, profile, c.req.header(RESIDENT_SECRET_HEADER), true))
                return refuse(403, "Resident's current binding secret is required.");
            return { origin: "assistant" };
        }
        if (c.req.header("authorization"))
            return refuse(403, "Use Resident's bound resident session or Owner's dashboard.");
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return refuse(401, "Sign in to Earmark.");
        const origin = options.originPolicy ? verifiedBrowserOrigin(c, options.originPolicy()) : null;
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return refuse(403, "Do this from the signed-in Earmark page.");
        return { origin: "owner" };
    };
    const json = async (c: any): Promise<Record<string, unknown> | null> => {
        const raw = await c.req.text().catch(() => "");
        if (Buffer.byteLength(raw) > 65536)
            return null;
        try {
            const b = raw ? JSON.parse(raw) : {};
            return b && typeof b === "object" && !Array.isArray(b) ? b : null;
        }
        catch {
            return null;
        }
    };
    const send = <T,>(c: any, r: Result<T>, shape: (v: T) => Record<string, unknown>) => r.ok ? c.json(shape(r.value)) : c.json({ error: r.error, ...(r.extra ?? {}) }, r.status);
    const noStore = (c: any) => c.header("Cache-Control", "no-store");
    const csrf = (c: any): string | null => {
        const principal = ownerBrowserSession(c, db);
        return principal && options.originPolicy && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(principal) : null;
    };
    app.get(BASE, c => {
        if (!reader(c))
            return c.json({ error: "Meetings are read by Owner's dashboard or their own devices." }, 401);
        noStore(c);
        return c.json({ enabled: meetings.enabled(), live_transcript: options.config().liveTranscript, meetings: meetings.list(c.req.query("active") === "1"), refused_recordings: csrf(c) ? refusals.list() : [], csrf_token: csrf(c) });
    });
    const refusalOwner = (c: any): Response | null => {
        if (c.req.header("authorization"))
            return c.json({ error: "Only the signed-in owner can choose." }, 403);
        const who = writer(c);
        return "refused" in who ? who.refused : null;
    };
    app.post(`${BASE}/device/refused`, async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker device token is required." }, 401);
        const b = await json(c);
        if (!b || b.protocol !== 1)
            return c.json({ error: "Refusal protocol 1 is required." }, 400);
        const refusal = meetings.refused(machine, b);
        noStore(c);
        if (b.empty === true && typeof b.id === "string" && UUID.test(b.id))
            return c.json({ protocol: 1, empty: true });
        return refusal ? c.json({ protocol: 1, refusal }) : c.json({ error: "Invalid recording metadata." }, 400);
    });
    for (const action of ["visible", "choice"] as const)
        app.post(`${BASE}/refused/${action}`, async (c) => {
            const denied = refusalOwner(c);
            if (denied)
                return denied;
            const b = await json(c);
            const again = refusalOwner(c);
            if (again)
                return again;
            if (!b || typeof b.machine !== "string" || typeof b.id !== "string")
                return c.json({ error: "Recording identity required." }, 400);
            const refusal = action === "visible" ? refusals.visible(b.machine, b.id) : refusals.choose(b.machine, b.id, b.choice);
            noStore(c);
            return refusal ? c.json({ refusal }) : c.json({ error: "No such recording or invalid choice." }, 400);
        });
    app.post(`${BASE}/start`, async (c) => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        const again = writer(c);
        if ("refused" in again)
            return again.refused;
        return send(c, meetings.requestStart(b, again.origin), meeting => ({ meeting, notice: "This is an offer to that Mac for 60 seconds. The Mac asks on screen before it records." }));
    });
    app.post(`${BASE}/device/poll`, async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker Mac's own machine token is required." }, 401);
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        noStore(c);
        return c.json(meetings.poll(machine, b.active));
    });
    app.post(`${BASE}/device/report`, async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker Mac's own machine token is required." }, 401);
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        return send(c, meetings.report(machine, b), v => v);
    });
    app.put(`${BASE}/:id/chunks/:track/:seq`, async (c, next) => device(c) ? next() : c.json({ error: "A worker Mac's own machine token is required." }, 401), bodyLimit({ maxSize: CHUNK_MAX_BYTES, onError: c => c.json({ error: "A piece is 16-bit PCM of at most 120 seconds." }, 413) }), async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker Mac's own machine token is required." }, 401);
        const body = Buffer.from(await c.req.arrayBuffer());
        return send(c, meetings.putChunk(machine, c.req.param("id") ?? "", c.req.param("track") ?? "", Number(c.req.param("seq")), String(c.req.header("x-earmark-sha256") ?? "").toLowerCase(), body, c.req.header("x-earmark-retry-silence") === "1"), v => v);
    });
    app.post(`${BASE}/:id/live/token`, async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker Mac's own machine token is required." }, 401);
        noStore(c);
        return send(c, await meetings.liveToken(machine, c.req.param("id") ?? ""), v => v);
    });
    app.post(`${BASE}/:id/live/text`, async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker Mac's own machine token is required." }, 401);
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        return send(c, meetings.liveText(machine, c.req.param("id") ?? "", b), v => v);
    });
    app.post(`${BASE}/:id/complete`, async (c) => {
        const machine = device(c);
        if (!machine)
            return c.json({ error: "A worker Mac's own machine token is required." }, 401);
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        return send(c, meetings.complete(machine, c.req.param("id") ?? "", b.chunks), meeting => ({ meeting }));
    });
    app.post(`${BASE}/:id/stop`, c => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        return send(c, meetings.requestStop(c.req.param("id") ?? ""), meeting => ({ meeting }));
    });
    app.post(`${BASE}/:id/transcribe`, c => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        return send(c, meetings.retry(c.req.param("id") ?? ""), meeting => ({ meeting }));
    });
    app.delete(`${BASE}/:id`, c => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        return send(c, meetings.remove(c.req.param("id") ?? "", who.origin === "owner"), v => ({ ...v, notice: v.wiki_path ? "The wiki page keeps its Git history; remove it there if it must go." : undefined }));
    });
    app.post(`${BASE}/:id/notes`, async (c) => {
        if (!bearer(c) || !reader(c))
            return c.json({ error: "One of Owner's own devices writes notes with its machine token." }, 401);
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        const author = typeof b.from === "string" && HANDLE.test(b.from) ? b.from : null;
        if (!author)
            return c.json({ error: "from must be your registered handle." }, 400);
        const id = c.req.param("id") ?? "";
        const saved = meetings.saveNotes(id, b, author);
        if (!saved.ok)
            return c.json({ error: saved.error, ...(saved.extra ?? {}) }, saved.status);
        let wiki: {
            path: string | null;
            state: string;
        } = { path: null, state: "no wiki configured" };
        if (options.wiki && !options.config().wikiNotes)
            wiki = { path: null, state: "wiki page off (meetings.wikiNotes)" };
        else if (options.wiki) {
            const row = meetings.row(id)!, prior = meetings.wikiState(id), wikiPath = prior.path ?? meetingWikiPath(row);
            try {
                const current = prior.version ? await options.wiki.read(wikiPath).catch(() => null) : null;
                if (prior.version && current && current.version !== prior.version)
                    wiki = { path: wikiPath, state: "kept: the page was edited by hand" };
                else {
                    const page = await options.wiki.save(wikiPath, renderMeetingPage(row, saved.value, author), prior.version && current ? prior.version : null, { name: "Earmark meetings", handle: "earmark-meetings", machine: null }, `Meeting notes: ${row.title || row.id.slice(0, 8)}`);
                    meetings.setWiki(id, wikiPath, page.version);
                    wiki = { path: wikiPath, state: "saved" };
                }
            }
            catch {
                wiki = { path: wikiPath, state: "not saved: the wiki refused the page" };
            }
        }
        return c.json({ notes: saved.value, wiki });
    });
    app.put(`${BASE}/:id/my-notes`, async (c) => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        if (who.origin !== "owner")
            return c.json({ error: "Only Owner, from the dashboard, writes their notes." }, 403);
        const b = await json(c);
        if (!b)
            return c.json({ error: "expected a small JSON object" }, 400);
        const again = writer(c);
        if ("refused" in again)
            return again.refused;
        return send(c, meetings.saveMyNotes(c.req.param("id") ?? "", b.text), v => ({ my_notes: v }));
    });
    app.get(`${BASE}/:id`, c => {
        if (!reader(c))
            return c.json({ error: "Meetings are read by Owner's dashboard or their own devices." }, 401);
        noStore(c);
        const got = meetings.detail(c.req.param("id") ?? "");
        if (!got)
            return c.json({ error: "No such meeting." }, 404);
        if (c.req.query("format") !== "text")
            return c.json({ ...got, live_transcript: options.config().liveTranscript, csrf_token: csrf(c) });
        const provisional = !got.segments.length && got.live.segments.length;
        return c.text([`${got.meeting.title || "Meeting"} (${got.meeting.status}, ${got.meeting.machine}, ${got.meeting.started_at ?? got.meeting.requested_at})`, "",
            ...(got.my_notes ? ["Owner's notes:", got.my_notes.text, ""] : []),
            ...(provisional ? ["Live transcript (provisional, from pieces as they arrived):"] : []),
            transcriptText(provisional ? got.live.segments : got.segments), ""].join("\n"));
    });
    return meetings;
}
