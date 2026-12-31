import { FIRST_CALL_TRIAL_ENABLED, type TrialVoiceAuthority } from './resident-call-trial.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { VOICE_NATIVE_POLICY, voiceNativeSubjectFingerprint, type VoiceNativeMethod, type VoiceNativeNotification, type VoiceNativeReply, type VoiceNativeTransport, type VoiceNativeProductionAcceptance, type VoiceNativeTrialAcceptance } from './resident-voice-native.js';
import { validateVoiceOffer, voiceUuid, voiceHash } from './resident-voice.js';
import { voicePairSelectionKey, type VoicePairHold, type VoiceSelectedPairPort } from './resident-voice-selected-pair.js';
export const PRODUCTION_VOICE_ENABLED = false;
export interface ProductionVoiceQualification {
    kind: 'production-resident-voice';
    selectionKey: string;
    voiceBuildSha256: string;
    pairSubjectKey: string;
    evidenceSha256: string;
    capabilities: 'idle-start-own-backing-work';
}
const hex = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export function productionVoiceBuildFingerprint(): string {
    const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    return voiceHash(JSON.stringify(['resident-call-trial', 'resident-native-pair-voice', 'resident-voice', 'resident-voice-lifecycle', 'resident-voice-api', 'resident-voice-native', 'resident-voice-selected-pair', 'resident-voice-production', 'resident-voice-production-transport'].map(name => [name, voiceHash(readFileSync(new URL('./' + name + extension, import.meta.url), 'utf8'))])));
}
export function productionVoiceQualificationMatches(q: ProductionVoiceQualification | undefined, selectionKey: string, pairSubjectKey: string) {
    try {
        return !!q && q.kind === 'production-resident-voice' && q.selectionKey === selectionKey && q.pairSubjectKey === pairSubjectKey && q.capabilities === 'idle-start-own-backing-work' && [q.voiceBuildSha256, q.pairSubjectKey, q.evidenceSha256].every(hex) && q.voiceBuildSha256 === productionVoiceBuildFingerprint();
    }
    catch {
        return false;
    }
}
export type VoiceConnectionAuthority = ProductionVoiceQualification | TrialVoiceAuthority;
export interface ProductionVoiceWire {
    on(event: string, listener: (...args: any[]) => void): unknown;
    send(data: string, callback?: (error?: Error) => void): void;
    terminate(): void;
    readonly readyState: number;
    readonly bufferedAmount: number;
    fd(): number | null;
}
interface Dependencies {
    connect: (socket: string) => ProductionVoiceWire;
    rpcTimeoutMs?: number;
    connectTimeoutMs?: number;
}
export interface ProductionVoiceConnection {
    transport: VoiceNativeTransport;
    acceptance: VoiceNativeProductionAcceptance | VoiceNativeTrialAcceptance;
    close(): void;
    startWriteAttempted(): boolean;
}
const uncertain = () => Error('Production voice transport is unverified.');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const exact = (p: Record<string, unknown>, keys: string[]) => Object.keys(p).length === keys.length && keys.every(k => Object.hasOwn(p, k));
function allowed(method: VoiceNativeMethod, p: Record<string, any>, thread: string) {
    if (method === 'initialize')
        return exact(p, ['clientInfo', 'capabilities']) && same(p.clientInfo, { name: 'earmark_resident_voice', version: '1' }) && same(p.capabilities, { experimentalApi: true });
    if (method === 'account/read')
        return exact(p, ['refreshToken']) && p.refreshToken === false;
    if (method === 'thread/loaded/list')
        return exact(p, ['limit']) && p.limit === 100;
    if (method === 'thread/read')
        return exact(p, ['threadId', 'includeTurns']) && p.threadId === thread && p.includeTurns === false;
    if (method === 'thread/queue/list')
        return exact(p, ['threadId', 'limit']) && p.threadId === thread && p.limit === 100;
    if (method === 'thread/realtime/stop')
        return exact(p, ['threadId']) && p.threadId === thread;
    if (method !== 'thread/realtime/start' || !exact(p, ['threadId', 'version', 'outputModality', 'transport', 'realtimeSessionId', 'includeStartupContext', 'clientManagedHandoffs', ...Object.keys(VOICE_NATIVE_POLICY)]))
        return false;
    try {
        voiceUuid(p.realtimeSessionId);
        validateVoiceOffer(p.transport?.sdp);
    }
    catch {
        return false;
    }
    return p.threadId === thread && p.version === 'v3' && p.outputModality === 'audio' && p.includeStartupContext === true && p.clientManagedHandoffs === false && exact(p.transport, ['type', 'sdp']) && p.transport.type === 'webrtc' && Object.entries(VOICE_NATIVE_POLICY).every(([k, v]) => p[k] === v);
}
async function open(hold: VoicePairHold, port: VoiceSelectedPairPort, qualification: VoiceConnectionAuthority, deps: Dependencies): Promise<ProductionVoiceConnection> {
    const selection = hold.selection, key = voicePairSelectionKey(selection), thread = selection.subject.sessionUuid;
    const trial = qualification.kind === 'operator-first-trial' ? qualification : null;
    const continuing = () => { try {
        return port.continue(hold) && (!trial || trial.available(hold.fence));
    }
    catch {
        return false;
    } };
    if (!(trial ? trial.grant.selectionKey === key && trial.grant.voiceBuildSha256 === productionVoiceBuildFingerprint() : productionVoiceQualificationMatches(qualification as ProductionVoiceQualification, key, selection.pairSubjectKey)) || !continuing() || !port.ownerProof(hold))
        throw uncertain();
    const subject = Object.freeze({ ...selection.subject, residentGeneration: key });
    const q = qualification as ProductionVoiceQualification;
    const acceptance = trial ? Object.freeze({ kind: 'operator-trial' as const, subjectFingerprint: voiceNativeSubjectFingerprint(subject), selectionKey: key, grantId: trial.grant.id, planSha256: trial.grant.planSha256 }) : Object.freeze({ kind: 'production' as const, subjectFingerprint: voiceNativeSubjectFingerprint(subject), selectionKey: key, qualificationSha256: voiceHash(JSON.stringify([q.kind, key, q.voiceBuildSha256, q.pairSubjectKey, q.evidenceSha256, q.capabilities])) });
    const epoch = randomUUID();
    let wire: ProductionVoiceWire, ended = false, opened = false, seq = 0, id = 0, initializeSent = false, initializeAck = false, initialized = false, account = false, loaded = false, read = false, queueEmpty = false, start = false, stop = false;
    const pending = new Map<number, {
        resolve: (v: VoiceNativeReply) => void;
        reject: (e: Error) => void;
        timer: ReturnType<typeof setTimeout>;
        method: VoiceNativeMethod;
    }>(), retired = new Set<number>(), listeners = new Set<(e: VoiceNativeNotification) => void>(), buffer: VoiceNativeNotification[] = [];
    const close = () => { if (ended)
        return; ended = true; buffer.length = 0; for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(uncertain());
    } pending.clear(); try {
        wire?.terminate();
    }
    catch { } };
    const healthy = () => { try {
        const fd = wire?.fd();
        if (ended || !opened || wire.readyState !== 1 || fd === null || fd === undefined || !port.ownerProof(hold, fd)) {
            close();
            return false;
        }
        return true;
    }
    catch {
        close();
        return false;
    } };
    try {
        wire = deps.connect(subject.socketPath);
    }
    catch {
        throw uncertain();
    }
    const ready = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { close(); reject(uncertain()); }, deps.connectTimeoutMs ?? 5000);
        wire.on('open', () => { opened = true; clearTimeout(timeout); if (!healthy() || !continuing()) {
            close();
            reject(uncertain());
        }
        else
            resolve(); });
        const failed = () => { clearTimeout(timeout); close(); reject(uncertain()); };
        wire.on('error', failed);
        wire.on('close', failed);
    });
    wire.on('message', (raw: Buffer, binary: boolean) => {
        if (!healthy())
            return;
        if (binary || !Buffer.isBuffer(raw) || raw.length > 128 * 1024 || seq >= 4096) {
            close();
            return;
        }
        let message: any;
        try {
            message = JSON.parse(raw.toString('utf8'));
        }
        catch {
            close();
            return;
        }
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
            close();
            return;
        }
        const sequence = ++seq;
        if (Object.hasOwn(message, 'id')) {
            if (Object.hasOwn(message, 'method') || !Number.isSafeInteger(message.id) || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) {
                close();
                return;
            }
            const p = pending.get(message.id);
            if (!p) {
                if (retired.has(message.id))
                    return;
                close();
                return;
            }
            pending.delete(message.id);
            clearTimeout(p.timer);
            retired.add(message.id);
            if (Object.hasOwn(message, 'error')) {
                p.reject(uncertain());
                if (!message.error || typeof message.error !== 'object' || !Number.isSafeInteger(message.error.code))
                    close();
                return;
            }
            const r = message.result;
            if (p.method === 'initialize')
                initializeAck = true;
            if (p.method === 'account/read')
                account = r?.account?.type === 'chatgpt';
            if (p.method === 'thread/loaded/list')
                loaded = Array.isArray(r?.data) && r.data.length === 1 && r.data[0] === thread && !r.nextCursor;
            if (p.method === 'thread/queue/list')
                queueEmpty = Array.isArray(r?.data) && r.data.length === 0 && r.nextCursor == null;
            if (p.method === 'thread/read')
                read = r?.thread?.id === thread && r.thread.cwd === selection.cwd && r.thread.status?.type === 'idle' && (!r.thread.modelProvider || r.thread.modelProvider === selection.settings.provider) && (!r.thread.model || r.thread.model === selection.settings.model);
            p.resolve({ epoch, sequence, result: r });
            return;
        }
        if (typeof message.method !== 'string' || message.method.length > 120 || !message.params || typeof message.params !== 'object' || Array.isArray(message.params)) {
            close();
            return;
        }
        const event = { epoch, sequence, method: message.method, params: message.params };
        if (listeners.size) {
            for (const listener of listeners)
                try {
                    listener(event);
                }
                catch {
                    close();
                    return;
                }
        }
        else if (buffer.length < 64)
            buffer.push(event);
        else
            close();
    });
    await ready;
    const transport: VoiceNativeTransport = { kind: trial ? 'operator-trial' : 'production', epoch, ...(acceptance.kind === 'operator-trial' ? { trialAcceptance: acceptance } : { productionAcceptance: acceptance }), subject: () => ended ? null : subject, healthy, available: () => { try {
            return port.continue(hold);
        }
        catch {
            return false;
        } },
        subscribe: fn => { listeners.add(fn); for (const event of buffer)
            fn(event); return () => listeners.delete(fn); },
        initialized: () => { if (initialized || !initializeAck || !continuing() || !healthy() || wire.bufferedAmount > 65536)
            throw uncertain(); initialized = true; try {
            wire.send(JSON.stringify({ method: 'initialized', params: {} }), e => { if (e)
                close(); });
        }
        catch {
            close();
            throw uncertain();
        } },
        request: (method, params) => {
            try {
                if (!allowed(method, params, thread) || !healthy() || pending.size >= 4 || id >= 64 || wire.bufferedAmount > 65536)
                    throw uncertain();
                if (method !== 'thread/realtime/stop' && !continuing())
                    throw uncertain();
                if (method === 'initialize') {
                    if (initializeSent)
                        throw uncertain();
                    initializeSent = true;
                }
                else if (!initialized)
                    throw uncertain();
                if (method === 'thread/realtime/start') {
                    if (start || !account || !loaded || !read || !queueEmpty)
                        throw uncertain();
                    start = true;
                    if (trial && !trial.claimStart(hold.fence)) {
                        start = false;
                        throw uncertain();
                    }
                    if (!port.startWrite(hold) || !healthy() || !continuing())
                        throw uncertain();
                }
                if (method === 'thread/realtime/stop') {
                    if (!start || stop)
                        throw uncertain();
                    stop = true;
                }
            }
            catch {
                return Promise.reject(uncertain());
            }
            const requestId = ++id;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => { pending.delete(requestId); retired.add(requestId); reject(uncertain()); }, deps.rpcTimeoutMs ?? 8000);
                pending.set(requestId, { resolve, reject, timer, method });
                try {
                    wire.send(JSON.stringify({ id: requestId, method, params }), e => { if (e) {
                        close();
                        reject(uncertain());
                    } });
                }
                catch {
                    close();
                    reject(uncertain());
                }
            });
        } };
    return { transport, acceptance, close, startWriteAttempted: () => start };
}
export async function connectProductionVoice(hold: VoicePairHold, port: VoiceSelectedPairPort, qualification: VoiceConnectionAuthority): Promise<ProductionVoiceConnection> {
    if (qualification.kind === 'operator-first-trial' ? !FIRST_CALL_TRIAL_ENABLED : !PRODUCTION_VOICE_ENABLED)
        throw uncertain();
    return open(hold, port, qualification, { connect: socket => {
            const ws = new WebSocket('ws+unix://' + socket + ':/', { handshakeTimeout: 5000, perMessageDeflate: false, maxPayload: 128 * 1024 });
            return { on: (event, fn) => ws.on(event, fn), send: (data, cb) => ws.send(data, cb), terminate: () => ws.terminate(), get readyState() { return ws.readyState; }, get bufferedAmount() { return ws.bufferedAmount; }, fd: () => { const fd = (ws as any)._socket?._handle?.fd; return Number.isSafeInteger(fd) && fd >= 0 ? fd : null; } };
        } });
}
export function _openProductionVoiceForTest(hold: VoicePairHold, port: VoiceSelectedPairPort, qualification: VoiceConnectionAuthority, deps: Dependencies) { return open(hold, port, qualification, deps); }
