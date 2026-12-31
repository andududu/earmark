import fs from "node:fs";
import path from "node:path";
const TRACKS = ["me", "others"] as const;
type Track = typeof TRACKS[number];
const RATE = 16000, BYTES_PER_MS = RATE * 2 / 1000;
const SEND_MAX = RATE;
const PARTIAL_POST_MS = 700, RECONNECT_MS = 2000, MAX_CONNECTS = 40, FINAL_WAIT_MS = 3000;
const HOLD_LIMIT_MS = 20000;
const SOCKET_OPEN = 1;
export interface LiveSocket {
    readyState: number;
    send(data: string): void;
    close(): void;
    onopen: (() => void) | null;
    onmessage: ((event: {
        data: unknown;
    }) => void) | null;
    onclose: ((event: {
        code?: number;
    }) => void) | null;
    onerror: ((event: unknown) => void) | null;
}
export interface LiveStreamOptions {
    hubUrl: string;
    token: string;
    fetch?: typeof fetch;
    socket?: (url: string) => LiveSocket;
    now?: () => number;
    readMs?: number;
    log?: (line: string) => void;
}
interface Ticket {
    token: string;
    url: string;
    model_id: string;
    audio_format: string;
    sample_rate: number;
    languages?: unknown;
}
export const liveLanguages = (raw: unknown): string[] => Array.isArray(raw)
    ? [...new Set(raw.filter((v): v is string => typeof v === "string" && /^[a-z]{2,3}$/.test(v)))].slice(0, 6) : [];
const pieceName = (track: Track, seq: number) => `${track}-${String(seq).padStart(6, "0")}.pcm`;
const PART = /^(me|others)-(\d{6})\.pcm(\.part)?$/;
export function pieceMs(dir: string): number {
    try {
        const first = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").split("\n").find(l => l.includes('"started"'));
        const seconds = first ? Number((JSON.parse(first) as {
            chunk_seconds?: unknown;
        }).chunk_seconds) : NaN;
        return Number.isSafeInteger(seconds) && seconds >= 5 && seconds <= 120 ? seconds * 1000 : 30000;
    }
    catch {
        return 30000;
    }
}
export function startPiece(dir: string, track: Track): number {
    let part = 0, closed = 0;
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const m = PART.exec(name);
        if (!m || m[1] !== track)
            continue;
        const seq = Number(m[2]);
        if (m[3])
            part = Math.max(part, seq);
        else
            closed = Math.max(closed, seq);
    }
    return part || closed + 1;
}
export class MeetingLiveStreams {
    private readonly streams = new Map<string, TrackStream>();
    private readonly refused = new Set<string>();
    constructor(private readonly o: LiveStreamOptions) { }
    sync(active: {
        id: string;
        dir: string;
    }[], offered: boolean): void {
        const want = new Set(offered ? active.flatMap(a => TRACKS.map(t => `${a.id}:${t}`)) : []);
        for (const [key, s] of this.streams)
            if (!want.has(key))
                s.drain();
        for (const key of this.refused)
            if (!active.some(a => key.startsWith(`${a.id}:`)))
                this.refused.delete(key);
        if (!offered)
            return;
        for (const a of active)
            for (const track of TRACKS) {
                const key = `${a.id}:${track}`, existing = this.streams.get(key);
                if ((existing && !existing.finished) || this.refused.has(key))
                    continue;
                const stream = new TrackStream(a.id, track, a.dir, this.o, refused => {
                    if (refused)
                        this.refused.add(key);
                    if (this.streams.get(key) === stream)
                        this.streams.delete(key);
                });
                this.streams.set(key, stream);
                stream.start();
            }
    }
    holds(id: string, track: string, seq: number): boolean {
        const s = this.streams.get(`${id}:${track}`);
        return !!s && s.holding(seq);
    }
    active(): string[] { return [...this.streams.keys()]; }
    stopAll(): void { for (const s of this.streams.values())
        s.drain(); }
}
class TrackStream {
    finished = false;
    private seq = 0;
    private offset = 0;
    private baseMs = 0;
    private piece = 30000;
    private socket: LiveSocket | null = null;
    private connecting = false;
    private connects = 0;
    private draining = false;
    private timer: ReturnType<typeof setInterval> | null = null;
    private lastOpenAt = 0;
    private committed = 0;
    private lineStart: number | null = null;
    private lastEnd = 0;
    private partial = "";
    private partialSentAt = 0;
    private posts: Promise<unknown> = Promise.resolve();
    private sentBytes = 0;
    private heard = 0;
    constructor(private readonly id: string, private readonly track: Track, private readonly dir: string, private readonly o: LiveStreamOptions, private readonly onDone: (refused: boolean) => void) { }
    private refusedByHub = false;
    private now() { return this.o.now?.() ?? Date.now(); }
    private log(line: string) { this.o.log?.(`meetings: ${this.id} live ${this.track}: ${line}`); }
    private get posMs() { return this.baseMs + Math.floor(this.offset / BYTES_PER_MS); }
    start(): void {
        this.piece = pieceMs(this.dir);
        this.seq = startPiece(this.dir, this.track);
        this.baseMs = (this.seq - 1) * this.piece;
        this.lastOpenAt = this.now();
        this.log(`starting at piece ${this.seq} (${this.piece / 1000} s pieces)`);
        void this.connect();
        this.timer = setInterval(() => this.tick(), this.o.readMs ?? 250);
        (this.timer as {
            unref?: () => void;
        }).unref?.();
    }
    holding(seq: number): boolean {
        if (this.finished || seq < this.seq)
            return false;
        return this.open() || this.now() - this.lastOpenAt < HOLD_LIMIT_MS;
    }
    drain(): void {
        if (this.draining || this.finished)
            return;
        this.draining = true;
        this.log("recording ended; reading the last piece");
    }
    private open() { return !!this.socket && this.socket.readyState === SOCKET_OPEN; }
    private async connect(): Promise<void> {
        if (this.connecting || this.finished || this.open())
            return;
        if (this.connects >= MAX_CONNECTS) {
            this.log(`gave up after ${this.connects} connections`);
            this.finish();
            return;
        }
        this.connecting = true;
        this.connects++;
        let ticket: Ticket | null = null;
        try {
            const res = await (this.o.fetch ?? fetch)(`${this.o.hubUrl}/api/v1/ledger/meetings/${this.id}/live/token`, { method: "POST",
                headers: { authorization: `Bearer ${this.o.token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(15000) });
            const body = await res.json().catch(() => null) as (Ticket & {
                error?: string;
            }) | null;
            if (!res.ok || !body?.token || !/^wss:\/\/api\.elevenlabs\.io\//.test(String(body.url))) {
                this.log(`no realtime token (${res.status}${body?.error ? `: ${body.error}` : ""})`);
                this.connecting = false;
                if (res.status === 404 || res.status === 409 || res.status === 503) {
                    this.refusedByHub = true;
                    this.finish();
                    return;
                }
                this.retry();
                return;
            }
            ticket = body;
        }
        catch (e) {
            this.log(`token request failed (${(e as Error).name})`);
            this.connecting = false;
            this.retry();
            return;
        }
        const query = new URLSearchParams({ model_id: ticket.model_id, token: ticket.token, audio_format: ticket.audio_format, commit_strategy: "vad" });
        const languages = liveLanguages(ticket.languages);
        languages.forEach((l, i) => query.append(i ? "secondary_languages" : "language_code", l));
        let socket: LiveSocket;
        try {
            socket = (this.o.socket ?? ((url: string) => new WebSocket(url) as unknown as LiveSocket))(`${ticket.url}?${query}`);
        }
        catch {
            this.log("could not open the realtime socket");
            this.connecting = false;
            this.retry();
            return;
        }
        this.socket = socket;
        let opened = false;
        socket.onopen = () => { opened = true; this.connecting = false; this.lastOpenAt = this.now(); this.log(`connected (connection ${this.connects}, languages ${languages.join(" ") || "any"})`); };
        socket.onmessage = event => this.message(event.data);
        socket.onerror = () => { };
        socket.onclose = event => {
            if (this.socket === socket)
                this.socket = null;
            this.connecting = false;
            if (opened)
                this.lastOpenAt = this.now();
            if (this.finished)
                return;
            this.log(`realtime socket closed (code ${event?.code ?? "?"})`);
            this.retry();
        };
    }
    private retry(): void {
        if (this.finished)
            return;
        const t = setTimeout(() => void this.connect(), RECONNECT_MS);
        (t as {
            unref?: () => void;
        }).unref?.();
    }
    private tick(): void {
        if (this.finished)
            return;
        if (!this.open() && this.now() - this.lastOpenAt < HOLD_LIMIT_MS)
            return;
        try {
            for (let guard = 0; guard < 4; guard++) {
                const part = path.join(this.dir, `${pieceName(this.track, this.seq)}.part`), closed = path.join(this.dir, pieceName(this.track, this.seq));
                if (fs.existsSync(part)) {
                    this.read(part);
                    return;
                }
                if (fs.existsSync(closed)) {
                    this.read(closed);
                    this.next();
                    continue;
                }
                const later = [this.seq + 1, this.seq + 2].find(s => fs.existsSync(path.join(this.dir, `${pieceName(this.track, s)}.part`)) || fs.existsSync(path.join(this.dir, pieceName(this.track, s))));
                if (later) {
                    this.log(`piece ${this.seq} was gone before it was read; continuing at ${later}`);
                    this.seq = later;
                    this.offset = 0;
                    this.baseMs = (later - 1) * this.piece;
                    continue;
                }
                if (this.draining)
                    this.finish();
                return;
            }
        }
        catch (e) {
            this.log(`read failed (${(e as Error).message})`);
        }
    }
    private next(): void { this.seq++; this.offset = 0; this.baseMs = (this.seq - 1) * this.piece; }
    private read(file: string): void {
        const fd = fs.openSync(file, "r");
        try {
            const size = fs.fstatSync(fd).size;
            let available = size - this.offset;
            available -= available % 2;
            while (available > 0) {
                const n = Math.min(available, SEND_MAX), buf = Buffer.alloc(n);
                const got = fs.readSync(fd, buf, 0, n, this.offset);
                if (got <= 0)
                    break;
                const even = got - (got % 2);
                this.send(buf.subarray(0, even), false);
                this.offset += even;
                available -= even;
                this.heard = this.posMs;
            }
        }
        finally {
            fs.closeSync(fd);
        }
    }
    private send(pcm: Buffer, commit: boolean): void {
        if (!this.open())
            return;
        try {
            this.socket!.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: pcm.toString("base64"), commit, sample_rate: RATE }));
            this.sentBytes += pcm.length;
        }
        catch { }
    }
    private message(data: unknown): void {
        let m: {
            message_type?: unknown;
            text?: unknown;
        };
        try {
            m = JSON.parse(String(data));
        }
        catch {
            return;
        }
        const type = typeof m.message_type === "string" ? m.message_type : "";
        const text = typeof m.text === "string" ? m.text.trim() : "";
        if (type === "partial_transcript") {
            if (!text)
                return;
            if (this.lineStart === null)
                this.lineStart = Math.max(this.lastEnd, this.heard - 1500);
            this.partial = text;
            if (this.now() - this.partialSentAt >= PARTIAL_POST_MS) {
                this.partialSentAt = this.now();
                this.post({ kind: "partial", text });
            }
        }
        else if (type === "committed_transcript" || type === "committed_transcript_with_timestamps") {
            const start = this.lineStart ?? Math.max(this.lastEnd, this.heard - 1500), end = Math.max(start, this.heard);
            this.lineStart = null;
            this.partial = "";
            this.lastEnd = end;
            if (!text)
                return;
            this.committed++;
            this.post({ kind: "committed", n: this.committed, start_ms: start, end_ms: end, text });
        }
        else if (type && type !== "session_started") {
            this.log(`realtime said ${type.replace(/[^a-z_]/gi, "").slice(0, 40)}`);
        }
    }
    private post(body: Record<string, unknown>): void {
        this.posts = this.posts.then(async () => {
            try {
                const res = await (this.o.fetch ?? fetch)(`${this.o.hubUrl}/api/v1/ledger/meetings/${this.id}/live/text`, { method: "POST",
                    headers: { authorization: `Bearer ${this.o.token}`, "content-type": "application/json" },
                    body: JSON.stringify({ track: this.track, ...body }), signal: AbortSignal.timeout(10000) });
                if (!res.ok)
                    this.log(`hub refused ${body.kind} text (${res.status})`);
            }
            catch (e) {
                this.log(`could not send ${body.kind} text (${(e as Error).name})`);
            }
        });
    }
    private finish(): void {
        if (this.finished)
            return;
        this.finished = true;
        if (this.timer)
            clearInterval(this.timer);
        const socket = this.socket;
        const done = () => {
            try {
                socket?.close();
            }
            catch { }
            if (this.partial)
                this.post({ kind: "committed", n: ++this.committed, start_ms: this.lineStart ?? this.lastEnd, end_ms: Math.max(this.lineStart ?? this.lastEnd, this.heard), text: this.partial });
            this.log(`finished: ${this.committed} lines, ${Math.round(this.sentBytes / BYTES_PER_MS / 1000)} s of audio sent`);
            this.onDone(this.refusedByHub);
        };
        if (socket && socket.readyState === SOCKET_OPEN) {
            try {
                socket.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: Buffer.alloc(3200).toString("base64"), commit: true, sample_rate: RATE }));
            }
            catch { }
            const previous = socket.onmessage;
            let closed = false;
            const close = () => { if (!closed) {
                closed = true;
                done();
            } };
            socket.onmessage = event => {
                previous?.(event);
                try {
                    if (String((JSON.parse(String(event.data)) as {
                        message_type?: string;
                    }).message_type).startsWith("committed_transcript"))
                        close();
                }
                catch { }
            };
            const t = setTimeout(close, FINAL_WAIT_MS);
            (t as {
                unref?: () => void;
            }).unref?.();
        }
        else
            done();
    }
}
