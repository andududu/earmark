import type { Recognition } from './speech-call';
import type { CallAudio, MicrophonePcm } from './speech-audio';
import { LinearResampler } from './speech-audio';
import { isLocalTicket, type CallSttAnyTicket, type CallSttLocalTicket } from './call-stt';
export { isLocalTicket, type CallSttAnyTicket, type CallSttLocalTicket };
export interface LocalSttSocket {
    send(data: Uint8Array): void;
    close(): void;
    onopen: (() => void) | null;
    onmessage: ((event: {
        data: unknown;
    }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((event: {
        code?: number;
        reason?: string;
    }) => void) | null;
}
export interface LocalSttDeps {
    socket(url: string): LocalSttSocket;
    timer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(id: ReturnType<typeof setTimeout>): void;
}
export const LOCAL_STT_RATE = 16000;
const FRAME_SAMPLES = 1600;
export const PENDING_FRAMES = 10;
const OPEN_TIMEOUT_MS = 8000;
export const CLOSE_LOCAL_FAILED = 4013, CLOSE_LEASE_GONE = 4001;
export function localSocketUrl(path: string, location: {
    protocol: string;
    host: string;
}): string {
    return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${path}`;
}
interface Result {
    isFinal: boolean;
    [n: number]: {
        transcript: string;
    };
}
export class LocalCallRecognition implements Recognition {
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
    private open = false;
    private socket: LocalSttSocket | null = null;
    private pcm: MicrophonePcm | null = null;
    private resampler: LinearResampler | null = null;
    private openTimer: ReturnType<typeof setTimeout> | null = null;
    private pending: Uint8Array[] = [];
    private batch: Int16Array[] = [];
    private batched = 0;
    private results: Result[] = [];
    constructor(private readonly audio: CallAudio, private readonly deps: LocalSttDeps, private readonly ticket: CallSttLocalTicket) { }
    start(): void {
        if (this.started)
            throw Error('already started');
        this.started = true;
        if (!this.audio.microphonePcm)
            throw Error('Call microphone cannot stream');
        this.pcm = this.audio.microphonePcm(frame => this.frame(frame));
        if (this.pcm.sampleRate !== LOCAL_STT_RATE)
            this.resampler = new LinearResampler(this.pcm.sampleRate, LOCAL_STT_RATE);
        let socket: LocalSttSocket;
        try {
            socket = this.deps.socket(this.ticket.url);
        }
        catch {
            this.fail('network');
            return;
        }
        this.socket = socket;
        this.openTimer = this.deps.timer(() => { this.openTimer = null; if (!this.open)
            this.fail('network'); }, OPEN_TIMEOUT_MS);
        socket.onopen = () => {
            if (this.closed)
                return;
            this.open = true;
            if (this.openTimer !== null) {
                this.deps.clearTimer(this.openTimer);
                this.openTimer = null;
            }
            this.onstart?.();
            for (const bytes of this.pending.splice(0))
                this.send(bytes);
        };
        socket.onmessage = event => { if (!this.closed)
            this.receive(event.data); };
        socket.onerror = () => { if (!this.closed)
            this.fail('network'); };
        socket.onclose = event => {
            if (this.closed)
                return;
            if (event?.code === CLOSE_LOCAL_FAILED)
                this.fail('no-speech');
            else if (event?.code === CLOSE_LEASE_GONE)
                this.fail('lease-lost');
            else
                this.fail('network');
        };
    }
    abort(): void { this.shutdown(); }
    private frame(frame: ArrayBuffer) {
        if (this.closed)
            return;
        const input = new Int16Array(frame.slice(0));
        let samples = input;
        if (this.resampler) {
            const f = new Float32Array(input.length);
            for (let i = 0; i < input.length; i++)
                f[i] = input[i] / 32768;
            const out = this.resampler.push(f);
            samples = new Int16Array(out.length);
            for (let i = 0; i < out.length; i++)
                samples[i] = Math.max(-32768, Math.min(32767, Math.round(out[i] * 32768)));
        }
        this.batch.push(samples);
        this.batched += samples.length;
        while (this.batched >= FRAME_SAMPLES) {
            const joined = new Int16Array(this.batched);
            let offset = 0;
            for (const b of this.batch.splice(0)) {
                joined.set(b, offset);
                offset += b.length;
            }
            const bytes = new Uint8Array(joined.buffer, 0, FRAME_SAMPLES * 2).slice();
            const rest = joined.subarray(FRAME_SAMPLES);
            this.batch = rest.length ? [rest.slice()] : [];
            this.batched = rest.length;
            if (this.open)
                this.send(bytes);
            else {
                if (this.pending.length >= PENDING_FRAMES)
                    this.pending.shift();
                this.pending.push(bytes);
            }
        }
    }
    private send(bytes: Uint8Array) {
        try {
            this.socket?.send(bytes);
        }
        catch { }
    }
    private receive(data: unknown) {
        if (typeof data !== 'string')
            return;
        let message: {
            type?: unknown;
            text?: unknown;
            empty?: unknown;
        };
        try {
            message = JSON.parse(data);
        }
        catch {
            return;
        }
        const text = typeof message.text === 'string' ? message.text.trim() : '';
        if (message.type === 'partial') {
            const last = this.results[this.results.length - 1];
            if (last?.isFinal && last[0].transcript === text)
                return;
            this.set(false, text);
        }
        else if (message.type === 'final') {
            this.set(true, message.empty === true ? '' : text);
        }
        else if (message.type === 'error')
            this.fail('provider-error');
    }
    private set(final: boolean, text: string) {
        const index = this.results.length && !this.results[this.results.length - 1].isFinal ? this.results.length - 1 : this.results.length;
        if (!text && index === this.results.length)
            return;
        this.results[index] = { isFinal: final && !!text, 0: { transcript: text } };
        this.onresult?.({ resultIndex: index, results: this.results } as never);
        if (final && !text)
            this.results.length = index;
    }
    private fail(error: string) {
        if (this.closed)
            return;
        const handler = this.onerror;
        this.shutdown();
        handler?.({ error } as never);
    }
    private shutdown() {
        if (this.closed)
            return;
        this.closed = true;
        if (this.openTimer !== null) {
            this.deps.clearTimer(this.openTimer);
            this.openTimer = null;
        }
        this.pcm?.stop();
        this.pcm = null;
        this.pending = [];
        this.batch = [];
        this.batched = 0;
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
