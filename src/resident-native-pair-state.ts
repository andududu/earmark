import { createHash, randomUUID } from "node:crypto";
import { isProxy } from "node:util/types";
import type { DB } from "./db.js";
import path from "node:path";
import { PAIR_PENDING, PAIR_CONFLICT, residentInputState } from "./resident-input-state.js";
import type { NativeQueueObservation } from "./native-queue-observation.js";
export const PAIR_CONTRACT = "resident-native-queue/private-owner-remote-frontend-pair";
export const PAIR_PUBLICATION = "resident_native_pair_publication:v1";
export const PAIR_PRODUCTION_ADMISSION = false;
export class PairNotWrittenError extends Error {
    constructor() { super("Native pair Add frame was not written"); }
}
export const pairUuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
export const pairSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const pairDigest = (v: string) => createHash("sha256").update(v).digest("hex");
const canonical = (v: any): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v);
export const pairFingerprint = (v: unknown) => pairDigest(canonical(v));
const fail = (): never => { throw Error('Native pair state is unverified'); };
const exact = (v: any, keys: string) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === keys.split(',').sort().join(',');
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const nonnegative = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
export function pairSnapshot<T>(value: T): Readonly<T> {
    let count = 0;
    const check = (v: any, depth: number): boolean => {
        if (++count > 8000 || depth > 16 || isProxy(v))
            return false;
        if (v === null || typeof v === 'boolean')
            return true;
        if (typeof v === 'string')
            return v.length <= 32768;
        if (typeof v === 'number')
            return Number.isSafeInteger(v);
        if (!v || typeof v !== 'object')
            return false;
        if (Array.isArray(v)) {
            if (Object.getPrototypeOf(v) !== Array.prototype || v.length > 300 || Reflect.ownKeys(v).length !== v.length + 1 || !Array.from({ length: v.length }, (_, i) => Object.getOwnPropertyDescriptor(v, String(i))).every(d => d && d.enumerable && 'value' in d))
                return false;
        }
        else if (![Object.prototype, null].includes(Object.getPrototypeOf(v)))
            return false;
        return Reflect.ownKeys(v).every(k => { if (k === 'length' && Array.isArray(v))
            return true; const d = Object.getOwnPropertyDescriptor(v, k)!; return typeof k === 'string' && d.enumerable && 'value' in d && check(d.value, depth + 1); });
    };
    if (!check(value, 0))
        fail();
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > 128000)
        fail();
    const freeze = (v: any): any => { if (v && typeof v === 'object') {
        Object.values(v).forEach(freeze);
        Object.freeze(v);
    } return v; };
    return freeze(JSON.parse(text));
}
export interface PairExecutable {
    realpath: string;
    sha256: string;
    size: number;
}
export interface PairSubject {
    schemaVersion: 1;
    contract: typeof PAIR_CONTRACT;
    consumption: "owner-frontend-pair";
    machine: string;
    platform: "darwin";
    arch: "arm64" | "x64";
    roles: {
        owner: PairExecutable;
        frontend: PairExecutable;
        server: PairExecutable;
        client: PairExecutable;
    };
    adapterBuildSha256: string;
    observerBuildSha256: string;
    settingsSha256: string;
    promptPolicySha256: string;
}
export function pairSubjectKey(input: PairSubject): string {
    const v = pairSnapshot(input);
    if (!exact(v, 'schemaVersion,contract,consumption,machine,platform,arch,roles,adapterBuildSha256,observerBuildSha256,settingsSha256,promptPolicySha256') || v.schemaVersion !== 1 || v.contract !== PAIR_CONTRACT || v.consumption !== 'owner-frontend-pair' || typeof v.machine !== 'string' || !/^[-a-z0-9._]{1,80}$/.test(v.machine) || v.platform !== 'darwin' || !['arm64', 'x64'].includes(v.arch) || !exact(v.roles, 'owner,frontend,server,client'))
        fail();
    for (const e of Object.values(v.roles))
        if (!exact(e, 'realpath,sha256,size') || typeof e.realpath !== 'string' || !e.realpath.startsWith('/') || path.posix.normalize(e.realpath) !== e.realpath || /[\x00-\x1f]/.test(e.realpath) || !pairSha(e.sha256) || !positive(e.size))
            fail();
    if (pairFingerprint(v.roles.owner) !== pairFingerprint(v.roles.server) || ![v.adapterBuildSha256, v.observerBuildSha256, v.settingsSha256, v.promptPolicySha256].every(pairSha))
        fail();
    return pairFingerprint(v);
}
export interface PairOwnerReadbackProof {
    kind: "original-owner-readback";
    subjectKey: string;
    ownerKey: string;
    sessionUuid: string;
    observedAt: number;
}
export interface PairConnectionProof {
    kind: "current-adapter-connection";
    subjectKey: string;
    ownerKey: string;
    clientPid: number;
    clientStartedAt: number;
    clientBuildSha256: string;
    observerPeerSha256: string;
    queuePeerSha256: string;
    observedAt: number;
}
export interface PairPublicationProof {
    kind: "pair-publication";
    owner: PairOwnerReadbackProof;
    connection: PairConnectionProof;
    frontendKey: string;
    composerSha256: string;
    publicationKey: string;
    idle: true;
    observedAt: number;
}
export interface PairCheckpoint {
    file: string;
    dev: string;
    ino: string;
    offset: number;
    since: number;
}
export interface PairComposerEvidence {
    sha256: string;
    preservationSha256: string;
    textSha256: string;
    kind: "empty" | "plain" | "unicode";
}
export interface PairIntent {
    schemaVersion: 1;
    id: string;
    sessionUuid: string;
    machine: string;
    launchId: number;
    createdAt: number;
    subjectKey: string;
    ownerKey: string;
    publicationKey: string;
    connectionAudit: PairConnectionProof;
    selectorGeneration: string;
    profileFingerprint: string;
    workFingerprint: string;
    workWatermarks: {
        worker: number;
        guest: number;
    };
    composer: PairComposerEvidence;
    prompt: string;
    promptSha256: string;
    promptPolicySha256: string;
    checkpoint: PairCheckpoint;
    previousTiming: {
        at: string | null;
        requestId: number | null;
    };
    requestId: number | null;
    allocationToken: string | null;
    state: "reserved" | "submitting" | "accepted" | "consumed" | "held";
    queueId: string | null;
    itemId: string | null;
    turnId: string | null;
    completed: boolean;
    holdReason: string | null;
    bindingSha256: string;
}
export const pairIntentBinding = (v: PairIntent) => pairFingerprint(Object.fromEntries(Object.entries(v).filter(([k]) => !['state', 'queueId', 'itemId', 'turnId', 'completed', 'holdReason', 'bindingSha256'].includes(k))));
export function validatePairIntent(input: PairIntent): Readonly<PairIntent> {
    const v = pairSnapshot(input);
    if (!exact(v, 'schemaVersion,id,sessionUuid,machine,launchId,createdAt,subjectKey,ownerKey,publicationKey,connectionAudit,selectorGeneration,profileFingerprint,workFingerprint,workWatermarks,composer,prompt,promptSha256,promptPolicySha256,checkpoint,previousTiming,requestId,allocationToken,state,queueId,itemId,turnId,completed,holdReason,bindingSha256') || v.schemaVersion !== 1 || !pairUuid(v.id) || !pairUuid(v.sessionUuid) || typeof v.machine !== 'string' || !/^[-a-z0-9._]{1,80}$/.test(v.machine) || !positive(v.launchId) || !positive(v.createdAt) || !pairUuid(v.selectorGeneration))
        fail();
    if (![v.subjectKey, v.ownerKey, v.publicationKey, v.profileFingerprint, v.workFingerprint, v.promptSha256, v.promptPolicySha256, v.bindingSha256].every(pairSha) || typeof v.prompt !== 'string' || !v.prompt || pairDigest(v.prompt) !== v.promptSha256 || pairIntentBinding(v) !== v.bindingSha256)
        fail();
    if (!exact(v.composer, 'sha256,preservationSha256,textSha256,kind') || ![v.composer.sha256, v.composer.preservationSha256, v.composer.textSha256].every(pairSha) || !['empty', 'plain', 'unicode'].includes(v.composer.kind))
        fail();
    const a = v.connectionAudit;
    if (!exact(a, 'kind,subjectKey,ownerKey,clientPid,clientStartedAt,clientBuildSha256,observerPeerSha256,queuePeerSha256,observedAt') || a.kind !== 'current-adapter-connection' || a.subjectKey !== v.subjectKey || a.ownerKey !== v.ownerKey || !positive(a.clientPid) || !positive(a.clientStartedAt) || !positive(a.observedAt) || ![a.clientBuildSha256, a.observerPeerSha256, a.queuePeerSha256].every(pairSha))
        fail();
    const c = v.checkpoint;
    if (!exact(c, 'file,dev,ino,offset,since') || typeof c.file !== 'string' || !c.file.startsWith('/') || /[\x00-\x1f]/.test(c.file) || typeof c.dev !== 'string' || typeof c.ino !== 'string' || !/^\d+$/.test(c.dev) || !/^\d+$/.test(c.ino) || !nonnegative(c.offset) || !positive(c.since))
        fail();
    if (!exact(v.workWatermarks, 'worker,guest') || !Object.values(v.workWatermarks).every(nonnegative) || !exact(v.previousTiming, 'at,requestId') || !(v.previousTiming.at === null || typeof v.previousTiming.at === 'string' && Number.isFinite(Date.parse(v.previousTiming.at))) || ![v.previousTiming.requestId, v.requestId].every(n => n === null || nonnegative(n)) || !(v.allocationToken === null || pairUuid(v.allocationToken)))
        fail();
    if (!['reserved', 'submitting', 'accepted', 'consumed', 'held'].includes(v.state) || ![v.queueId, v.itemId, v.turnId].every(id => id === null || pairUuid(id)) || typeof v.completed !== 'boolean' || (v.state === 'held' ? typeof v.holdReason !== 'string' || !/^[-a-z]{1,80}$/.test(v.holdReason) : v.holdReason !== null))
        fail();
    if ((v.itemId === null) !== (v.turnId === null) || v.state === 'accepted' && !v.queueId || v.state === 'consumed' && (!v.itemId || !v.turnId) || v.completed && (!v.itemId || !v.turnId) || ['reserved', 'submitting'].includes(v.state) && (v.queueId !== null || v.itemId !== null || v.completed))
        fail();
    return v;
}
const HARD_CONFLICTS = new Set(['content-conflict', 'duplicate-client-id', 'queue-id-conflict', 'item-id-conflict', 'turn-id-conflict']);
export class PairIntentStore {
    constructor(private readonly db: DB) { db.exec('CREATE TABLE IF NOT EXISTS resident_native_pair_receipts(client_id TEXT PRIMARY KEY,record TEXT NOT NULL,settled_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS resident_native_pair_conflicts(client_id TEXT NOT NULL,binding TEXT NOT NULL,reason TEXT NOT NULL,observed_at INTEGER NOT NULL,PRIMARY KEY(client_id,reason)); CREATE TABLE IF NOT EXISTS resident_native_pair_deletes(client_id TEXT PRIMARY KEY,token TEXT NOT NULL UNIQUE,binding TEXT NOT NULL,queue_id TEXT NOT NULL,grant_sha TEXT NOT NULL,state TEXT NOT NULL)'); }
    raw(): string | null { return (this.db.prepare('SELECT v FROM meta WHERE k=?').get(PAIR_PENDING) as {
        v: string;
    } | undefined)?.v ?? null; }
    read(): Readonly<PairIntent> | null { const raw = this.raw(); return raw === null ? null : validatePairIntent(JSON.parse(raw)); }
    hasReceipt(id: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM resident_native_pair_receipts WHERE client_id=?').get(id)); }
    receipt(id: string): Readonly<PairIntent> | null { const r = this.db.prepare('SELECT record FROM resident_native_pair_receipts WHERE client_id=?').get(id) as {
        record: string;
    } | undefined; if (!r)
        return null; const value = validatePairIntent(JSON.parse(r.record)); if (value.id !== id || value.state !== 'consumed')
        fail(); return value; }
    reserve(input: PairIntent, fence: () => boolean): boolean {
        const intent = validatePairIntent(input);
        if (intent.state !== 'reserved')
            fail();
        return this.db.transaction(() => {
            const inputs = residentInputState(this.db);
            if (inputs.voice || inputs.lifecycle || inputs.legacyWake || inputs.steering || inputs.pairPending || inputs.pairConflict || this.hasReceipt(intent.id) || !fence())
                return false;
            if (residentInputState(this.db).fingerprint !== inputs.fingerprint || this.hasReceipt(intent.id))
                return false;
            this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?)').run(PAIR_PENDING, JSON.stringify(intent));
            return true;
        }).immediate();
    }
    private replace(expected: Readonly<PairIntent>, next: PairIntent): boolean {
        validatePairIntent(next);
        if (next.bindingSha256 !== expected.bindingSha256)
            fail();
        return this.db.prepare('UPDATE meta SET v=? WHERE k=? AND v=?').run(JSON.stringify(next), PAIR_PENDING, JSON.stringify(expected)).changes === 1;
    }
    beginWrite(expected: Readonly<PairIntent>, fence: () => boolean): Readonly<PairIntent> | null {
        return this.db.transaction(() => {
            const inputs = residentInputState(this.db), current = this.read();
            if (inputs.voice || inputs.lifecycle || inputs.legacyWake || inputs.steering || inputs.pairConflict || !current || JSON.stringify(current) !== JSON.stringify(expected) || current.state !== 'reserved' || !fence())
                return null;
            if (residentInputState(this.db).fingerprint !== inputs.fingerprint)
                return null;
            const next = { ...current, state: 'submitting' as const };
            if (!this.replace(current, next))
                return null;
            this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(PAIR_PUBLICATION, JSON.stringify({ schemaVersion: 1, state: 'possible', id: next.id, sessionUuid: next.sessionUuid, launchId: next.launchId, createdAt: next.createdAt, bindingSha256: next.bindingSha256 }));
            return validatePairIntent(next);
        }).immediate();
    }
    private quarantine(intent: Readonly<PairIntent>, reason: string): void {
        this.db.prepare('INSERT OR IGNORE INTO resident_native_pair_conflicts(client_id,binding,reason,observed_at) VALUES(?,?,?,?)').run(intent.id, intent.bindingSha256, reason, Date.now());
        this.db.prepare('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)').run(PAIR_CONFLICT, JSON.stringify({ schemaVersion: 1, id: intent.id, bindingSha256: intent.bindingSha256, reason }));
    }
    observe(expected: Readonly<PairIntent>, observation: NativeQueueObservation): Readonly<PairIntent> | null {
        expected = validatePairIntent(expected);
        return this.db.transaction(() => {
            const current = this.read();
            if (!current || current.id !== expected.id || current.bindingSha256 !== expected.bindingSha256) {
                const receipt = this.receipt(expected.id);
                if (receipt && receipt.bindingSha256 === expected.bindingSha256) {
                    const reason = observation.state === 'held' && HARD_CONFLICTS.has(observation.reason) ? observation.reason :
                        observation.state === 'pending' && receipt.queueId && receipt.queueId !== observation.queueId ? 'queue-id-conflict' :
                            observation.state === 'consumed' && receipt.itemId !== observation.itemId ? 'item-id-conflict' :
                                observation.state === 'consumed' && receipt.turnId !== observation.turnId ? 'turn-id-conflict' : null;
                    if (reason)
                        this.quarantine(receipt, reason);
                }
                return current;
            }
            if (current.state === 'reserved' || current.state === 'held' && HARD_CONFLICTS.has(current.holdReason!))
                return current;
            const contradiction = observation.state === 'held' && HARD_CONFLICTS.has(observation.reason) ? observation.reason :
                observation.state === 'pending' && current.queueId && current.queueId !== observation.queueId ? 'queue-id-conflict' :
                    observation.state === 'consumed' && current.itemId && current.itemId !== observation.itemId ? 'item-id-conflict' :
                        observation.state === 'consumed' && current.turnId && current.turnId !== observation.turnId ? 'turn-id-conflict' : null;
            if (contradiction) {
                const next = { ...current, state: 'held' as const, holdReason: contradiction };
                return this.replace(current, next) ? validatePairIntent(next) : this.read();
            }
            if (JSON.stringify(current) !== JSON.stringify(expected))
                return current;
            let next: PairIntent = { ...current };
            const hold = (reason: string) => { next = { ...next, state: 'held', holdReason: reason }; };
            if (observation.state === 'held')
                hold(observation.reason);
            else if (observation.state === 'pending') {
                if (current.queueId && current.queueId !== observation.queueId)
                    hold('queue-id-conflict');
                else if (current.itemId)
                    hold('duplicate-client-id');
                else
                    next = { ...next, state: 'accepted', queueId: observation.queueId, holdReason: null };
            }
            else {
                if (current.itemId && current.itemId !== observation.itemId)
                    hold('item-id-conflict');
                else if (current.turnId && current.turnId !== observation.turnId)
                    hold('turn-id-conflict');
                else
                    next = { ...next, state: 'consumed', itemId: observation.itemId, turnId: observation.turnId, completed: current.completed || observation.completed, holdReason: null };
            }
            if (!this.replace(current, next))
                return this.read();
            return validatePairIntent(next);
        }).immediate();
    }
    hold(expected: Readonly<PairIntent>, reason: string): Readonly<PairIntent> | null {
        return this.db.transaction(() => {
            const current = this.read();
            if (!current || JSON.stringify(current) !== JSON.stringify(expected))
                return current;
            if (current.state === 'held' && HARD_CONFLICTS.has(current.holdReason!))
                return current;
            const next = { ...current, state: 'held' as const, holdReason: reason };
            return this.replace(current, next) ? validatePairIntent(next) : this.read();
        }).immediate();
    }
    cancelReserved(expected: Readonly<PairIntent>, fence: () => boolean, restoreOwnTiming: () => void): boolean {
        return this.db.transaction(() => {
            const current = this.read();
            if (!current || current.state !== 'reserved' || JSON.stringify(current) !== JSON.stringify(expected) || !fence())
                return false;
            if (!this.db.prepare('DELETE FROM meta WHERE k=? AND v=?').run(PAIR_PENDING, JSON.stringify(current)).changes)
                return false;
            restoreOwnTiming();
            return true;
        }).immediate();
    }
    cancelNotWritten(expected: Readonly<PairIntent>, evidence: PairNotWrittenError, fence: () => boolean, restoreOwnTiming: () => void): boolean {
        if (!(evidence instanceof PairNotWrittenError))
            fail();
        return this.db.transaction(() => {
            const current = this.read();
            if (!current || JSON.stringify(current) !== JSON.stringify(expected) || !['submitting', 'held'].includes(current.state) || current.queueId || current.itemId || current.turnId || current.completed || HARD_CONFLICTS.has(current.holdReason ?? '') || residentInputState(this.db).pairConflict || !fence())
                return false;
            if (!this.db.prepare('DELETE FROM meta WHERE k=? AND v=?').run(PAIR_PENDING, JSON.stringify(current)).changes)
                return false;
            const marker = this.db.prepare('SELECT v FROM meta WHERE k=?').get(PAIR_PUBLICATION) as {
                v: string;
            } | undefined;
            if (marker) {
                const value = JSON.parse(marker.v);
                if (value.id === current.id && value.bindingSha256 === current.bindingSha256)
                    this.db.prepare('UPDATE meta SET v=? WHERE k=? AND v=?').run(JSON.stringify({ ...value, state: 'not-written' }), PAIR_PUBLICATION, marker.v);
            }
            restoreOwnTiming();
            return true;
        }).immediate();
    }
    claimDelete(expected: Readonly<PairIntent>, grantSha256: string, stopped: () => boolean): Readonly<{
        clientId: string;
        token: string;
        bindingSha256: string;
        queueId: string;
        grantSha256: string;
    }> | null {
        if (!pairSha(grantSha256))
            fail();
        return this.db.transaction(() => {
            const current = this.read();
            if (!current || JSON.stringify(current) !== JSON.stringify(expected) || !['accepted', 'held'].includes(current.state) || !current.queueId || current.itemId || current.turnId || HARD_CONFLICTS.has(current.holdReason ?? '') || residentInputState(this.db).pairConflict || !stopped() || this.db.prepare('SELECT 1 FROM resident_native_pair_deletes WHERE client_id=?').get(current.id))
                return null;
            const token = randomUUID();
            this.db.prepare("INSERT INTO resident_native_pair_deletes VALUES(?,?,?,?,?,'claimed')").run(current.id, token, current.bindingSha256, current.queueId, grantSha256);
            return pairSnapshot({ clientId: current.id, token, bindingSha256: current.bindingSha256, queueId: current.queueId, grantSha256 });
        }).immediate();
    }
    deleteClaim(clientId: string): {
        client_id: string;
        token: string;
        binding: string;
        queue_id: string;
        grant_sha: string;
        state: string;
    } | null { return this.db.prepare('SELECT * FROM resident_native_pair_deletes WHERE client_id=?').get(clientId) as any ?? null; }
    finishDelete(clientId: string, token: string, outcome: 'removed' | 'absent' | 'unknown' | 'not-written'): void {
        this.db.prepare("UPDATE resident_native_pair_deletes SET state=? WHERE client_id=? AND token=? AND state='claimed'").run(outcome, clientId, token);
    }
    settle(expected: Readonly<PairIntent>, now: number, fence: () => boolean, onPositiveConsumption: () => void): boolean {
        if (!positive(now))
            fail();
        return this.db.transaction(() => {
            const current = this.read();
            if (residentInputState(this.db).pairConflict || !current || current.state !== 'consumed' || !current.completed || JSON.stringify(current) !== JSON.stringify(expected) || !fence())
                return false;
            this.db.prepare('INSERT INTO resident_native_pair_receipts(client_id,record,settled_at) VALUES(?,?,?)').run(current.id, JSON.stringify(current), now);
            if (!this.db.prepare('DELETE FROM meta WHERE k=? AND v=?').run(PAIR_PENDING, JSON.stringify(current)).changes)
                fail();
            onPositiveConsumption();
            return true;
        }).immediate();
    }
}
