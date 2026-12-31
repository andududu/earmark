import type { VoiceSample } from './speech-vad';
export interface MicrophonePcm {
    readonly sampleRate: number;
    stop(): void;
}
export interface CallAudio {
    microphonePcm?(sink: (frame: ArrayBuffer) => void): MicrophonePcm;
    pauseMicrophone(): void;
    resumeMicrophone(signal: AbortSignal): Promise<void>;
    interrupt(): void;
    duck?(level: number): void;
    outputLatencyMs?(): number;
    play(response: Response, signal: AbortSignal, onStart: () => void): Promise<void>;
    close(): Promise<void>;
    resumeContext?(): Promise<boolean>;
}
export type AudioPath = 'web' | 'element';
export interface CallAudioOptions {
    audioPath?: AudioPath;
    log?: (record: Record<string, unknown>) => void;
}
export const ECHO_READOUT_MIN_FRAMES = 25, ECHO_READOUT_QUIET_MS = 500, ECHO_READOUT_PLAYING = 0.004, ECHO_READOUT_ECHO = 0.62;
export class LinearResampler {
    private pos = 1;
    private last = 0;
    private primed = false;
    constructor(private readonly inRate: number, private readonly outRate: number) { }
    push(input: Float32Array): Float32Array {
        const n = input.length;
        if (!n)
            return new Float32Array(0);
        if (!this.primed) {
            this.last = input[0];
            this.primed = true;
        }
        const step = this.inRate / this.outRate, out: number[] = [];
        while (this.pos < n) {
            const i = Math.floor(this.pos), f = this.pos - i, a = i === 0 ? this.last : input[i - 1], b = input[i];
            out.push(a + (b - a) * f);
            this.pos += step;
        }
        this.pos -= n;
        this.last = input[n - 1];
        return Float32Array.from(out);
    }
}
export const ELEMENT_LEAD_S = 0.12, ELEMENT_LOOKAHEAD_S = 0.4, ELEMENT_RAMP_S = 0.015;
export const DEFAULT_LEAD_S = 0.08, DEFAULT_LOOKAHEAD_S = 0.4, UNDERRUN_FADE_S = 0.004;
export class EchoReadout {
    private frames = 0;
    private sumIn = 0;
    private sumOut = 0;
    private echo = 0;
    private quietSince: number | null = null;
    constructor(private readonly emit: (r: {
        playingFrames: number;
        meanInput: number;
        meanOutput: number;
        coupling: number;
        echoFrameShare: number;
    }) => void) { }
    push(s: {
        input: number;
        output: number;
        echo: number;
    }, nowMs: number) {
        if (![s.input, s.output, s.echo].every(Number.isFinite))
            return;
        if (s.output > ECHO_READOUT_PLAYING) {
            this.frames++;
            this.sumIn += s.input;
            this.sumOut += s.output;
            if (s.echo >= ECHO_READOUT_ECHO)
                this.echo++;
            this.quietSince = null;
        }
        else if (this.frames > 0) {
            this.quietSince ??= nowMs;
            if (nowMs - this.quietSince >= ECHO_READOUT_QUIET_MS)
                this.flush();
        }
    }
    flush() {
        const n = this.frames;
        if (n >= ECHO_READOUT_MIN_FRAMES) {
            const meanInput = this.sumIn / n, meanOutput = this.sumOut / n;
            try {
                this.emit({ playingFrames: n, meanInput, meanOutput, coupling: meanInput / meanOutput, echoFrameShare: this.echo / n });
            }
            catch { }
        }
        this.frames = this.sumIn = this.sumOut = this.echo = 0;
        this.quietSince = null;
    }
}
export class CallAudioError extends Error {
    constructor(message: string, readonly code = 'audio') { super(message); }
}
const stopped = () => new DOMException('Stopped', 'AbortError');
const stopOnAbort = <T>(pending: Promise<T>, signal: AbortSignal) => new Promise<T>((resolve, reject) => {
    const fail = () => { signal.removeEventListener('abort', fail); reject(stopped()); };
    signal.addEventListener('abort', fail, { once: true });
    void pending.then(value => {
        signal.removeEventListener('abort', fail);
        if (signal.aborted)
            reject(stopped());
        else
            resolve(value);
    }, error => { signal.removeEventListener('abort', fail); reject(error); });
    if (signal.aborted)
        fail();
});
const mediaWithAbort = (pending: Promise<MediaStream>, signal: AbortSignal) => new Promise<MediaStream>((resolve, reject) => {
    const fail = () => reject(stopped());
    signal.addEventListener('abort', fail, { once: true });
    void pending.then(next => {
        signal.removeEventListener('abort', fail);
        if (signal.aborted) {
            next.getTracks().forEach(t => t.stop());
            reject(stopped());
        }
        else
            resolve(next);
    }, error => { signal.removeEventListener('abort', fail); reject(error); });
    if (signal.aborted)
        fail();
});
export async function openCallAudio(onSample: (s: VoiceSample) => void, onFault: (message: string) => void, signal: AbortSignal, onDevicePause?: (paused: boolean) => void, options: CallAudioOptions = {}): Promise<CallAudio> {
    const context = new AudioContext({ latencyHint: 'interactive' });
    const resumed = context.resume();
    let stream: MediaStream | null = null, mic: MediaStreamAudioSourceNode | null = null, meter: AudioWorkletNode | null = null;
    const output = context.createGain(), silent = context.createGain();
    silent.gain.value = 0;
    output.connect(context.destination);
    let over = false;
    const refusal = (error: unknown) => (error as Error)?.name !== 'AbortError';
    const log = (record: Record<string, unknown>) => { if (over)
        return; try {
        options.log?.({ ...record, at: performance.now(), wall: Date.now() });
    }
    catch { } };
    let path: AudioPath = 'web', fellBack: string | null = null, element: HTMLAudioElement | null = null, elementTap: MediaStreamAudioDestinationNode | null = null;
    const toWeb = (why: string) => {
        if (path === 'web')
            return;
        path = 'web';
        fellBack = why;
        log({ kind: 'audio-path', from: 'element', to: 'web', reason: why });
        try {
            if (elementTap)
                output.disconnect(elementTap);
        }
        catch { }
        try {
            output.connect(context.destination);
        }
        catch { }
        try {
            element?.pause();
        }
        catch { }
    };
    if (options.audioPath === 'element') {
        try {
            if (typeof context.createMediaStreamDestination !== 'function' || typeof Audio !== 'function')
                throw new Error('unsupported');
            elementTap = context.createMediaStreamDestination();
            element = new Audio();
            element.srcObject = elementTap.stream;
            element.setAttribute?.('playsinline', '');
            output.disconnect(context.destination);
            output.connect(elementTap);
            path = 'element';
            void Promise.resolve(element.play()).catch(error => { if (!over && refusal(error))
                toWeb(String((error as Error)?.name || 'play-refused')); });
        }
        catch (error) {
            try {
                output.connect(context.destination);
            }
            catch { }
            path = 'web';
            fellBack = String((error as Error)?.message || 'unsupported');
        }
    }
    const readout = new EchoReadout(r => log({ kind: 'audio-echo', path, ...r }));
    let closed = false, paused = false, playEpoch = 0, closing: Promise<void> | null = null;
    const sources = new Set<AudioBufferSourceNode>();
    let pcmSink: ((frame: ArrayBuffer) => void) | null = null, pcmToken = 0, pcmSequence = 0;
    const stopPcm = () => {
        if (!pcmSink)
            return;
        pcmSink = null;
        pcmToken++;
        meter?.port.postMessage({ type: 'pcm', enabled: false, token: pcmToken });
    };
    const acquire = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    const initial = acquire();
    void initial.catch(() => { });
    const stopMic = () => {
        mic?.disconnect();
        mic = null;
        for (const track of stream?.getTracks() || []) {
            track.onended = null;
            track.stop();
        }
        stream = null;
    };
    const attach = (next: MediaStream) => {
        if (closed || paused || signal.aborted) {
            next.getTracks().forEach(t => t.stop());
            throw stopped();
        }
        const track = next.getAudioTracks()[0];
        if (!track) {
            next.getTracks().forEach(t => t.stop());
            throw new CallAudioError('No microphone track was provided.');
        }
        if (track.getSettings().echoCancellation === false) {
            next.getTracks().forEach(t => t.stop());
            throw new CallAudioError('Echo cancellation is unavailable. Use a device with echo control for continuous calling.');
        }
        stream = next;
        const pick = (o: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(keys.map(k => [k, o?.[k] ?? null]));
        try {
            const c = context as AudioContext & {
                outputLatency?: number;
                baseLatency?: number;
            };
            log({ kind: 'audio', path, requestedPath: options.audioPath ?? 'web', fellBack,
                settings: pick(track.getSettings() as Record<string, unknown>, ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'channelCount', 'sampleRate']),
                supported: pick(navigator.mediaDevices.getSupportedConstraints?.() as Record<string, unknown>, ['echoCancellation', 'noiseSuppression', 'autoGainControl']),
                contextSampleRate: context.sampleRate, baseLatencyMs: (c.baseLatency || 0) * 1000, outputLatencyMs: (c.outputLatency || 0) * 1000, state: context.state });
        }
        catch { }
        mic = context.createMediaStreamSource(next);
        mic.connect(meter!, 0, 0);
        track.onended = () => {
            if (closed || paused)
                return;
            if (onDevicePause && ((typeof document !== 'undefined' && document.hidden) || context.state !== 'running')) {
                stopPcm();
                stopMic();
                onDevicePause(true);
                return;
            }
            onFault('Microphone permission or the input device was lost.');
        };
    };
    let pauseTimer: ReturnType<typeof setTimeout> | null = null, flushPending = false;
    const interrupt = (flush = false, hard = false) => {
        playEpoch++;
        if (path === 'element' && element && !hard) {
            const t = context.currentTime;
            output.gain.cancelScheduledValues(t);
            output.gain.setValueAtTime(output.gain.value, t);
            output.gain.linearRampToValueAtTime(0, t + ELEMENT_RAMP_S);
            for (const source of sources) {
                try {
                    source.stop(t + ELEMENT_RAMP_S);
                }
                catch { }
            }
            sources.clear();
            if (flush) {
                flushPending = true;
                if (pauseTimer)
                    clearTimeout(pauseTimer);
                pauseTimer = setTimeout(() => { pauseTimer = null; if (flushPending) {
                    flushPending = false;
                    try {
                        element?.pause();
                    }
                    catch { }
                } }, ELEMENT_RAMP_S * 1000 + 5);
            }
            return;
        }
        output.gain.cancelScheduledValues(context.currentTime);
        output.gain.setValueAtTime(0, context.currentTime);
        for (const source of sources) {
            try {
                source.stop();
            }
            catch { }
            source.disconnect();
        }
        sources.clear();
    };
    const close = () => {
        if (closing)
            return closing;
        closed = true;
        over = true;
        stopPcm();
        stopMic();
        interrupt(false, true);
        context.onstatechange = null;
        if (meter) {
            meter.port.onmessage = null;
            meter.port.close();
            meter.disconnect();
        }
        readout.flush();
        try {
            element?.pause();
            if (element)
                element.srcObject = null;
        }
        catch { }
        output.disconnect();
        silent.disconnect();
        closing = context.close();
        return closing;
    };
    const abort = () => { void close().catch(() => { }); };
    signal.addEventListener('abort', abort, { once: true });
    try {
        await stopOnAbort(resumed, signal);
        if (signal.aborted)
            throw stopped();
        await stopOnAbort(context.audioWorklet.addModule(new URL('./speech-vad.worklet.js', import.meta.url)), signal);
        meter = new AudioWorkletNode(context, 'resident-voice-meter', { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1] });
        meter.connect(silent);
        silent.connect(context.destination);
        output.connect(meter, 0, 1);
        meter.port.onmessage = event => {
            if (closed || signal.aborted)
                return;
            const data = event.data;
            if (data?.type === 'pcm' || data?.type === 'pcm_fault') {
                if (!pcmSink || paused || data.token !== pcmToken)
                    return;
                if (data.type === 'pcm_fault' || !(data.bytes instanceof ArrayBuffer) || data.bytes.byteLength !== Math.round(context.sampleRate * .02) * 2 || data.sequence !== pcmSequence + 1) {
                    stopPcm();
                    onFault('Microphone streaming could not keep up. Reconnect to continue.');
                    return;
                }
                const token = pcmToken;
                pcmSequence = data.sequence;
                try {
                    pcmSink(data.bytes);
                }
                catch {
                    if (token === pcmToken && !paused && !closed && !signal.aborted) {
                        stopPcm();
                        onFault('Microphone streaming stopped. Reconnect to continue.');
                    }
                    return;
                }
                if (token === pcmToken && !paused && !closed)
                    meter?.port.postMessage({ type: 'pcm_ack', token, sequence: data.sequence });
                return;
            }
            try {
                readout.push(data, performance.now());
            }
            catch { }
            onSample({ ...data, at: performance.now() });
        };
        meter.onprocessorerror = () => {
            if (!closed)
                onFault('Local voice detection stopped. Reconnect the call to continue safely.');
        };
        const next = await mediaWithAbort(initial, signal);
        attach(next);
        if (context.state !== 'running')
            throw new CallAudioError('Audio was paused by this device. Tap Reconnect to enable audio.', 'autoplay');
        context.onstatechange = () => {
            if (closed)
                return;
            if (onDevicePause) {
                onDevicePause(context.state !== 'running');
                return;
            }
            if (context.state !== 'running')
                onFault('Audio was paused by the browser or device. Reconnect when ready.');
        };
        return {
            microphonePcm(sink) {
                if (closed || paused || signal.aborted || !stream || pcmSink || ![8000, 16000, 22050, 24000, 44100, 48000].includes(context.sampleRate))
                    throw stopped();
                pcmSink = sink;
                pcmSequence = 0;
                const token = ++pcmToken;
                meter!.port.postMessage({ type: 'pcm', enabled: true, token });
                return { sampleRate: context.sampleRate, stop() { if (token === pcmToken)
                        stopPcm(); } };
            },
            pauseMicrophone() { paused = true; stopPcm(); stopMic(); },
            async resumeContext() { if (closed)
                return false; try {
                await context.resume();
            }
            catch { } return context.state === 'running'; },
            async resumeMicrophone(proof) {
                if (closed || proof.aborted)
                    throw stopped();
                paused = false;
                const next = await mediaWithAbort(acquire(), proof);
                if (proof.aborted) {
                    next.getTracks().forEach(t => t.stop());
                    throw stopped();
                }
                attach(next);
            },
            interrupt: () => interrupt(true),
            duck(level) {
                if (closed)
                    return;
                output.gain.cancelScheduledValues(context.currentTime);
                output.gain.setTargetAtTime(Math.max(0, Math.min(1, level)), context.currentTime, 0.03);
            },
            outputLatencyMs() {
                const c = context as AudioContext & {
                    outputLatency?: number;
                    baseLatency?: number;
                };
                const ms = ((c.outputLatency || 0) + (c.baseLatency || 0)) * 1000;
                return Number.isFinite(ms) && ms > 0 ? ms : 0;
            },
            async play(response, proof, onStart) {
                if (closed || proof.aborted || !response.body)
                    throw stopped();
                interrupt(true);
                const epoch = playEpoch;
                const viaElement = path === 'element' && !!element;
                if (viaElement) {
                    if (pauseTimer) {
                        clearTimeout(pauseTimer);
                        pauseTimer = null;
                    }
                    if (flushPending) {
                        flushPending = false;
                        try {
                            element!.pause();
                        }
                        catch { }
                    }
                    if (element!.paused) {
                        let refused: unknown = null;
                        for (let attempt = 0; attempt < 2; attempt++) {
                            refused = null;
                            try {
                                await element!.play();
                            }
                            catch (error) {
                                refused = error ?? new Error('play-refused');
                            }
                            if (closed || proof.aborted || playEpoch !== epoch)
                                throw stopped();
                            if (!refused || refusal(refused))
                                break;
                        }
                        if (refused && refusal(refused))
                            toWeb(String((refused as Error)?.name || 'play-refused'));
                        else if (refused) {
                            log({ kind: 'audio-play-retry', path, attempts: 2, reason: 'AbortError', outcome: 'kept-path' });
                            if (element!.paused) {
                                void response.body?.cancel().catch(() => { });
                                throw new CallAudioError('Audio could not start. Read the saved reply or try again.');
                            }
                        }
                    }
                }
                const element_ = viaElement && path === 'element';
                output.gain.setValueAtTime(1, context.currentTime + (element_ ? ELEMENT_RAMP_S + 0.005 : 0));
                const resampler = context.sampleRate !== 24000 ? new LinearResampler(24000, context.sampleRate) : null;
                const lead = element_ ? ELEMENT_LEAD_S : DEFAULT_LEAD_S, lookahead = element_ ? ELEMENT_LOOKAHEAD_S : DEFAULT_LOOKAHEAD_S;
                let chunks = 0, underruns = 0;
                const reader = response.body.getReader();
                const outRate = context.sampleRate;
                let base = Math.round((context.currentTime + lead) * outRate) / outRate, frames = 0;
                let consumedMs = 0, minSlackMs = Infinity;
                const underrunsAtMs: number[] = [], tightJoins: {
                    atMs: number;
                    slackMs: number;
                }[] = [];
                let carry = new Uint8Array(0), scheduleAt = base, total = 0, started = false;
                const cancel = () => { interrupt(true); void reader.cancel().catch(() => { }); };
                proof.addEventListener('abort', cancel, { once: true });
                const wait = (ms: number) => new Promise<void>((resolve, reject) => {
                    const id = setTimeout(done, ms);
                    function done() { proof.removeEventListener('abort', fail); resolve(); }
                    function fail() { clearTimeout(id); proof.removeEventListener('abort', fail); reject(stopped()); }
                    proof.addEventListener('abort', fail, { once: true });
                    if (proof.aborted)
                        fail();
                });
                const active = () => !closed && !proof.aborted && playEpoch === epoch;
                try {
                    for (;;) {
                        const read = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
                            const timer = setTimeout(() => { void reader.cancel().catch(() => { }); reject(new CallAudioError('The ElevenLabs stream stalled. Read the saved reply or reconnect.')); }, 5000);
                            void reader.read().then(resolve, reject).finally(() => clearTimeout(timer));
                        });
                        if (!active())
                            throw stopped();
                        if (read.done)
                            break;
                        const bytes = new Uint8Array(carry.length + read.value.length);
                        bytes.set(carry);
                        bytes.set(read.value, carry.length);
                        const even = bytes.length - bytes.length % 2;
                        carry = bytes.slice(even);
                        total += even;
                        if (total > 24000 * 2 * 120)
                            throw new CallAudioError('This reply is too long for continuous playback. Read its saved text.');
                        for (let offset = 0; offset < even;) {
                            if (!active())
                                throw stopped();
                            while (scheduleAt - context.currentTime > lookahead) {
                                await wait(20);
                                if (!active())
                                    throw stopped();
                            }
                            const count = Math.min(960, (even - offset) / 2), view = new DataView(bytes.buffer, bytes.byteOffset + offset, count * 2);
                            let pcm: Float32Array = new Float32Array(count);
                            for (let i = 0; i < count; i++)
                                pcm[i] = view.getInt16(i * 2, true) / 32768;
                            offset += count * 2;
                            if (resampler)
                                pcm = resampler.push(pcm);
                            if (!pcm.length) {
                                consumedMs += count / 24;
                                continue;
                            }
                            const slackMs = (scheduleAt - context.currentTime) * 1000, late = scheduleAt < context.currentTime + 0.005;
                            if (started) {
                                minSlackMs = Math.min(minSlackMs, slackMs);
                                if (slackMs < 20 && tightJoins.length < 20)
                                    tightJoins.push({ atMs: Math.round(consumedMs), slackMs: Math.round(slackMs * 10) / 10 });
                                if (late && underrunsAtMs.length < 20)
                                    underrunsAtMs.push(Math.round(consumedMs));
                            }
                            if (late && !element_) {
                                const rate = resampler ? context.sampleRate : 24000, n = Math.min(pcm.length, Math.round(UNDERRUN_FADE_S * rate));
                                pcm = Float32Array.from(pcm);
                                for (let i = 0; i < n; i++)
                                    pcm[i] *= i / n;
                            }
                            const buffer = context.createBuffer(1, pcm.length, resampler ? context.sampleRate : 24000);
                            buffer.getChannelData(0).set(pcm);
                            chunks++;
                            const source = context.createBufferSource();
                            source.buffer = buffer;
                            source.connect(output);
                            sources.add(source);
                            source.onended = () => { sources.delete(source); source.disconnect(); };
                            if (late)
                                underruns++;
                            const wanted = scheduleAt;
                            scheduleAt = Math.max(scheduleAt, context.currentTime + 0.01);
                            if (scheduleAt !== wanted) {
                                base = Math.round(scheduleAt * outRate) / outRate;
                                frames = 0;
                                scheduleAt = base;
                            }
                            source.start(scheduleAt);
                            if (!started) {
                                started = true;
                                const delay = Math.max(0, (scheduleAt - context.currentTime) * 1000);
                                await wait(delay);
                                if (!active())
                                    throw stopped();
                                onStart();
                            }
                            frames += pcm.length;
                            scheduleAt = base + frames / outRate;
                            consumedMs += count / 24;
                        }
                    }
                    if (carry.length || !total)
                        throw new CallAudioError('The voice stream was empty or incomplete. The text reply is still available.');
                    while (active() && scheduleAt > context.currentTime)
                        await wait(Math.min(40, (scheduleAt - context.currentTime) * 1000));
                    if (!active())
                        throw stopped();
                }
                finally {
                    proof.removeEventListener('abort', cancel);
                    void reader.cancel().catch(() => { });
                    log({ kind: 'audio-play', path, chunks, underruns, underrunsAtMs, tightJoins, minSlackMs: Number.isFinite(minSlackMs) ? Math.round(minSlackMs * 10) / 10 : null, resampled: !!resampler, leadMs: lead * 1000, lookaheadMs: lookahead * 1000 });
                    if (active())
                        interrupt(false);
                }
            },
            async close() { signal.removeEventListener('abort', abort); await close(); },
        };
    }
    catch (error) {
        void initial.then(next => next.getTracks().forEach(t => t.stop()), () => { });
        await close().catch(() => { });
        signal.removeEventListener('abort', abort);
        throw error;
    }
}
