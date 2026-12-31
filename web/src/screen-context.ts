export type ScreenProof = Readonly<{
    clientInstanceId: string;
    generation: number;
    csrfToken: string;
}>;
export type ScreenPhase = 'idle' | 'choosing' | 'loading' | 'reading' | 'shared' | 'held' | 'error' | 'unsupported';
export type ScreenState = Readonly<{
    phase: ScreenPhase;
    sharing: boolean;
    chars: number;
    truncated: boolean;
    updatedAt: number | null;
    clear: 'none' | 'pending' | 'confirmed' | 'failed';
    message: string;
}>;
export interface ScreenTrack {
    readyState: string;
    stop(): void;
    addEventListener(type: 'ended', fn: () => void): void;
    removeEventListener(type: 'ended', fn: () => void): void;
}
export interface ScreenStream {
    getTracks(): ScreenTrack[];
    getVideoTracks(): ScreenTrack[];
}
export interface ScreenCapture {
    snapshot(): Promise<Uint8Array>;
    close(): void;
}
export interface ScreenOcr {
    recognize(image: Uint8Array): Promise<string>;
    terminate(): void;
}
export type ScreenPolicy = Readonly<{
    epoch: number;
    maxChars: number;
    minIntervalMs: number;
    shared: boolean;
}>;
export type ScreenPublished = Readonly<{
    chars: number;
    truncated: boolean;
    updatedAt: number;
}>;
export type ScreenCleared = Readonly<{
    newerContext: boolean;
    applied: boolean;
}>;
export interface ScreenEnvironment {
    supported(): boolean;
    now(): number;
    setTimer(fn: () => void, ms: number): unknown;
    clearTimer(id: unknown): void;
    choose(): Promise<ScreenStream>;
    capture(stream: ScreenStream, signal: AbortSignal): Promise<ScreenCapture>;
    ocr(signal: AbortSignal): Promise<ScreenOcr>;
    prepare(proof: ScreenProof, signal: AbortSignal): Promise<ScreenPolicy>;
    put(proof: ScreenProof, text: string, capturedAt: number, signal: AbortSignal, epoch: number): Promise<ScreenPublished | void>;
    clear(proof: ScreenProof, expectedEpoch: number): Promise<ScreenCleared | void>;
}
export class ScreenFault extends Error {
    constructor(readonly kind: 'revoked' | 'retry' | 'unavailable') { super(kind); }
}
export const SCREEN_INTERVAL_MS = 2000, SCREEN_UPLOAD_MIN_MS = 1500, SCREEN_MAX_CHARS = 2000;
export const SCREEN_WIDTH = 1280, SCREEN_HEIGHT = 720, SCREEN_MAX_PIXELS = SCREEN_WIDTH * SCREEN_HEIGHT;
const proofKey = (p: ScreenProof | null) => p ? JSON.stringify([p.clientInstanceId, p.generation, p.csrfToken]) : '';
const initial = (): ScreenState => ({ phase: 'idle', sharing: false, chars: 0, truncated: false, updatedAt: null, clear: 'none', message: 'No screen shared.' });
export function boundedScreenText(raw: string, maxChars = SCREEN_MAX_CHARS): {
    text: string;
    truncated: boolean;
} {
    const text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').trim();
    const points = Array.from(text);
    return { text: points.slice(0, maxChars).join(''), truncated: points.length > maxChars };
}
type Session = {
    proof: ScreenProof;
    abort: AbortController;
    stream?: ScreenStream;
    capture?: ScreenCapture;
    ocr?: ScreenOcr;
    timer?: unknown;
    ended?: () => void;
    lastUpload: number;
    pending?: Promise<ScreenPublished | void>;
    policy?: ScreenPolicy;
    hasContext?: boolean;
};
export class ScreenContext {
    private proof: ScreenProof | null = null;
    private session: Session | null = null;
    private listeners = new Set<(s: ScreenState) => void>();
    private value = initial();
    private clearing = new Map<string, Promise<void>>();
    private unconfirmed = new Map<string, {
        proof: ScreenProof;
        epoch: number;
    }>();
    private disposed = false;
    private choosers = 0;
    constructor(private env: ScreenEnvironment) { }
    get state() { return this.value; }
    subscribe(fn: (s: ScreenState) => void) { this.listeners.add(fn); fn(this.value); return () => { this.listeners.delete(fn); }; }
    private publish(patch: Partial<ScreenState>) { this.value = { ...this.value, ...patch }; for (const fn of this.listeners)
        fn(this.value); }
    setProof(proof: ScreenProof | null) {
        if (proofKey(this.proof) === proofKey(proof))
            return;
        const old = this.session;
        this.proof = proof ? Object.freeze({ ...proof }) : null;
        if (old)
            void this.stop();
    }
    private current(s: Session) { return !this.disposed && this.session === s && !s.abort.signal.aborted && proofKey(this.proof) === proofKey(s.proof); }
    async start(): Promise<void> {
        if (this.disposed || this.session)
            return;
        if (this.choosers) {
            this.publish({ phase: 'held', message: 'Dismiss the previous browser chooser before sharing again.' });
            return;
        }
        if (!this.proof) {
            this.publish({ phase: 'held', message: 'An active call is required to share a screen.' });
            return;
        }
        if (!this.env.supported()) {
            this.publish({ phase: 'unsupported', message: 'Screen sharing is not available in this browser.' });
            return;
        }
        if (this.clearing.size || this.unconfirmed.size) {
            this.publish({ phase: 'held', message: 'Confirm the previous screen context was cleared before sharing again.' });
            return;
        }
        const s: Session = { proof: Object.freeze({ ...this.proof }), abort: new AbortController(), lastUpload: -Infinity };
        this.session = s;
        this.publish({ ...initial(), phase: 'choosing', message: 'Choose the screen or window to share.' });
        try {
            const preparing = this.env.prepare(s.proof, s.abort.signal).then(policy => { if (this.current(s)) {
                s.policy = policy;
                s.hasContext = policy.shared;
            } return policy; });
            void preparing.catch(() => { });
            let stream: ScreenStream;
            this.choosers++;
            try {
                stream = await this.env.choose();
            }
            finally {
                this.choosers--;
            }
            if (!this.current(s)) {
                for (const track of stream.getTracks())
                    track.stop();
                return;
            }
            s.stream = stream;
            if (stream.getTracks().length !== 1 || stream.getVideoTracks().length !== 1 || stream.getVideoTracks()[0].readyState === 'ended')
                throw Error('No single display-only track');
            s.ended = () => { void this.stop(); };
            for (const track of stream.getTracks())
                track.addEventListener('ended', s.ended);
            this.publish({ phase: 'loading', sharing: true, message: 'Sharing selected surface. Loading local English OCR…' });
            await preparing;
            if (!this.current(s))
                return;
            const capture = await this.env.capture(stream, s.abort.signal);
            if (!this.current(s)) {
                capture.close();
                return;
            }
            s.capture = capture;
            const ocr = await this.env.ocr(s.abort.signal);
            if (!this.current(s)) {
                ocr.terminate();
                return;
            }
            s.ocr = ocr;
            await this.cycle(s);
        }
        catch {
            if (!this.current(s))
                return;
            await this.stop();
            this.publish({ phase: 'error', message: 'Screen sharing or local OCR could not start. Choose Share screen to try again.' });
        }
    }
    private async cycle(s: Session): Promise<void> {
        if (!this.current(s))
            return;
        this.publish({ phase: 'reading', message: 'Reading the selected surface locally…' });
        try {
            const capturedAt = this.env.now(), image = await s.capture!.snapshot();
            if (!this.current(s))
                return;
            const raw = await s.ocr!.recognize(image);
            if (!this.current(s))
                return;
            const { text, truncated } = boundedScreenText(raw, s.policy!.maxChars);
            if (!text) {
                if (s.hasContext) {
                    const clear = await this.env.clear(s.proof, s.policy!.epoch);
                    if (!this.current(s))
                        return;
                    if (clear && (clear.newerContext || !clear.applied))
                        throw new ScreenFault('revoked');
                    s.policy = await this.env.prepare(s.proof, s.abort.signal);
                    if (!this.current(s))
                        return;
                    s.hasContext = false;
                }
                this.publish({ phase: 'shared', chars: 0, truncated: false, updatedAt: null, message: 'Sharing. No readable text in the latest frame.' });
            }
            else {
                const delay = s.policy!.minIntervalMs - (this.env.now() - s.lastUpload);
                if (delay > 0) {
                    this.schedule(s, delay);
                    return;
                }
                s.lastUpload = this.env.now();
                const pending = this.env.put(s.proof, text, capturedAt, s.abort.signal, s.policy!.epoch);
                s.pending = pending;
                let published: ScreenPublished | void;
                try {
                    published = await pending;
                }
                finally {
                    if (s.pending === pending)
                        s.pending = undefined;
                }
                if (!this.current(s))
                    return;
                s.hasContext = true;
                const shortened = truncated || Boolean(published?.truncated);
                this.publish({ phase: 'shared', chars: published?.chars ?? Array.from(text).length, truncated: shortened, updatedAt: published?.updatedAt ?? this.env.now(), message: shortened ? 'Screen context updated. Text was shortened.' : 'Screen context ready for your next spoken message.' });
            }
        }
        catch (error) {
            if (!this.current(s))
                return;
            if (error instanceof ScreenFault && error.kind === 'revoked') {
                await this.stop();
                this.publish({ phase: 'held', message: 'Call access changed. Start an active call and explicitly share again.' });
                return;
            }
            if (!(error instanceof ScreenFault)) {
                await this.stop();
                this.publish({ phase: 'error', message: 'Local screen reading stopped. Share again to retry.' });
                return;
            }
            this.publish({ phase: 'held', message: 'Screen context is stale or unavailable. Local reading will retry.' });
        }
        this.schedule(s, Math.max(SCREEN_INTERVAL_MS, s.policy!.minIntervalMs));
    }
    private schedule(s: Session, ms: number) { if (this.current(s))
        s.timer = this.env.setTimer(() => { s.timer = undefined; void this.cycle(s); }, ms); }
    stop(): Promise<void> {
        const s = this.session;
        if (!s)
            return Promise.resolve();
        this.session = null;
        s.abort.abort();
        if (s.timer !== undefined)
            this.env.clearTimer(s.timer);
        if (s.stream)
            for (const track of s.stream.getTracks()) {
                if (s.ended)
                    track.removeEventListener('ended', s.ended);
                track.stop();
            }
        s.capture?.close();
        s.ocr?.terminate();
        s.stream = undefined;
        s.capture = undefined;
        s.ocr = undefined;
        if (!s.policy) {
            this.publish({ phase: 'idle', sharing: false, chars: 0, truncated: false, updatedAt: null, clear: 'none', message: 'Sharing stopped. This share sent no screen text; dismiss any open chooser.' });
            return Promise.resolve();
        }
        this.unconfirmed.set(proofKey(s.proof) + ':' + s.policy.epoch, { proof: s.proof, epoch: s.policy.epoch });
        this.publish({ phase: 'idle', sharing: false, chars: 0, truncated: false, updatedAt: null, clear: 'pending', message: 'Sharing stopped. Clearing latest screen context…' });
        return this.clearCaptured({ proof: s.proof, epoch: s.policy.epoch, pending: s.pending });
    }
    private clearCaptured(s: {
        proof: ScreenProof;
        epoch: number;
        pending?: Session['pending'];
    }): Promise<void> {
        const key = proofKey(s.proof) + ':' + s.epoch;
        const existing = this.clearing.get(key);
        if (existing)
            return existing;
        const task = (async () => {
            try {
                if (s.pending)
                    try {
                        await s.pending;
                    }
                    catch { }
                const result = await this.env.clear(s.proof, s.epoch);
                this.unconfirmed.delete(key);
                if (!this.session)
                    this.publish({ clear: 'confirmed', message: this.choosers ? 'Sharing stopped. Dismiss any open browser chooser.' : result?.newerContext ? 'This share is stopped. Newer screen context was left intact.' : 'Sharing stopped. Latest screen context cleared.' });
            }
            catch {
                if (!this.session)
                    this.publish({ clear: 'failed', phase: 'held', message: 'Sharing stopped; clearing the latest context is unconfirmed. End the call or retry clearing.' });
            }
            finally {
                this.clearing.delete(key);
            }
        })();
        this.clearing.set(key, task);
        return task;
    }
    async retryClear() {
        this.publish({ clear: 'pending', message: 'Confirming the previous context is cleared…' });
        for (const clear of this.unconfirmed.values())
            await this.clearCaptured(clear);
    }
    async dispose() { this.disposed = true; await this.stop(); this.listeners.clear(); }
}
