import { ResidentStore } from './resident-store.js';
import { unreadResidentOwnerRequests } from './resident-wake-work.js';
import type { DB } from './db.js';
import { pairFingerprint, pairSubjectKey, type PairIntent } from './resident-native-pair-state.js';
import type { PairSelection } from './resident-native-pair-runtime.js';
import { voicePairSelectionKey, voicePairFenceKey, type VoicePairSelection } from './resident-voice-selected-pair.js';
import type { VoiceFence } from './resident-voice.js';
export const FIRST_CALL_TRIAL_ENABLED = true;
export interface CallTrialGrant {
    schemaVersion: 1;
    kind: 'operator-call-resident-first-trial';
    id: string;
    sessionUuid: string;
    selectionKey: string;
    pairSelectionSha256: string;
    ownerKey: string;
    pairSubjectKey: string;
    voiceBuildSha256: string;
    pairBuildSha256: string;
    planSha256: string;
    authorization: {
        ledgerId: number;
        sha256: string;
    };
    issuedAt: number;
    expiresAt: number;
}
export interface TrialVoiceAuthority {
    kind: 'operator-first-trial';
    grant: Readonly<CallTrialGrant>;
    available(fence?: VoiceFence): boolean;
    claimStart(fence: VoiceFence): boolean;
    certifyClosed(fence: VoiceFence): boolean;
}
interface Row {
    id: string;
    record: string;
    revoked: number;
    voice_call_id: string | null;
    voice_generation: number | null;
    voice_closed: number;
    text_id: string | null;
    text_binding: string | null;
}
const TABLE = 'resident_call_trial';
const sha = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const exact = (v: any, keys: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === keys.split(',').sort().join(',');
function validate(v: any): v is CallTrialGrant {
    return exact(v, 'schemaVersion,kind,id,sessionUuid,selectionKey,pairSelectionSha256,ownerKey,pairSubjectKey,voiceBuildSha256,pairBuildSha256,planSha256,authorization,issuedAt,expiresAt') && v.schemaVersion === 1 && v.kind === 'operator-call-resident-first-trial' && uuid(v.id) && uuid(v.sessionUuid) && [v.selectionKey, v.pairSelectionSha256, v.ownerKey, v.pairSubjectKey, v.voiceBuildSha256, v.pairBuildSha256, v.planSha256].every(sha) && exact(v.authorization, 'ledgerId,sha256') && Number.isSafeInteger(v.authorization.ledgerId) && v.authorization.ledgerId > 0 && sha(v.authorization.sha256) && Number.isSafeInteger(v.issuedAt) && Number.isSafeInteger(v.expiresAt) && v.expiresAt > v.issuedAt && v.expiresAt - v.issuedAt <= 30 * 60000;
}
export function callTrialSelectionMatches(g: CallTrialGrant, s: Readonly<PairSelection>): boolean {
    return g.sessionUuid === s.scope.sessionUuid && g.pairSelectionSha256 === pairFingerprint(s) && g.pairSubjectKey === pairSubjectKey(s.subject) && g.pairBuildSha256 === s.subject.adapterBuildSha256;
}
function access(db: DB, enabled: boolean, now: () => number) {
    const schema = () => db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(id TEXT PRIMARY KEY,record TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,voice_call_id TEXT,voice_generation INTEGER,voice_closed INTEGER NOT NULL DEFAULT 0,text_id TEXT,text_binding TEXT);CREATE UNIQUE INDEX IF NOT EXISTS resident_call_trial_one ON ${TABLE}((1)) WHERE revoked=0;`);
    const row = (id?: string): Row | null => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE))
            return null;
        const rows = db.prepare(`SELECT * FROM ${TABLE} LIMIT 101`).all() as Row[];
        if (rows.length > 100)
            throw Error('Trial history needs inspection.');
        for (const r of rows) {
            if (typeof r.record !== 'string' || r.record.length > 8192)
                throw Error('Trial record is unverified.');
            let g: any;
            try {
                g = JSON.parse(r.record);
            }
            catch {
                throw Error('Trial record is unverified.');
            }
            if (!validate(g) || g.id !== r.id || ![0, 1].includes(r.revoked) || ![0, 1].includes(r.voice_closed) ||
                (r.voice_call_id === null) !== (r.voice_generation === null) || r.voice_call_id !== null && (!uuid(r.voice_call_id) || !Number.isSafeInteger(r.voice_generation) || (r.voice_generation as number) < 1) ||
                r.voice_closed === 1 && r.voice_call_id === null || (r.text_id === null) !== (r.text_binding === null) || r.text_id !== null && (!uuid(r.text_id) || !sha(r.text_binding) || r.voice_closed !== 1))
                throw Error('Trial claims are unverified.');
        }
        const matches = rows.filter(r => id ? r.id === id : r.revoked === 0);
        if (matches.length > 1)
            throw Error('Trial selection is ambiguous.');
        return matches[0] ?? null;
    };
    const grant = (r: Row | null): CallTrialGrant | null => { try {
        if (!r || r.record.length > 8192)
            return null;
        const g = JSON.parse(r.record);
        return validate(g) && g.id === r.id ? g : null;
    }
    catch {
        return null;
    } };
    const current = (r: Row | null, g: CallTrialGrant) => !!r && r.record === JSON.stringify(g) && !r.revoked && now() >= g.issuedAt && now() < g.expiresAt;
    const selected = (g: CallTrialGrant) => { try {
        const v = db.prepare("SELECT v FROM meta WHERE k='resident_native_pair_selection:v1'").get() as {
            v: string;
        } | undefined;
        return !!v && g.pairSelectionSha256 === pairFingerprint(JSON.parse(v.v));
    }
    catch {
        return false;
    } };
    const heldVoice = (f: VoiceFence) => { const r = db.prepare("SELECT id,generation,binding_json,phase,expires,connect_deadline FROM resident_voice_calls WHERE id=?").get(f.callId) as any; return !!r && r.generation === f.generation && r.phase === 'preparing' && r.expires > now() && r.connect_deadline > now() && voicePairFenceKey({ callId: r.id, generation: r.generation, binding: JSON.parse(r.binding_json) }) === voicePairFenceKey(f); };
    const closed = (r: Row) => { try {
        return !!r.voice_call_id && !!r.voice_closed && !!db.prepare("SELECT 1 FROM resident_voice_calls WHERE id=? AND generation=? AND phase='closed'").get(r.voice_call_id, r.voice_generation) && !db.prepare("SELECT 1 FROM meta WHERE k='resident_native_pair_voice:v1'").get();
    }
    catch {
        return false;
    } };
    return {
        enabled,
        inspect(id?: string) { const r = row(id), g = grant(r); return { enabled, grant: g, revoked: !!r?.revoked, expired: !!g && now() >= g.expiresAt, voiceClaim: r?.voice_call_id ? { callId: r.voice_call_id, generation: r.voice_generation, certifiedClosed: !!r.voice_closed } : null, textClaim: r?.text_id ?? null }; },
        install(g: CallTrialGrant, s: Readonly<PairSelection>, voice: VoicePairSelection, build: string) {
            if (!enabled || !validate(g) || g.issuedAt > now() || g.expiresAt <= now() || g.voiceBuildSha256 !== build || !callTrialSelectionMatches(g, s) || g.selectionKey !== voicePairSelectionKey(voice) || g.ownerKey !== voice.ownerKey)
                throw Error('Trial scope is unverified.');
            schema();
            db.transaction(() => {
                if (g.issuedAt > now() || g.expiresAt <= now() || row() || !selected(g) || db.prepare("SELECT 1 FROM resident_voice_calls WHERE phase IS NOT 'closed'").get() || db.prepare("SELECT 1 FROM meta WHERE k IN ('resident_native_pair_voice:v1','resident_native_pair_pending:v1','resident_native_pair_conflict:v1','resident_native_lifecycle:v1','resident_wake_pending','resident_steering_pending')").get() || unreadResidentOwnerRequests(db, new ResidentStore(db).getProfile(), 1).length)
                    throw Error('Trial admission is held.');
                db.prepare(`INSERT INTO ${TABLE}(id,record) VALUES(?,?)`).run(g.id, JSON.stringify(g));
            }).immediate();
        },
        revoke(id: string) { if (!uuid(id))
            throw Error('Invalid trial identifier.'); db.transaction(() => { const r = row(id); if (!r)
            throw Error('Unknown trial.'); db.prepare(`UPDATE ${TABLE} SET revoked=1 WHERE id=?`).run(id); }).immediate(); },
        voice(s: VoicePairSelection, build: string): TrialVoiceAuthority | undefined {
            if (!enabled)
                return;
            const r = row(), g = grant(r);
            if (!g || !current(r, g) || !selected(g) || g.voiceBuildSha256 !== build || g.selectionKey !== voicePairSelectionKey(s) || g.ownerKey !== s.ownerKey || g.pairSubjectKey !== s.pairSubjectKey)
                return;
            const matches = (r: Row | null, f?: VoiceFence) => !!r && (!r.voice_call_id || !!f && r.voice_call_id === f.callId && r.voice_generation === f.generation);
            return { kind: 'operator-first-trial', grant: Object.freeze({ ...g, authorization: Object.freeze({ ...g.authorization }) }),
                available: f => { const r = row(g.id); return current(r, g) && selected(g) && matches(r, f) && (!f || g.selectionKey === f.binding.residentGeneration); },
                claimStart: f => db.transaction(() => { const r = row(g.id); if (!current(r, g) || !r || r.voice_call_id || !selected(g) || g.selectionKey !== f.binding.residentGeneration || !heldVoice(f))
                    return false; return db.prepare(`UPDATE ${TABLE} SET voice_call_id=?,voice_generation=? WHERE id=? AND voice_call_id IS NULL AND revoked=0`).run(f.callId, f.generation, g.id).changes === 1; }).immediate(),
                certifyClosed: f => db.transaction(() => { const r = row(g.id); if (!r || r.record !== JSON.stringify(g) || r.voice_call_id !== f.callId || r.voice_generation !== f.generation || f.binding.residentGeneration !== g.selectionKey)
                    return false; return db.prepare(`UPDATE ${TABLE} SET voice_closed=1 WHERE id=?`).run(g.id).changes === 1; }).immediate(),
            };
        },
        text(s: Readonly<PairSelection>, build: string): Readonly<CallTrialGrant> | null {
            if (!enabled)
                return null;
            const r = row(), g = grant(r);
            return g && r && current(r, g) && closed(r) && !r.text_id && unreadResidentOwnerRequests(db, new ResidentStore(db).getProfile(), 1).length > 0 && g.voiceBuildSha256 === build && callTrialSelectionMatches(g, s) ? Object.freeze(g) : null;
        },
        claimText(id: string, intent: Readonly<PairIntent>, s: Readonly<PairSelection>, build: string): boolean {
            return db.transaction(() => { if (!enabled)
                return false; const r = row(id), g = grant(r); if (!r || !g || !current(r, g) || !closed(r) || r.text_id || unreadResidentOwnerRequests(db, new ResidentStore(db).getProfile(), 1).length === 0 || g.voiceBuildSha256 !== build || !callTrialSelectionMatches(g, s) || intent.ownerKey !== g.ownerKey || intent.sessionUuid !== g.sessionUuid)
                return false; return db.prepare(`UPDATE ${TABLE} SET text_id=?,text_binding=? WHERE id=? AND text_id IS NULL AND revoked=0`).run(intent.id, intent.bindingSha256, id).changes === 1; }).immediate();
        },
        textWriteAllowed(id: string, intent: Readonly<PairIntent>, s: Readonly<PairSelection>, build: string): boolean { const r = row(id), g = grant(r); return enabled && !!r && !!g && current(r, g) && closed(r) && r.text_id === intent.id && r.text_binding === intent.bindingSha256 && intent.ownerKey === g.ownerKey && g.voiceBuildSha256 === build && callTrialSelectionMatches(g, s); },
    };
}
export type CallTrialAccess = ReturnType<typeof access>;
export const createCallTrialAccess = (db: DB) => access(db, FIRST_CALL_TRIAL_ENABLED, Date.now);
export const _callTrialAccessForTest = (db: DB, now: () => number) => access(db, true, now);
