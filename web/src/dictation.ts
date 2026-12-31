export interface DictationTicket {
    token: string;
    url: string;
    model_id: string;
    audio_format: string;
    sample_rate: number;
    languages?: string[];
}
export interface DictationSocket {
    send(data: string): void;
    close(): void;
    onopen: (() => void) | null;
    onmessage: ((event: {
        data: unknown;
    }) => void) | null;
    onerror: (() => void) | null;
    onclose: (() => void) | null;
    readonly readyState?: number;
}
export interface DictationMicrophone {
    stop(): void;
    level?(): number;
    alive?(): boolean;
}
export interface DictationWakeLock {
    release(): Promise<void> | void;
    addEventListener?(type: "release", listener: () => void): void;
}
export interface DictationPage {
    hidden(): boolean;
    watch(onChange: () => void): () => void;
    wakeLock: (() => Promise<DictationWakeLock>) | null;
}
export interface DictationDeps {
    ticket(): Promise<DictationTicket>;
    microphone(onFrame: (pcm: ArrayBuffer) => void, onStream?: () => void, onLost?: () => void): Promise<DictationMicrophone>;
    page?: DictationPage | null;
    now?(): number;
    socket(url: string): DictationSocket;
    timer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(id: ReturnType<typeof setTimeout>): void;
}
export type DictationState = "idle" | "starting" | "listening" | "finishing";
export interface DictationStartTiming {
    getUserMediaMs?: number;
    audioReadyMs?: number;
    ticketReadyMs?: number;
    socketOpenMs?: number;
    firstAudioCapturedMs?: number;
    firstAudioSentMs?: number;
}
export interface DictationHandlers {
    startTiming?(timing: DictationStartTiming): void;
    text(committed: string, partial: string): void;
    state(state: DictationState): void;
    error(message: string): void;
    notice?(message: string): void;
}
export const DICTATION_QUIET_MS = 8000;
export const DICTATION_FLUSH_MS = 2500;
export const DICTATION_QUIET_MESSAGE = `Stopped after ${DICTATION_QUIET_MS / 1000} s of quiet. Tap the mic to continue.`;
export const DICTATION_HIDDEN_MESSAGE = "Dictation stopped when the screen locked or the page was left. Tap the mic to continue.";
export const DICTATION_MIC_LOST_MESSAGE = "Dictation stopped when the microphone was interrupted. Tap the mic to continue.";
const PROVIDER_ERRORS: Record<string, string> = {
    auth_error: "ElevenLabs refused the dictation session.",
    quota_exceeded: "The ElevenLabs quota is used up.",
    rate_limited: "ElevenLabs is rate limiting dictation. Try again shortly.",
    session_time_limit_exceeded: "Dictation reached ElevenLabs' time limit.",
    insufficient_audio_activity: "No speech was heard.",
};
export const joinText = (...parts: string[]) => parts.map(p => p.trim()).filter(Boolean).join(" ");
export function dictatedDraft(base: string, heard: string, maxLength: number): {
    text: string;
    clipped: boolean;
} {
    const whole = heard ? joinText(base, heard) : base;
    const limit = Math.max(maxLength, base.length);
    if (whole.length <= limit)
        return { text: whole, clipped: false };
    return { text: whole.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""), clipped: true };
}
export function base64Pcm(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
}
export class Dictation {
    private state: DictationState = "idle";
    private socket: DictationSocket | null = null;
    private mic: DictationMicrophone | null = null;
    private committed = "";
    private partial = "";
    private sampleRate = 16000;
    private quiet: ReturnType<typeof setTimeout> | null = null;
    private flush: ReturnType<typeof setTimeout> | null = null;
    private epoch = 0;
    private waiting: (() => void)[] = [];
    private lock: DictationWakeLock | null = null;
    private locking: number | null = null;
    private unwatch: (() => void) | null = null;
    private away = false;
    constructor(private readonly deps: DictationDeps, private readonly on: DictationHandlers) { }
    get current(): DictationState { return this.state; }
    level(): number { return this.mic?.level?.() ?? 0; }
    async start(): Promise<void> {
        if (this.state !== "idle")
            return;
        const epoch = ++this.epoch;
        this.committed = "";
        this.partial = "";
        const now = () => this.deps.now?.() ?? performance.now();
        const tapped = now(), timing: DictationStartTiming = {};
        const mark = (key: keyof DictationStartTiming) => {
            if (epoch !== this.epoch || timing[key] !== undefined)
                return;
            timing[key] = Math.round((now() - tapped) * 10) / 10;
            this.on.startTiming?.({ ...timing });
        };
        this.set("starting");
        this.watchPage(epoch);
        const pending: ArrayBuffer[] = [];
        let open = false;
        const sendFrame = (pcm: ArrayBuffer) => {
            if (!this.send(pcm, false))
                return;
            mark("firstAudioSentMs");
            if (this.state === "starting") {
                this.set("listening");
                this.arm();
            }
        };
        const frame = (pcm: ArrayBuffer) => {
            if (epoch !== this.epoch || this.state === "idle")
                return;
            mark("firstAudioCapturedMs");
            if (!open) {
                if (pending.length < 50)
                    pending.push(pcm);
                return;
            }
            sendFrame(pcm);
        };
        try {
            const lost = () => {
                if (epoch !== this.epoch || this.state === "idle")
                    return;
                console.info("dictation: the browser stopped the microphone", { hidden: this.deps.page?.hidden() ?? false, away: this.away });
                this.fail(this.lostMessage());
            };
            const mic = await this.deps.microphone(frame, () => mark("getUserMediaMs"), lost);
            if (epoch !== this.epoch) {
                mic.stop();
                return;
            }
            this.mic = mic;
            mark("audioReadyMs");
            const ticket = await this.deps.ticket();
            if (epoch !== this.epoch)
                return;
            mark("ticketReadyMs");
            this.sampleRate = ticket.sample_rate;
            const query = new URLSearchParams({ model_id: ticket.model_id, token: ticket.token, audio_format: ticket.audio_format,
                commit_strategy: "vad" });
            ticket.languages?.forEach((language, index) => query.append(index ? "secondary_languages" : "language_code", language));
            const socket = this.deps.socket(`${ticket.url}?${query}`);
            this.socket = socket;
            socket.onopen = () => {
                if (epoch !== this.epoch)
                    return;
                open = true;
                mark("socketOpenMs");
                for (const pcm of pending.splice(0))
                    sendFrame(pcm);
            };
            socket.onmessage = event => { if (epoch === this.epoch)
                this.receive(event.data); };
            socket.onerror = () => { if (epoch === this.epoch)
                this.fail(this.wasAway() ? DICTATION_HIDDEN_MESSAGE : "The dictation connection failed."); };
            socket.onclose = () => {
                if (epoch !== this.epoch || this.state === "idle")
                    return;
                if (this.wasAway()) {
                    console.info("dictation: connection closed while the page was hidden");
                    this.fail(DICTATION_HIDDEN_MESSAGE);
                }
                else
                    this.end();
            };
        }
        catch (error) {
            if (epoch !== this.epoch)
                return;
            const name = (error as {
                name?: string;
            })?.name;
            this.fail(name === "NotAllowedError" ? "Microphone access was not allowed."
                : name === "NotFoundError" ? "No microphone was found."
                    : error instanceof Error && error.message ? error.message : "Dictation could not start.");
        }
    }
    stop(): void {
        if (this.state === "idle" || this.state === "finishing")
            return;
        if (this.state === "starting" || !this.socket) {
            this.end();
            return;
        }
        this.set("finishing");
        this.mic?.stop();
        this.mic = null;
        this.send(new ArrayBuffer(3200), true);
        this.flush = this.deps.timer(() => this.end(), DICTATION_FLUSH_MS);
    }
    finish(): Promise<void> {
        if (this.state === "idle")
            return Promise.resolve();
        const done = new Promise<void>(resolve => this.waiting.push(resolve));
        this.stop();
        return done;
    }
    cancel(): void { if (this.state !== "idle")
        this.end(); }
    private watchPage(epoch: number) {
        const page = this.deps.page;
        if (!page)
            return;
        this.unwatch?.();
        this.unwatch = page.watch(() => {
            if (epoch !== this.epoch || this.state === "idle")
                return;
            if (page.hidden()) {
                this.away = true;
                console.info("dictation: page hidden, still listening", { state: this.state });
                return;
            }
            if (this.away && this.died()) {
                console.info("dictation: the session died while the page was hidden", { state: this.state });
                this.fail(DICTATION_HIDDEN_MESSAGE);
                return;
            }
            this.away = false;
            this.holdAwake(epoch);
        });
        this.holdAwake(epoch);
    }
    private died(): boolean {
        if (this.mic?.alive && !this.mic.alive())
            return true;
        const ready = this.socket?.readyState;
        return typeof ready === "number" && ready > 1;
    }
    private wasAway(): boolean { return this.away || !!this.deps.page?.hidden(); }
    private lostMessage(): string { return this.wasAway() ? DICTATION_HIDDEN_MESSAGE : DICTATION_MIC_LOST_MESSAGE; }
    private quietStop() {
        if (this.state !== "listening")
            return;
        if (this.died()) {
            this.fail(this.lostMessage());
            return;
        }
        console.info("dictation: stopped after quiet", { ms: DICTATION_QUIET_MS });
        this.stop();
        this.on.notice?.(DICTATION_QUIET_MESSAGE);
    }
    private holdAwake(epoch: number) {
        const page = this.deps.page;
        if (!page || this.lock || this.locking === epoch)
            return;
        if (!page.wakeLock) {
            noteNoWakeLock();
            return;
        }
        if (page.hidden())
            return;
        this.locking = epoch;
        const settled = () => { if (this.locking === epoch)
            this.locking = null; };
        const refused = (error: unknown) => {
            settled();
            console.info("dictation: screen wake lock refused", { name: (error as {
                    name?: string;
                })?.name ?? String(error) });
        };
        let request: Promise<DictationWakeLock>;
        try {
            request = page.wakeLock();
        }
        catch (error) {
            refused(error);
            return;
        }
        Promise.resolve(request).then(lock => {
            settled();
            if (epoch !== this.epoch || this.state === "idle") {
                releaseLock(lock);
                return;
            }
            this.lock = lock;
            console.info("dictation: holding the screen awake");
            try {
                lock.addEventListener?.("release", () => { if (this.lock === lock)
                    this.lock = null; });
            }
            catch { }
        }, refused);
    }
    private send(pcm: ArrayBuffer, commit: boolean) {
        try {
            if (!this.socket)
                return false;
            this.socket.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: base64Pcm(pcm), commit, sample_rate: this.sampleRate }));
            return true;
        }
        catch {
            return false;
        }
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
        const type = typeof message.message_type === "string" ? message.message_type : "";
        const text = typeof message.text === "string" ? message.text : "";
        if (type === "partial_transcript") {
            this.partial = text;
            this.heard();
        }
        else if (type === "committed_transcript") {
            this.committed = joinText(this.committed, text);
            this.partial = "";
            this.heard();
            if (this.state === "finishing")
                this.end();
        }
        else if (type in PROVIDER_ERRORS)
            this.fail(PROVIDER_ERRORS[type]);
        else if (/error|exceeded|invalid|throttled|exhausted|overflow|unaccepted/.test(type))
            this.fail("ElevenLabs ended the dictation.");
    }
    private heard() {
        this.on.text(this.committed, this.partial);
        if (this.state === "listening")
            this.arm();
    }
    private arm() {
        if (this.quiet)
            this.deps.clearTimer(this.quiet);
        this.quiet = this.deps.timer(() => this.quietStop(), DICTATION_QUIET_MS);
    }
    private fail(message: string) {
        this.end();
        this.on.error(message);
    }
    private end() {
        this.epoch++;
        if (this.quiet)
            this.deps.clearTimer(this.quiet);
        if (this.flush)
            this.deps.clearTimer(this.flush);
        this.quiet = this.flush = null;
        this.mic?.stop();
        this.mic = null;
        this.unwatch?.();
        this.unwatch = null;
        this.away = false;
        const lock = this.lock;
        this.lock = null;
        if (lock)
            releaseLock(lock);
        const socket = this.socket;
        this.socket = null;
        if (socket) {
            socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
            try {
                socket.close();
            }
            catch { }
        }
        if (this.partial) {
            this.committed = joinText(this.committed, this.partial);
            this.partial = "";
            this.on.text(this.committed, "");
        }
        this.set("idle");
        for (const resolve of this.waiting.splice(0))
            resolve();
    }
    private set(state: DictationState) {
        if (this.state === state)
            return;
        this.state = state;
        this.on.state(state);
    }
}
function releaseLock(lock: DictationWakeLock) {
    try {
        void Promise.resolve(lock.release()).catch(() => { });
    }
    catch { }
}
let notedNoWakeLock = false;
function noteNoWakeLock() {
    if (notedNoWakeLock)
        return;
    notedNoWakeLock = true;
    console.info("dictation: this browser has no screen wake lock; the screen may sleep while dictating");
}
export function browserDictationPage(nav: Navigator | undefined = globalThis.navigator, doc: Document | undefined = globalThis.document): DictationPage | null {
    if (!doc || typeof doc.addEventListener !== "function")
        return null;
    const wake = (nav as (Navigator & {
        wakeLock?: {
            request?(type: "screen"): Promise<DictationWakeLock>;
        };
    }) | undefined)?.wakeLock;
    return {
        hidden: () => doc.visibilityState === "hidden",
        watch: onChange => {
            doc.addEventListener("visibilitychange", onChange);
            return () => doc.removeEventListener("visibilitychange", onChange);
        },
        wakeLock: wake && typeof wake.request === "function" ? () => wake.request!("screen") : null,
    };
}
export async function openDictationMicrophone(onFrame: (pcm: ArrayBuffer) => void, onStream?: () => void, onLost?: () => void): Promise<DictationMicrophone> {
    if (!navigator.mediaDevices?.getUserMedia)
        throw new Error("This browser cannot use the microphone here.");
    const context = new AudioContext({ latencyHint: "interactive" });
    const resumed = context.resume();
    let stream: MediaStream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    }
    catch (error) {
        void context.close().catch(() => { });
        throw error;
    }
    try {
        onStream?.();
        await resumed;
        await context.audioWorklet.addModule(new URL("./dictation.worklet.js", import.meta.url));
        const source = context.createMediaStreamSource(stream);
        const analyser = context.createAnalyser();
        analyser.fftSize = 512;
        const samples = new Uint8Array(analyser.fftSize);
        source.connect(analyser);
        const capture = new AudioWorkletNode(context, "dictation-capture", { numberOfInputs: 1, numberOfOutputs: 0 });
        capture.port.onmessage = event => { if (event.data instanceof ArrayBuffer)
            onFrame(event.data); };
        source.connect(capture);
        let stopped = false;
        const lost = () => { if (!stopped)
            onLost?.(); };
        const tracks = stream.getAudioTracks();
        for (const track of tracks)
            track.addEventListener("ended", lost);
        const stateChange = () => {
            if (stopped || context.state === "running" || context.state === "closed")
                return;
            context.resume().then(() => { if (context.state !== "running")
                lost(); }, lost);
        };
        context.addEventListener("statechange", stateChange);
        return {
            alive: () => !stopped && context.state === "running" && tracks.every(track => track.readyState === "live"),
            level() {
                analyser.getByteTimeDomainData(samples);
                let sum = 0;
                for (const byte of samples) {
                    const v = (byte - 128) / 128;
                    sum += v * v;
                }
                const db = 20 * Math.log10(Math.sqrt(sum / samples.length) || 1e-6);
                return Math.max(0, Math.min(1, (db + 55) / 45));
            },
            stop() {
                stopped = true;
                for (const track of tracks)
                    track.removeEventListener("ended", lost);
                context.removeEventListener("statechange", stateChange);
                capture.port.onmessage = null;
                source.disconnect();
                capture.disconnect();
                analyser.disconnect();
                stream.getTracks().forEach(track => track.stop());
                void context.close().catch(() => { });
            },
        };
    }
    catch (error) {
        stream.getTracks().forEach(track => track.stop());
        void context.close().catch(() => { });
        throw error;
    }
}
