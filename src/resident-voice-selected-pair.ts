import { voiceHash, voiceUuid, type VoiceBinding, type VoiceFence } from './resident-voice.js';
import { voiceNativeSubjectFingerprint, type VoiceNativeSubject } from './resident-voice-native.js';
export interface VoicePairSelection {
    schemaVersion: 1;
    machine: string;
    cwd: string;
    selectionGeneration: string;
    profileFingerprint: string;
    pairSubjectKey: string;
    ownerKey: string;
    frontendKey: string;
    settings: Readonly<{
        model: string;
        provider: string;
        effort: string;
        approval: string;
        sandbox: string;
    }>;
    subject: Readonly<VoiceNativeSubject>;
    admissionEligible: boolean;
}
export interface VoicePairHold {
    readonly fence: VoiceFence;
    readonly selection: VoicePairSelection;
    readonly reservationId: string;
}
export type VoicePairReleaseProof = 'certified-closed' | 'never-written';
export interface VoiceSelectedPairPort {
    snapshot(): VoicePairSelection | null;
    admit(fence: VoiceFence, selectionKey: string): VoicePairHold | null;
    continue(hold: VoicePairHold): boolean;
    ownerProof(hold: VoicePairHold, connectedFd?: number): boolean;
    startWrite(hold: VoicePairHold): boolean;
    quarantine(hold: VoicePairHold): void;
    release(hold: VoicePairHold, proof: VoicePairReleaseProof): boolean;
}
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const text = (s: unknown, max = 256): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\x00-\x1f\x7f]/.test(s);
export function voicePairSelectionKey(s: VoicePairSelection): string {
    voiceUuid(s.subject.sessionUuid);
    const n = s.subject;
    if (s.schemaVersion !== 1 || !text(s.machine) || !text(s.cwd, 4096) || !s.cwd.startsWith('/') || !text(s.selectionGeneration) ||
        ![s.profileFingerprint, s.pairSubjectKey, s.ownerKey, s.frontendKey].every(sha) ||
        !Object.values(s.settings).every(v => text(v)) || Object.keys(s.settings).sort().join(',') !== 'approval,effort,model,provider,sandbox' ||
        typeof s.admissionEligible !== 'boolean' || n.ownerMode !== 'dedicated-app-server' || n.nativePid !== n.serverPid || n.processStartedAt !== n.serverStartedAt ||
        !Number.isSafeInteger(n.serverPid) || n.serverPid <= 1 || !Number.isSafeInteger(n.serverStartedAt) || n.serverStartedAt <= 0 ||
        !sha(n.executableSha256) || !sha(n.settingsFingerprint) || !text(n.socketPath, 4096) || !n.socketPath.startsWith('/') ||
        !Number.isSafeInteger(n.socketDevice) || n.socketDevice < 0 || !Number.isSafeInteger(n.socketInode) || n.socketInode <= 0 || !Number.isSafeInteger(n.socketUid) || n.socketUid < 0 || !sha(n.residentGeneration))
        throw Error('Selected voice owner is unverified.');
    return voiceHash(JSON.stringify([s.machine, s.cwd, s.selectionGeneration, s.profileFingerprint, s.pairSubjectKey, s.ownerKey, s.frontendKey,
        s.settings.model, s.settings.provider, s.settings.effort, s.settings.approval, s.settings.sandbox, voiceNativeSubjectFingerprint({ ...n, residentGeneration: "selected-pair" })]));
}
export function voicePairBinding(s: VoicePairSelection): VoiceBinding {
    voicePairSelectionKey(s);
    return { sessionUuid: s.subject.sessionUuid, nativePid: s.subject.serverPid, processStartedAt: s.subject.serverStartedAt, residentGeneration: voicePairSelectionKey(s) };
}
export const voicePairFenceKey = (f: VoiceFence) => JSON.stringify([f.callId, f.generation, f.binding.sessionUuid, f.binding.nativePid, f.binding.processStartedAt, f.binding.residentGeneration]);
