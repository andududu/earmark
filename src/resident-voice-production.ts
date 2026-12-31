import { FIRST_CALL_TRIAL_ENABLED, type CallTrialAccess } from './resident-call-trial.js';
import type { DB } from './db.js';
import { ResidentVoiceNativeAdapter } from './resident-voice-native.js';
import { unavailableVoiceAdapter, type ResidentVoiceAdapter, type VoiceBinding, type VoiceFence } from './resident-voice.js';
import { voicePairBinding, voicePairFenceKey, voicePairSelectionKey, type VoicePairHold, type VoicePairSelection, type VoiceSelectedPairPort } from './resident-voice-selected-pair.js';
import { PRODUCTION_VOICE_ENABLED, connectProductionVoice, productionVoiceQualificationMatches, type ProductionVoiceConnection, type ProductionVoiceQualification, type VoiceConnectionAuthority, productionVoiceBuildFingerprint } from './resident-voice-production-transport.js';
export const VOICE_PRODUCTION_QUALIFICATION_KEY = 'resident_voice_production_qualification:v1';
export function readProductionVoiceQualification(db: DB): ProductionVoiceQualification | undefined {
    try {
        const row = db.prepare('SELECT v FROM meta WHERE k=?').get(VOICE_PRODUCTION_QUALIFICATION_KEY) as {
            v: unknown;
        } | undefined;
        if (typeof row?.v !== 'string' || Buffer.byteLength(row.v) > 4096)
            return undefined;
        const value = JSON.parse(row.v);
        if (!value || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'capabilities,evidenceSha256,kind,pairSubjectKey,selectionKey,voiceBuildSha256' || value.kind !== 'production-resident-voice' || value.capabilities !== 'idle-start-own-backing-work' || ![value.selectionKey, value.pairSubjectKey, value.voiceBuildSha256, value.evidenceSha256].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)))
            return undefined;
        return Object.freeze(value);
    }
    catch {
        return undefined;
    }
}
export interface ProductionVoiceOptions {
    pair?: VoiceSelectedPairPort;
    trial?: CallTrialAccess;
    qualification?: () => ProductionVoiceQualification | undefined;
    onTranscriptItem?: (fence: VoiceFence, itemId: string) => void;
}
export interface ProductionVoiceRuntime {
    adapter: ResidentVoiceAdapter;
    binding: () => VoiceBinding | null;
}
type Connect = (hold: VoicePairHold, port: VoiceSelectedPairPort, qualification: VoiceConnectionAuthority) => Promise<ProductionVoiceConnection>;
const immutable = <T>(v: T): T => { if (v && typeof v === 'object') {
    Object.values(v).forEach(immutable);
    Object.freeze(v);
} return v; };
const sameBinding = (a: VoiceBinding, b: VoiceBinding) => a.sessionUuid === b.sessionUuid && a.nativePid === b.nativePid && a.processStartedAt === b.processStartedAt && a.residentGeneration === b.residentGeneration;
function runtime(options: ProductionVoiceOptions, connect: Connect, test = false): ProductionVoiceRuntime {
    const port = options.pair!;
    interface Current {
        authority: VoiceConnectionAuthority;
        hold: VoicePairHold;
        connection?: ProductionVoiceConnection;
        native?: ResidentVoiceNativeAdapter;
        cancelled: boolean;
        opening: boolean;
        closed: boolean;
        uncertain: boolean;
    }
    let current: Current | undefined;
    const selection = (): {
        selected: VoicePairSelection;
        qualification: VoiceConnectionAuthority;
    } | null => {
        try {
            const gate = PRODUCTION_VOICE_ENABLED || test;
            const q = gate ? options.qualification?.() : undefined;
            const production = gate && q;
            const trialStatus = (FIRST_CALL_TRIAL_ENABLED || test) ? options.trial?.inspect() : null;
            const possibleTrial = trialStatus?.grant && !trialStatus.expired && !trialStatus.revoked && !trialStatus.voiceClaim;
            if (!production && !possibleTrial)
                return null;
            const s = port.snapshot();
            if (!s || !s.admissionEligible)
                return null;
            if (production && productionVoiceQualificationMatches(q, voicePairSelectionKey(s), s.pairSubjectKey))
                return { selected: immutable(structuredClone(s)), qualification: immutable(structuredClone(q!)) };
            const trial = options.trial?.voice(s, productionVoiceBuildFingerprint());
            return trial?.available() ? { selected: immutable(structuredClone(s)), qualification: trial } : null;
        }
        catch {
            return null;
        }
    };
    const ongoing = () => { try {
        return !!current && !current.closed && !current.cancelled && !current.uncertain && (current.authority.kind !== 'operator-first-trial' || current.authority.available(current.hold.fence)) && port.continue(current.hold) && (current.native?.available ?? true);
    }
    catch {
        return false;
    } };
    const binding = () => { if (current && !current.closed)
        return ongoing() ? voicePairBinding(current.hold.selection) : null; const s = selection(); return s ? voicePairBinding(s.selected) : null; };
    const matches = (f: VoiceFence) => !!current && voicePairFenceKey(current.hold.fence) === voicePairFenceKey(f);
    const quarantine = (c: Current) => { c.uncertain = true; try {
        port.quarantine(c.hold);
    }
    catch { } };
    const release = (c: Current, proof: 'certified-closed' | 'never-written') => {
        if (c.closed)
            return true;
        try {
            if (proof === 'certified-closed' && c.authority.kind === 'operator-first-trial' && !c.authority.certifyClosed(c.hold.fence)) {
                quarantine(c);
                return false;
            }
            if (!port.release(c.hold, proof)) {
                quarantine(c);
                return false;
            }
        }
        catch {
            quarantine(c);
            return false;
        }
        c.closed = true;
        c.native?.dispose();
        c.connection?.close();
        return true;
    };
    const adapter: ResidentVoiceAdapter = { unavailableReason: unavailableVoiceAdapter.unavailableReason,
        get available() { return current && !current.closed ? ongoing() : selection() !== null; },
        async start(input) {
            if (current && !current.closed)
                throw Error('A production voice hold already exists.');
            const candidate = selection();
            if (!candidate || !sameBinding(input.binding, voicePairBinding(candidate.selected)))
                throw Error('Selected voice owner changed.');
            const key = voicePairSelectionKey(candidate.selected), fence: VoiceFence = { callId: input.callId, generation: input.generation, binding: { ...input.binding } }, hold = port.admit(fence, key);
            if (!hold)
                throw Error('Production voice admission is unavailable.');
            const c: Current = { authority: candidate.qualification, hold: immutable(structuredClone(hold)), cancelled: false, opening: true, closed: false, uncertain: false };
            current = c;
            try {
                if (voicePairFenceKey(hold.fence) !== voicePairFenceKey(input) || voicePairSelectionKey(hold.selection) !== key || !port.continue(c.hold))
                    throw Error('Voice reservation changed.');
                const connection = await connect(c.hold, port, candidate.qualification);
                c.connection = connection;
                c.opening = false;
                if (c.cancelled || !port.continue(c.hold)) {
                    connection.close();
                    if (!connection.startWriteAttempted())
                        release(c, 'never-written');
                    throw Error('Voice start was cancelled.');
                }
                c.native = new ResidentVoiceNativeAdapter({ transport: connection.transport, subject: { ...c.hold.selection.subject, residentGeneration: key }, acceptance: connection.acceptance, onTranscriptItem: options.onTranscriptItem });
                return await c.native.start(input);
            }
            catch {
                c.opening = false;
                if (!c.connection?.startWriteAttempted())
                    release(c, 'never-written');
                else
                    quarantine(c);
                throw Error('Production voice startup is uncertain or unavailable.');
            }
        },
        async stop(input) {
            if (!matches(input))
                return 'unknown';
            const c = current!;
            if (c.closed)
                return 'closed';
            c.cancelled = true;
            if (c.opening) {
                quarantine(c);
                return 'unknown';
            }
            if (!c.connection?.startWriteAttempted())
                return release(c, 'never-written') ? 'closed' : 'unknown';
            if (!c.native) {
                quarantine(c);
                return 'unknown';
            }
            const outcome = await c.native.stop(input);
            if (outcome === 'closed')
                return release(c, 'certified-closed') ? 'closed' : 'unknown';
            quarantine(c);
            return 'unknown';
        },
        async inspect(input) {
            if (!matches(input))
                return 'unknown';
            const c = current!;
            if (c.closed)
                return 'closed';
            if (c.opening || !c.native)
                return 'unknown';
            const state = await c.native.inspect(input);
            if (state === 'closed')
                return release(c, c.connection?.startWriteAttempted() ? 'certified-closed' : 'never-written') ? 'closed' : 'unknown';
            if (c.uncertain || !ongoing())
                return 'unknown';
            return state;
        } };
    return { adapter, binding };
}
export function createProductionVoice(options: ProductionVoiceOptions = {}): ProductionVoiceRuntime {
    if ((!PRODUCTION_VOICE_ENABLED && !FIRST_CALL_TRIAL_ENABLED) || !options.pair)
        return { adapter: unavailableVoiceAdapter, binding: () => null };
    return runtime(options, connectProductionVoice);
}
export function _productionVoiceForTest(options: ProductionVoiceOptions & {
    pair: VoiceSelectedPairPort;
}, connect: Connect) { return runtime(options, connect, true); }
