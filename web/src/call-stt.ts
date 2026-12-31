import type { Recognition } from './speech-call';
import type { CallAudio, MicrophonePcm } from './speech-audio';
export interface CallSttTicket {
    token: string;
    url: string;
    model_id: string;
}
export interface CallSttLocalTicket {
    kind: 'local';
    url: string;
    model?: string;
}
export type CallSttAnyTicket = CallSttTicket | CallSttLocalTicket;
export const isLocalTicket = (t: CallSttAnyTicket): t is CallSttLocalTicket => (t as CallSttLocalTicket).kind === 'local';
export interface CallSttSocket {
    send(data: string): void;
    close(): void;
    onopen: (() => void) | null;
    onmessage: ((event: {
        data: unknown;
    }) => void) | null;
    onerror: (() => void) | null;
    onclose: (() => void) | null;
}
export interface CallSttDeps {
    ticket(signal: AbortSignal): Promise<CallSttAnyTicket>;
    divert?(ticket: CallSttLocalTicket, audio: CallAudio): Recognition;
    socket(url: string): CallSttSocket;
    timer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(id: ReturnType<typeof setTimeout>): void;
    clock?(): number;
}
export interface HeardWord {
    text: string;
    at: number;
    end: number;
}
export const CALL_SILENCE_SECS = 1.5;
export const CALL_LANGUAGE = 'en';
const BATCH_FRAMES = 5;
const PENDING_FRAMES = 50;
const OPEN_TIMEOUT_MS = 8000;
const PROVIDER_KINDS: Record<string, string> = {
    auth_error: 'provider-refused',
    unaccepted_terms: 'provider-refused',
    quota_exceeded: 'provider-quota',
    rate_limited: 'provider-rate-limited',
    commit_throttled: 'provider-rate-limited',
    session_time_limit_exceeded: 'no-speech',
    insufficient_audio_activity: 'no-speech',
};
export function base64Pcm(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
}
interface Result {
    isFinal: boolean;
    words?: HeardWord[];
    wordsPending?: boolean;
    [n: number]: {
        transcript: string;
    };
}
export class ElevenCallRecognition implements Recognition {
    lang = 'en-GB';
    continuous = true;
    interimResults = true;
    maxAlternatives = 1;
    onstart: Recognition['onstart'] = null;
    onend: Recognition['onend'] = null;
    onerror: Recognition['onerror'] = null;
    onresult: Recognition['onresult'] = null;
    readonly commitDelayMs = 60;
    private closed = false;
    private started = false;
    private socket: CallSttSocket | null = null;
    private pcm: MicrophonePcm | null = null;
    private ticketAbort = new AbortController();
    private openTimer: ReturnType<typeof setTimeout> | null = null;
    private pending: {
        bytes: Uint8Array;
        at: number;
    }[] = [];
    private sent = 0;
    private timeline: [
        number,
        number
    ][] = [];
    private awaiting: {
        index: number;
        text: string;
    }[] = [];
    private batch: Uint8Array[] = [];
    private open = false;
    private ready = false;
    private sampleRate = 0;
    private results: Result[] = [];
    private local: Recognition | null = null;
    private localSink: ((frame: ArrayBuffer) => void) | null = null;
    constructor(private readonly audio: CallAudio, private readonly deps: CallSttDeps) { }
    start(): void {
        if (this.started)
            throw Error('already started');
        this.started = true;
        if (!this.audio.microphonePcm)
            throw Error('Call microphone cannot stream');
        this.pcm = this.audio.microphonePcm(frame => this.frame(frame));
        this.sampleRate = this.pcm.sampleRate;
        void this.connect();
    }
    abort(): void { this.shutdown(); }
    private async connect() {
        let ticket: CallSttAnyTicket;
        try {
            ticket = await this.deps.ticket(this.ticketAbort.signal);
        }
        catch (error) {
            if (this.closed)
                return;
            const status = (error as {
                status?: number;
            })?.status;
            const reason = (error as {
                reason?: string;
            })?.reason;
            this.fail(status === 429 || reason === 'eleven_rate_limited' ? 'provider-rate-limited'
                : status === 503 && reason !== 'eleven_unreachable' ? 'provider-unavailable'
                    : reason === 'eleven_unauthorized' ? 'provider-refused'
                        : status === 409 || status === 403 ? 'lease-lost' : 'network');
            return;
        }
        if (this.closed)
            return;
        if (isLocalTicket(ticket)) {
            this.divert(ticket);
            return;
        }
        const query = new URLSearchParams({ model_id: ticket.model_id, token: ticket.token, audio_format: `pcm_${this.sampleRate}`,
            commit_strategy: 'vad', vad_silence_threshold_secs: String(CALL_SILENCE_SECS), language_code: CALL_LANGUAGE,
            ...(this.deps.clock ? { include_timestamps: 'true' } : {}) });
        let socket: CallSttSocket;
        try {
            socket = this.deps.socket(`${ticket.url}?${query}`);
        }
        catch {
            this.fail('network');
            return;
        }
        this.socket = socket;
        this.openTimer = this.deps.timer(() => { this.openTimer = null; if (!this.ready)
            this.fail('network'); }, OPEN_TIMEOUT_MS);
        socket.onopen = () => {
            if (this.closed)
                return;
            this.open = true;
            for (const frame of this.pending.splice(0))
                this.queue(frame.bytes, frame.at);
        };
        socket.onmessage = event => { if (!this.closed)
            this.receive(event.data); };
        socket.onerror = () => { if (!this.closed)
            this.fail('network'); };
        socket.onclose = () => { if (!this.closed)
            this.fail('network'); };
    }
    private frame(frame: ArrayBuffer) {
        if (this.closed)
            return;
        if (this.localSink) {
            this.localSink(frame);
            return;
        }
        const bytes = new Uint8Array(frame.slice(0)), at = this.deps.clock?.() ?? 0;
        if (!this.open) {
            if (this.pending.length >= PENDING_FRAMES)
                this.pending.shift();
            this.pending.push({ bytes, at });
            return;
        }
        this.queue(bytes, at);
    }
    private divert(ticket: CallSttLocalTicket) {
        if (!this.deps.divert) {
            this.fail('provider-unavailable');
            return;
        }
        const held: {
            sink: ((frame: ArrayBuffer) => void) | null;
        } = { sink: null };
        const audio = { microphonePcm: (s: (frame: ArrayBuffer) => void) => { held.sink = s; return { sampleRate: this.sampleRate, stop() { } }; } } as unknown as CallAudio;
        const local = this.deps.divert(ticket, audio);
        this.local = local;
        local.onstart = () => { if (!this.closed)
            this.onstart?.(); };
        local.onresult = event => { if (!this.closed)
            this.onresult?.(event); };
        local.onend = () => { if (!this.closed)
            this.onend?.(); };
        local.onerror = event => { if (this.closed)
            return; const handler = this.onerror; this.shutdown(); handler?.(event); };
        try {
            local.start();
        }
        catch {
            this.fail('audio-capture');
            return;
        }
        const sink = held.sink;
        if (!sink) {
            this.fail('audio-capture');
            return;
        }
        this.localSink = sink;
        for (const frame of this.pending.splice(0))
            sink(frame.bytes.buffer.slice(frame.bytes.byteOffset, frame.bytes.byteOffset + frame.bytes.byteLength) as ArrayBuffer);
    }
    private queue(bytes: Uint8Array, at: number) {
        this.timeline.push([this.sent, at]);
        if (this.timeline.length > 6000)
            this.timeline.splice(0, 1000);
        this.sent += bytes.byteLength / 2 / this.sampleRate;
        this.batch.push(bytes);
        if (this.batch.length < BATCH_FRAMES)
            return;
        const size = this.batch.reduce((n, b) => n + b.byteLength, 0), joined = new Uint8Array(size);
        let offset = 0;
        for (const b of this.batch.splice(0)) {
            joined.set(b, offset);
            offset += b.byteLength;
        }
        try {
            this.socket?.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: base64Pcm(joined), commit: false, sample_rate: this.sampleRate }));
        }
        catch { }
    }
    private receive(data: unknown) {
        let message: {
            message_type?: unknown;
            text?: unknown;
        };
        try {
            message = JSON.parse(String(data));
        }
        catch {
            return;
        }
        const type = typeof message.message_type === 'string' ? message.message_type : '';
        const text = typeof message.text === 'string' ? message.text.trim() : '';
        if (type === 'session_started') {
            if (this.openTimer !== null) {
                this.deps.clearTimer(this.openTimer);
                this.openTimer = null;
            }
            this.ready = true;
            this.onstart?.();
            return;
        }
        if (type === 'partial_transcript') {
            const last = this.results[this.results.length - 1];
            if (last?.isFinal && last[0].transcript === text)
                return;
            this.set(false, text);
            return;
        }
        if (type === 'committed_transcript') {
            this.set(true, text, undefined, !!this.deps.clock);
            return;
        }
        if (type === 'committed_transcript_with_timestamps') {
            const at = this.awaiting.findIndex(a => a.text === text);
            if (at < 0)
                return;
            const { index } = this.awaiting[at];
            this.awaiting.splice(at, 1);
            const result = this.results[index], words = this.words((message as {
                words?: unknown;
            }).words);
            if (!result?.isFinal || result[0].transcript !== text)
                return;
            this.results[index] = { isFinal: true, ...(words ? { words } : {}), 0: { transcript: text } };
            this.onresult?.({ resultIndex: index, results: this.results });
            return;
        }
        if (type in PROVIDER_KINDS) {
            this.fail(PROVIDER_KINDS[type]);
            return;
        }
        if (/error|exceeded|invalid|throttled|exhausted|overflow|unaccepted/.test(type))
            this.fail('provider-error');
    }
    private words(raw: unknown): HeardWord[] | undefined {
        if (!Array.isArray(raw) || !this.timeline.length)
            return undefined;
        const clockAt = (sec: number) => {
            let lo = 0, hi = this.timeline.length - 1;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (this.timeline[mid][0] <= sec)
                    lo = mid;
                else
                    hi = mid - 1;
            }
            const [audio, at] = this.timeline[lo];
            return at + (sec - audio) * 1000;
        };
        const out: HeardWord[] = [];
        for (const w of raw as {
            text?: unknown;
            start?: unknown;
            end?: unknown;
            type?: unknown;
        }[]) {
            if (!w || (w.type !== undefined && w.type !== 'word') || typeof w.text !== 'string' || !w.text.trim())
                continue;
            if (typeof w.start !== 'number' || typeof w.end !== 'number' || !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start < 0)
                return undefined;
            out.push({ text: w.text.trim(), at: clockAt(w.start), end: clockAt(w.end) });
        }
        return out.length ? out : undefined;
    }
    private set(final: boolean, text: string, words?: HeardWord[], pending = false) {
        const index = this.results.length && !this.results[this.results.length - 1].isFinal ? this.results.length - 1 : this.results.length;
        if (!text && index === this.results.length)
            return;
        const result: Result = { isFinal: final && !!text, ...(final && words ? { words } : {}), ...(final && text && pending ? { wordsPending: true } : {}), 0: { transcript: text } };
        if (final && text && pending) {
            this.awaiting.push({ index, text });
            if (this.awaiting.length > 16)
                this.awaiting.shift();
        }
        this.results[index] = result;
        this.onresult?.({ resultIndex: index, results: this.results });
        if (final && !text)
            this.results.length = index;
    }
    private fail(error: string) {
        if (this.closed)
            return;
        const handler = this.onerror;
        this.shutdown();
        handler?.({ error });
    }
    private shutdown() {
        if (this.closed)
            return;
        this.closed = true;
        this.ticketAbort.abort();
        if (this.openTimer !== null) {
            this.deps.clearTimer(this.openTimer);
            this.openTimer = null;
        }
        this.awaiting = [];
        this.local?.abort();
        this.local = null;
        this.localSink = null;
        this.pcm?.stop();
        this.pcm = null;
        this.pending = [];
        this.batch = [];
        const socket = this.socket;
        this.socket = null;
        if (socket) {
            socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
            try {
                socket.close();
            }
            catch { }
        }
    }
}
