import { readPairSelection } from './resident-native-pair-runtime.js';
import { createPairNativeInspector } from './resident-native-pair-observer.js';
import { pairSubjectKey } from './resident-native-pair-state.js';
import { pairProfileFingerprint, ensureResidentReadState, unreadResidentOwnerRequests } from './resident-wake-work.js';
import { verifyPairBuildArtifacts } from './resident-native-pair-build.js';
import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import { ResidentStore, type ResidentProfile } from './resident-store.js';
import { ignoresPath } from './ignore.js';
import { readResidentVoiceLifecycle } from './resident-voice-lifecycle.js';
import { voiceHash, type VoiceFence } from './resident-voice.js';
import { voicePairBinding, voicePairFenceKey, voicePairSelectionKey, type VoicePairHold, type VoicePairSelection, type VoiceSelectedPairPort } from './resident-voice-selected-pair.js';
export const PAIR_VOICE_HOLD = 'resident_native_pair_voice:v1';
interface Executable {
    realpath: string;
    sha256: string;
    size: number;
}
export interface PairVoiceSelectionSource {
    generation: string;
    enabled: boolean;
    profileFingerprint: string;
    scope: {
        machine: string;
        sessionUuid: string;
        cwd: string;
        owner: {
            pid: number;
            uid: number;
            startedAtUtc: string;
            executable: Executable;
        };
        frontend: {
            executable: Executable;
        };
        pane: unknown;
        socket: {
            canonicalPath: string;
            canonicalPin: {
                dev: string;
                ino: string;
                uid: number;
            };
        };
        settings: VoicePairSelection['settings'];
    };
    subject: {
        machine: string;
        roles: {
            owner: Executable;
            server: Executable;
            frontend: Executable;
            client: Executable;
        };
        adapterBuildSha256: string;
        observerBuildSha256: string;
        settingsSha256: string;
    };
}
export interface PairVoiceInspector {
    inspect(fd?: number): {
        ownerVerified: boolean;
        frontendVerified: boolean;
        ownerKey: string;
        clientExecutable: Executable;
        peerEvidenceSha256: string | null;
        boundary: string;
    };
    settings(): VoicePairSelection['settings'];
}
export interface PairVoiceSources<T extends PairVoiceSelectionSource> {
    readSelection(db: DB): Readonly<T> | null;
    createInspector(selection: Readonly<T>): PairVoiceInspector;
    subjectKey(selection: Readonly<T>): string;
    profileFingerprint(profile: ResidentProfile): string;
    verifyBuild(selection: Readonly<T>): {
        adapterBuildSha256: string;
        observerBuildSha256: string;
    };
}
interface HoldRecord {
    schemaVersion: 1;
    reservationId: string;
    runtimeId: string;
    selectionKey: string;
    fence: VoiceFence;
    state: 'held' | 'quarantined';
    startWriteAttempted: boolean;
}
const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const encoded = (v: unknown) => JSON.stringify(canonical(v));
const fingerprint = (v: unknown) => voiceHash(encoded(v));
const freeze = <T>(v: T): T => { if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
} return v; };
const clone = <T>(v: T): T => freeze(structuredClone(v));
const image = (e: Executable) => [e.realpath, e.sha256, e.size];
const denied = () => Error('Selected pair voice state is unverified.');
export function createResidentNativePairVoice<T extends PairVoiceSelectionSource>(db: DB, options: {
    machine: string;
    sources: PairVoiceSources<T>;
    now?: () => number;
}): VoiceSelectedPairPort {
    const source = options.sources, now = options.now ?? Date.now, store = new ResidentStore(db), runtimeId = randomUUID();
    ensureResidentReadState(db);
    type Evidence = {
        selected: Readonly<T>;
        selectionFingerprint: string;
        inspector: PairVoiceInspector;
        voice: VoicePairSelection;
    };
    type Owned = {
        hold: VoicePairHold;
        evidence: Evidence;
    };
    const owned = new Map<string, Owned>();
    let cached: {
        key: string;
        inspector: PairVoiceInspector;
    } | undefined;
    const raw = () => db.prepare('SELECT v FROM meta WHERE k=?').get(PAIR_VOICE_HOLD) as {
        v: string;
    } | undefined;
    const pendingText = () => unreadResidentOwnerRequests(db, store.getProfile(), 1).length > 0;
    const conflicts = () => !!db.prepare("SELECT 1 FROM meta WHERE k IN ('resident_wake_pending','resident_steering_pending','resident_native_pair_pending:v1','resident_native_pair_conflict:v1','resident_native_lifecycle:v1') LIMIT 1").get();
    const profileClear = (s: Readonly<T>) => {
        const p = store.getProfile();
        if (!s.enabled || !p.enabled || p.machine !== options.machine || s.scope.machine !== p.machine || s.subject.machine !== p.machine || p.session_uuid !== s.scope.sessionUuid || p.cwd !== s.scope.cwd || p.harness !== 'codex' || !p.launch_id || p.launch_bind_nonce_hash || p.last_error || p.runtime_wake_uncertain || source.profileFingerprint(p) !== s.profileFingerprint || (p.model !== null && p.model !== s.scope.settings.model) || (p.reasoning_effort !== null && p.reasoning_effort !== s.scope.settings.effort) || conflicts())
            return false;
        const launch = db.prepare('SELECT machine,harness,cwd,status,created_at FROM launches WHERE id=?').get(p.launch_id) as any;
        if (!launch || launch.machine !== p.machine || launch.harness !== p.harness || launch.cwd !== p.cwd || launch.status !== 'launched' || ignoresPath(db, p.machine, p.cwd) || db.prepare('SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?').get(p.machine, p.session_uuid))
            return false;
        const ack = (db.prepare("SELECT v FROM meta WHERE k='resident_resume_ack'").get() as {
            v: string;
        } | undefined)?.v;
        const acknowledged = ack ? (/^\d{13}$/.test(ack) ? Number(ack) : Date.parse(ack)) : 0;
        const after = new Date(Math.max(Date.parse(launch.created_at) || 0, Number.isFinite(acknowledged) ? acknowledged : 0)).toISOString();
        if (db.prepare("SELECT 1 FROM kills WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL) AND (status IN ('pending','claimed') OR (status='done' AND created_at>?))").get(p.machine, p.session_uuid, p.harness, after))
            return false;
        return now() - Date.parse(s.scope.owner.startedAtUtc + ' UTC') >= 30000;
    };
    const call = (fence: VoiceFence, preparing: boolean) => {
        const row = db.prepare('SELECT id,generation,binding_json,phase,expires,connect_deadline FROM resident_voice_calls WHERE id=?').get(fence.callId) as any;
        if (!row || !Number.isSafeInteger(row.expires) || !Number.isSafeInteger(row.connect_deadline) || row.generation !== fence.generation || !['preparing', ...(preparing ? [] : ['active'])].includes(row.phase) || row.expires <= now() || (row.phase === 'preparing' && row.connect_deadline <= now()))
            return false;
        const b = JSON.parse(row.binding_json);
        return voicePairFenceKey({ callId: row.id, generation: row.generation, binding: b }) === voicePairFenceKey(fence);
    };
    const fresh = (e: Evidence) => { const s = source.readSelection(db); return !!s && fingerprint(s) === e.selectionFingerprint && profileClear(s); };
    function observe(): Evidence {
        const selected = source.readSelection(db);
        if (!selected || !profileClear(selected))
            throw denied();
        const s = clone(selected), key = fingerprint(s);
        const inspector = cached?.key === key ? cached.inspector : source.createInspector(s);
        cached = { key, inspector };
        const build = source.verifyBuild(s), os = inspector.inspect(), settings = inspector.settings();
        if (!os.ownerVerified || !os.frontendVerified || os.boundary !== 'same-uid-darwin-kernel-peer' || encoded(settings) !== encoded(s.scope.settings) || build.adapterBuildSha256 !== s.subject.adapterBuildSha256 || build.observerBuildSha256 !== s.subject.observerBuildSha256 || encoded(image(s.subject.roles.owner)) !== encoded(image(s.scope.owner.executable)) || encoded(image(s.subject.roles.server)) !== encoded(image(s.scope.owner.executable)) || encoded(image(s.subject.roles.frontend)) !== encoded(image(s.scope.frontend.executable)) || encoded(image(s.subject.roles.client)) !== encoded(image(os.clientExecutable)))
            throw denied();
        const voice: VoicePairSelection = { schemaVersion: 1, machine: s.scope.machine, cwd: s.scope.cwd, selectionGeneration: s.generation, profileFingerprint: s.profileFingerprint, pairSubjectKey: source.subjectKey(s), ownerKey: os.ownerKey, frontendKey: fingerprint([s.scope.frontend, s.scope.pane]), settings: clone(settings), admissionEligible: true, subject: { sessionUuid: s.scope.sessionUuid, nativePid: s.scope.owner.pid, processStartedAt: Date.parse(s.scope.owner.startedAtUtc + ' UTC'), residentGeneration: fingerprint(['selected-pair', s.generation]), ownerMode: 'dedicated-app-server', serverPid: s.scope.owner.pid, serverStartedAt: Date.parse(s.scope.owner.startedAtUtc + ' UTC'), executableSha256: s.scope.owner.executable.sha256, socketPath: s.scope.socket.canonicalPath, socketDevice: Number(s.scope.socket.canonicalPin.dev), socketInode: Number(s.scope.socket.canonicalPin.ino), socketUid: s.scope.socket.canonicalPin.uid, settingsFingerprint: s.subject.settingsSha256 } };
        voicePairSelectionKey(voice);
        const result = { selected: s, selectionFingerprint: key, inspector, voice: clone(voice) };
        if (!fresh(result))
            throw denied();
        return result;
    }
    const record = (h: VoicePairHold): {
        owned: Owned;
        value: HoldRecord;
        raw: string;
    } | null => {
        const local = owned.get(h.reservationId), r = raw();
        if (!local || !r || voicePairFenceKey(local.hold.fence) !== voicePairFenceKey(h.fence) || voicePairSelectionKey(local.hold.selection) !== voicePairSelectionKey(h.selection))
            return null;
        const value = JSON.parse(r.v) as HoldRecord;
        if (!value || !value.fence || Object.keys(value.fence).sort().join(',') !== 'binding,callId,generation' || !value.fence.binding || Object.keys(value.fence.binding).sort().join(',') !== 'nativePid,processStartedAt,residentGeneration,sessionUuid' || Object.keys(value).sort().join(',') !== 'fence,reservationId,runtimeId,schemaVersion,selectionKey,startWriteAttempted,state' || value.schemaVersion !== 1 || value.runtimeId !== runtimeId || value.reservationId !== h.reservationId || value.selectionKey !== voicePairSelectionKey(h.selection) || voicePairFenceKey(value.fence) !== voicePairFenceKey(h.fence) || !['held', 'quarantined'].includes(value.state) || typeof value.startWriteAttempted !== 'boolean')
            return null;
        return { owned: local, value, raw: r.v };
    };
    const update = (before: string, value: HoldRecord) => db.prepare('UPDATE meta SET v=? WHERE k=? AND v=?').run(encoded(value), PAIR_VOICE_HOLD, before).changes === 1;
    const port: VoiceSelectedPairPort = {
        snapshot() {
            try {
                if (raw() || pendingText())
                    return null;
                const e = observe(), state = readResidentVoiceLifecycle(db);
                if (state.state === 'unknown' || state.state === 'held' && (state.call.phase !== 'preparing' || state.call.residentGeneration !== voicePairBinding(e.voice).residentGeneration))
                    return null;
                return e.voice;
            }
            catch {
                return null;
            }
        },
        admit(fence, key) {
            try {
                if (raw() || pendingText())
                    return null;
                const e = observe();
                if (voicePairSelectionKey(e.voice) !== key || voicePairFenceKey({ ...fence, binding: voicePairBinding(e.voice) }) !== voicePairFenceKey(fence))
                    return null;
                return db.transaction(() => {
                    if (raw() || pendingText() || !fresh(e) || !call(fence, true))
                        return null;
                    const hold = clone({ fence: { callId: fence.callId, generation: fence.generation, binding: { ...fence.binding } }, selection: e.voice, reservationId: randomUUID() });
                    const value: HoldRecord = { schemaVersion: 1, reservationId: hold.reservationId, runtimeId, selectionKey: key, fence: hold.fence, state: 'held', startWriteAttempted: false };
                    db.prepare('INSERT INTO meta(k,v) VALUES(?,?)').run(PAIR_VOICE_HOLD, encoded(value));
                    owned.set(hold.reservationId, { hold, evidence: e });
                    return hold;
                }).immediate();
            }
            catch {
                return null;
            }
        },
        continue(hold) {
            try {
                const r = record(hold);
                if (!r || r.value.state !== 'held')
                    return false;
                const e = observe();
                if (voicePairSelectionKey(e.voice) !== r.value.selectionKey)
                    return false;
                return db.transaction(() => { const current = record(hold); return !!current && current.raw === r.raw && fresh(e) && call(hold.fence, false); }).immediate();
            }
            catch {
                return false;
            }
        },
        ownerProof(hold, fd) {
            try {
                const r = record(hold);
                if (!r)
                    return false;
                const os = r.owned.evidence.inspector.inspect(fd);
                const after = record(hold);
                return !!after && after.raw === r.raw && os.ownerVerified && os.ownerKey === hold.selection.ownerKey && os.boundary === 'same-uid-darwin-kernel-peer' && (fd === undefined || typeof os.peerEvidenceSha256 === 'string' && /^[a-f0-9]{64}$/.test(os.peerEvidenceSha256));
            }
            catch {
                return false;
            }
        },
        startWrite(hold) {
            try {
                if (!port.continue(hold))
                    return false;
                return db.transaction(() => { const r = record(hold); if (!r || r.value.state !== 'held' || r.value.startWriteAttempted || !fresh(r.owned.evidence) || !call(hold.fence, true))
                    return false; return update(r.raw, { ...r.value, startWriteAttempted: true }); }).immediate();
            }
            catch {
                return false;
            }
        },
        quarantine(hold) { db.transaction(() => { const r = record(hold); if (r && !update(r.raw, { ...r.value, state: 'quarantined' }))
            throw denied(); }).immediate(); },
        release(hold, proof) {
            try {
                return db.transaction(() => {
                    const r = record(hold);
                    if (!r || proof !== 'certified-closed' && proof !== 'never-written' || proof === 'never-written' && r.value.startWriteAttempted)
                        return false;
                    const removed = db.prepare('DELETE FROM meta WHERE k=? AND v=?').run(PAIR_VOICE_HOLD, r.raw).changes === 1;
                    if (removed)
                        owned.delete(hold.reservationId);
                    return removed;
                }).immediate();
            }
            catch {
                return false;
            }
        },
    };
    return port;
}
export function createSelectedPairVoice(db: DB, options: {
    machine: string;
}): VoiceSelectedPairPort {
    return createResidentNativePairVoice(db, { machine: options.machine, sources: {
            readSelection: readPairSelection,
            createInspector: s => createPairNativeInspector(s.scope, s.artifacts),
            subjectKey: s => pairSubjectKey(s.subject),
            profileFingerprint: pairProfileFingerprint,
            verifyBuild: s => verifyPairBuildArtifacts(s.artifacts),
        } });
}
