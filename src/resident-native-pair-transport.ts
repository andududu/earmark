import { verifyPairBuildArtifacts } from "./resident-native-pair-build.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createPairNativeInspector, validatePairNativeScope, PairReceiptConflict, type PairNativeScope, type PairBuildArtifact, type PairOsObservation } from "./resident-native-pair-observer.js";
import { PairNotWrittenError, pairSnapshot, pairFingerprint, pairDigest, pairUuid, pairSha, pairSubjectKey, validatePairIntent, type PairSubject, type PairIntent, type PairPublicationProof, type PairConnectionProof, type PairOwnerReadbackProof } from "./resident-native-pair-state.js";
import { assertPairPromptPolicy, type PairPromptPolicy } from "./resident-pair-prompt.js";
import { observeNativeQueueReadback, type NativeQueueObservation } from "./native-queue-observation.js";
const MAX_BYTES = 1024 * 1024, MAX_RPC = 200, RPC_TIMEOUT = 8000;
const fail = (): never => { throw Error('Native pair identity or policy unverified'); };
const unknown = () => Error('Native pair outcome unknown; do not replay Add');
interface Wire {
    on(event: string, fn: (...args: any[]) => void): unknown;
    send(data: string, cb?: (error?: Error) => void): void;
    terminate(): void;
    fd(): number | null;
    readonly readyState: number;
    readonly bufferedAmount: number;
}
interface PairTransportDeps {
    now: () => number;
    deadline: number;
    inspector: ReturnType<typeof createPairNativeInspector>;
    connect: (role: 'observer' | 'queue', socket: string) => Wire;
    rpcTimeoutMs?: number;
}
export interface PairTransportDiagnostic {
    component: 'observer' | 'transport';
    stage: string;
    elapsedMs: number;
    connections?: {
        role: 'observer' | 'queue';
        connectAttempted: boolean;
        opened: boolean;
        initializeSent: boolean;
    }[];
}
export interface PairTransportOptions {
    diagnostic?: (event: PairTransportDiagnostic) => void;
    scope: PairNativeScope;
    artifacts: readonly PairBuildArtifact[];
    policy: PairPromptPolicy;
    deadline: number;
    adapterBuildSha256: string;
    observerBuildSha256: string;
    beforeDelete?: (intent: Readonly<PairIntent>, proof: Readonly<{
        kind: 'explicit-original-owner-drain';
        owner: PairOwnerReadbackProof;
        connection: PairConnectionProof;
        queueId: string;
    }>, claimToken: string) => boolean;
    beforeWrite: (intent: Readonly<PairIntent>, proof: Readonly<PairPublicationProof>) => boolean;
}
const READ_METHODS = new Set(['initialize', 'account/read', 'thread/loaded/list', 'thread/read', 'hooks/list']);
const QUEUE_METHODS = new Set(['initialize', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']);
export function pairHookPolicyFingerprint(entry: any, cwd: string): string {
    if (!entry || entry.cwd !== cwd || !Array.isArray(entry.hooks) || entry.hooks.length > 100 || !Array.isArray(entry.errors) || entry.errors.length || !Array.isArray(entry.warnings) || entry.warnings.length)
        fail();
    const rows = entry.hooks.map((h: any) => { if (!h || typeof h.key !== 'string' || h.key.length > 8192 || typeof h.enabled !== 'boolean' || typeof h.currentHash !== 'string' || h.currentHash.length > 256 || typeof h.trustStatus !== 'string' || h.trustStatus.length > 128 || typeof h.isManaged !== 'boolean')
        fail(); return { keySha256: pairDigest(h.key), enabled: h.enabled, currentHash: h.currentHash, trustStatus: h.trustStatus, isManaged: h.isManaged }; });
    rows.sort((a: any, b: any) => a.keySha256.localeCompare(b.keySha256));
    if (new Set(rows.map((r: any) => r.keySha256)).size !== rows.length)
        fail();
    return pairFingerprint(rows);
}
class PairRpc {
    private wire: Wire | undefined;
    private ended = false;
    private sequence = 0;
    private opened = false;
    private connectAttempted = false;
    private initializeSent = false;
    private pending = new Map<number, {
        resolve: (v: any) => void;
        reject: (e: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    constructor(private readonly role: 'observer' | 'queue', private readonly scope: PairNativeScope, private readonly deps: PairTransportDeps) { }
    diagnosticState() { return { role: this.role, connectAttempted: this.connectAttempted, opened: this.opened, initializeSent: this.initializeSent }; }
    close() { if (this.ended)
        return; this.ended = true; for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(unknown());
    } this.pending.clear(); try {
        this.wire?.terminate();
    }
    catch { } }
    verify(): PairOsObservation { const fd = this.wire?.fd(); if (this.ended || !this.opened || fd == null || this.wire?.readyState !== 1 || this.wire.bufferedAmount > 65536 || this.deps.now() >= this.deps.deadline)
        return fail(); const state = this.deps.inspector.inspect(fd); if (this.deps.now() >= this.deps.deadline)
        return fail(); return state; }
    async open() {
        this.deps.inspector.inspect();
        if (this.deps.now() >= this.deps.deadline)
            fail();
        this.connectAttempted = true;
        this.wire = this.deps.connect(this.role, this.scope.socket.canonicalPath);
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { this.close(); reject(unknown()); }, this.deps.rpcTimeoutMs ?? RPC_TIMEOUT);
            this.wire!.on('open', () => { clearTimeout(timer); this.opened = true; try {
                this.verify();
                resolve();
            }
            catch {
                this.close();
                reject(unknown());
            } });
            this.wire!.on('error', () => { clearTimeout(timer); this.close(); reject(unknown()); });
            this.wire!.on('close', () => { clearTimeout(timer); this.close(); reject(unknown()); });
            this.wire!.on('message', (bytes: Buffer, isBinary = false) => {
                try {
                    if (this.ended || isBinary || Buffer.byteLength(bytes) > MAX_BYTES)
                        throw unknown();
                    const m = JSON.parse(bytes.toString());
                    if (!m || typeof m !== 'object' || Array.isArray(m))
                        throw unknown();
                    if (m.id === undefined && typeof m.method === 'string')
                        return;
                    if (!Number.isSafeInteger(m.id) || m.method !== undefined || Object.hasOwn(m, 'result') === Object.hasOwn(m, 'error'))
                        throw unknown();
                    const p = this.pending.get(m.id);
                    if (!p)
                        return;
                    this.pending.delete(m.id);
                    clearTimeout(p.timer);
                    if (Object.hasOwn(m, 'error'))
                        p.reject(unknown());
                    else
                        p.resolve(m.result);
                }
                catch {
                    this.close();
                }
            });
        });
        const result = await this.request('initialize', { clientInfo: { name: 'earmark_native_pair_' + this.role, version: '1' }, capabilities: { experimentalApi: true } });
        if (!result || typeof result !== 'object' || Array.isArray(result))
            fail();
        this.verify();
        this.wire.send(JSON.stringify({ method: 'initialized', params: {} }), error => { if (error)
            this.close(); });
    }
    request(method: string, params: unknown, preWrite?: (state: PairOsObservation) => void, onSend?: () => void): Promise<any> {
        const allowed = this.role === 'observer' ? READ_METHODS : QUEUE_METHODS;
        if (!allowed.has(method) || this.pending.size >= 4 || this.sequence >= MAX_RPC)
            return Promise.reject(unknown());
        this.verify();
        const id = ++this.sequence, body = JSON.stringify({ id, method, params });
        if (Buffer.byteLength(body) > MAX_BYTES)
            return Promise.reject(unknown());
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(unknown()); this.close(); }, this.deps.rpcTimeoutMs ?? RPC_TIMEOUT);
            this.pending.set(id, { resolve, reject, timer });
            try {
                const state = this.verify();
                preWrite?.(state);
                if (this.ended || !this.opened || this.wire?.readyState !== 1 || this.wire.bufferedAmount > 65536 || this.deps.now() >= this.deps.deadline)
                    throw unknown();
                onSend?.();
                if (method === 'initialize')
                    this.initializeSent = true;
                this.wire!.send(body, error => { if (error)
                    this.close(); });
            }
            catch {
                this.close();
            }
        });
    }
}
function queued(v: any): boolean { return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === 'clientUserMessageId,id,input' && pairUuid(v.id) && pairUuid(v.clientUserMessageId) && Array.isArray(v.input) && v.input.length === 1 && v.input[0]?.type === 'text' && typeof v.input[0].text === 'string' && Object.keys(v.input[0]).every(k => ['type', 'text', 'text_elements'].includes(k)) && (v.input[0].text_elements === undefined || Array.isArray(v.input[0].text_elements) && v.input[0].text_elements.length === 0); }
async function openPairTransport(input: PairTransportOptions, deps: PairTransportDeps) {
    const scope = validatePairNativeScope(input.scope);
    assertPairPromptPolicy(input.policy);
    if (!pairSha(input.adapterBuildSha256) || !pairSha(input.observerBuildSha256) || !Number.isSafeInteger(deps.deadline) || deps.deadline <= deps.now())
        fail();
    const policy = input.policy, beforeWrite = input.beforeWrite, beforeDelete = input.beforeDelete, adapterBuildSha256 = input.adapterBuildSha256, observerBuildSha256 = input.observerBuildSha256;
    if (typeof beforeWrite !== 'function')
        fail();
    const read = new PairRpc('observer', scope, deps), queue = new PairRpc('queue', scope, deps);
    const attempted = new Set<string>(), inFlight = new Set<string>(), deleteAttempts = new Set<string>(), deleteInFlight = new Set<string>();
    let closed = false;
    let lastIdle: {
        ownerKey: string;
        at: number;
    } | null = null;
    const timer = setTimeout(() => close(), Math.max(1, deps.deadline - deps.now()));
    timer.unref();
    function close() { if (closed)
        return; closed = true; clearTimeout(timer); read.close(); queue.close(); }
    const role = (p: PairNativeScope['owner']) => ({ realpath: p.executable.realpath, sha256: p.executable.sha256, size: p.executable.size });
    function subject(state: PairOsObservation): PairSubject { return { schemaVersion: 1, contract: 'resident-native-queue/private-owner-remote-frontend-pair', consumption: 'owner-frontend-pair', machine: scope.machine, platform: 'darwin', arch: process.arch as 'arm64' | 'x64', roles: { owner: role(scope.owner), server: role(scope.owner), frontend: role(scope.frontend), client: state.clientExecutable }, adapterBuildSha256, observerBuildSha256, settingsSha256: pairFingerprint([scope.settings, scope.hookPolicySha256]), promptPolicySha256: policy.fingerprint }; }
    function connection(): {
        subject: PairSubject;
        owner: PairOwnerReadbackProof;
        connection: PairConnectionProof;
        frontendVerified: boolean;
    } {
        const a = read.verify(), b = queue.verify();
        if (a.ownerKey !== b.ownerKey || a.clientPid !== b.clientPid || a.clientStartedAt !== b.clientStartedAt || !a.peerEvidenceSha256 || !b.peerEvidenceSha256)
            fail();
        const s = subject(b), key = pairSubjectKey(s), observedAt = deps.now();
        return { subject: s, owner: { kind: 'original-owner-readback', subjectKey: key, ownerKey: b.ownerKey, sessionUuid: scope.sessionUuid, observedAt }, connection: { kind: 'current-adapter-connection', subjectKey: key, ownerKey: b.ownerKey, clientPid: b.clientPid, clientStartedAt: b.clientStartedAt, clientBuildSha256: b.clientBuildSha256, observerPeerSha256: a.peerEvidenceSha256!, queuePeerSha256: b.peerEvidenceSha256!, observedAt }, frontendVerified: a.frontendVerified && b.frontendVerified };
    }
    async function metadata() {
        const first = read.verify();
        const account = await read.request('account/read', { refreshToken: false });
        if (account?.account?.type !== 'chatgpt')
            fail();
        const loaded = await read.request('thread/loaded/list', { limit: 100 });
        if (!Array.isArray(loaded?.data) || loaded.data.length !== 1 || loaded.data[0] !== scope.sessionUuid || loaded.nextCursor != null)
            fail();
        const hooks = await read.request('hooks/list', { cwds: [scope.cwd] });
        if (!Array.isArray(hooks?.data) || hooks.data.length !== 1 || pairHookPolicyFingerprint(hooks.data[0], scope.cwd) !== scope.hookPolicySha256)
            fail();
        const result = await read.request('thread/read', { threadId: scope.sessionUuid, includeTurns: false }), t = result?.thread, observedAt = deps.now();
        if (t?.id !== scope.sessionUuid || t.cwd !== scope.cwd || t.modelProvider !== scope.settings.provider || !['idle', 'active'].includes(t.status?.type))
            fail();
        deps.inspector.settings();
        const last = read.verify();
        if (first.ownerKey !== last.ownerKey)
            fail();
        lastIdle = t.status.type === 'idle' ? { ownerKey: last.ownerKey, at: observedAt } : null;
        return { idle: t.status.type === 'idle', ownerKey: last.ownerKey };
    }
    async function rows(expected?: Readonly<PairIntent>) { const r = await queue.request('thread/queue/list', { threadId: scope.sessionUuid, limit: 100 }); queue.verify(); if (!Array.isArray(r?.data) || r.data.length > 100 || r.nextCursor != null)
        fail(); for (const v of r.data) {
        if (expected?.queueId && v?.id === expected.queueId && v?.clientUserMessageId !== expected.id)
            throw new PairReceiptConflict();
        if (!queued(v)) {
            if (expected && (v?.clientUserMessageId === expected.id || expected.queueId && v?.id === expected.queueId))
                throw new PairReceiptConflict();
            fail();
        }
    } return r.data as any[]; }
    function publicationProof(composerSha256: string): Readonly<PairPublicationProof> {
        if (!pairSha(composerSha256))
            fail();
        const p = connection();
        if (!p.frontendVerified || !lastIdle || lastIdle.ownerKey !== p.owner.ownerKey || deps.now() < lastIdle.at || deps.now() - lastIdle.at > 2000)
            fail();
        const frontendKey = pairFingerprint([scope.frontend, scope.pane]), publicationKey = pairFingerprint([p.owner.ownerKey, frontendKey, scope.hookPolicySha256]);
        return pairSnapshot({ kind: 'pair-publication' as const, owner: p.owner, connection: p.connection, frontendKey, composerSha256, publicationKey, idle: true as const, observedAt: deps.now() });
    }
    let phase = 'observer-connect-initialize';
    const began = performance.now();
    try {
        await read.open();
        phase = 'observer-metadata';
        await metadata();
        phase = 'queue-connect-initialize';
        await queue.open();
        phase = 'queue-final-peer';
        connection();
    }
    catch {
        try {
            input.diagnostic?.({ component: 'transport', stage: phase, elapsedMs: Math.round(performance.now() - began), connections: [read.diagnosticState(), queue.diagnosticState()] });
        }
        catch { }
        close();
        throw unknown();
    }
    return Object.freeze({
        close,
        async observe() { const state = await metadata(), proof = connection(); if (state.ownerKey !== proof.owner.ownerKey)
            fail(); return Object.freeze({ ...proof, idle: state.idle, productionEnabled: false }); },
        async empty() { return (await rows()).length === 0; },
        checkpoint: () => deps.inspector.checkpoint(),
        publicationProof,
        async add(inputIntent: Readonly<PairIntent>, composerSha256: string) {
            const intent = validatePairIntent(inputIntent);
            if (attempted.has(intent.id) || inFlight.has(intent.id))
                throw unknown();
            if (composerSha256 !== intent.composer.sha256 || intent.state !== 'submitting' || intent.sessionUuid !== scope.sessionUuid || intent.promptPolicySha256 !== policy.fingerprint || intent.prompt !== policy.prompt(intent.id))
                fail();
            let published = false;
            inFlight.add(intent.id);
            try {
                const state = await metadata();
                if (!state.idle || state.ownerKey !== intent.ownerKey)
                    fail();
                deps.inspector.settings();
                const result = await queue.request('thread/queue/add', { threadId: scope.sessionUuid, clientUserMessageId: intent.id, input: [{ type: 'text', text: intent.prompt }] }, () => {
                    if (attempted.has(intent.id))
                        throw unknown();
                    const p = publicationProof(composerSha256);
                    if (p.owner.subjectKey !== intent.subjectKey || p.owner.ownerKey !== intent.ownerKey || p.publicationKey !== intent.publicationKey || !beforeWrite(intent, p) || deps.now() >= deps.deadline)
                        fail();
                }, () => { if (attempted.has(intent.id))
                    throw unknown(); attempted.add(intent.id); published = true; });
                if (!published || !result || Object.keys(result).length !== 1 || !queued(result.queuedSubmission) || result.queuedSubmission.clientUserMessageId !== intent.id || result.queuedSubmission.input[0].text !== intent.prompt)
                    throw unknown();
                queue.verify();
                return { state: 'pending' as const, queueId: result.queuedSubmission.id };
            }
            catch {
                if (!published && !attempted.has(intent.id))
                    throw new PairNotWrittenError();
                throw unknown();
            }
            finally {
                inFlight.delete(intent.id);
            }
        },
        async deleteKnownPending(inputIntent: Readonly<PairIntent>, claimToken: string): Promise<{
            state: 'held';
            rowDeleted?: boolean;
            executionCancelled: false;
            reason?: string;
        }> {
            const intent = validatePairIntent(inputIntent), held = (reason: string) => ({ state: 'held' as const, executionCancelled: false as const, reason });
            if (!beforeDelete || !pairUuid(claimToken) || intent.sessionUuid !== scope.sessionUuid || intent.promptPolicySha256 !== policy.fingerprint || intent.prompt !== policy.prompt(intent.id) || !intent.queueId || intent.itemId || intent.turnId || !['accepted', 'held'].includes(intent.state) || deleteAttempts.has(intent.id) || deleteInFlight.has(intent.id))
                return held('drain-unverified');
            deleteInFlight.add(intent.id);
            let sent = false;
            try {
                const state = await metadata(), p = connection();
                if (state.ownerKey !== intent.ownerKey || p.owner.ownerKey !== intent.ownerKey || p.owner.subjectKey !== intent.subjectKey)
                    return held('drain-owner-unverified');
                const matches = (await rows(intent)).filter(r => r.id === intent.queueId || r.clientUserMessageId === intent.id);
                if (matches.length > 1)
                    return held('duplicate-client-id');
                if (matches.length === 1) {
                    if (matches[0].clientUserMessageId !== intent.id || pairDigest(matches[0].input[0].text) !== intent.promptSha256)
                        return held('content-conflict');
                    if (matches[0].id !== intent.queueId)
                        return held('queue-id-conflict');
                }
                if (matches.length !== 1)
                    return held('pending-row-unverified');
                const result = await queue.request('thread/queue/delete', { threadId: scope.sessionUuid, queuedSubmissionId: intent.queueId }, () => { const current = connection(); if (current.owner.ownerKey !== intent.ownerKey || current.owner.subjectKey !== intent.subjectKey || !beforeDelete(intent, pairSnapshot({ kind: 'explicit-original-owner-drain' as const, owner: current.owner, connection: current.connection, queueId: intent.queueId! }), claimToken))
                    fail(); }, () => { if (deleteAttempts.has(intent.id))
                    throw unknown(); deleteAttempts.add(intent.id); sent = true; });
                queue.verify();
                if (!result || Object.keys(result).length !== 1 || typeof result.deleted !== 'boolean')
                    throw unknown();
                return { state: 'held', rowDeleted: result.deleted, executionCancelled: false };
            }
            catch (error) {
                return held(error instanceof PairReceiptConflict ? 'content-conflict' : sent || deleteAttempts.has(intent.id) ? 'delete-outcome-unknown' : 'delete-not-written');
            }
            finally {
                deleteInFlight.delete(intent.id);
            }
        },
        async readback(inputIntent: Readonly<PairIntent>): Promise<NativeQueueObservation> {
            const intent = validatePairIntent(inputIntent);
            if (intent.sessionUuid !== scope.sessionUuid || intent.promptPolicySha256 !== policy.fingerprint || intent.prompt !== policy.prompt(intent.id))
                return { state: 'held', reason: 'invalid-expectation' };
            try {
                const state = await metadata(), p = connection();
                if (state.ownerKey !== intent.ownerKey || p.owner.ownerKey !== intent.ownerKey || p.owner.subjectKey !== intent.subjectKey)
                    fail();
                const list = await rows(intent), records = deps.inspector.readSince(intent.checkpoint, intent.id, intent.prompt);
                connection();
                return observeNativeQueueReadback({ threadId: intent.sessionUuid, clientId: intent.id, textSha256: intent.promptSha256, since: intent.checkpoint.since }, { queue: list, queueComplete: true, records, transcriptComplete: true });
            }
            catch (error) {
                return { state: 'held', reason: error instanceof PairReceiptConflict ? 'content-conflict' : 'incomplete-readback' };
            }
        },
    });
}
export async function connectPairNativeTransport(options: PairTransportOptions) {
    if (process.execArgv.length || process.env.NODE_OPTIONS || process.env.NODE_PATH)
        fail();
    const scope = validatePairNativeScope(options.scope), artifacts = pairSnapshot(options.artifacts);
    if (!Number.isSafeInteger(options.deadline) || options.deadline <= Date.now() || options.deadline > Date.now() + 90000)
        fail();
    const build = verifyPairBuildArtifacts(artifacts);
    if (options.adapterBuildSha256 !== build.adapterBuildSha256 || options.observerBuildSha256 !== build.observerBuildSha256)
        fail();
    const deps: PairTransportDeps = { now: Date.now, deadline: options.deadline, inspector: createPairNativeInspector(scope, artifacts, { diagnostic: options.diagnostic }), connect: (_role, socket) => {
            const ws = new WebSocket('ws+unix://' + socket + ':/', { maxPayload: MAX_BYTES, handshakeTimeout: RPC_TIMEOUT, perMessageDeflate: false, followRedirects: false });
            return { on: (e, f) => ws.on(e, f), send: (d, c) => ws.send(d, c), terminate: () => ws.terminate(), get readyState() { return ws.readyState; }, get bufferedAmount() { return ws.bufferedAmount; }, fd: () => { const fd = (ws as any)._socket?._handle?.fd; return Number.isSafeInteger(fd) && fd >= 0 ? fd : null; } };
        } };
    return openPairTransport({ ...options, scope, artifacts }, deps);
}
export const _openPairNativeTransportForTest = openPairTransport;
export type PairNativeConnection = Awaited<ReturnType<typeof connectPairNativeTransport>>;
