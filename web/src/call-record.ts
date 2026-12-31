import type { VoiceSample } from './speech-vad';
export const RECORD_BASE = '/api/v1/ledger/resident/call-record';
export const MIC_RECORD_RATE = 16000;
const MIC_CHUNK_SAMPLES = MIC_RECORD_RATE * 2, MIC_BACKLOG_SAMPLES = MIC_RECORD_RATE * 30;
export const UPLOAD_TIMEOUT_MS = 10000, STOP_WAIT_MS = 1500;
const MAX_EVENTS = 1000, EVENTS_PER_POST = 200, FLUSH_MS = 2000, LEVEL_WINDOW_MS = 200;
export interface RecordDeps {
    fetch: typeof fetch;
    now(): number;
    timer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(id: ReturnType<typeof setTimeout>): void;
}
type Call = {
    clientInstanceId: string;
    generation: number;
};
export function micResampler(from: number) {
    let prev: number | null = null, pos = 0;
    const step = from / MIC_RECORD_RATE;
    return (input: Int16Array): Int16Array => {
        if (from === MIC_RECORD_RATE)
            return input.slice();
        const lead = prev === null ? 0 : 1, window = new Int16Array(input.length + lead);
        if (prev !== null)
            window[0] = prev;
        window.set(input, lead);
        if (window.length < 2) {
            if (window.length)
                prev = window[window.length - 1]!;
            return new Int16Array(0);
        }
        const out: number[] = [];
        while (pos < window.length - 1) {
            const i = Math.floor(pos), f = pos - i;
            out.push(Math.round(window[i]! * (1 - f) + window[i + 1]! * f));
            pos += step;
        }
        pos -= window.length - 1;
        prev = window[window.length - 1]!;
        return Int16Array.from(out);
    };
}
const base64 = (bytes: Uint8Array) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
};
export class CallRecordClient {
    csrf: string | null = null;
    private call: Call | null = null;
    private on = false;
    private events: Record<string, unknown>[] = [];
    private dropped = 0;
    private mic: Int16Array[] = [];
    private micSamples = 0;
    private micAt: number | null = null;
    private micSeq = 0;
    private micGap = false;
    private resample: ((i: Int16Array) => Int16Array) | null = null;
    private resampleFrom = 0;
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private flushing: Promise<void> | null = null;
    private level: {
        from: number;
        input: number;
        output: number;
        echo: number;
        n: number;
    } | null = null;
    constructor(private readonly deps: RecordDeps) { }
    get active() { return this.call !== null && this.on; }
    start(call: Call, enabled: unknown = false) {
        const on = enabled === true;
        const same = !!this.call && this.call.clientInstanceId === call.clientInstanceId && this.call.generation === call.generation;
        if (same && this.on === on)
            return;
        const seq = same ? this.micSeq : 0;
        this.reset();
        this.micSeq = seq;
        this.micGap = seq > 0;
        this.call = { ...call };
        this.on = on;
        this.event({ kind: 'call-start' });
        this.schedule();
    }
    async stop() {
        if (!this.call)
            return;
        this.event({ kind: 'call-end' });
        if (this.flushTimer !== null) {
            this.deps.clearTimer(this.flushTimer);
            this.flushTimer = null;
        }
        const call = this.call;
        let wait: ReturnType<typeof setTimeout> | null = null;
        try {
            await Promise.race([this.flush(true), new Promise<void>(resolve => { wait = this.deps.timer(resolve, STOP_WAIT_MS); })]);
        }
        catch { }
        finally {
            if (wait !== null)
                this.deps.clearTimer(wait);
        }
        if (this.call === call)
            this.reset();
    }
    private reset() {
        if (this.flushTimer !== null)
            this.deps.clearTimer(this.flushTimer);
        this.flushTimer = null;
        this.call = null;
        this.on = false;
        this.events = [];
        this.dropped = 0;
        this.mic = [];
        this.micSamples = 0;
        this.micAt = null;
        this.micSeq = 0;
        this.micGap = false;
        this.resample = null;
        this.resampleFrom = 0;
        this.level = null;
    }
    event(e: Record<string, unknown>) {
        if (!this.active)
            return;
        if (this.events.length >= MAX_EVENTS) {
            this.events.shift();
            this.dropped++;
        }
        this.events.push({ ...e, wall: this.deps.now() });
    }
    sample(s: VoiceSample) {
        if (!this.active)
            return;
        const at = this.deps.now();
        if (this.level && at - this.level.from >= LEVEL_WINDOW_MS)
            this.closeLevel();
        this.level ??= { from: at, input: 0, output: 0, echo: 0, n: 0 };
        const l = this.level;
        l.input = Math.max(l.input, Number(s.input) || 0);
        l.output = Math.max(l.output, Number(s.output) || 0);
        l.echo = Math.max(l.echo, Number(s.echo) || 0);
        l.n++;
    }
    private closeLevel() {
        const l = this.level;
        this.level = null;
        if (!l)
            return;
        const r = (v: number) => Math.round(v * 1e4) / 1e4;
        this.event({ kind: 'level', from: l.from, input: r(l.input), output: r(l.output), echo: r(l.echo), n: l.n });
    }
    micFrame(frame: ArrayBuffer, rate: number) {
        if (!this.active || !rate || frame.byteLength < 2)
            return;
        if (this.resampleFrom !== rate) {
            this.resample = micResampler(rate);
            this.resampleFrom = rate;
        }
        const out = this.resample!(new Int16Array(frame.slice(0, frame.byteLength - (frame.byteLength % 2))));
        if (!out.length)
            return;
        const at = Math.round(this.deps.now() - (frame.byteLength / 2 / rate) * 1000);
        if (this.micSamples === 0)
            this.micAt = at;
        this.mic.push(out);
        this.micSamples += out.length;
        while (this.micSamples > MIC_BACKLOG_SAMPLES && this.mic.length > 1) {
            const lost = this.mic.shift()!;
            this.micSamples -= lost.length;
            this.micAt = null;
            this.micGap = true;
        }
    }
    private schedule() {
        if (this.flushTimer !== null || !this.active)
            return;
        this.flushTimer = this.deps.timer(() => { this.flushTimer = null; void this.flush(false).finally(() => this.schedule()); }, FLUSH_MS);
    }
    private async post(path: string, body: unknown): Promise<{
        status: number;
        enabled?: boolean;
    }> {
        const abort = new AbortController(), timeout = this.deps.timer(() => abort.abort(), UPLOAD_TIMEOUT_MS);
        try {
            const response = await this.deps.fetch(RECORD_BASE + path, { method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: abort.signal,
                headers: { 'content-type': 'application/json', 'x-earmark-csrf': this.csrf || '' }, body: JSON.stringify(body) });
            const json = await response.json().catch(() => null) as {
                enabled?: unknown;
            } | null;
            return { status: response.status, enabled: typeof json?.enabled === 'boolean' ? json.enabled : undefined };
        }
        finally {
            this.deps.clearTimer(timeout);
        }
    }
    private heard(result: {
        status: number;
        enabled?: boolean;
    }) {
        if (result.enabled === false || result.status === 409 || result.status === 403) {
            this.on = false;
            this.events = [];
            this.mic = [];
            this.micSamples = 0;
        }
    }
    flush(final: boolean): Promise<void> {
        if (this.flushing)
            return final ? this.flushing.then(() => this.flush(true)) : this.flushing;
        const run = (async () => {
            const call = this.call;
            if (!call || !this.on)
                return;
            if (final)
                this.closeLevel();
            try {
                if (this.dropped) {
                    this.events.unshift({ kind: 'events-dropped', count: this.dropped, wall: this.deps.now() });
                    this.dropped = 0;
                }
                while (this.events.length && this.on && this.call === call) {
                    const batch = this.events.slice(0, EVENTS_PER_POST);
                    const result = await this.post('/events', { ...call, events: batch });
                    if (this.call !== call)
                        return;
                    if (result.status !== 200) {
                        this.heard(result);
                        break;
                    }
                    this.events.splice(0, batch.length);
                    this.heard(result);
                }
                while (this.on && this.call === call && this.micSamples > 0 && (final || this.micSamples >= MIC_CHUNK_SAMPLES)) {
                    const take: Int16Array[] = [];
                    let n = 0;
                    while (this.mic.length && n < MIC_CHUNK_SAMPLES * 2) {
                        const c = this.mic.shift()!;
                        take.push(c);
                        n += c.length;
                    }
                    const joined = new Int16Array(n);
                    let o = 0;
                    for (const c of take) {
                        joined.set(c, o);
                        o += c.length;
                    }
                    const at = this.micAt ?? this.deps.now();
                    this.micSamples -= n;
                    this.micAt = this.micSamples ? at + Math.round((n / MIC_RECORD_RATE) * 1000) : null;
                    if (this.micGap) {
                        this.micSeq++;
                        this.micGap = false;
                    }
                    const seq = ++this.micSeq;
                    const result = await this.post('/mic', { ...call, seq, rate: MIC_RECORD_RATE, at, pcm: base64(new Uint8Array(joined.buffer)) });
                    if (this.call !== call)
                        return;
                    this.heard(result);
                    if (result.status !== 200)
                        break;
                }
            }
            catch { }
        })();
        this.flushing = run.finally(() => { this.flushing = null; });
        return this.flushing;
    }
}
