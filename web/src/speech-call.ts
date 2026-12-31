export interface SpeechBinding {
    sessionUuid: string;
    launchId: number;
}
export interface SpeechStatus {
    binding: SpeechBinding | null;
    available: boolean;
    csrfToken: string;
    unavailableReason: string | null;
}
export interface SpeechLease {
    recording?: {
        enabled: boolean;
    };
    clientInstanceId: string;
    generation: number;
    binding: SpeechBinding;
    expiresAt: number;
}
export interface SpeechItem {
    kind: 'progress' | 'reply';
    ledgerId: number;
    text: string;
}
export interface SpeechTurn {
    requestId: number;
    utteranceId: string;
    status: 'pending' | 'answered' | 'cancelled';
    spoken: SpeechItem[];
    complete: boolean;
    assistant?: string;
}
export interface Recognition {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    maxAlternatives: number;
    onstart: (() => void) | null;
    onend: (() => void) | null;
    onerror: ((event: {
        error?: string;
    }) => void) | null;
    onresult: ((event: {
        resultIndex: number;
        results: ArrayLike<{
            isFinal: boolean;
            words?: {
                text: string;
                at: number;
                end: number;
            }[];
            wordsPending?: boolean;
            [n: number]: {
                transcript: string;
            };
        }>;
    }) => void) | null;
    start(): void;
    abort(): void;
}
export interface SpokenUtterance {
    onstart: (() => void) | null;
    onend: (() => void) | null;
    onerror: ((event: {
        error?: string;
    }) => void) | null;
}
export interface SpeechFeatures {
    supported: boolean;
    reason: string | null;
}
export interface SpeechEnvironment {
    request(path: string, body?: unknown, csrf?: string, signal?: AbortSignal, keepalive?: boolean): Promise<any>;
    features(): SpeechFeatures;
    secure(): boolean;
    recognition(): Recognition;
    utterance(text: string): SpokenUtterance;
    speak(utterance: SpokenUtterance): void;
    cancelSpeech(): void;
    uuid(): string;
    language(): string;
    now(): number;
    timer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer(id: ReturnType<typeof setTimeout>): void;
}
export interface SpeechView {
    phase: 'idle' | 'connecting' | 'ready' | 'starting' | 'listening' | 'working' | 'speaking' | 'ending';
    status: SpeechStatus | null;
    features: SpeechFeatures;
    muted: boolean;
    error: string | null;
    notice: string | null;
    heard: string;
    reply: string;
    startedAt: number | null;
    retryUtterance: boolean;
    retryPlayback: boolean;
}
type Pending = {
    payload: Readonly<{
        clientInstanceId: string;
        generation: number;
        utteranceId: string;
        text: string;
    }>;
    requestId: number | null;
    attempts: number;
    nextAttempt: number;
    complete: boolean;
};
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const sameBinding = (a: SpeechBinding | null, b: SpeechBinding | null) => !!a && !!b && a.sessionUuid === b.sessionUuid && a.launchId === b.launchId;
function binding(v: any): v is SpeechBinding { return !!v && uuid(v.sessionUuid) && positive(v.launchId); }
function status(v: any): v is SpeechStatus {
    return !!v && typeof v.available === 'boolean' && /^[a-f0-9]{64}$/i.test(v.csrfToken) &&
        (v.binding === null || binding(v.binding)) && (v.unavailableReason === null || typeof v.unavailableReason === 'string');
}
function lease(v: any, client: string): v is SpeechLease { return !!v && v.clientInstanceId === client && positive(v.generation) && binding(v.binding) && Number.isSafeInteger(v.expiresAt); }
const errorCode = (error: unknown) => typeof error === 'object' && error !== null ? (error as {
    status?: number;
}).status : undefined;
const inputError = (code?: string) => ({
    'not-allowed': 'Microphone permission was denied. Allow it in browser settings, then try again.',
    'service-not-allowed': 'This browser cannot use its speech service. Try the full Safari or Chrome browser; Safari may require Siri enabled.',
    'audio-capture': 'The browser could not capture microphone audio. Check the selected microphone and try again.',
    network: 'The browser speech service is unavailable over the network. Use text or try again later.',
    'language-not-supported': 'This browser does not support the selected speech language.',
}[code || ''] || 'Speech recognition is unavailable in this browser. Try a full browser or use text.');
export class SpeechCallController {
    readonly clientInstanceId: string;
    view: SpeechView = { phase: 'idle', status: null, features: { supported: false, reason: 'Checking browser speech support…' }, muted: false, error: null, notice: null, heard: '', reply: '', startedAt: null, retryUtterance: false, retryPlayback: false };
    private listeners = new Set<() => void>();
    private epoch = 0;
    private readSequence = 0;
    private held: SpeechLease | null = null;
    private csrf = '';
    private abort: AbortController | null = null;
    private acquisition: Promise<void> | null = null;
    private leaseUncertain = false;
    private leaseWork = new Set<Promise<unknown>>();
    private ticker: ReturnType<typeof setTimeout> | null = null;
    private expiryTimer: ReturnType<typeof setTimeout> | null = null;
    private capture: Recognition | null = null;
    private captureId = 0;
    private captureDeadline = 0;
    private inputAuthorized = false;
    private speech: SpokenUtterance | null = null;
    private playing: SpeechItem | null = null;
    private speechId = 0;
    private speechDeadline = 0;
    private pending: Pending | null = null;
    private turnId = 0;
    private sending: number | null = null;
    private polling: number | null = null;
    private operationId = 0;
    private renewing = false;
    private nextPoll = 0;
    private nextRenew = 0;
    private resumeAt = 0;
    private queue: SpeechItem[] = [];
    private seen = new Set<number>();
    private failedPlayback: SpeechItem | null = null;
    private localStopFailed = false;
    constructor(private env: SpeechEnvironment) { this.clientInstanceId = env.uuid(); }
    subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
    snapshot = () => this.view;
    private update(patch: Partial<SpeechView>) { this.view = { ...this.view, ...patch }; this.listeners.forEach(fn => fn()); }
    private current(e: number) { return e === this.epoch && !!this.held && this.env.now() < this.held.expiresAt && !this.localStopFailed; }
    private schedule() {
        if (this.ticker !== null)
            this.env.clearTimer(this.ticker);
        if (!this.held)
            return;
        this.ticker = this.env.timer(() => { this.ticker = null; void this.tick().finally(() => this.schedule()); }, 500);
    }
    private armExpiry() {
        if (this.expiryTimer !== null)
            this.env.clearTimer(this.expiryTimer);
        const e = this.epoch;
        if (this.held)
            this.expiryTimer = this.env.timer(() => {
                if (e === this.epoch)
                    this.checkExpiry();
            }, Math.max(0, this.held.expiresAt - this.env.now()));
    }
    checkExpiry() {
        if (this.held && this.env.now() >= this.held.expiresAt)
            void this.end('expired', 'Call permission expired. Start a new call to continue.');
    }
    async refresh(): Promise<void> {
        const e = this.epoch, seq = ++this.readSequence;
        this.update({ features: this.localStopFailed
                ? { supported: false, reason: 'The browser could not confirm stopping speech. Close this tab.' } : this.env.features() });
        try {
            const result = await this.env.request('/speech', undefined, undefined, this.abort?.signal);
            if (e !== this.epoch || seq !== this.readSequence)
                return;
            if (!status(result))
                throw Error('invalid status');
            this.update({ status: result });
            if (this.held && (!result.available || !sameBinding(result.binding, this.held.binding) || result.csrfToken !== this.csrf))
                await this.end('binding_changed', 'Resident or the signed-in owner session changed. Start a new call.');
        }
        catch {
            if (e !== this.epoch)
                return;
            this.update({ status: null });
            if (this.held)
                await this.end('connection_lost', 'The call connection was lost. Start again when the dashboard is connected.');
            else
                this.update({ error: 'Sign in to the owner dashboard and check the connection, then refresh call availability.' });
        }
    }
    connect(): Promise<void> {
        if (this.view.phase !== 'idle' || this.localStopFailed)
            return Promise.resolve();
        const features = this.env.features();
        this.update({ features, error: null, notice: null });
        if (!this.env.secure()) {
            this.update({ error: 'Open the dashboard directly over HTTPS or localhost to use speech.' });
            return Promise.resolve();
        }
        if (!features.supported) {
            this.update({ error: features.reason });
            return Promise.resolve();
        }
        const e = ++this.epoch;
        this.leaseUncertain = false;
        this.abort = new AbortController();
        this.update({ phase: 'connecting', heard: '', reply: '', retryUtterance: false, retryPlayback: false });
        const work = this.acquire(e);
        this.acquisition = work;
        void work.finally(() => {
            if (this.acquisition === work)
                this.acquisition = null;
        });
        return work;
    }
    private async release(l: SpeechLease, csrf: string, keepalive = false) {
        try {
            await this.env.request('/speech/release', { clientInstanceId: this.clientInstanceId, generation: l.generation }, csrf, undefined, keepalive);
            return true;
        }
        catch {
            return false;
        }
    }
    private async acquire(e: number) {
        let captured: SpeechLease | null = null, token = '';
        try {
            const result = await this.env.request('/speech', undefined, undefined, this.abort?.signal);
            if (e !== this.epoch)
                return;
            if (!status(result))
                throw Error('invalid status');
            this.update({ status: result });
            if (!result.available || !result.binding) {
                this.update({ phase: 'idle', error: result.unavailableReason || 'Resident is unavailable for speech.' });
                return;
            }
            token = result.csrfToken;
            this.leaseUncertain = true;
            const issued = await this.env.request('/speech/lease', { clientInstanceId: this.clientInstanceId }, token, this.abort?.signal);
            if (!lease(issued, this.clientInstanceId))
                throw Error('invalid lease');
            captured = issued;
            this.leaseUncertain = false;
            if (e !== this.epoch) {
                this.leaseUncertain = !await this.release(issued, token, true);
                return;
            }
            if (!sameBinding(issued.binding, result.binding) || issued.expiresAt <= this.env.now())
                throw Error('changed lease');
            this.held = issued;
            this.csrf = token;
            this.pending = null;
            this.queue = [];
            this.seen.clear();
            this.inputAuthorized = false;
            this.nextRenew = this.env.now() + Math.min(30000, (issued.expiresAt - this.env.now()) / 2);
            this.nextPoll = 0;
            this.update({ phase: 'ready', muted: false, startedAt: this.env.now(), notice: 'Connected. Tap Start listening to enable your microphone.' });
            this.armExpiry();
            this.schedule();
        }
        catch (error) {
            if (captured)
                this.leaseUncertain = !await this.release(captured, token, true);
            else if ([400, 401, 403, 404, 409].includes(errorCode(error) || 0))
                this.leaseUncertain = false;
            if (e !== this.epoch)
                return;
            this.held = null;
            this.update({ phase: 'idle', error: errorCode(error) === 409 ? 'Call Resident is already in use or its session changed. Refresh and try again.' : 'Could not connect. Sign in to the owner dashboard and try again.' });
            if (this.leaseUncertain)
                this.update({ error: this.view.error + ' Server call permission is unconfirmed and may remain until its lease expires.' });
        }
    }
    private stopRecognition() {
        this.captureId++;
        this.captureDeadline = 0;
        const r = this.capture;
        this.capture = null;
        if (!r)
            return;
        r.onstart = r.onend = r.onerror = r.onresult = null;
        try {
            r.abort();
        }
        catch {
            this.localStopFailed = true;
            this.update({ error: 'The browser could not confirm stopping the microphone. Close this tab.' });
        }
    }
    private stopSpeech() {
        this.speechId++;
        this.speechDeadline = 0;
        const s = this.speech;
        this.speech = null;
        this.playing = null;
        if (!s)
            return;
        s.onstart = s.onend = s.onerror = null;
        try {
            this.env.cancelSpeech();
        }
        catch {
            this.localStopFailed = true;
            this.update({ error: 'The browser could not confirm stopping playback. Close this tab.' });
        }
    }
    listen(explicit = true): void {
        const e = this.epoch;
        if (!this.current(e) || this.speech || this.pending || this.view.phase !== 'ready' || (!explicit && !this.inputAuthorized))
            return;
        if (this.view.muted && !explicit)
            return;
        this.stopRecognition();
        if (this.localStopFailed)
            return;
        this.resumeAt = 0;
        this.update({ phase: 'starting', muted: false, error: null, notice: null });
        const id = ++this.captureId;
        let r: Recognition;
        try {
            r = this.env.recognition();
            this.capture = r;
            r.lang = this.env.language();
            r.continuous = false;
            r.interimResults = false;
            r.maxAlternatives = 1;
            const active = () => this.current(e) && this.capture === r && id === this.captureId && !this.view.muted && !this.speech;
            r.onstart = () => {
                if (!active())
                    return;
                this.captureDeadline = 0;
                this.inputAuthorized = true;
                this.update({ phase: 'listening' });
            };
            r.onerror = event => {
                if (!active())
                    return;
                const code = event.error;
                this.stopRecognition();
                if (code === 'no-speech') {
                    this.update({ phase: 'ready', notice: 'No speech heard. Tap Start listening to try again.' });
                    return;
                }
                void this.end('recognition_error', inputError(code));
            };
            r.onend = () => {
                if (!active())
                    return;
                this.stopRecognition();
                this.update({ phase: 'ready', notice: 'Microphone stopped. Tap Start listening to continue.' });
            };
            r.onresult = event => {
                if (!active())
                    return;
                const values = event.results;
                if (!values || !Number.isSafeInteger(event.resultIndex) || event.resultIndex < 0)
                    return;
                for (let i = event.resultIndex; i < Math.min(values.length, 100); i++)
                    if (values[i]?.isFinal) {
                        const text = values[i][0]?.transcript?.trim();
                        if (!text)
                            continue;
                        this.stopRecognition();
                        if (this.localStopFailed) {
                            void this.end('local_stop_failed');
                            return;
                        }
                        if (Array.from(text).length > 4000) {
                            this.update({ phase: 'ready', error: 'That speech turn is too long. Please use a shorter message.' });
                            return;
                        }
                        const payload = Object.freeze({ clientInstanceId: this.clientInstanceId, generation: this.held!.generation, utteranceId: this.env.uuid(), text });
                        this.pending = { payload, requestId: null, attempts: 0, nextAttempt: this.env.now(), complete: false };
                        this.turnId++;
                        this.update({ phase: 'working', heard: text, error: null, notice: 'Waiting for Resident’s reply.' });
                        void this.submit(e, this.turnId);
                        return;
                    }
            };
            this.captureDeadline = this.env.now() + 8000;
            r.start();
        }
        catch {
            this.stopRecognition();
            void this.end('recognition_unavailable', 'Speech input is exposed but unusable in this browser. Open this page in full Safari or Chrome.');
        }
    }
    setMuted(muted: boolean) {
        if (!this.held)
            return;
        if (muted) {
            this.stopRecognition();
            this.resumeAt = 0;
            this.update({ muted: true, ...(!this.speech && !this.pending ? { phase: 'ready' as const } : {}), notice: 'Microphone off.' });
        }
        else {
            this.update({ muted: false });
            if (!this.pending && !this.speech) {
                this.update({ phase: 'ready' });
                this.listen(true);
            }
        }
    }
    interrupt() {
        if (!this.held)
            return;
        this.turnId++;
        this.sending = this.polling = null;
        this.pending = null;
        this.queue = [];
        this.failedPlayback = null;
        this.stopSpeech();
        this.stopRecognition();
        this.update({ phase: 'ready', retryUtterance: false, retryPlayback: false, notice: 'Playback interrupted. Already-sent work may still finish in Resident.' });
        if (!this.view.muted)
            this.listen(true);
    }
    retryUtterance() {
        if (!this.pending || !this.current(this.epoch) || this.sending)
            return;
        this.pending.attempts = 0;
        this.pending.nextAttempt = this.env.now();
        this.update({ retryUtterance: false, error: null });
        void this.submit(this.epoch, this.turnId);
    }
    private turnPath(p: Pending) { return `/speech/utterances/${p.payload.utteranceId}?${new URLSearchParams({ clientInstanceId: this.clientInstanceId, generation: String(p.payload.generation) })}`; }
    private async submit(e: number, t: number) {
        const p = this.pending;
        if (!p || !this.current(e) || t !== this.turnId || this.sending)
            return;
        const operation = ++this.operationId;
        this.sending = operation;
        p.attempts++;
        try {
            const sent = await this.env.request('/speech/utterances', p.payload, this.csrf, this.abort?.signal);
            if (!this.current(e) || t !== this.turnId || this.pending !== p)
                return;
            if (!positive(sent?.requestId) || typeof sent.created !== 'boolean')
                throw Error('invalid receipt');
            p.requestId = sent.requestId;
            this.nextPoll = 0;
            this.update({ retryUtterance: false, error: null });
        }
        catch (error) {
            if (!this.current(e) || t !== this.turnId || this.pending !== p)
                return;
            if ([400, 401, 403, 404, 409].includes(errorCode(error) || 0)) {
                void this.end('turn_refused', 'This speech turn is no longer active. End the call and start again.');
                return;
            }
            if (!this.current(e) || t !== this.turnId || this.pending !== p)
                return;
            p.nextAttempt = p.attempts < 3 ? this.env.now() + 1000 * 2 ** (p.attempts - 1) : Infinity;
            this.update({ error: p.attempts < 3 ? 'Speech message receipt is unconfirmed. Checking the same utterance…' : 'Speech message receipt is unconfirmed. Retry this same utterance or end the call.', retryUtterance: p.attempts >= 3 });
        }
        finally {
            if (this.sending === operation)
                this.sending = null;
        }
    }
    private acceptTurn(value: any, p: Pending, e: number, t: number): boolean {
        if (!this.current(e) || t !== this.turnId || this.pending !== p)
            return false;
        if (value?.utteranceId !== p.payload.utteranceId || !positive(value.requestId) || (p.requestId !== null && p.requestId !== value.requestId) ||
            !['pending', 'answered', 'cancelled'].includes(value.status) || typeof value.complete !== 'boolean' || !Array.isArray(value.spoken) || value.spoken.length > 100)
            return false;
        if (!value.spoken.every((s: any) => s && ['progress', 'reply'].includes(s.kind) && positive(s.ledgerId) && typeof s.text === 'string' && s.text.length <= 64000))
            return false;
        p.requestId = value.requestId;
        this.update({ error: null, retryUtterance: false });
        if (value.status === 'cancelled') {
            this.pending = null;
            this.queue = [];
            this.stopSpeech();
            this.update({ phase: 'ready', notice: 'That request was cancelled.' });
            return true;
        }
        for (const item of value.spoken as SpeechItem[])
            if (!this.seen.has(item.ledgerId)) {
                this.seen.add(item.ledgerId);
                if (item.text.trim())
                    this.queue.push({ ...item });
                this.update({ reply: item.text });
            }
        p.complete = value.complete;
        this.pump(e);
        if (p.complete && !this.speech && !this.queue.length && !this.failedPlayback)
            this.finishTurn();
        return true;
    }
    private finishTurn() {
        this.pending = null;
        this.update({ phase: 'ready', notice: this.view.muted ? 'Microphone off.' : 'Reply finished. Preparing to listen…' });
        if (!this.view.muted && this.inputAuthorized)
            this.resumeAt = this.env.now() + 250;
    }
    private pump(e: number) {
        if (!this.current(e) || this.speech || !this.queue.length || this.failedPlayback)
            return;
        this.stopRecognition();
        if (this.localStopFailed) {
            void this.end('local_stop_failed');
            return;
        }
        const item = this.queue.shift()!;
        this.play(item, e);
    }
    private play(item: SpeechItem, e: number) {
        if (!this.current(e))
            return;
        const id = ++this.speechId;
        let spoken: SpokenUtterance;
        try {
            spoken = this.env.utterance(item.text);
            this.speech = spoken;
            this.playing = item;
            this.speechDeadline = this.env.now() + 5000;
            const active = () => this.current(e) && this.speech === spoken && this.speechId === id;
            spoken.onstart = () => {
                if (!active())
                    return;
                this.speechDeadline = this.env.now() + 120000;
            };
            spoken.onend = () => {
                if (!active())
                    return;
                spoken.onstart = spoken.onend = spoken.onerror = null;
                this.speech = null;
                this.playing = null;
                this.speechDeadline = 0;
                if (this.queue.length)
                    this.pump(e);
                else if (!this.pending || this.pending.complete)
                    this.finishTurn();
                else
                    this.update({ phase: 'working', notice: 'Waiting for Resident’s reply.' });
            };
            spoken.onerror = () => {
                if (active())
                    this.playbackFailed(item);
            };
            this.update({ phase: 'speaking', retryPlayback: false });
            this.env.speak(spoken);
        }
        catch {
            this.playbackFailed(item);
        }
    }
    private playbackFailed(item: SpeechItem) { this.stopSpeech(); this.failedPlayback = item; this.resumeAt = 0; this.update({ phase: 'ready', retryPlayback: true, error: 'Speech playback failed or was blocked by the browser. Tap Play reply, or read the reply below.' }); }
    playReply() {
        const item = this.failedPlayback;
        if (!item || !this.current(this.epoch))
            return;
        this.stopRecognition();
        this.failedPlayback = null;
        this.update({ retryPlayback: false, error: null });
        this.play(item, this.epoch);
    }
    private async renew(e: number) {
        if (!this.held || this.renewing)
            return;
        this.renewing = true;
        const prior = this.held, csrf = this.csrf;
        const work = (async () => {
            try {
                this.leaseUncertain = true;
                const next = await this.env.request('/speech/lease', { clientInstanceId: this.clientInstanceId }, csrf, this.abort?.signal);
                if (!lease(next, this.clientInstanceId))
                    throw Error('invalid renewal');
                this.leaseUncertain = false;
                if (!this.current(e)) {
                    this.leaseUncertain = !await this.release(next, csrf, true);
                    return;
                }
                if (next.generation !== prior.generation || !sameBinding(next.binding, prior.binding) || next.expiresAt <= this.env.now()) {
                    this.leaseUncertain = !await this.release(next, csrf, true);
                    void this.end('lease_changed', 'Call permission changed. Start a new call.');
                    return;
                }
                this.held = next;
                this.nextRenew = this.env.now() + Math.min(30000, (next.expiresAt - this.env.now()) / 2);
                this.armExpiry();
            }
            catch {
                if (e === this.epoch)
                    void this.end('renewal_failed', 'Call permission could not be renewed. Start again when connected.');
            }
            finally {
                this.renewing = false;
            }
        })();
        this.leaseWork.add(work);
        try {
            await work;
        }
        finally {
            this.leaseWork.delete(work);
        }
    }
    async tick() {
        this.checkExpiry();
        const e = this.epoch;
        if (!this.current(e))
            return;
        if (this.captureDeadline && this.env.now() >= this.captureDeadline) {
            void this.end('recognition_timeout', 'The browser speech service did not start. Try a full browser or use text.');
            return;
        }
        if (this.speechDeadline && this.env.now() >= this.speechDeadline && this.playing) {
            this.playbackFailed(this.playing);
            return;
        }
        await this.refresh();
        if (!this.current(e))
            return;
        if (this.env.now() >= this.nextRenew) {
            await this.renew(e);
            if (!this.current(e))
                return;
        }
        const p = this.pending;
        if (p && !p.requestId && !this.sending && this.env.now() >= p.nextAttempt)
            await this.submit(e, this.turnId);
        if (!this.current(e))
            return;
        if (this.pending?.requestId && !this.pending.complete && !this.polling && this.env.now() >= this.nextPoll) {
            const active = this.pending, t = this.turnId, operation = ++this.operationId;
            this.polling = operation;
            this.nextPoll = this.env.now() + 1000;
            try {
                const turn = await this.env.request(this.turnPath(active), undefined, undefined, this.abort?.signal);
                if (this.current(e) && t === this.turnId && !this.acceptTurn(turn, active, e, t))
                    void this.end('invalid_read', 'Resident’s correlated reply could not be verified. Start a new call.');
            }
            catch {
                if (this.current(e) && t === this.turnId)
                    void this.end('read_lost', 'This speech turn is no longer readable. Start a new call.');
            }
            finally {
                if (this.polling === operation)
                    this.polling = null;
            }
        }
        if (this.current(e) && this.resumeAt && this.env.now() >= this.resumeAt) {
            this.resumeAt = 0;
            this.listen(false);
        }
    }
    async end(_reason = 'ended', error: string | null = null) {
        const e = ++this.epoch, prior = this.held, csrf = this.csrf;
        this.held = null;
        this.abort?.abort();
        this.abort = null;
        if (this.ticker !== null)
            this.env.clearTimer(this.ticker);
        if (this.expiryTimer !== null)
            this.env.clearTimer(this.expiryTimer);
        this.ticker = this.expiryTimer = null;
        this.stopRecognition();
        this.stopSpeech();
        this.turnId++;
        this.pending = null;
        this.queue = [];
        this.failedPlayback = null;
        this.resumeAt = 0;
        this.sending = this.polling = null;
        this.update({ phase: 'ending', muted: false, retryUtterance: false, retryPlayback: false, notice: null, ...(error && !this.localStopFailed ? { error } : {}) });
        const released = prior ? await this.release(prior, csrf, true) : true;
        await Promise.allSettled([...(this.acquisition ? [this.acquisition] : []), ...this.leaseWork]);
        if (e === this.epoch)
            this.update({ phase: 'idle', startedAt: null, heard: '', reply: '', notice: error ? null : 'Call ended.',
                ...((!released || this.leaseUncertain) && !this.localStopFailed ? { error: (error ? error + ' ' : 'Stopped here. ') + 'Server release is unconfirmed; another device may need to wait for the lease to expire.' } : {}) });
    }
}
export function browserSpeechEnvironment(): SpeechEnvironment {
    const w = () => window as Window & {
        SpeechRecognition?: new () => Recognition;
        webkitSpeechRecognition?: new () => Recognition;
        SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
    };
    return {
        features: () => {
            try {
                const page = w();
                if (!page.isSecureContext || page.top !== page.self)
                    return { supported: false, reason: 'Open the dashboard directly over HTTPS or localhost to use speech.' };
                return typeof (page.SpeechRecognition || page.webkitSpeechRecognition) === 'function' &&
                    typeof page.SpeechSynthesisUtterance === 'function' && typeof page.speechSynthesis?.speak === 'function' && typeof page.speechSynthesis?.cancel === 'function'
                    ? { supported: true, reason: null } : { supported: false, reason: 'This browser does not support two-way speech. Open the dashboard in a full Safari or Chrome browser, or use text.' };
            }
            catch {
                return { supported: false, reason: 'Browser speech is unavailable. Open the dashboard in a full browser or use text.' };
            }
        },
        secure: () => {
            try {
                return window.isSecureContext && window.top === window.self;
            }
            catch {
                return false;
            }
        },
        recognition: () => {
            const C = w().SpeechRecognition || w().webkitSpeechRecognition;
            if (!C)
                throw Error('unsupported');
            return new C();
        },
        utterance: text => { const u = new SpeechSynthesisUtterance(text); u.lang = navigator.language || 'en-GB'; return u as unknown as SpokenUtterance; },
        speak: u => window.speechSynthesis.speak(u as SpeechSynthesisUtterance), cancelSpeech: () => window.speechSynthesis?.cancel(),
        language: () => navigator.language || 'en-GB', now: Date.now, timer: (fn, ms) => setTimeout(fn, ms), clearTimer: id => clearTimeout(id),
        uuid: () => {
            const bytes = new Uint8Array(16);
            if (typeof globalThis.crypto !== 'undefined')
                crypto.getRandomValues(bytes);
            else
                for (let i = 0; i < 16; i++)
                    bytes[i] = Math.floor(Math.random() * 256);
            bytes[6] = (bytes[6] & 15) | 64;
            bytes[8] = (bytes[8] & 63) | 128;
            const h = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
            return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        },
        request: async (path, body, csrf, signal, keepalive) => {
            const abort = new AbortController(), cancel = () => abort.abort();
            if (signal?.aborted)
                abort.abort();
            else
                signal?.addEventListener('abort', cancel, { once: true });
            const timeout = setTimeout(cancel, 8000);
            try {
                const response = await fetch(`/api/v1/ledger/resident/voice${path}`, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', keepalive,
                    headers: body === undefined ? undefined : { 'content-type': 'application/json', 'x-earmark-csrf': csrf || '' }, body: body === undefined ? undefined : JSON.stringify(body), signal: abort.signal });
                if (!response.ok) {
                    const error = Error('Speech relay request failed') as Error & {
                        status: number;
                    };
                    error.status = response.status;
                    throw error;
                }
                return await response.json();
            }
            finally {
                clearTimeout(timeout);
                signal?.removeEventListener('abort', cancel);
            }
        },
    };
}
