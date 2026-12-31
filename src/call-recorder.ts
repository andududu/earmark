import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { cookieUser } from "./auth.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { speechLeaseHeld } from "./resident-speech-relay.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
export interface CallRecordingConfig {
    enabled: boolean;
    retainDays: number;
    maxCallBytes: number;
    maxTotalBytes: number;
}
const MB = 1024 * 1024;
export const CALL_RECORDING_DEFAULTS: CallRecordingConfig = { enabled: false, retainDays: 14, maxCallBytes: 300 * MB, maxTotalBytes: 4096 * MB };
export function callRecordingConfig(raw: unknown): CallRecordingConfig {
    const d = CALL_RECORDING_DEFAULTS;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return { ...d };
    const r = raw as Record<string, unknown>;
    const int = (v: unknown, min: number, max: number, fallback: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? v as number : fallback;
    return { enabled: r.enabled === true, retainDays: int(r.retainDays, 1, 30, d.retainDays),
        maxCallBytes: int(r.maxCallBytes, MB, 2048 * MB, d.maxCallBytes), maxTotalBytes: int(r.maxTotalBytes, 16 * MB, 64 * 1024 * MB, d.maxTotalBytes) };
}
export interface CallKey {
    clientInstanceId: string;
    generation: number;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[1-9][0-9]{0,8}$/;
export const callRecordingId = (k: CallKey): string | null => UUID.test(k.clientInstanceId) && Number.isSafeInteger(k.generation) && k.generation >= 1 && k.generation < 1e9
    ? `${k.clientInstanceId.toLowerCase()}.${k.generation}` : null;
export const MIC_RATES = [8000, 16000, 22050, 24000, 44100, 48000];
export const ASSISTANT_RATE = 24000;
export const MAX_EVENT_BYTES = 4096;
const TIMELINE_SLACK = 4 * MB;
const SWEEP_EVERY_MS = 10 * 60000;
interface Row {
    call_id: string;
    started_at: number;
    updated_at: number;
    bytes: number;
    mic_rate: number | null;
    mic_seq: number;
    mic_bytes: number;
    capped: number;
    events: number;
}
export interface PieceRecord {
    ledgerId: number;
    requestedAt: number;
    firstAudioAt: number | null;
    completedAt: number | null;
    bytes: number;
    outcome: string;
    reason: string | null;
    provider: string;
    fallbackReason: string | null;
}
export interface CallRecorderHooks {
    enabled?(): boolean;
    assistant(call: CallKey, ledgerId: number, bytes: Uint8Array): void;
    piece(call: CallKey, piece: PieceRecord): void;
}
export class CallRecorder implements CallRecorderHooks {
    private lastSweep = 0;
    constructor(private readonly db: DB, private readonly options: {
        dir: string;
        config: () => CallRecordingConfig;
        now?: () => number;
        log?: (m: string) => void;
    }) {
        db.exec(`CREATE TABLE IF NOT EXISTS call_recordings (call_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0, mic_rate INTEGER, mic_seq INTEGER NOT NULL DEFAULT 0, mic_bytes INTEGER NOT NULL DEFAULT 0,
      capped INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0)`);
    }
    private now() { return (this.options.now ?? Date.now)(); }
    config() { return this.options.config(); }
    enabled() { try {
        return this.config().enabled;
    }
    catch {
        return false;
    } }
    private dirOf(id: string) { return path.join(this.options.dir, id); }
    private row(id: string) { return this.db.prepare("SELECT * FROM call_recordings WHERE call_id=?").get(id) as Row | undefined; }
    private open(k: CallKey): Row | null {
        if (!this.enabled())
            return null;
        const id = callRecordingId(k);
        if (!id)
            return null;
        this.maybeSweep();
        const at = this.now();
        fs.mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(this.dirOf(id), { recursive: true, mode: 0o700 });
        this.db.prepare("INSERT OR IGNORE INTO call_recordings(call_id,started_at,updated_at) VALUES (?,?,?)").run(id, at, at);
        return this.row(id)!;
    }
    private append(id: string, file: string, data: Uint8Array | string) {
        const fd = fs.openSync(path.join(this.dirOf(id), file), "a", 0o600);
        try {
            fs.writeSync(fd, data as any);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    private markCapped(r: Row) { this.db.prepare("UPDATE call_recordings SET capped=1 WHERE call_id=?").run(r.call_id); r.capped = 1; }
    private take(r: Row, bytes: number, timeline: boolean): boolean {
        const { maxCallBytes: cap, maxTotalBytes } = this.config();
        if (r.bytes + bytes > cap + (timeline ? TIMELINE_SLACK : 0)) {
            if (!r.capped) {
                this.markCapped(r);
                this.line(r, { src: "hub", kind: "capped", maxCallBytes: cap });
            }
            return false;
        }
        let total = this.total();
        if (total + bytes > maxTotalBytes) {
            for (const o of this.db.prepare("SELECT call_id, bytes FROM call_recordings WHERE call_id<>? ORDER BY updated_at").all(r.call_id) as Row[]) {
                if (total + bytes <= maxTotalBytes)
                    break;
                this.drop(o.call_id);
                total -= o.bytes;
            }
            if (total + bytes > maxTotalBytes) {
                if (!r.capped)
                    this.markCapped(r);
                return false;
            }
        }
        this.db.prepare("UPDATE call_recordings SET bytes=bytes+?, updated_at=? WHERE call_id=?").run(bytes, this.now(), r.call_id);
        r.bytes += bytes;
        return true;
    }
    private line(r: Row, event: Record<string, unknown>): boolean {
        let text: string;
        try {
            text = JSON.stringify({ t: this.now(), ...event }) + "\n";
        }
        catch {
            return false;
        }
        const size = Buffer.byteLength(text);
        if (size > MAX_EVENT_BYTES)
            return false;
        if (!this.take(r, size, true))
            return false;
        this.append(r.call_id, "timeline.jsonl", text);
        this.db.prepare("UPDATE call_recordings SET events=events+1 WHERE call_id=?").run(r.call_id);
        return true;
    }
    events(k: CallKey, events: unknown[]): number {
        const r = this.open(k);
        if (!r)
            return 0;
        let kept = 0;
        for (const e of events) {
            if (!e || typeof e !== "object" || Array.isArray(e))
                continue;
            const { src: _s, t: _t, ...rest } = e as Record<string, unknown>;
            if (this.line(r, { src: "browser", ...rest }))
                kept++;
        }
        return kept;
    }
    mic(k: CallKey, chunk: {
        seq: number;
        rate: number;
        at: number;
        pcm: Uint8Array;
    }): {
        ok: boolean;
        reason?: string;
    } {
        const r = this.open(k);
        if (!r)
            return { ok: false, reason: "off" };
        if (!MIC_RATES.includes(chunk.rate) || !chunk.pcm.byteLength || chunk.pcm.byteLength % 2)
            return { ok: false, reason: "format" };
        if (r.mic_rate !== null && r.mic_rate !== chunk.rate)
            return { ok: false, reason: "rate_changed" };
        if (chunk.seq <= r.mic_seq)
            return { ok: true, reason: "duplicate" };
        const index = JSON.stringify({ seq: chunk.seq, at: chunk.at, offset: r.mic_bytes, bytes: chunk.pcm.byteLength }) + "\n";
        if (r.capped || !this.take(r, chunk.pcm.byteLength + Buffer.byteLength(index), false))
            return { ok: false, reason: "capped" };
        if (chunk.seq !== r.mic_seq + 1)
            this.line(r, { src: "hub", kind: "mic-gap", missing: chunk.seq - r.mic_seq - 1 });
        this.append(r.call_id, "mic-index.jsonl", index);
        this.append(r.call_id, "mic.pcm", chunk.pcm);
        this.db.prepare("UPDATE call_recordings SET mic_rate=?, mic_seq=?, mic_bytes=mic_bytes+? WHERE call_id=?")
            .run(chunk.rate, chunk.seq, chunk.pcm.byteLength, r.call_id);
        return { ok: true };
    }
    assistant(k: CallKey, ledgerId: number, bytes: Uint8Array): void {
        try {
            if (!Number.isSafeInteger(ledgerId) || ledgerId < 1 || !bytes.byteLength)
                return;
            const r = this.open(k);
            if (!r || r.capped || !this.take(r, bytes.byteLength, false))
                return;
            this.append(r.call_id, `resident-${ledgerId}.pcm`, bytes);
        }
        catch (e) {
            this.say(`call recording: the resident audio not saved (${String((e as Error)?.message ?? e)})`);
        }
    }
    hubEvent(k: CallKey, e: Record<string, unknown>): void {
        try {
            const r = this.open(k);
            if (r) {
                const { src: _s, t: _t, ...rest } = e;
                this.line(r, { src: "hub", ...rest });
            }
        }
        catch (err) {
            this.say(`call recording: hub event not saved (${String((err as Error)?.message ?? err)})`);
        }
    }
    piece(k: CallKey, p: PieceRecord): void {
        try {
            const r = this.open(k);
            if (r)
                this.line(r, { src: "hub", kind: "piece", ...p });
        }
        catch (e) {
            this.say(`call recording: piece not saved (${String((e as Error)?.message ?? e)})`);
        }
    }
    private total() { return (this.db.prepare("SELECT COALESCE(SUM(bytes),0) n FROM call_recordings").get() as {
        n: number;
    }).n; }
    private say(m: string) { try {
        this.options.log?.(m);
    }
    catch { } }
    private removed: string[] = [];
    private drop(id: string) {
        if (!CALL_ID.test(id))
            return;
        fs.rmSync(this.dirOf(id), { recursive: true, force: true });
        this.db.prepare("DELETE FROM call_recordings WHERE call_id=?").run(id);
        this.removed.push(id);
    }
    private cutoff() { return this.now() - this.config().retainDays * 86400000; }
    private live(r: Row | undefined): r is Row {
        if (!r)
            return false;
        if (r.updated_at >= this.cutoff())
            return true;
        try {
            this.drop(r.call_id);
        }
        catch { }
        return false;
    }
    private maybeSweep() { if (this.now() - this.lastSweep >= SWEEP_EVERY_MS)
        this.sweep(); }
    sweep(): string[] {
        this.lastSweep = this.now();
        this.removed = [];
        const removed = this.removed, drop = (id: string) => this.drop(id);
        const { maxTotalBytes } = this.config(), cutoff = this.cutoff();
        for (const r of this.db.prepare("SELECT call_id FROM call_recordings WHERE updated_at < ?").all(cutoff) as Row[])
            drop(r.call_id);
        let total = this.total();
        for (const r of this.db.prepare("SELECT call_id, bytes FROM call_recordings ORDER BY updated_at").all() as Row[]) {
            if (total <= maxTotalBytes)
                break;
            drop(r.call_id);
            total -= r.bytes;
        }
        let untracked = 0;
        try {
            for (const name of fs.readdirSync(this.options.dir))
                if (CALL_ID.test(name) && !this.row(name) && fs.lstatSync(this.dirOf(name)).mtimeMs < this.now() - 3600000)
                    untracked++;
        }
        catch { }
        if (untracked)
            this.say(`call recording: preserved ${untracked} untracked folder(s) for inspection`);
        if (removed.length)
            this.say(`call recording: removed ${removed.length} old call(s)`);
        return [...removed];
    }
    list() {
        return (this.db.prepare("SELECT * FROM call_recordings ORDER BY started_at DESC LIMIT 200").all() as Row[]).filter(r => this.live(r)).map(r => this.summary(r));
    }
    private summary(r: Row) {
        let files: string[] = [];
        try {
            files = fs.readdirSync(this.dirOf(r.call_id)).filter(f => /^(mic|resident-[1-9][0-9]*)\.pcm$/.test(f)).map(f => f.slice(0, -4)).sort();
        }
        catch {
            files = [];
        }
        return { id: r.call_id, startedAt: r.started_at, updatedAt: r.updated_at, bytes: r.bytes, events: r.events,
            capped: !!r.capped, micRate: r.mic_rate, audio: files };
    }
    get(id: string) {
        if (!CALL_ID.test(id))
            return null;
        const r = this.row(id);
        if (!this.live(r))
            return null;
        let timeline = "";
        try {
            timeline = fs.readFileSync(path.join(this.dirOf(id), "timeline.jsonl"), "utf8");
        }
        catch {
            timeline = "";
        }
        let micIndex = "";
        try {
            micIndex = fs.readFileSync(path.join(this.dirOf(id), "mic-index.jsonl"), "utf8");
        }
        catch {
            micIndex = "";
        }
        return { ...this.summary(r), timeline, micIndex };
    }
    wav(id: string, name: string): Buffer | null {
        if (!CALL_ID.test(id) || !/^(mic|resident-[1-9][0-9]{0,15})$/.test(name))
            return null;
        const r = this.row(id);
        if (!this.live(r))
            return null;
        const rate = name === "mic" ? r.mic_rate : ASSISTANT_RATE;
        if (!rate)
            return null;
        let pcm: Buffer;
        try {
            pcm = fs.readFileSync(path.join(this.dirOf(id), `${name}.pcm`));
        }
        catch {
            return null;
        }
        return Buffer.concat([wavHeader(pcm.byteLength - (pcm.byteLength % 2), rate), pcm.subarray(0, pcm.byteLength - (pcm.byteLength % 2))]);
    }
}
export function startCallRecordingMaintenance(recorder: CallRecorder, everyMs = SWEEP_EVERY_MS): () => void {
    const run = () => { try {
        recorder.sweep();
    }
    catch { } };
    const first = setTimeout(run, 30000), every = setInterval(run, everyMs);
    first.unref?.();
    every.unref?.();
    return () => { clearTimeout(first); clearInterval(every); };
}
export function wavHeader(dataBytes: number, rate: number): Buffer {
    const h = Buffer.alloc(44);
    h.write("RIFF", 0);
    h.writeUInt32LE(36 + dataBytes, 4);
    h.write("WAVE", 8);
    h.write("fmt ", 12);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write("data", 36);
    h.writeUInt32LE(dataBytes, 40);
    return h;
}
export const CALL_RECORD_UPLOAD = "/api/v1/ledger/resident/call-record";
export const CALL_RECORDINGS = "/api/v1/ledger/resident/call-recordings";
export const MIC_CHUNK_MAX = 192 * 1024;
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export function mountCallRecorder(app: Hono, db: DB, auth: Auth, recorder: CallRecorder, policy: () => BrowserOriginPolicy): void {
    app.use(CALL_RECORD_UPLOAD + "/*", bodyLimit({ maxSize: 400000, onError: c => c.json({ error: "Recording upload too large." }, 413) }));
    app.use(CALL_RECORD_UPLOAD + "/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        const principal = ownerBrowserSession(c, db), origin = principal ? verifiedBrowserOrigin(c, policy()) : null;
        if (!principal || !origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return c.json({ error: "Call recording accepts only the owner's signed-in call page." }, 403);
        await next();
    });
    const call = async (c: any, keys: string[]) => {
        const principal = ownerBrowserSession(c, db)!;
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(k => !keys.includes(k)))
            return null;
        const k = { clientInstanceId: b.clientInstanceId, generation: b.generation };
        if (typeof k.clientInstanceId !== "string" || !callRecordingId(k))
            return null;
        if (!speechLeaseHeld(db, principal, k.clientInstanceId, k.generation))
            return { k, b, held: false };
        return { k, b, held: true };
    };
    app.post(CALL_RECORD_UPLOAD + "/events", async (c) => {
        const got = await call(c, ["clientInstanceId", "generation", "events"]);
        if (!got || !Array.isArray(got.b.events) || got.b.events.length > 200)
            return c.json({ error: "Send the call and up to 200 events." }, 400);
        if (!got.held)
            return c.json({ error: "This call is not active.", enabled: recorder.enabled() }, 409);
        if (!recorder.enabled())
            return c.json({ enabled: false, kept: 0 });
        return c.json({ enabled: true, kept: recorder.events(got.k, got.b.events) });
    });
    app.post(CALL_RECORD_UPLOAD + "/mic", async (c) => {
        const got = await call(c, ["clientInstanceId", "generation", "seq", "rate", "at", "pcm"]);
        const b = got?.b;
        if (!got || !Number.isSafeInteger(b.seq) || b.seq < 1 || !Number.isSafeInteger(b.rate) || !Number.isSafeInteger(b.at)
            || typeof b.pcm !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.pcm))
            return c.json({ error: "Send the call, seq, rate, capture time and base64 PCM." }, 400);
        if (!got.held)
            return c.json({ error: "This call is not active.", enabled: recorder.enabled() }, 409);
        if (!recorder.enabled())
            return c.json({ enabled: false, ok: false });
        const pcm = Buffer.from(b.pcm, "base64");
        if (pcm.byteLength > MIC_CHUNK_MAX)
            return c.json({ error: "Microphone chunk too large." }, 413);
        const result = recorder.mic(got.k, { seq: b.seq, rate: b.rate, at: b.at, pcm });
        return c.json({ enabled: true, ...result });
    });
    const reader = (c: any): boolean => {
        if (/^Bearer(?:\s|$)/i.test(c.req.header("authorization") ?? "")) {
            const who = auth(c), session = c.req.header("x-earmark-resident-session");
            return !!(who.ok && who.machine && session !== undefined
                && residentSessionBound(db, who.machine, session, (m, u) => ignoredSession(db, m, u)).ok);
        }
        return !!cookieUser(c, db);
    };
    const refused = (c: any) => c.json({ error: "Call recordings are read by the owner's dashboard or by the resident's resident session." }, 403);
    app.get(CALL_RECORDINGS, c => {
        if (!reader(c))
            return refused(c);
        c.header("Cache-Control", "no-store");
        return c.json({ config: recorder.config(), calls: recorder.list() });
    });
    app.get(CALL_RECORDINGS + "/:id", c => {
        if (!reader(c))
            return refused(c);
        c.header("Cache-Control", "no-store");
        const got = recorder.get(c.req.param("id") ?? "");
        return got ? c.json(got) : c.json({ error: "No such call recording." }, 404);
    });
    app.get(CALL_RECORDINGS + "/:id/audio/:name", c => {
        if (!reader(c))
            return refused(c);
        const wav = recorder.wav(c.req.param("id") ?? "", c.req.param("name") ?? "");
        if (!wav)
            return c.json({ error: "No such audio in that call recording." }, 404);
        return new Response(new Uint8Array(wav), { headers: { "content-type": "audio/wav", "cache-control": "no-store",
                "x-content-type-options": "nosniff", "content-disposition": "attachment" } });
    });
}
