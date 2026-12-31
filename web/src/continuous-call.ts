import type { SpeechBinding, SpeechLease, SpeechItem, SpeechTurn, Recognition } from './speech-call';
import type { CallAudio } from './speech-audio';
import { LocalVoiceGate, type VoiceSample } from './speech-vad';
import type { CallSttAnyTicket } from './call-stt';
export interface CallAvailability {
    binding: SpeechBinding | null;
    available: boolean;
    csrfToken: string;
    unavailableReason: string | null;
    voice: {
        available: boolean;
        provider: 'elevenlabs';
        reason: string | null;
    };
}
export interface AudioProof {
    clientInstanceId: string;
    generation: number;
    utteranceId: string;
    ledgerId: number;
}
export interface CallContextProof {
    readonly clientInstanceId: string;
    readonly generation: number;
    readonly csrfToken: string;
}
export interface CallBackend {
    status(signal?: AbortSignal): Promise<CallAvailability>;
    lease(clientInstanceId: string, csrf: string, signal: AbortSignal): Promise<SpeechLease>;
    release(clientInstanceId: string, generation: number, csrf: string): Promise<boolean>;
    submit(payload: Readonly<{
        clientInstanceId: string;
        generation: number;
        utteranceId: string;
        text: string;
    }>, csrf: string, signal: AbortSignal): Promise<{
        requestId: number;
        created: boolean;
    }>;
    read(proof: Omit<AudioProof, 'ledgerId'>, signal: AbortSignal, afterLedgerId?: number): Promise<SpeechTurn>;
    audio(proof: AudioProof, csrf: string, signal: AbortSignal): Promise<Response>;
    audioFailure?(proof: AudioProof, signal: AbortSignal): Promise<{
        reason: string | null;
    }>;
    draft?(payload: Readonly<{
        clientInstanceId: string;
        generation: number;
        text: string;
    }>, csrf: string, signal: AbortSignal): Promise<unknown>;
    sttTicket?(clientInstanceId: string, generation: number, csrf: string, signal: AbortSignal): Promise<CallSttAnyTicket>;
}
export interface RecognitionInput {
    audio: CallAudio;
    ticket(signal: AbortSignal): Promise<CallSttAnyTicket>;
}
export interface CallEnvironment {
    backend: CallBackend;
    voiceEvidence?: boolean;
    log?(evidence: TurnEvidence | BargeEvidence): void;
    features(): {
        supported: boolean;
        reason: string | null;
    };
    recognition(input: RecognitionInput): Recognition;
    openAudio(sample: (s: VoiceSample) => void, fault: (message: string) => void, signal: AbortSignal, devicePause?: (paused: boolean) => void): Promise<CallAudio>;
    uuid(): string;
    language(): string;
    now(): number;
    clock(): number;
    timer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(id: ReturnType<typeof setTimeout>): void;
}
export interface ConversationTurn {
    utteranceId: string;
    text: string;
    reply: string;
    status: 'held' | 'unsent' | 'saving' | 'unconfirmed' | 'waiting' | 'answered' | 'cancelled';
    waitingFrom?: number;
    finalAt: number;
    committedAt: number;
    intakeAt: number | null;
    canonicalUserAt: null;
    firstAudioAt: number | null;
}
export interface ContinuousCallView {
    phase: 'idle' | 'connecting' | 'live' | 'reconnecting' | 'ending';
    activity: 'listening' | 'transcribing' | 'waiting' | 'receiving' | 'speaking' | 'muted';
    available: CallAvailability | null;
    features: {
        supported: boolean;
        reason: string | null;
    };
    muted: boolean;
    listening: boolean;
    microphoneActive: boolean;
    partial: string;
    inputLevel: number;
    outputLevel: number;
    startedAt: number | null;
    error: string | null;
    notice: string | null;
    turns: ConversationTurn[];
    retryAudio: boolean;
    assistant: string | null;
    waitingSince: number | null;
    devicePaused: boolean;
}
const ASSISTANT_STATES = new Set(['working', 'queued', 'idle', 'waiting', 'paused', 'offline', 'unknown']);
type Pending = {
    payload: Readonly<{
        clientInstanceId: string;
        generation: number;
        utteranceId: string;
        text: string;
    }>;
    requestId: number | null;
    heldForRecovery: boolean;
    attempts: number;
    nextAttempt: number;
    nextRead: number;
    silenced: boolean;
    sending: boolean;
    reading: boolean;
    afterLedgerId: number;
    holding: boolean;
    readTimer: ReturnType<typeof setTimeout> | null;
    readAbort: AbortController | null;
};
type Output = {
    item: SpeechItem;
    proof: AudioProof;
    generation: number;
};
export const DRAFT_STABLE_MS = 450, DRAFT_MIN_WORDS = 3;
export const ECHO_WINDOW_MS = 8000;
export const DUCK_LEVEL = 0.25, DUCK_MS = 1500;
export const SUSTAINED_VOICE_MS = 1200;
export const BARGE_MIN_WORDS = 2;
export const ECHO_LAG_SHORT_MS = 400, ECHO_LAG_MS = 2500;
export const ECHO_TAIL_MS = 400;
export const MAX_OUTPUT_LATENCY_MS = 1500;
export const VOICE_EVIDENCE_MARGIN_MS = 600, UNTIMED_LEAD_MS = 3000, VOICE_ONSET_MS = 60;
export interface TurnEvidence {
    kind?: 'turn';
    at: number;
    wall?: number;
    decision: 'sent' | 'dropped-echo' | 'dropped-no-voice' | 'dropped-no-word';
    reason: string;
    outputLatencyMs: number;
    fragments: {
        timed: boolean;
        heardWords: number;
        keptWords: number;
        overlapWords: number | null;
        spanFrom: number | null;
        spanTo: number | null;
        voiceChecked: boolean;
        voiceMs: number;
        verdict: 'kept' | 'echo' | 'no-voice';
    }[];
}
export type BargeTrigger = 'sustained-voice' | 'transcript-words' | 'stop-word' | 'failed-audio' | 'superseded' | 'device-pause' | 'manual';
export interface BargeEvidence {
    kind: 'barge';
    at: number;
    wall: number;
    utteranceId: string | null;
    ledgerId: number | null;
    trigger: BargeTrigger;
    speaking: boolean;
    playingMs: number | null;
    outputLatencyMs: number;
    voiceMs: number | null;
    gate: {
        input: number;
        hold: number;
        coupling: number;
        envelope: number | null;
        threshold: number;
        echo: boolean;
    } | null;
}
export const ECHO_GUESS_WORDS = 3;
export const ASSISTANT_MAX_WORDS_PER_SECOND = 6;
export const WORDS_WAIT_MS = 400;
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const spelled = (n: number): string[] => n < 20 ? [ONES[n]] : n < 100 ? [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])]
    : [ONES[Math.floor(n / 100)], 'hundred', ...(n % 100 ? spelled(n % 100) : [])];
export function echoWords(text: string): string[] {
    return normal(text).split(' ').filter(Boolean).flatMap(w => /^\d{1,3}$/.test(w) ? spelled(Number(w)) : [w]);
}
const STOP_WORDS = new Set(['stop', 'wait', 'pause', 'hold', 'enough', 'quiet', 'sorry', 'hang on']);
const FILLERS = new Set(['uh', 'um', 'uhm', 'umm', 'er', 'erm', 'eh', 'ah', 'aah', 'oh', 'hm', 'hmm', 'mm', 'mmm', 'mhm', 'huh']);
export function echoOf(heard: string, said: string[]): boolean {
    const words = echoWords(heard).slice(0, 200);
    if (!words.length || !said.length)
        return false;
    const source = said.flatMap(echoWords).slice(-2000);
    let row = new Array<number>(words.length + 1).fill(0);
    for (const w of source) {
        const next = [0];
        for (let j = 1; j <= words.length; j++)
            next[j] = w === words[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
        row = next;
    }
    const common = row[words.length];
    return words.length <= 3 ? common === words.length : common / words.length >= 0.8;
}
export function withoutEcho(heard: string, said: string[]): string {
    const tokens = heard.trim().split(/\s+/).filter(Boolean), parts = tokens.map(t => echoWords(t));
    const source = said.flatMap(echoWords).slice(-2000);
    if (tokens.length < 3 || !source.length)
        return heard.trim();
    let cut = 0;
    for (let start = 0; start < source.length; start++) {
        if (!parts[0].length || source[start] !== parts[0][0])
            continue;
        let at = start, matched = 0, misses = 0, end = 0;
        for (let i = 0; i < parts.length && misses < 2; i++) {
            let ok = parts[i].length > 0, next = at;
            for (const w of parts[i]) {
                const found = source.slice(next, next + 4).indexOf(w);
                if (found < 0) {
                    ok = false;
                    break;
                }
                next += found + 1;
            }
            if (ok) {
                matched++;
                misses = 0;
                at = next;
                end = i + 1;
            }
            else
                misses++;
        }
        if (end >= 3 && matched / end >= 0.8)
            cut = Math.max(cut, end);
    }
    return tokens.slice(cut).join(' ');
}
export function hisTail(rest: string, said: string[]): boolean {
    const words = echoWords(rest), pool = new Set(said.flatMap(echoWords));
    if (!words.length || echoOf(rest, said))
        return false;
    return words.filter(w => pool.has(w)).length / words.length < 0.6;
}
export function meaningful(text: string): boolean {
    return normal(text).split(' ').some(w => w.length >= 2 && !FILLERS.has(w) && !/^(.)\1+$/u.test(w));
}
const positive = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) > 0;
const sameBinding = (a: SpeechBinding | null, b: SpeechBinding | null) => !!a && !!b && a.sessionUuid === b.sessionUuid && a.launchId === b.launchId;
const code = (e: unknown) => typeof e === 'object' && e !== null ? (e as {
    status?: number;
}).status : undefined;
const fatal = (e: unknown) => [400, 401, 403, 404, 409].includes(code(e) || 0);
const normal = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
export class ContinuousCallController {
    readonly clientInstanceId: string;
    view: ContinuousCallView = { phase: 'idle', activity: 'listening', available: null, features: { supported: false, reason: 'Checking device…' }, muted: false, listening: false, microphoneActive: false, partial: '', inputLevel: 0, outputLevel: 0, startedAt: null, error: null, notice: null, turns: [], retryAudio: false, assistant: null, waitingSince: null, devicePaused: false };
    private listeners = new Set<() => void>();
    private unsafe = false;
    private epoch = 0;
    private held: SpeechLease | null = null;
    private leaseUntil = 0;
    private csrf = '';
    private abort: AbortController | null = null;
    private audio: CallAudio | null = null;
    private startup: Promise<void> | null = null;
    private leaseWork: Promise<void> | null = null;
    private leaseUncertain = false;
    private contextProofCache: Readonly<CallContextProof> | null = null;
    private contextProofEpoch = -1;
    private contextRevokedEpoch = -1;
    private ticker: ReturnType<typeof setTimeout> | null = null;
    private expiry: ReturnType<typeof setTimeout> | null = null;
    private committing: ReturnType<typeof setTimeout> | null = null;
    private speculation: {
        text: string;
        timer: ReturnType<typeof setTimeout> | null;
        sent: string;
    } = { text: '', timer: null, sent: '' };
    private rearming: ReturnType<typeof setTimeout> | null = null;
    private capture: Recognition | null = null;
    private captureId = 0;
    private captureDeadline = 0;
    private recognitionFailures = 0;
    private commitDelay = 350;
    private captureStartedAt = 0;
    private micWork = new Set<Promise<void>>();
    private currentMicWork: Promise<void> | null = null;
    private micAbort: AbortController | null = null;
    private micGeneration = 0;
    private drafts = new Map<string, {
        text: string;
        final: boolean;
        at: number;
        words?: {
            text: string;
            at: number;
            end: number;
        }[];
        wordsPending?: boolean;
    }>();
    private playbacks: {
        from: number;
        to: number;
        text: string;
        lag: number;
    }[] = [];
    private voiceSpans: {
        from: number;
        to: number;
    }[] = [];
    readonly evidenceLog: TurnEvidence[] = [];
    readonly bargeLog: BargeEvidence[] = [];
    private audible = false;
    private audibleEnded = -Infinity;
    private committedIndex = -1;
    private gate = new LocalVoiceGate();
    private lastBarge = -Infinity;
    private duckTimer: ReturnType<typeof setTimeout> | null = null;
    private voiceSince: number | null = null;
    private replyParts = new Map<string, Map<number, string>>();
    private pending = new Map<string, Pending>();
    private seen = new Set<number>();
    private queue: Output[] = [];
    private output: Output | null = null;
    private outputAbort: AbortController | null = null;
    private outputEpoch = 0;
    private failedAudio: Output | null = null;
    private lastOutputText = '';
    private outputEnded = -Infinity;
    private spoken: {
        text: string;
        until: number;
    }[] = [];
    private said(): string[] {
        const now = this.env.clock();
        this.spoken = this.spoken.filter(s => s.until > now);
        return [...this.spoken.map(s => s.text), ...(this.output && this.audible ? [this.output.item.text] : [])];
    }
    private ignored = new Set<string>();
    private heardAt = new Map<string, {
        playing: boolean;
        sinceEnd: number;
        at: number;
    }>();
    private lastOnset = -Infinity;
    private onsets: number[] = [];
    private ownWords(text: string, keys: string[]): string {
        const words = normal(text).split(' ').filter(Boolean).length, said = this.said();
        const seen = keys.map(k => this.heardAt.get(k)).filter(Boolean) as {
            playing: boolean;
            sinceEnd: number;
            at: number;
        }[];
        const lag = (words <= 3 ? ECHO_LAG_SHORT_MS : ECHO_LAG_MS) + (this.playbacks.at(-1)?.lag ?? 0);
        if (!seen.some(h => h.playing || h.sinceEnd <= lag))
            return text;
        const began = this.playbacks.at(-1)?.from ?? -Infinity;
        const first = Math.min(...seen.map(h => h.at));
        if (words <= ECHO_GUESS_WORDS && !this.onsets.some(o => o >= began - 200 && o <= first))
            return '';
        if (words <= 3)
            return echoOf(text, said) ? '' : text;
        const rest = withoutEcho(text, said);
        const spokeAfter = !this.audible && this.lastOnset > this.audibleEnded;
        if (rest !== text.trim())
            return meaningful(rest) && (spokeAfter || hisTail(rest, said)) ? rest : '';
        return echoOf(text, said) ? '' : text;
    }
    private endPlayback() {
        const last = this.playbacks.at(-1);
        if (last && last.to === Infinity)
            last.to = this.env.clock();
        if (this.audible)
            this.audibleEnded = this.env.clock();
        this.audible = false;
    }
    private timedOwnWords(words: {
        text: string;
        at: number;
        end: number;
    }[]): string {
        return this.timedKept(words).map(w => w.text).join(' ');
    }
    private timedKept(words: {
        text: string;
        at: number;
        end: number;
    }[]): {
        text: string;
        at: number;
        end: number;
    }[] {
        const echo = new Array<boolean>(words.length).fill(false);
        for (const p of this.playbacks) {
            const inside = words.map((w, i) => ({ w, i })).filter(({ w }) => w.at >= p.from && w.at <= p.to + ECHO_TAIL_MS + p.lag);
            if (!inside.length)
                continue;
            const source = echoWords(p.text).map((word, k) => ({ word, at: p.from + (k / ASSISTANT_MAX_WORDS_PER_SECOND) * 1000 }));
            const H = inside.map(({ w }) => echoWords(w.text)[0] ?? ''), n = H.length, m = source.length;
            const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
            const fits = (i: number, k: number) => H[i] !== '' && H[i] === source[k].word && inside[i].w.at >= source[k].at - 300;
            for (let i = 1; i <= n; i++)
                for (let k = 1; k <= m; k++)
                    dp[i][k] = fits(i - 1, k - 1) ? dp[i - 1][k - 1] + 1 : Math.max(dp[i - 1][k], dp[i][k - 1]);
            for (let i = n, k = m; i > 0 && k > 0;) {
                if (fits(i - 1, k - 1) && dp[i][k] === dp[i - 1][k - 1] + 1) {
                    echo[inside[i - 1].i] = true;
                    i--;
                    k--;
                }
                else if (dp[i - 1][k] >= dp[i][k - 1])
                    i--;
                else
                    k--;
            }
            const lone = inside.map((_, j) => j > 0 && j + 1 < inside.length && echo[inside[j].i] && !echo[inside[j - 1].i] && !echo[inside[j + 1].i]);
            lone.forEach((l, j) => { if (l)
                echo[inside[j].i] = false; });
            const heardHim = (w: {
                at: number;
                end: number;
            }) => this.onsets.some(o => o >= p.from && o <= w.end && o >= w.at - 2000);
            for (let j = 1; j + 1 < inside.length; j++)
                if (!echo[inside[j].i] && echo[inside[j - 1].i] && echo[inside[j + 1].i] && !heardHim(inside[j].w))
                    echo[inside[j].i] = true;
            const touching = (a: {
                w: {
                    at: number;
                    end: number;
                };
            }, b: {
                w: {
                    at: number;
                    end: number;
                };
            }) => Math.abs(b.w.at - a.w.end) < 300 || Math.abs(a.w.at - b.w.end) < 300;
            const n2 = inside.length;
            if (n2 >= 2 && !echo[inside[n2 - 1].i] && echo[inside[n2 - 2].i] && touching(inside[n2 - 2], inside[n2 - 1]) && !heardHim(inside[n2 - 1].w))
                echo[inside[n2 - 1].i] = true;
            if (n2 >= 2 && !echo[inside[0].i] && echo[inside[1].i] && touching(inside[0], inside[1]) && !heardHim(inside[0].w))
                echo[inside[0].i] = true;
            if (words.length <= ECHO_GUESS_WORDS)
                for (const { w, i } of inside)
                    if (!echo[i] && !this.onsets.some(o => o >= p.from - 200 && o <= w.end))
                        echo[i] = true;
        }
        return words.filter((_, i) => !echo[i]);
    }
    private rememberSpoken(text: string) { if (text)
        this.spoken = [...this.spoken, { text, until: this.env.clock() + ECHO_WINDOW_MS }].slice(-12); }
    private nextStatus = 0;
    private nextRenew = 0;
    private reconnectAt = 0;
    private reconnectAttempts = 0;
    private tickOperation: number | null = null;
    private operation = 0;
    private readCursor = 0;
    constructor(private env: CallEnvironment) { this.clientInstanceId = env.uuid(); }
    subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
    snapshot = () => this.view;
    contextProof = (): Readonly<CallContextProof> | null => {
        if (!this.current() || this.view.phase !== 'live' || this.contextRevokedEpoch === this.epoch || this.unsafe)
            return null;
        const prior = this.contextProofCache;
        if (this.contextProofEpoch === this.epoch && prior?.clientInstanceId === this.clientInstanceId && prior.generation === this.held!.generation && prior.csrfToken === this.csrf)
            return prior;
        this.contextProofEpoch = this.epoch;
        return this.contextProofCache = Object.freeze({ clientInstanceId: this.clientInstanceId, generation: this.held!.generation, csrfToken: this.csrf });
    };
    private update(patch: Partial<ContinuousCallView>) { this.view = { ...this.view, ...patch }; this.listeners.forEach(fn => fn()); }
    private turn(id: string, patch: Partial<ConversationTurn>) { this.update({ turns: this.view.turns.map(t => t.utteranceId === id ? { ...t, ...patch } : t) }); }
    private current(e = this.epoch) { return e === this.epoch && !!this.held && this.env.now() < this.held.expiresAt && this.env.clock() < this.leaseUntil && this.view.phase !== 'ending'; }
    private input(e = this.epoch) { return this.current(e) && this.view.phase === 'live' && !this.view.muted; }
    private activity() {
        if (this.view.muted)
            return 'muted';
        if (this.output)
            return this.view.activity === 'speaking' ? 'speaking' : 'receiving';
        if (this.view.partial)
            return 'transcribing';
        return this.pending.size ? 'waiting' : 'listening';
    }
    private arm() {
        if (this.ticker !== null)
            this.env.clearTimer(this.ticker);
        if (!this.held)
            return;
        this.ticker = this.env.timer(() => { this.ticker = null; void this.tick().finally(() => this.arm()); }, 250);
    }
    private armExpiry() {
        if (this.expiry !== null)
            this.env.clearTimer(this.expiry);
        if (this.held)
            this.expiry = this.env.timer(() => this.checkExpiry(), Math.max(0, this.leaseUntil - this.env.clock()));
    }
    checkExpiry() {
        if (this.held && (this.env.now() >= this.held.expiresAt || this.env.clock() >= this.leaseUntil))
            void this.end('Call permission expired. Reconnect when ready.');
    }
    async refresh() {
        const e = this.epoch;
        this.update({ features: this.env.features() });
        try {
            const available = await this.env.backend.status();
            if (e === this.epoch && this.view.phase === 'idle')
                this.update({ available });
        }
        catch {
            if (e === this.epoch && this.view.phase === 'idle')
                this.update({ available: null, error: 'Sign in to the owner dashboard and check the connection.' });
        }
    }
    connect(): Promise<void> {
        if (this.view.phase !== 'idle' || this.unsafe)
            return Promise.resolve();
        const features = this.env.features();
        this.update({ features, error: null, notice: null });
        if (!features.supported) {
            this.update({ error: features.reason });
            return Promise.resolve();
        }
        const e = ++this.epoch;
        this.abort = new AbortController();
        this.leaseUncertain = false;
        this.update({ phase: 'connecting', turns: [], partial: '', muted: false, retryAudio: false, assistant: null, waitingSince: null, devicePaused: false });
        this.mutedBeforePause = false;
        const media = this.env.openAudio(s => this.sample(s, e), message => {
            if (e === this.epoch)
                void this.end(message);
        }, this.abort.signal, paused => { if (e === this.epoch)
            void (paused ? this.devicePause() : this.resumeDevice()); });
        void media.catch(() => { });
        const work = this.start(e, media, this.abort);
        this.startup = work;
        void work.finally(() => {
            if (this.startup === work)
                this.startup = null;
        });
        return work;
    }
    private async start(e: number, media: Promise<CallAudio>, startupAbort: AbortController) {
        let issued: SpeechLease | null = null, token = '';
        let runtime: CallAudio | null = null;
        try {
            const status = await this.env.backend.status(startupAbort.signal);
            if (e !== this.epoch) {
                runtime = await media;
                await runtime.close();
                return;
            }
            this.update({ available: status });
            if (!status.available || !status.binding)
                throw Error(status.voice.reason || status.unavailableReason || 'Voice is unavailable.');
            token = status.csrfToken;
            this.leaseUncertain = true;
            issued = await this.env.backend.lease(this.clientInstanceId, token, startupAbort.signal);
            this.leaseUncertain = false;
            if (!positive(issued.generation) || issued.clientInstanceId !== this.clientInstanceId || !sameBinding(issued.binding, status.binding) || issued.expiresAt <= this.env.now())
                throw Error('Call permission changed.');
            runtime = await media;
            if (e !== this.epoch) {
                this.leaseUncertain = !await this.env.backend.release(this.clientInstanceId, issued.generation, token);
                await runtime.close();
                return;
            }
            this.held = issued;
            this.leaseUntil = this.env.clock() + Math.min(120000, issued.expiresAt - this.env.now());
            this.csrf = token;
            this.audio = runtime;
            this.pending.clear();
            this.seen.clear();
            this.queue = [];
            this.failedAudio = null;
            this.gate.reset();
            this.lastBarge = -Infinity;
            this.replyParts.clear();
            this.unduck();
            this.lastOutputText = '';
            this.outputEnded = -Infinity;
            this.spoken = [];
            this.ignored.clear();
            this.heardAt.clear();
            this.lastOnset = -Infinity;
            this.onsets = [];
            this.voiceSpans = [];
            this.playbacks = [];
            this.audible = false;
            this.audibleEnded = -Infinity;
            this.recognitionFailures = 0;
            this.nextRenew = this.env.now() + 30000;
            this.nextStatus = 0;
            this.update({ phase: 'live', microphoneActive: true, startedAt: this.env.now(), notice: 'Connecting transcription…', error: null });
            this.armExpiry();
            this.arm();
            this.listen(e);
        }
        catch (error) {
            startupAbort.abort();
            await media.then(a => a.close(), () => { });
            if (runtime)
                await runtime.close().catch(() => { });
            if (issued)
                this.leaseUncertain = !await this.env.backend.release(this.clientInstanceId, issued.generation, token).catch(() => false);
            else if (fatal(error))
                this.leaseUncertain = false;
            if (e !== this.epoch)
                return;
            this.held = null;
            this.abort?.abort();
            this.abort = null;
            const name = error instanceof Error ? error.name : '';
            const message = name === 'NotAllowedError' ? 'Microphone permission was denied. Allow it in browser settings to call.' : name === 'NotFoundError' ? 'No microphone was found. Connect an input device to call.' : error instanceof Error ? error.message : 'Could not start this call.';
            this.update({ phase: 'idle', error: message + (this.leaseUncertain ? ' Server permission is unconfirmed and may remain until its lease expires.' : ''), startedAt: null, listening: false });
        }
    }
    private stopRecognition() {
        this.captureId++;
        this.captureDeadline = 0;
        if (this.rearming !== null)
            this.env.clearTimer(this.rearming);
        this.rearming = null;
        const r = this.capture;
        this.capture = null;
        this.update({ listening: false });
        if (!r)
            return;
        r.onresult = r.onstart = r.onend = r.onerror = null;
        try {
            r.abort();
        }
        catch {
            this.unsafe = true;
            void this.end('The browser could not confirm stopping transcription. Close this tab.');
        }
    }
    private listen(e: number) {
        if (!this.input(e) || !this.view.microphoneActive || this.capture || !this.audio)
            return;
        const id = ++this.captureId;
        this.committedIndex = -1;
        let r: Recognition;
        try {
            const audio = this.audio, held = this.held!, csrf = this.csrf;
            r = this.env.recognition({ audio, ticket: signal => {
                    if (!this.env.backend.sttTicket)
                        return Promise.reject(Object.assign(Error('Transcription unavailable'), { status: 503 }));
                    return this.env.backend.sttTicket(this.clientInstanceId, held.generation, csrf, signal);
                } });
            this.capture = r;
            const delay = (r as {
                commitDelayMs?: unknown;
            }).commitDelayMs;
            this.commitDelay = typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? delay : 350;
            r.lang = this.env.language();
            r.continuous = true;
            r.interimResults = true;
            r.maxAlternatives = 1;
            const valid = () => this.input(e) && this.capture === r && this.captureId === id;
            r.onstart = () => {
                if (valid()) {
                    this.captureDeadline = 0;
                    this.captureStartedAt = this.env.clock();
                    this.update({ listening: true, error: null, notice: null });
                }
            };
            r.onresult = event => {
                if (!valid() || !Number.isSafeInteger(event.resultIndex) || event.resultIndex < 0)
                    return;
                const first = Math.max(event.resultIndex, this.committedIndex + 1);
                for (let i = first; i < Math.min(event.results.length, first + 100); i++) {
                    const result = event.results[i], text = result?.[0]?.transcript?.trim(), key = `${id}:${i}`;
                    if (this.ignored.has(key))
                        continue;
                    if (!text) {
                        if (this.drafts.get(key)?.final === false)
                            this.drafts.delete(key);
                        continue;
                    }
                    if (Array.from(text).length > 4000) {
                        void this.end('That transcript is too long. Copy the text below and use a shorter message.', text);
                        return;
                    }
                    const stoppedRecently = this.env.clock() - this.lastBarge < 2000;
                    let recentlySpoke = stoppedRecently || this.env.clock() - this.lastOnset < 2000;
                    if (!this.heardAt.has(key)) {
                        this.heardAt.set(key, { playing: this.audible, sinceEnd: this.audible ? 0 : this.env.clock() - this.audibleEnded, at: this.env.clock() });
                        if (this.heardAt.size > 500)
                            this.heardAt.delete(this.heardAt.keys().next().value!);
                    }
                    let bargeBy = this.output && !stoppedRecently ? this.transcriptBarge(text) : false;
                    if (bargeBy === 'transcript-words' && this.env.voiceEvidence !== false) {
                        const h = this.heardAt.get(key), now = this.env.clock();
                        const began = this.playbacks.at(-1)?.from ?? -Infinity;
                        if (this.voiceOverlap(Math.max((h?.at ?? now) - UNTIMED_LEAD_MS, began + VOICE_EVIDENCE_MARGIN_MS), now, now) <= 0) {
                            this.duck();
                            bargeBy = false;
                        }
                    }
                    if (bargeBy) {
                        this.interrupt(bargeBy);
                        recentlySpoke = true;
                    }
                    const timedFinal = result.isFinal && ((Array.isArray(result.words) && result.words.length > 0) || result.wordsPending === true);
                    const echo = !timedFinal && ((this.audible && !recentlySpoke) || !this.ownWords(text, [key]));
                    if (echo) {
                        if (result.isFinal) {
                            this.drafts.delete(key);
                            this.ignored.add(key);
                            if (this.ignored.size > 500)
                                this.ignored.delete(this.ignored.values().next().value!);
                        }
                        continue;
                    }
                    this.recognitionFailures = 0;
                    const words = result.isFinal && Array.isArray(result.words) && result.words.length ? result.words : undefined;
                    const prior = this.drafts.get(key);
                    this.drafts.set(key, { text, final: result.isFinal, at: prior?.final ? prior.at : this.env.clock(), ...(words ? { words } : {}),
                        ...(result.isFinal && !words && result.wordsPending ? { wordsPending: true } : {}) });
                }
                this.showDraft();
                this.speculate(e);
                this.deferCommit(e);
            };
            r.onend = () => {
                if (!valid())
                    return;
                this.capture = null;
                this.dropInterim(id);
                this.update({ listening: false });
                this.deferCommit(e);
                this.rearm(e, 80);
            };
            r.onerror = event => {
                if (!valid())
                    return;
                const kind = event.error;
                this.dropInterim(id);
                this.stopRecognition();
                if (kind === 'no-speech' || kind === 'aborted') {
                    this.rearm(e, 100);
                    return;
                }
                if (this.captureStartedAt && this.env.clock() - this.captureStartedAt > 30000)
                    this.recognitionFailures = 0;
                this.captureStartedAt = 0;
                if ((kind === 'network' || kind === 'provider-error') && ++this.recognitionFailures <= 3) {
                    this.update({ notice: 'Transcription connection interrupted; reconnecting…' });
                    this.rearm(e, 250 * 2 ** (this.recognitionFailures - 1));
                    return;
                }
                const message = kind === 'provider-refused' ? 'ElevenLabs refused call transcription. Ask Resident to check the ElevenLabs key.'
                    : kind === 'provider-quota' ? 'The ElevenLabs quota is used up, so the call cannot transcribe. Ask Resident.'
                        : kind === 'provider-rate-limited' ? 'ElevenLabs is rate limiting transcription. Try the call again shortly.'
                            : kind === 'provider-unavailable' ? 'Call transcription needs the ElevenLabs key in Settings.'
                                : kind === 'lease-lost' ? 'Call permission expired. Reconnect when ready.'
                                    : kind === 'network' || kind === 'provider-error' ? 'Lost the ElevenLabs transcription connection. Reconnect or use text.'
                                        : kind === 'not-allowed' ? 'Microphone permission was revoked. Allow access before reconnecting.' : kind === 'service-not-allowed' ? 'The browser speech service is unavailable. Open this page in a full supported browser or use text.' : kind === 'audio-capture' ? 'The browser lost the microphone. Reconnect when it is available.' : 'Transcription could not continue. Reconnect or use text.';
                void this.end(message);
            };
            this.captureDeadline = this.env.now() + 8000;
            r.start();
        }
        catch {
            this.stopRecognition();
            void this.end('Continuous transcription could not start on this device. Open a supported full browser or use text.');
        }
    }
    private rearm(e: number, ms: number) {
        if (this.rearming !== null)
            this.env.clearTimer(this.rearming);
        this.rearming = this.env.timer(() => { this.rearming = null; this.listen(e); }, ms);
    }
    private settleDuck() { if (this.duckTimer !== null && this.drafts.size === 0) {
        this.unduck();
        this.audio?.duck?.(1);
    } }
    private dropInterim(id: number) {
        let dropped = false;
        for (const [key, draft] of this.drafts)
            if (key.startsWith(`${id}:`) && !draft.final) {
                this.drafts.delete(key);
                dropped = true;
            }
        if (dropped) {
            this.showDraft();
            this.resetSpeculation();
            this.update({ notice: 'Partial transcript not added to chat.' });
        }
        this.settleDuck();
    }
    private showDraft() { this.settleDuck(); this.update({ partial: [...this.drafts.values()].map(d => d.text).join(' '), activity: this.output ? this.view.activity : 'transcribing' }); }
    private speculate(e: number) {
        const text = this.draftable();
        if (text === this.speculation.text)
            return;
        this.speculation.text = text;
        if (this.speculation.timer !== null) {
            this.env.clearTimer(this.speculation.timer);
            this.speculation.timer = null;
        }
        if (!this.env.backend.draft || text.split(/\s+/).length < DRAFT_MIN_WORDS)
            return;
        this.speculation.timer = this.env.timer(() => {
            this.speculation.timer = null;
            const now = this.draftable();
            if (!this.input(e) || this.speculation.text !== text || now !== text || this.speculation.sent === text || !this.abort)
                return;
            this.speculation.sent = text;
            void this.env.backend.draft!({ clientInstanceId: this.clientInstanceId, generation: this.held!.generation, text }, this.csrf, this.abort.signal).catch(() => { });
        }, DRAFT_STABLE_MS);
    }
    private draftable(): string {
        const parts: string[] = [];
        for (const [key, d] of this.drafts) {
            if (d.final && d.wordsPending && !d.words)
                return '';
            parts.push(d.final && d.words?.length ? this.timedOwnWords(d.words) : this.ownWords(d.text, [key]));
        }
        return parts.filter(Boolean).join(' ').trim();
    }
    private deferCommit(e: number) {
        if (this.committing !== null)
            this.env.clearTimer(this.committing);
        if (![...this.drafts.values()].some(d => d.final))
            return;
        this.committing = this.env.timer(() => { this.committing = null; this.commit(e); }, this.commitDelay);
    }
    private commit(e: number, holdForRecovery = false) {
        if (holdForRecovery ? !this.current(e) : !this.input(e))
            return;
        if (!holdForRecovery && this.env.clock() - this.gate.lastVoiceAt < 250) {
            this.deferCommit(e);
            return;
        }
        if (!holdForRecovery && [...this.drafts.values()].some(d => !d.final))
            return;
        const fragments = [...this.drafts.entries()].filter(([, d]) => d.final);
        if (!fragments.length)
            return;
        const heard = fragments.map(([, d]) => d.text).join(' ').trim();
        if (!heard)
            return;
        if (!holdForRecovery) {
            const waitFor = Math.max(0, ...fragments.filter(([, d]) => d.wordsPending && !d.words).map(([, d]) => d.at + WORDS_WAIT_MS - this.env.clock()));
            if (waitFor > 0) {
                if (this.committing !== null)
                    this.env.clearTimer(this.committing);
                this.committing = this.env.timer(() => { this.committing = null; this.commit(e); }, waitFor);
                return;
            }
        }
        const judged = fragments.map(([key, d]) => this.judgeFragment(key, d));
        const text = judged.map(j => j.text).filter(Boolean).join(' ');
        const heardAny = judged.some(j => j.evidence.heardWords > 0);
        const decide = (decision: TurnEvidence['decision'], reason: string) => this.logTurn({ kind: 'turn', at: this.env.clock(), wall: this.env.now(), decision, reason,
            outputLatencyMs: this.playbacks.at(-1)?.lag ?? 0, fragments: judged.map(j => j.evidence) });
        if (!meaningful(text)) {
            const noVoice = judged.some(j => j.evidence.verdict === 'no-voice');
            decide(noVoice ? 'dropped-no-voice' : heardAny && judged.every(j => j.evidence.keptWords === 0) ? 'dropped-echo' : 'dropped-no-word', noVoice ? 'no voice from the speaker when the words were spoken' : 'only playback echo, or no real word');
            if (noVoice)
                this.update({ notice: 'Words were heard without your voice and were not added to chat.' });
            if (this.duckTimer !== null) {
                this.unduck();
                this.audio?.duck?.(1);
            }
            for (const [key] of fragments) {
                if (key.startsWith(`${this.captureId}:`))
                    this.committedIndex = Math.max(this.committedIndex, Number(key.split(':')[1]));
                this.drafts.delete(key);
            }
            this.showDraft();
            return;
        }
        if (Array.from(text).length > 4000 || this.pending.size >= 64) {
            void this.end('Too much speech is waiting for Resident. Copy the text below and continue in text.', text);
            return;
        }
        decide('sent', judged.some(j => j.evidence.verdict !== 'kept') ? 'some segments dropped; the rest has their voice' : 'their voice found in the words\' time');
        if (this.failedAudio)
            this.interrupt('failed-audio');
        const now = this.env.now(), payload = Object.freeze({ clientInstanceId: this.clientInstanceId, generation: this.held!.generation, utteranceId: this.env.uuid(), text });
        for (const [key] of fragments) {
            if (key.startsWith(`${this.captureId}:`))
                this.committedIndex = Math.max(this.committedIndex, Number(key.split(':')[1]));
            this.drafts.delete(key);
        }
        this.resetSpeculation();
        const pending: Pending = { payload, requestId: null, heldForRecovery: holdForRecovery, attempts: 0, nextAttempt: now, nextRead: 0, silenced: false, sending: false, reading: false, afterLedgerId: 0, holding: false, readTimer: null, readAbort: null };
        this.pending.set(payload.utteranceId, pending);
        this.update({ partial: '', activity: this.output ? this.view.activity : 'waiting', error: null, notice: null, turns: [...this.view.turns, { utteranceId: payload.utteranceId, text, reply: '', status: holdForRecovery ? 'held' as const : 'saving' as const, finalAt: Math.max(...fragments.map(([, d]) => d.at)), committedAt: this.env.clock(), intakeAt: null, canonicalUserAt: null, firstAudioAt: null }].slice(-24) });
        if (!holdForRecovery)
            void this.submit(pending, e);
    }
    private noteVoice(at: number) {
        const last = this.voiceSpans.at(-1);
        if (last && at - last.to <= 300)
            last.to = at;
        else
            this.voiceSpans = [...this.voiceSpans, { from: at - VOICE_ONSET_MS, to: at }].slice(-60);
    }
    private voiceOverlap(from: number, to: number, receivedAt: number): number {
        const a = from - VOICE_EVIDENCE_MARGIN_MS, b = Math.min(to + VOICE_EVIDENCE_MARGIN_MS, receivedAt);
        return this.voiceSpans.reduce((n, v) => n + Math.max(0, Math.min(v.to, b) - Math.max(v.from, a)), 0);
    }
    private logBarge(trigger: BargeTrigger, speaking: boolean) {
        try {
            const now = this.env.clock(), began = this.playbacks.at(-1), out = this.output;
            let outputLatencyMs = 0;
            try {
                outputLatencyMs = Math.max(0, Number(this.audio?.outputLatencyMs?.() ?? 0) || 0);
            }
            catch { }
            const record: BargeEvidence = { kind: 'barge', at: now, wall: this.env.now(), trigger, speaking,
                utteranceId: out?.proof.utteranceId ?? null, ledgerId: out?.proof.ledgerId ?? null,
                playingMs: speaking && this.audible && began ? Math.max(0, now - began.from) : null,
                outputLatencyMs,
                voiceMs: this.voiceSince !== null ? now - this.voiceSince : null,
                gate: this.gate.last ? { ...this.gate.last } : null };
            this.bargeLog.push(record);
            if (this.bargeLog.length > 50)
                this.bargeLog.shift();
            this.env.log?.(record);
        }
        catch { }
    }
    private logTurn(evidence: TurnEvidence) {
        this.evidenceLog.push(evidence);
        if (this.evidenceLog.length > 50)
            this.evidenceLog.shift();
        try {
            this.env.log?.(evidence);
        }
        catch { }
    }
    private judgeFragment(key: string, d: {
        text: string;
        at: number;
        words?: {
            text: string;
            at: number;
            end: number;
        }[];
    }) {
        const timed = !!d.words?.length;
        const heardWords = timed ? d.words!.length : d.text.trim().split(/\s+/).filter(Boolean).length;
        let text: string, from: number | null = null, to: number | null = null, keptWords: number, overlapWords: number | null = null;
        if (timed) {
            const kept = this.timedKept(d.words!);
            text = kept.map(w => w.text).join(' ');
            keptWords = kept.length;
            overlapWords = d.words!.filter(w => this.playbacks.some(p => w.at >= p.from && w.at <= p.to + ECHO_TAIL_MS + p.lag)).length;
            if (kept.length) {
                from = Math.min(...kept.map(w => w.at));
                to = Math.max(...kept.map(w => w.end));
            }
        }
        else {
            text = this.ownWords(d.text, [key]);
            keptWords = text ? text.trim().split(/\s+/).filter(Boolean).length : 0;
            const h = this.heardAt.get(key), at = d.at;
            if (text) {
                from = (h?.at ?? at) - UNTIMED_LEAD_MS;
                to = at;
            }
        }
        const check = this.env.voiceEvidence !== false && !!text && from !== null && to !== null;
        const voiceMs = check ? this.voiceOverlap(from!, to!, d.at) : 0;
        const noVoice = check && voiceMs <= 0;
        return {
            text: noVoice ? '' : text,
            evidence: { timed, heardWords, keptWords, overlapWords, spanFrom: from, spanTo: to, voiceChecked: check, voiceMs,
                verdict: noVoice ? 'no-voice' as const : text ? 'kept' as const : 'echo' as const },
        };
    }
    sample(value: VoiceSample, e = this.epoch) {
        if (!this.input(e))
            return;
        const s = { ...value, at: this.env.clock() }, result = this.gate.push(s, !!this.output || this.env.clock() - this.outputEnded < 250);
        this.update({ inputLevel: Math.min(1, s.input * 12), outputLevel: Math.min(1, s.output * 8) });
        if (this.gate.lastVoiceAt === s.at)
            this.noteVoice(s.at);
        if (result.onset) {
            this.lastOnset = this.env.clock();
            this.onsets = [...this.onsets, this.lastOnset].slice(-20);
            if (this.output)
                this.duck();
            this.voiceSince = this.env.clock();
        }
        if (!result.active)
            this.voiceSince = null;
        else if (this.output && this.voiceSince !== null && this.env.clock() - this.voiceSince >= SUSTAINED_VOICE_MS && this.env.clock() - this.lastBarge > 2000)
            this.interrupt('sustained-voice');
    }
    private transcriptBarge(text: string): false | 'stop-word' | 'transcript-words' {
        const heard = normal(text), count = heard.split(' ').filter(Boolean).length;
        if (!this.output || count < 1)
            return false;
        const fresh = this.env.clock() - this.lastOnset < DUCK_MS;
        const tokens = heard.split(' ').filter(Boolean);
        if (fresh && (STOP_WORDS.has(tokens.at(-1)!) || STOP_WORDS.has(tokens.slice(-2).join(' '))))
            return 'stop-word';
        if (count < BARGE_MIN_WORDS)
            return false;
        const began = this.playbacks.at(-1)?.from ?? -Infinity;
        if (count <= ECHO_GUESS_WORDS && !this.onsets.some(o => o >= began - 200))
            return false;
        const said = this.said(), rest = withoutEcho(text, said);
        if (rest !== text.trim()) {
            const words = rest.split(/\s+/).filter(Boolean).length;
            return words >= BARGE_MIN_WORDS && meaningful(rest) && hisTail(rest, said) && 'transcript-words';
        }
        return !echoOf(text, said) && 'transcript-words';
    }
    private duck() {
        this.audio?.duck?.(DUCK_LEVEL);
        if (this.duckTimer !== null)
            this.env.clearTimer(this.duckTimer);
        this.duckTimer = this.env.timer(() => { this.duckTimer = null; this.audio?.duck?.(1); }, DUCK_MS);
    }
    private unduck() {
        if (this.duckTimer !== null)
            this.env.clearTimer(this.duckTimer);
        this.duckTimer = null;
    }
    interrupt(trigger: BargeTrigger = 'manual') {
        if (!this.current())
            return;
        const wasSpeaking = !!this.output;
        this.logBarge(trigger, wasSpeaking);
        this.lastBarge = this.env.clock();
        this.unduck();
        for (const p of this.pending.values())
            p.silenced = true;
        this.stopOutput();
        this.failedAudio = null;
        this.update({ retryAudio: false, activity: this.view.partial ? 'transcribing' : 'listening', notice: wasSpeaking ? 'Voice interrupted. Previously sent work may still finish.' : 'Listening. Previously sent work remains with Resident.' });
    }
    private stopOutput() {
        this.outputEpoch++;
        this.outputAbort?.abort();
        this.outputAbort = null;
        this.audio?.interrupt();
        if (this.output) {
            this.lastOutputText = this.output.item.text;
            if (this.audible)
                this.rememberSpoken(this.output.item.text);
            this.endPlayback();
        }
        this.output = null;
        this.outputEnded = this.env.clock();
        this.queue = [];
        this.update({ outputLevel: 0 });
    }
    private async submit(p: Pending, e: number) {
        if (!this.current(e) || p.heldForRecovery || p.sending || p.requestId || this.pending.get(p.payload.utteranceId) !== p)
            return;
        p.sending = true;
        p.attempts++;
        try {
            const receipt = await this.env.backend.submit(p.payload, this.csrf, this.abort!.signal);
            if (!this.current(e) || this.pending.get(p.payload.utteranceId) !== p)
                return;
            if (!positive(receipt.requestId) || typeof receipt.created !== 'boolean')
                throw Error('Invalid intake response');
            p.requestId = receipt.requestId;
            if (this.view.turns.at(-1)?.utteranceId === p.payload.utteranceId &&
                (this.pending.size > 1 || this.output || this.queue.length || this.failedAudio)) {
                const wasSilenced = p.silenced;
                this.interrupt('superseded');
                p.silenced = wasSilenced;
            }
            this.turn(p.payload.utteranceId, { status: 'waiting', intakeAt: this.env.clock(), waitingFrom: this.env.now() });
            this.refreshWait();
            for (const other of this.pending.values())
                if (other !== p && other.holding)
                    other.readAbort?.abort();
            this.poll(p, e);
        }
        catch (error) {
            if (!this.current(e))
                return;
            if (fatal(error)) {
                void this.end('The speech message is no longer accepted by this owner session. Reconnect to continue.');
                return;
            }
            p.nextAttempt = this.env.now() + Math.min(5000, 500 * 2 ** Math.min(p.attempts, 4));
            this.turn(p.payload.utteranceId, { status: 'unconfirmed' });
            this.reconnect('Message receipt is unconfirmed. Reconnecting with the same message ID.');
        }
        finally {
            p.sending = false;
        }
    }
    private accept(value: SpeechTurn, p: Pending) {
        if (value.utteranceId !== p.payload.utteranceId || value.requestId !== p.requestId || !['pending', 'answered', 'cancelled'].includes(value.status) || typeof value.complete !== 'boolean' || !Array.isArray(value.spoken) || value.spoken.length > 100 || !value.spoken.every(s => s && positive(s.ledgerId) && ['progress', 'reply'].includes(s.kind) && typeof s.text === 'string' && s.text.length <= 64000))
            throw Error('Correlated response could not be verified');
        if (value.status === 'cancelled') {
            this.turn(p.payload.utteranceId, { status: 'cancelled' });
            this.pending.delete(p.payload.utteranceId);
            this.refreshWait();
            return;
        }
        const parts = this.replyParts.get(p.payload.utteranceId) ?? new Map<number, string>();
        for (const item of value.spoken)
            if (item.text.trim())
                parts.set(item.ledgerId, item.text.trim());
        if (parts.size) {
            this.replyParts.set(p.payload.utteranceId, parts);
            if (this.replyParts.size > 64)
                this.replyParts.delete(this.replyParts.keys().next().value!);
            this.turn(p.payload.utteranceId, { reply: [...parts].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join(' ') });
        }
        for (const item of value.spoken) {
            if (p.silenced || this.seen.has(item.ledgerId) || !item.text.trim() || !this.view.available?.voice.available)
                continue;
            this.seen.add(item.ledgerId);
            this.queue.push({ item: { ...item }, proof: { clientInstanceId: p.payload.clientInstanceId, generation: p.payload.generation, utteranceId: p.payload.utteranceId, ledgerId: item.ledgerId }, generation: this.outputEpoch });
        }
        if (value.complete) {
            this.turn(p.payload.utteranceId, { status: 'answered' });
            this.pending.delete(p.payload.utteranceId);
        }
        this.refreshWait();
        if (this.view.waitingSince !== null && typeof value.assistant === 'string' && ASSISTANT_STATES.has(value.assistant) && value.assistant !== this.view.assistant)
            this.update({ assistant: value.assistant });
        this.pump();
    }
    private awaitingAnswer() { return this.view.turns.some(t => t.status === 'waiting' && !t.reply); }
    private refreshWait() {
        const starts = this.view.turns.filter(t => t.status === 'waiting' && !t.reply && typeof t.waitingFrom === 'number').map(t => t.waitingFrom!);
        const since = starts.length ? Math.min(...starts) : null;
        if (since !== this.view.waitingSince)
            this.update(since === null ? { waitingSince: null, assistant: null } : { waitingSince: since });
    }
    private pump() {
        if (!this.current() || this.view.phase !== 'live' || this.output || !this.audio || !this.queue.length || this.failedAudio || this.view.partial || this.env.clock() - this.gate.lastVoiceAt < 350)
            return;
        const output = this.queue.shift()!;
        if (output.generation !== this.outputEpoch) {
            this.pump();
            return;
        }
        const e = this.epoch, epoch = this.outputEpoch;
        this.output = output;
        let audible = false;
        const abort = new AbortController();
        this.outputAbort = abort;
        this.update({ activity: 'receiving' });
        let watchdog = this.env.timer(() => abort.abort(), 120000);
        void (async () => {
            try {
                const response = await this.env.backend.audio(output.proof, this.csrf, abort.signal);
                if (!this.current(e) || epoch !== this.outputEpoch || this.output !== output) {
                    void response.body?.cancel().catch(() => { });
                    return;
                }
                await this.audio!.play(response, abort.signal, () => {
                    if (this.current(e) && epoch === this.outputEpoch && this.output === output) {
                        if (!audible) {
                            audible = true;
                            this.audible = true;
                            const lag = Math.min(MAX_OUTPUT_LATENCY_MS, Math.max(0, Number(this.audio?.outputLatencyMs?.() ?? 0) || 0));
                            this.playbacks = [...this.playbacks, { from: this.env.clock(), to: Infinity, text: output.item.text, lag }].slice(-24);
                        }
                        this.update({ activity: 'speaking' });
                        const t = this.view.turns.find(t => t.utteranceId === output.proof.utteranceId);
                        if (t?.firstAudioAt === null)
                            this.turn(output.proof.utteranceId, { firstAudioAt: this.env.clock() });
                    }
                });
            }
            catch (error) {
                if (!this.current(e) || epoch !== this.outputEpoch || this.output !== output)
                    return;
                if (code(error) === 404) {
                    this.nextRenew = 0;
                    this.update({ notice: 'One spoken piece was no longer available and was skipped. The text is in the chat.' });
                    return;
                }
                if ([401, 403, 409].includes(code(error) || 0)) {
                    void this.end('This voice stream no longer belongs to the active call. Reconnect to continue.');
                    return;
                }
                const reason = (error as {
                    reason?: unknown;
                })?.reason;
                if (reason === 'local_not_configured' || reason === 'voice_unavailable') {
                    this.failedAudio = null;
                    this.update({ error: reason === 'local_not_configured'
                            ? 'The selected local voice has no configured address. Restore its address, or ask your assistant to switch the call voice to ElevenLabs.'
                            : 'The saved voice settings could not be read. Ask your assistant to check them before playing audio.', retryAudio: false });
                    return;
                }
                this.failedAudio = output;
                this.update({ error: 'Call audio could not play. Read the reply or tap Play voice to retry explicitly.', retryAudio: true });
                void this.diagnoseAudio(output, e, epoch);
            }
            finally {
                this.env.clearTimer(watchdog);
                if (this.current(e) && epoch === this.outputEpoch && this.output === output) {
                    this.lastOutputText = output.item.text;
                    if (this.audible)
                        this.rememberSpoken(output.item.text);
                    this.endPlayback();
                    this.outputEnded = this.env.clock();
                    this.output = null;
                    this.outputAbort = null;
                    this.update({ activity: this.activity() });
                    this.pump();
                }
            }
        })();
    }
    private async diagnoseAudio(output: Output, e: number, epoch: number) {
        if (!this.env.backend.audioFailure || !this.abort)
            return;
        try {
            const { reason } = await this.env.backend.audioFailure(output.proof, this.abort.signal);
            if (!this.current(e) || epoch !== this.outputEpoch || this.failedAudio !== output)
                return;
            if (reason === 'proof_revoked') {
                void this.end('This voice stream no longer belongs to the active call. Reconnect to continue.');
            }
            else if (['eleven_unauthorized', 'eleven_quota', 'eleven_voice_not_found'].includes(reason || '')) {
                this.update({ error: 'ElevenLabs voice needs Resident’s configuration or account attention. Read the saved reply and continue in text.', retryAudio: false });
            }
            else if (['eleven_unexpected_payload', 'eleven_unexpected_format', 'frame_misaligned'].includes(reason || '')) {
                this.update({ error: 'ElevenLabs returned an unsupported or incomplete audio format. Read the saved reply and ask Resident to check voice configuration.', retryAudio: false });
            }
        }
        catch (error) {
            if (this.current(e) && epoch === this.outputEpoch && this.failedAudio === output && fatal(error))
                void this.end('This voice stream no longer belongs to the active call. Reconnect to continue.');
        }
    }
    playReply() {
        if (!this.failedAudio || !this.view.retryAudio || !this.current())
            return;
        this.queue.unshift({ ...this.failedAudio, generation: this.outputEpoch });
        this.failedAudio = null;
        this.update({ retryAudio: false, error: null });
        this.pump();
    }
    private mutedBeforePause = false;
    private pauseGeneration = 0;
    async devicePause() {
        if (!this.current() || this.view.phase !== 'live')
            return;
        this.pauseGeneration++;
        if (this.view.devicePaused)
            return;
        this.mutedBeforePause = this.view.muted;
        this.interrupt('device-pause');
        this.update({ devicePaused: true, notice: 'Paused by your phone. Come back to the call to resume.' });
        if (!this.view.muted)
            await this.setMuted(true);
    }
    async resumeDevice(): Promise<boolean> {
        if (!this.view.devicePaused || !this.current() || !this.audio)
            return false;
        const e = this.epoch, generation = this.pauseGeneration;
        const running = this.audio.resumeContext ? await this.audio.resumeContext() : true;
        if (e !== this.epoch || generation !== this.pauseGeneration)
            return false;
        if (!running || !this.view.devicePaused || !this.current()) {
            if (this.view.devicePaused)
                this.update({ notice: 'Paused by your phone. Tap Resume to continue the call.' });
            return false;
        }
        this.update({ devicePaused: false, notice: null });
        if (!this.mutedBeforePause)
            await this.setMuted(false);
        return true;
    }
    async setMuted(muted: boolean) {
        if (!this.current() || muted === this.view.muted)
            return;
        this.update({ muted });
        if (!this.holdDraft())
            return;
        this.gate.reset();
        if (muted) {
            this.micGeneration++;
            this.micAbort?.abort();
            this.currentMicWork = null;
            this.stopRecognition();
            this.audio?.pauseMicrophone();
            this.update({ microphoneActive: false, inputLevel: 0, activity: this.activity() });
        }
        else {
            const e = this.epoch, work = this.resumeInput(e), generation = this.micGeneration;
            try {
                await work;
            }
            catch {
                if (this.input(e) && generation === this.micGeneration)
                    void this.end('Microphone access could not resume. Check permission and reconnect.');
            }
        }
    }
    private clearDraft() {
        if (this.committing !== null)
            this.env.clearTimer(this.committing);
        this.committing = null;
        this.drafts.clear();
        this.resetSpeculation();
    }
    private resetSpeculation() { if (this.speculation.timer !== null)
        this.env.clearTimer(this.speculation.timer); this.speculation = { text: '', timer: null, sent: '' }; }
    private holdDraft() {
        this.commit(this.epoch, true);
        if (!this.current())
            return false;
        this.clearDraft();
        this.update({ partial: '' });
        return true;
    }
    private resumeHeld(e: number) {
        if (!this.input(e) || !this.view.microphoneActive)
            return;
        for (const pending of this.pending.values()) {
            if (!pending.heldForRecovery)
                continue;
            pending.heldForRecovery = false;
            this.turn(pending.payload.utteranceId, { status: 'saving' });
            void this.submit(pending, e);
        }
    }
    private resumeInput(e: number): Promise<void> {
        if (this.currentMicWork)
            return this.currentMicWork;
        const generation = ++this.micGeneration, proof = new AbortController(), parent = this.abort!.signal;
        this.micAbort = proof;
        const stop = () => proof.abort();
        parent.addEventListener('abort', stop, { once: true });
        if (parent.aborted)
            stop();
        const work = (async () => {
            await this.audio?.resumeMicrophone(proof.signal);
            if (!this.input(e) || generation !== this.micGeneration)
                return;
            this.update({ microphoneActive: true });
            this.listen(e);
            this.resumeHeld(e);
            this.update({ activity: this.activity(), notice: null });
        })();
        this.currentMicWork = work;
        this.micWork.add(work);
        void work.finally(() => {
            parent.removeEventListener('abort', stop);
            this.micWork.delete(work);
            if (this.currentMicWork === work)
                this.currentMicWork = null;
        }).catch(() => { });
        return work;
    }
    private reconnect(message: string) {
        if (!this.current() || this.view.phase === 'reconnecting')
            return;
        for (const p of this.pending.values())
            p.silenced = true;
        this.micGeneration++;
        this.micAbort?.abort();
        this.currentMicWork = null;
        this.stopReaders();
        this.stopOutput();
        this.stopRecognition();
        if (!this.holdDraft())
            return;
        this.audio?.pauseMicrophone();
        this.reconnectAt = this.env.now() + 500;
        this.reconnectAttempts = 0;
        this.update({ phase: 'reconnecting', microphoneActive: false, activity: 'listening', inputLevel: 0, notice: message + ([...this.pending.values()].some(p => p.heldForRecovery) ? ' Confirmed transcript is waiting to be added to chat.' : '') });
    }
    async tick() {
        this.checkExpiry();
        if (!this.current() || this.tickOperation !== null)
            return;
        const operation = ++this.operation;
        this.tickOperation = operation;
        const e = this.epoch;
        try {
            if (this.captureDeadline && this.env.now() >= this.captureDeadline) {
                void this.end('The browser transcription service did not start. Reconnect or use text.');
                return;
            }
            if (this.view.phase === 'reconnecting') {
                if (this.env.now() < this.reconnectAt)
                    return;
                try {
                    await this.validate(e);
                    if (!this.current(e))
                        return;
                    await this.renew(e);
                    if (!this.current(e))
                        return;
                    this.update({ phase: 'live', error: null, notice: null });
                    if (!this.view.muted)
                        await this.resumeInput(e);
                }
                catch (error) {
                    if (!this.current(e))
                        return;
                    if (fatal(error)) {
                        void this.end('The owner session or call permission changed. Reconnect after signing in.');
                        return;
                    }
                    this.reconnectAt = this.env.now() + Math.min(5000, 500 * 2 ** Math.min(++this.reconnectAttempts, 4));
                }
                return;
            }
            if (this.env.now() >= this.nextStatus) {
                await this.validate(e);
                if (!this.current(e))
                    return;
                this.nextStatus = this.env.now() + 1000;
            }
            if (!this.current(e))
                return;
            if (this.env.now() >= this.nextRenew)
                await this.renew(e);
            if (!this.current(e))
                return;
            const waiting = [...this.pending.values()], latest = waiting.pop();
            const offset = waiting.length ? this.readCursor++ % waiting.length : 0;
            const ordered = [...(latest ? [latest] : []), ...waiting.slice(offset), ...waiting.slice(0, offset)];
            for (const p of ordered) {
                if (!this.current(e) || this.view.phase !== 'live')
                    break;
                if (!p.heldForRecovery && !p.requestId && this.env.now() >= p.nextAttempt)
                    void this.submit(p, e);
                if (p.requestId && this.env.now() >= p.nextRead)
                    this.poll(p, e);
            }
            if (this.current(e) && !this.output) {
                this.update({ activity: this.activity() });
                this.pump();
            }
        }
        catch (error) {
            if (!this.current(e))
                return;
            if (fatal(error) || error instanceof Error && error.message === 'Correlated response could not be verified')
                void this.end('Call identity or the correlated response changed. Reconnect to continue.');
            else
                this.reconnect('Connection interrupted. Your saved messages remain with Resident.');
        }
        finally {
            if (this.tickOperation === operation)
                this.tickOperation = null;
        }
    }
    private poll(p: Pending, e: number) {
        if (!this.current(e) || this.view.phase !== 'live' || !p.requestId || p.reading || this.pending.get(p.payload.utteranceId) !== p)
            return;
        if ([...this.pending.values()].filter(other => other.reading).length >= 4)
            return;
        if (p.readTimer !== null)
            this.env.clearTimer(p.readTimer);
        p.readTimer = null;
        const abort = new AbortController(), parent = this.abort!.signal, stop = () => abort.abort();
        parent.addEventListener('abort', stop, { once: true });
        if (parent.aborted)
            stop();
        p.reading = true;
        p.holding = !p.silenced && [...this.pending.values()].at(-1) === p;
        p.readAbort = abort;
        const before = p.afterLedgerId;
        void (async () => {
            let again = false, delay = 250;
            try {
                const value = await this.env.backend.read(p.payload, abort.signal, p.holding ? p.afterLedgerId : undefined);
                if (abort.signal.aborted || !this.current(e) || this.pending.get(p.payload.utteranceId) !== p)
                    return;
                this.accept(value, p);
                p.afterLedgerId = Math.max(p.afterLedgerId, ...value.spoken.map(item => item.ledgerId));
                const held = value as SpeechTurn & {
                    waitedMs?: number;
                    waitDeclined?: boolean;
                };
                again = this.pending.get(p.payload.utteranceId) === p;
                delay = !held.waitDeclined && (p.afterLedgerId > before || (held.waitedMs || 0) >= 20) ? 20 : 250;
            }
            catch (error) {
                if (abort.signal.aborted || !this.current(e))
                    return;
                if (fatal(error) || error instanceof Error && error.message === 'Correlated response could not be verified')
                    void this.end('Call identity or the correlated response changed. Reconnect to continue.');
                else
                    this.reconnect('Connection interrupted. Your saved messages remain with Resident.');
            }
            finally {
                parent.removeEventListener('abort', stop);
                if (p.readAbort === abort) {
                    p.reading = false;
                    p.holding = false;
                    p.readAbort = null;
                }
                if (again && this.current(e) && this.view.phase === 'live') {
                    p.nextRead = this.env.now() + delay;
                    p.readTimer = this.env.timer(() => { p.readTimer = null; this.poll(p, e); }, delay);
                }
            }
        })();
    }
    private stopReaders() { for (const p of this.pending.values()) {
        p.readAbort?.abort();
        if (p.readTimer !== null)
            this.env.clearTimer(p.readTimer);
        p.readTimer = null;
    } }
    private async validate(e: number) {
        const status = await this.env.backend.status(this.abort!.signal);
        if (!this.current(e))
            return;
        if (!status.available || !sameBinding(status.binding, this.held!.binding) || status.csrfToken !== this.csrf) {
            this.contextRevokedEpoch = e;
            this.update({});
            throw Object.assign(Error('Call binding changed'), { status: 409 });
        }
        this.update({ available: status });
    }
    private async renew(e: number) {
        if (this.leaseWork)
            return this.leaseWork;
        const prior = this.held!, csrf = this.csrf;
        const work = (async () => {
            this.leaseUncertain = true;
            const next = await this.env.backend.lease(this.clientInstanceId, csrf, this.abort!.signal);
            this.leaseUncertain = false;
            if (!this.current(e)) {
                this.leaseUncertain = !await this.env.backend.release(this.clientInstanceId, next.generation, csrf);
                return;
            }
            if (next.clientInstanceId !== this.clientInstanceId || next.generation !== prior.generation || !sameBinding(next.binding, prior.binding) || next.expiresAt <= this.env.now()) {
                this.contextRevokedEpoch = e;
                this.update({});
                this.leaseUncertain = !await this.env.backend.release(this.clientInstanceId, next.generation, csrf);
                throw Object.assign(Error('Lease changed'), { status: 409 });
            }
            this.held = next;
            this.leaseUntil = this.env.clock() + Math.min(120000, next.expiresAt - this.env.now());
            this.nextRenew = this.env.now() + 30000;
            this.armExpiry();
        })();
        this.leaseWork = work;
        try {
            await work;
        }
        finally {
            if (this.leaseWork === work)
                this.leaseWork = null;
        }
    }
    async end(error: string | null = null, unsent = '') {
        const unanswered = this.awaitingAnswer();
        unsent ||= [...this.drafts.values()].filter(d => d.final).map(d => d.text).join(' ');
        const e = ++this.epoch, held = this.held, csrf = this.csrf;
        this.held = null;
        this.tickOperation = null;
        this.micGeneration++;
        this.micAbort?.abort();
        this.currentMicWork = null;
        this.abort?.abort();
        this.abort = null;
        this.stopRecognition();
        this.clearDraft();
        this.stopOutput();
        if (this.ticker !== null)
            this.env.clearTimer(this.ticker);
        if (this.expiry !== null)
            this.env.clearTimer(this.expiry);
        this.ticker = this.expiry = null;
        const audio = this.audio;
        this.audio = null;
        this.stopReaders();
        for (const p of this.pending.values())
            if (p.heldForRecovery)
                this.turn(p.payload.utteranceId, { status: 'unsent' });
        this.pending.clear();
        this.gate.reset();
        this.voiceSpans = [];
        this.update({ phase: 'ending', listening: false, microphoneActive: false, partial: unsent, inputLevel: 0, outputLevel: 0, retryAudio: false, error, notice: null });
        const closed = await audio?.close().then(() => true, () => false) ?? true;
        if (!closed)
            this.unsafe = true;
        const released = held ? await this.env.backend.release(this.clientInstanceId, held.generation, csrf).catch(() => false) : true;
        await Promise.allSettled([...(this.startup ? [this.startup] : []), ...(this.leaseWork ? [this.leaseWork] : []), ...this.micWork]);
        if (e !== this.epoch)
            return;
        this.update({ phase: 'idle', startedAt: null, muted: false, error: !closed ? 'Audio cleanup could not be confirmed. Close this tab.' : !released || this.leaseUncertain ? (error ? error + ' ' : '') + 'Stopped here; server release is unconfirmed until lease expiry.' : error, notice: unanswered ? "Resident's answer will appear in the chat." : error ? null : 'Call ended.', assistant: null, waitingSince: null, devicePaused: false });
    }
}
