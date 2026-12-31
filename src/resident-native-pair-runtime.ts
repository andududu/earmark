import { createCallTrialAccess, type CallTrialAccess } from './resident-call-trial.js';
import { productionVoiceBuildFingerprint } from './resident-voice-production-transport.js';
import { pairFixtureStoresMatch } from "./resident-native-pair-fixture-store.js";
import { lookupPairAcceptance } from "./resident-native-pair-acceptance.js";
import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { PAIR_PENDING, PAIR_SELECTION, residentInputState } from "./resident-input-state.js";
import { PairIntentStore, PairNotWrittenError, PAIR_PRODUCTION_ADMISSION, pairSnapshot, pairFingerprint, pairDigest, pairSubjectKey, pairUuid, pairSha, pairIntentBinding, type PairIntent, type PairSubject, type PairComposerEvidence } from "./resident-native-pair-state.js";
import { validatePairNativeScope, type PairNativeScope, type PairBuildArtifact } from "./resident-native-pair-observer.js";
import { connectPairNativeTransport, type PairNativeConnection, type PairTransportOptions, type PairTransportDiagnostic } from "./resident-native-pair-transport.js";
import { createPairPromptPolicy } from "./resident-pair-prompt.js";
import { capturePairWakeWork, ensureResidentReadState, pairProfileFingerprint, residentWorkerHighWater, residentGuestHighWater, type PairWakeWork } from "./resident-wake-work.js";
import { isPairFixtureCapability, PAIR_FIXTURE_UUID, PAIR_FIXTURE_CWD, PAIR_FIXTURE_SETTINGS, type PairFixtureCapability } from "./resident-native-pair-fixture.js";
import { TmuxRuntime, readCodexComposer } from "./tmux-runtime.js";
import { ignoresPath } from "./ignore.js";
import { cancelInvalidGuestRequests } from "./resident-guest.js";
export interface PairSelection {
    schemaVersion: 1;
    contract: 'private-owner-remote-frontend-pair';
    generation: string;
    enabled: boolean;
    profileFingerprint: string;
    scope: PairNativeScope;
    subject: PairSubject;
    artifacts: PairBuildArtifact[];
    draftClasses: ('empty' | 'plain' | 'unicode')[];
}
export interface PairRuntimeDependencies {
    trialForTest?: CallTrialAccess;
    diagnostic?: (event: PairTransportDiagnostic) => void;
    connect?: typeof connectPairNativeTransport;
    composer?: (scope: PairNativeScope, classes: readonly string[]) => Readonly<PairComposerEvidence> | null;
    fixture?: Readonly<PairFixtureCapability>;
}
export interface PairRuntimeOptions {
    machine: string;
    nativePair?: PairRuntimeDependencies;
    now?: () => number;
    watchdogReconcileOnly?: boolean;
    watchdogDemand?: {
        ownerRequestIds: number[];
        workerId: number | null;
    };
}
export type PairRuntimeResult = {
    handled: boolean;
    gate: string;
    active?: boolean;
    reason?: string;
};
const slots = new WeakSet<DB>(), RECOVERY = 'resident_native_pair_recovery';
const fail = (): never => { throw Error('Selected native pair state needs inspection'); };
const exact = (v: any, k: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === k.split(',').sort().join(',');
export function readPairSelection(db: DB): Readonly<PairSelection> | null {
    const r = db.prepare('SELECT v FROM meta WHERE k=?').get(PAIR_SELECTION) as {
        v: string;
    } | undefined;
    if (!r)
        return null;
    const v = pairSnapshot(JSON.parse(r.v)) as PairSelection;
    if (!exact(v, 'schemaVersion,contract,generation,enabled,profileFingerprint,scope,subject,artifacts,draftClasses') || v.schemaVersion !== 1 || v.contract !== 'private-owner-remote-frontend-pair' || !pairUuid(v.generation) || typeof v.enabled !== 'boolean' || !pairSha(v.profileFingerprint) || !Array.isArray(v.artifacts) || v.artifacts.length < 7 || v.artifacts.length > 256 || !Array.isArray(v.draftClasses) || !v.draftClasses.length || v.draftClasses.some(x => !['empty', 'plain', 'unicode'].includes(x)) || new Set(v.draftClasses).size !== v.draftClasses.length)
        fail();
    validatePairNativeScope(v.scope);
    pairSubjectKey(v.subject);
    if (v.subject.machine !== v.scope.machine || v.subject.settingsSha256 !== pairFingerprint([v.scope.settings, v.scope.hookPolicySha256]))
        fail();
    if (v.artifacts.some(a => !exact(a, 'path,sha256') || typeof a.path !== 'string' || !a.path.startsWith('/') || !pairSha(a.sha256)) || new Set(v.artifacts.map(a => a.path)).size !== v.artifacts.length)
        fail();
    return v;
}
export function inspectPairComposer(scope: PairNativeScope, classes: readonly string[]): Readonly<PairComposerEvidence> | null {
    const runtime = new TmuxRuntime('/opt/homebrew/bin/tmux', scope.pane.tmuxSocket), c = readCodexComposer(runtime, scope.pane.id);
    if (!c || c.hidden || c.attachment || c.rows.length !== 1)
        return null;
    const content = c.rows.join('\n');
    if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/u.test(content))
        return null;
    const kind = c.empty ? 'empty' : /[^\x00-\x7f]/u.test(c.rows.map((r, i) => i ? r : r.slice(2)).join('\n')) ? 'unicode' : 'plain';
    if (!classes.includes(kind))
        return null;
    const styles = c.ansi.split('\n').slice(c.start, c.end + 1), text = c.empty ? '' : c.rows.map((r, i) => i ? r : r.slice(2)).join('\n'), relativeCursor = [c.cursorX - 2, c.cursorY - c.start];
    return pairSnapshot({ sha256: pairFingerprint([c.position, c.start, c.end, c.cursorX, c.cursorY, c.rows, styles, c.empty, c.hidden, c.attachment]), preservationSha256: pairFingerprint([kind, text, relativeCursor, c.empty ? [] : styles]), textSha256: pairDigest(text), kind });
}
function recoveryKey(v: Readonly<PairIntent>) { return v.bindingSha256; }
interface Recovery {
    schemaVersion: 1;
    selection: PairSelection;
    policy: 'resident' | 'synthetic-fixture';
    expiresAt: number;
    fixtureStoreFingerprint: string | null;
}
function installRecovery(db: DB, intent: Readonly<PairIntent>, record: Recovery): void {
    db.exec(`CREATE TABLE IF NOT EXISTS ${RECOVERY}(binding TEXT PRIMARY KEY,record TEXT NOT NULL,fingerprint TEXT NOT NULL)`);
    const key = recoveryKey(intent), snapshot = pairSnapshot(record), fingerprint = pairFingerprint(snapshot), old = db.prepare(`SELECT fingerprint FROM ${RECOVERY} WHERE binding=?`).get(key) as {
        fingerprint: string;
    } | undefined;
    if (old && old.fingerprint !== fingerprint)
        fail();
    if (!old)
        db.prepare(`INSERT INTO ${RECOVERY} VALUES(?,?,?)`).run(key, JSON.stringify(snapshot), fingerprint);
}
function readRecovery(db: DB, intent: Readonly<PairIntent>): Readonly<Recovery> {
    const row = db.prepare(`SELECT record,fingerprint FROM ${RECOVERY} WHERE binding=?`).get(recoveryKey(intent)) as {
        record: string;
        fingerprint: string;
    } | undefined;
    if (!row)
        fail();
    const v = pairSnapshot(JSON.parse(row!.record)) as Recovery;
    if (!exact(v, 'schemaVersion,selection,policy,expiresAt,fixtureStoreFingerprint') || v.schemaVersion !== 1 || !['resident', 'synthetic-fixture'].includes(v.policy) || !Number.isSafeInteger(v.expiresAt) || v.expiresAt <= 0 || !(v.fixtureStoreFingerprint === null || pairSha(v.fixtureStoreFingerprint)) || pairFingerprint(v) !== row!.fingerprint || pairSubjectKey(v.selection.subject) !== intent.subjectKey || v.selection.scope.sessionUuid !== intent.sessionUuid)
        fail();
    validatePairNativeScope(v.selection.scope);
    return v;
}
function profileMatches(p: ResidentProfile, v: Readonly<PairIntent>): boolean { return p.machine === v.machine && p.session_uuid === v.sessionUuid && p.launch_id === v.launchId && pairProfileFingerprint(p) === v.profileFingerprint; }
function timingMatches(p: ResidentProfile, v: Readonly<PairIntent>): boolean { return p.runtime_wake_uncertain && p.runtime_last_wake_at === new Date(v.createdAt).toISOString() && p.runtime_last_wake_request_id === v.requestId; }
function fixtureWork(db: DB, store: ResidentStore, cap: Readonly<PairFixtureCapability>): Readonly<PairWakeWork> { const p = store.getProfile(); return pairSnapshot({ kind: 'synthetic-fixture' as const, fingerprint: pairFingerprint([pairProfileFingerprint(p), cap.allocationId, cap.caseName, cap.clientId, cap.scopeFingerprint, cap.subjectKey, residentWorkerHighWater(db), residentGuestHighWater(db)]), profileFingerprint: pairProfileFingerprint(p), eligible: true, newOwnerRequest: true, requestId: null, oldestAt: null, watermarks: { worker: 0, guest: 0 }, previousWatermarks: { worker: residentWorkerHighWater(db), guest: residentGuestHighWater(db) }, previousTiming: { at: p.runtime_last_wake_at, requestId: p.runtime_last_wake_request_id } }); }
function productionQualified(db: DB, selected: Readonly<PairSelection>): boolean { return PAIR_PRODUCTION_ADMISSION && lookupPairAcceptance(db, selected.subject).outcome === 'passed'; }
export async function runResidentNativePairPass(db: DB, options: PairRuntimeOptions): Promise<PairRuntimeResult> {
    const requested = options.nativePair?.fixture;
    if (options.nativePair?.trialForTest && (!options.nativePair.connect || options.nativePair.connect === connectPairNativeTransport))
        return { handled: true, gate: 'native_pair_trial_test_scope' };
    const trial = options.nativePair?.trialForTest ?? createCallTrialAccess(db);
    let trialId: string | null = null, trialDeadline = Number.MAX_SAFE_INTEGER;
    if (requested !== undefined && (!isPairFixtureCapability(requested) || !pairFixtureStoresMatch(requested.stores, db) || requested.stores.testOnly && (!options.nativePair?.connect || options.nativePair.connect === connectPairNativeTransport)))
        return { handled: true, gate: 'native_pair_fixture_store_unverified' };
    const inputs = residentInputState(db);
    if (inputs.voice && !inputs.pairPending)
        return { handled: true, gate: 'native_voice_input_held' };
    if (inputs.lifecycle && !inputs.pairPending)
        return { handled: true, gate: 'native_lifecycle_held' };
    if (!inputs.pairPending && !inputs.pairSelected && !inputs.pairConflict)
        return requested ? { handled: true, gate: 'native_pair_invalid_selection' } : { handled: false, gate: 'native_pair_off' };
    const store = new ResidentStore(db), profile = store.getProfile(), held = (gate: string): PairRuntimeResult => ({ handled: true, gate });
    if (profile.machine !== options.machine || !inputs.pairPending && !inputs.pairSelected && !inputs.pairConflict)
        return { handled: false, gate: 'native_pair_off' };
    if (inputs.conflictingPending || inputs.steering || inputs.pairConflict)
        return held('native_pair_input_conflict');
    if (inputs.legacyWake) {
        const raw = db.prepare("SELECT v FROM meta WHERE k='resident_wake_pending'").get() as {
            v: string;
        };
        try {
            if (JSON.parse(raw.v)?.transport === 'native-queue')
                return { handled: false, gate: 'native_pair_legacy_pending' };
        }
        catch { }
        return held('native_pair_input_conflict');
    }
    if (slots.has(db))
        return held('native_pair_busy');
    slots.add(db);
    let connection: PairNativeConnection | undefined, phase = 'selection';
    const now = options.now ?? Date.now, cap = isPairFixtureCapability(options.nativePair?.fixture) ? options.nativePair!.fixture! : null;
    try {
        let selected: Readonly<PairSelection> | null = null;
        phase = 'durable-state';
        const intents = new PairIntentStore(db), pending = intents.read();
        if (!pending && cap && intents.hasReceipt(cap.clientId)) {
            const receipt = intents.receipt(cap.clientId)!;
            cap.complete(receipt);
            return held('native_pair_consumed');
        }
        if (!inputs.pairPending) {
            selected = readPairSelection(db);
            if (!selected)
                return held('native_pair_invalid_selection');
            if (!profile.enabled || !selected.enabled)
                return held('native_pair_disabled');
            if (!cap && !productionQualified(db, selected)) {
                const grant = trial.enabled ? trial.text(selected, productionVoiceBuildFingerprint()) : null;
                if (!grant)
                    return held('native_pair_disabled');
                trialId = grant.id;
                trialDeadline = grant.expiresAt;
            }
        }
        const restore = (v: Readonly<PairIntent>) => { const p = store.getProfile(); if (profileMatches(p, v) && timingMatches(p, v))
            store.patchProfile({ runtime_wake_uncertain: false, runtime_last_wake_at: v.previousTiming.at, runtime_last_wake_request_id: v.previousTiming.requestId }); };
        if (pending) {
            if (!profileMatches(profile, pending))
                return held('native_pair_owner_changed');
            phase = 'original-recovery';
            const saved = readRecovery(db, pending);
            if (saved.policy === 'synthetic-fixture' && (!cap || cap.clientId !== pending.id || cap.stores.fingerprint !== saved.fixtureStoreFingerprint || !pairFixtureStoresMatch(cap.stores, db)))
                return held('native_pair_fixture_store_unverified');
            if (pending.state === 'reserved') {
                intents.cancelReserved(pending, () => profileMatches(store.getProfile(), pending) && timingMatches(store.getProfile(), pending), () => restore(pending));
                return held('native_pair_unpublished_cancelled');
            }
            if (now() >= saved.expiresAt)
                return held('native_pair_window_expired');
            const policy = createPairPromptPolicy(saved.policy);
            phase = 'readback-connect';
            connection = await (options.nativePair?.connect ?? connectPairNativeTransport)({ scope: saved.selection.scope, artifacts: saved.selection.artifacts, policy, diagnostic: options.nativePair?.diagnostic, deadline: Math.min(now() + 90000, saved.expiresAt), adapterBuildSha256: saved.selection.subject.adapterBuildSha256, observerBuildSha256: saved.selection.subject.observerBuildSha256, beforeWrite: () => false });
            phase = 'original-readback';
            const observation = await connection.readback(pending), current = intents.observe(pending, observation);
            if (!current || current.id !== pending.id)
                return held('native_pair_changed');
            if (current.state === 'consumed' && current.completed) {
                phase = 'admission-observe';
                const observed = await connection.observe();
                const fence = () => profileMatches(store.getProfile(), current) && timingMatches(store.getProfile(), current) && observed.owner.ownerKey === current.ownerKey && observed.owner.subjectKey === current.subjectKey && !residentInputState(db).pairConflict;
                const settled = intents.settle(current, now(), fence, () => {
                    const p = store.getProfile();
                    if (!profileMatches(p, current) || !timingMatches(p, current))
                        fail();
                    for (const [key, value] of [['resident_last_worker_message', current.workWatermarks.worker], ['resident_last_guest_wake_request_id', current.workWatermarks.guest]] as const) {
                        const old = Number((db.prepare('SELECT v FROM meta WHERE k=?').get(key) as {
                            v: string;
                        } | undefined)?.v ?? 0);
                        db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(key, String(Math.max(old, value)));
                    }
                    store.patchProfile({ runtime_wake_uncertain: false });
                });
                if (settled && cap && cap.clientId === current.id)
                    cap.complete(current);
                return held(settled ? 'native_pair_consumed' : 'native_pair_pending');
            }
            return held('native_pair_pending');
        }
        if (options.watchdogReconcileOnly)
            return held('native_pair_read_only');
        if (!selected)
            return held('native_pair_invalid_selection');
        const s = selected, selectionFingerprint = pairFingerprint(selected), p = store.getProfile();
        if (!p.session_uuid || !p.launch_id || p.launch_bind_nonce_hash || p.harness !== 'codex' || p.machine !== s.scope.machine || p.session_uuid !== s.scope.sessionUuid || p.cwd !== s.scope.cwd || p.runtime_wake_uncertain || p.last_error || pairProfileFingerprint(p) !== s.profileFingerprint || (p.model !== null && p.model !== s.scope.settings.model) || (p.reasoning_effort !== null && p.reasoning_effort !== s.scope.settings.effort))
            return held('native_pair_profile_unverified');
        const launch = db.prepare('SELECT machine,harness,cwd,status,created_at,done_at FROM launches WHERE id=?').get(p.launch_id) as any;
        if (!launch || launch.machine !== p.machine || launch.harness !== p.harness || launch.cwd !== p.cwd || launch.status !== 'launched')
            return held('native_pair_launch_unverified');
        if (now() - Date.parse(s.scope.owner.startedAtUtc + ' UTC') < 30000)
            return held('native_pair_settling');
        const launchFingerprint = pairFingerprint(launch);
        const lifecycleClear = () => {
            if (residentInputState(db).lifecycle || residentInputState(db).voice)
                return false;
            const latest = db.prepare('SELECT machine,harness,cwd,status,created_at,done_at FROM launches WHERE id=?').get(p.launch_id);
            if (!latest || pairFingerprint(latest) !== launchFingerprint || ignoresPath(db, p.machine, p.cwd) || db.prepare('SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?').get(p.machine, p.session_uuid))
                return false;
            const ack = (db.prepare("SELECT v FROM meta WHERE k='resident_resume_ack'").get() as {
                v: string;
            } | undefined)?.v;
            const acknowledged = ack ? (/^\d{13}$/.test(ack) ? Number(ack) : Date.parse(ack)) : 0;
            const after = new Date(Math.max(Date.parse(launch.created_at) || 0, Number.isFinite(acknowledged) ? acknowledged : 0)).toISOString();
            return !db.prepare("SELECT 1 FROM kills WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL) AND (status IN ('pending','claimed') OR (status='done' AND created_at>?))").get(p.machine, p.session_uuid, p.harness, after);
        };
        if (!lifecycleClear())
            return held('native_pair_stopped');
        if (ignoresPath(db, p.machine, p.cwd) || db.prepare('SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?').get(p.machine, p.session_uuid))
            return held('native_pair_ignored');
        if (db.prepare("SELECT 1 FROM kills WHERE machine=? AND session_uuid=? AND status IN ('pending','claimed')").get(p.machine, p.session_uuid))
            return held('native_pair_stopped');
        if (cap && (s.scope.sessionUuid !== PAIR_FIXTURE_UUID || s.scope.cwd !== PAIR_FIXTURE_CWD || s.scope.machine !== 'backup-worker' || pairFingerprint(s.scope.settings) !== pairFingerprint(PAIR_FIXTURE_SETTINGS) || cap.scopeFingerprint !== pairFingerprint(s.scope) || cap.subjectKey !== pairSubjectKey(s.subject) || cap.ownerStartedAt !== Date.parse(s.scope.owner.startedAtUtc + ' UTC') || now() >= cap.expiresAt))
            return held('native_pair_fixture_unverified');
        if (cap) {
            const required = cap.caseName === 'draft-plain' ? 'plain' : cap.caseName === 'draft-unicode' ? 'unicode' : 'empty';
            if (s.draftClasses.length !== 1 || s.draftClasses[0] !== required)
                return held('native_pair_fixture_draft_unverified');
        }
        const policy = createPairPromptPolicy(cap ? 'synthetic-fixture' : 'resident');
        if (policy.fingerprint !== s.subject.promptPolicySha256)
            return held('native_pair_prompt_unqualified');
        if (!cap) {
            ensureResidentReadState(db);
            cancelInvalidGuestRequests(db);
        }
        const capture = () => cap ? fixtureWork(db, store, cap) : capturePairWakeWork(db, store, options.watchdogDemand), work = capture();
        if (!work.eligible || trialId && !work.newOwnerRequest && !options.watchdogDemand?.ownerRequestIds.length)
            return held('native_pair_no_work');
        if (!cap && !options.watchdogDemand && !work.newOwnerRequest && p.runtime_last_wake_at && now() - Date.parse(p.runtime_last_wake_at) < 60000)
            return held('native_pair_cooldown');
        const captureComposer = () => (options.nativePair?.composer ?? inspectPairComposer)(s.scope, s.draftClasses);
        let publishing: Readonly<PairIntent> | null = null, composerEvidence: Readonly<PairComposerEvidence> | null = null;
        const composerMatches = () => { const observed = captureComposer(); return !!observed && observed.sha256 === composerEvidence?.sha256; };
        const durableFence = (intent: Readonly<PairIntent>, expectedState: 'reserved' | 'submitting') => {
            const latest = readPairSelection(db), current = intents.read(), profileNow = store.getProfile(), input = residentInputState(db);
            if (cap && !pairFixtureStoresMatch(cap.stores, db))
                return false;
            return Boolean(latest?.enabled && latest.generation === s.generation && pairFingerprint(latest) === selectionFingerprint && !input.legacyWake && !input.steering && !input.pairConflict && current?.id === intent.id && current.bindingSha256 === intent.bindingSha256 && current.state === expectedState && profileNow.enabled && !profileNow.last_error && profileMatches(profileNow, intent) && timingMatches(profileNow, intent) && lifecycleClear() && (!cap || now() < cap.startBefore) && capture().fingerprint === work.fingerprint);
        };
        const finalFence = (intent: Readonly<PairIntent>) => {
            if (!composerMatches())
                return false;
            return db.transaction(() => durableFence(intent, 'submitting') && (!trialId || trial.textWriteAllowed(trialId, intent, s, productionVoiceBuildFingerprint()))).immediate();
        };
        phase = 'admission-connect';
        connection = await (options.nativePair?.connect ?? connectPairNativeTransport)({ scope: s.scope, artifacts: s.artifacts, policy, diagnostic: options.nativePair?.diagnostic, deadline: Math.min(now() + 90000, cap?.startBefore ?? Number.MAX_SAFE_INTEGER, cap?.expiresAt ?? Number.MAX_SAFE_INTEGER, trialDeadline), adapterBuildSha256: s.subject.adapterBuildSha256, observerBuildSha256: s.subject.observerBuildSha256, beforeWrite: (intent, proof) => Boolean(publishing && publishing.id === intent.id && proof.owner.ownerKey === intent.ownerKey && proof.owner.subjectKey === intent.subjectKey && proof.publicationKey === intent.publicationKey && proof.composerSha256 === intent.composer.sha256 && finalFence(intent)) });
        phase = 'admission-observe';
        const observed = await connection.observe();
        if (!observed.idle || !observed.frontendVerified || pairSubjectKey(observed.subject) !== pairSubjectKey(s.subject) || !await connection.empty())
            return held('native_pair_not_ready');
        phase = 'composer-work-proof';
        composerEvidence = captureComposer();
        if (!composerEvidence || !lifecycleClear() || capture().fingerprint !== work.fingerprint)
            return held('native_pair_changed');
        const proof = connection.publicationProof(composerEvidence.sha256), checkpoint = connection.checkpoint();
        const beforeClaim = store.getProfile();
        if (!beforeClaim.enabled || beforeClaim.last_error || beforeClaim.runtime_wake_uncertain || pairProfileFingerprint(beforeClaim) !== work.profileFingerprint || beforeClaim.runtime_last_wake_at !== work.previousTiming.at || beforeClaim.runtime_last_wake_request_id !== work.previousTiming.requestId || pairFingerprint(readPairSelection(db)) !== selectionFingerprint || !lifecycleClear() || capture().fingerprint !== work.fingerprint)
            return held('native_pair_changed');
        if (cap && (proof.owner.ownerKey !== cap.ownerKey || !cap.claim()))
            return held('native_pair_fixture_budget');
        const id = cap?.clientId ?? randomUUID(), prompt = policy.prompt(id), createdAt = now();
        const intent: PairIntent = { schemaVersion: 1, id, sessionUuid: p.session_uuid, machine: p.machine, launchId: p.launch_id, createdAt, subjectKey: pairSubjectKey(s.subject), ownerKey: proof.owner.ownerKey, publicationKey: proof.publicationKey, connectionAudit: proof.connection, selectorGeneration: s.generation, profileFingerprint: work.profileFingerprint, workFingerprint: work.fingerprint, workWatermarks: work.watermarks, composer: composerEvidence, prompt, promptSha256: '', promptPolicySha256: policy.fingerprint, checkpoint, previousTiming: work.previousTiming, requestId: work.requestId, allocationToken: cap?.token ?? null, state: 'reserved', queueId: null, itemId: null, turnId: null, completed: false, holdReason: null, bindingSha256: '' };
        intent.promptSha256 = pairDigest(prompt);
        intent.bindingSha256 = pairIntentBinding(intent);
        const ready = () => { if (!composerMatches())
            return false; const latest = readPairSelection(db), current = store.getProfile(), input = residentInputState(db); return !!latest?.enabled && latest.generation === s.generation && pairFingerprint(latest) === selectionFingerprint && !input.legacyWake && !input.steering && !input.pairPending && !input.pairConflict && current.enabled && !current.runtime_wake_uncertain && !current.last_error && pairProfileFingerprint(current) === work.profileFingerprint && current.runtime_last_wake_at === work.previousTiming.at && current.runtime_last_wake_request_id === work.previousTiming.requestId && lifecycleClear() && capture().fingerprint === work.fingerprint; };
        phase = 'intent-reservation';
        const claimed = db.transaction(() => { if (!ready())
            return false; installRecovery(db, intent, { schemaVersion: 1, selection: s as PairSelection, policy: cap ? 'synthetic-fixture' : 'resident', expiresAt: cap?.expiresAt ?? Number.MAX_SAFE_INTEGER, fixtureStoreFingerprint: cap?.stores.fingerprint ?? null }); if (!intents.reserve(intent, ready))
            return false; if (trialId && !trial.claimText(trialId, intent, s, productionVoiceBuildFingerprint()))
            fail(); store.patchProfile({ runtime_wake_uncertain: true, runtime_last_wake_at: new Date(createdAt).toISOString(), runtime_last_wake_request_id: intent.requestId }); return true; }).immediate();
        if (!claimed)
            return held('native_pair_changed');
        const reserved = intents.read()!;
        publishing = intents.beginWrite(reserved, () => composerMatches() && durableFence(reserved, 'reserved'));
        if (!publishing)
            return held('native_pair_pending');
        phase = 'possible-publication';
        try {
            const result = await connection.add(publishing, composerEvidence.sha256);
            intents.observe(publishing, result);
            return held('native_pair_accepted');
        }
        catch (error) {
            const current = intents.read();
            if (current?.id === intent.id && current.bindingSha256 === publishing.bindingSha256) {
                if (error instanceof PairNotWrittenError && intents.cancelNotWritten(current, error, () => profileMatches(store.getProfile(), current) && timingMatches(store.getProfile(), current), () => restore(current)))
                    return held('native_pair_not_written');
                intents.hold(current, 'add-result-unknown');
            }
            return held('native_pair_pending');
        }
    }
    catch {
        return { ...held('native_pair_unverified'), reason: phase };
    }
    finally {
        connection?.close();
        slots.delete(db);
    }
}
export async function drainResidentNativePairFixture(db: DB, options: PairRuntimeOptions): Promise<{
    state: 'held';
    rowDeleted?: boolean;
    executionCancelled: false;
    reason?: string;
}> {
    const cap = options.nativePair?.fixture, held = (reason: string) => ({ state: 'held' as const, executionCancelled: false as const, reason });
    if (!isPairFixtureCapability(cap) || !pairFixtureStoresMatch(cap.stores, db) || !cap.allowDelete || cap.caseName !== 'stop-drain' || cap.stores.testOnly && (!options.nativePair?.connect || options.nativePair.connect === connectPairNativeTransport))
        return held('explicit-drain-authority-required');
    const now = options.now ?? Date.now;
    if (now() >= cap.expiresAt || slots.has(db))
        return held('drain-window-unavailable');
    slots.add(db);
    let connection: PairNativeConnection | undefined, phase = 'selection';
    try {
        const store = new ResidentStore(db), intents = new PairIntentStore(db), intent = intents.read();
        if (!intent || options.machine !== intent.machine || options.machine !== store.getProfile().machine || intent.id !== cap.clientId || intent.allocationToken !== cap.token || intent.subjectKey !== cap.subjectKey || intent.ownerKey !== cap.ownerKey || store.getProfile().enabled || !profileMatches(store.getProfile(), intent) || residentInputState(db).pairConflict)
            return held('drain-input-unverified');
        const saved = readRecovery(db, intent);
        if (saved.policy !== 'synthetic-fixture' || saved.fixtureStoreFingerprint !== cap.stores.fingerprint || now() >= saved.expiresAt)
            return held('drain-recovery-unverified');
        const grantSha256 = pairFingerprint([cap.allocationId, cap.scheduleLedgerId, cap.caseName, cap.token, cap.subjectKey, cap.ownerKey, cap.expiresAt, 'one-explicit-delete']);
        const stopped = () => !store.getProfile().enabled && profileMatches(store.getProfile(), intent) && timingMatches(store.getProfile(), intent) && pairFixtureStoresMatch(cap.stores, db) && now() < cap.expiresAt && !residentInputState(db).pairConflict;
        phase = 'admission-connect';
        connection = await (options.nativePair?.connect ?? connectPairNativeTransport)({ scope: saved.selection.scope, artifacts: saved.selection.artifacts, policy: createPairPromptPolicy('synthetic-fixture'), deadline: Math.min(now() + 90000, saved.expiresAt), adapterBuildSha256: saved.selection.subject.adapterBuildSha256, observerBuildSha256: saved.selection.subject.observerBuildSha256, beforeWrite: () => false, beforeDelete: (candidate, proof, token) => db.transaction(() => {
                const current = intents.read(), claim = intents.deleteClaim(candidate.id);
                return stopped() && current?.id === candidate.id && current.bindingSha256 === candidate.bindingSha256 && current.state === 'held' && current.holdReason === 'explicit-drain' && proof.owner.ownerKey === candidate.ownerKey && proof.owner.subjectKey === candidate.subjectKey && proof.queueId === candidate.queueId && claim?.token === token && claim.state === 'claimed' && claim.binding === candidate.bindingSha256 && claim.grant_sha === grantSha256 && claim.queue_id === candidate.queueId;
            }).immediate() });
        const observed = await connection.readback(intent), current = intents.observe(intent, observed);
        if (!current || observed.state !== 'pending' || current.id !== intent.id || current.itemId)
            return held('no-verified-pending-row');
        const claim = intents.claimDelete(current, grantSha256, stopped);
        if (!claim)
            return held('delete-already-claimed-or-unverified');
        const pending = intents.hold(current, 'explicit-drain');
        if (!pending || pending.state !== 'held' || pending.holdReason !== 'explicit-drain')
            return held('input-changed-before-drain');
        const result = await connection.deleteKnownPending(pending, claim.token);
        if (result.reason && ['content-conflict', 'duplicate-client-id', 'queue-id-conflict'].includes(result.reason))
            intents.observe(pending, { state: 'held', reason: result.reason as 'content-conflict' });
        intents.finishDelete(pending.id, claim.token, result.rowDeleted === true ? 'removed' : result.rowDeleted === false ? 'absent' : result.reason === 'delete-not-written' ? 'not-written' : 'unknown');
        return result;
    }
    catch {
        return held('drain-outcome-unverified');
    }
    finally {
        connection?.close();
        slots.delete(db);
    }
}
