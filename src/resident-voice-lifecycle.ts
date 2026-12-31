import type { DB } from './db.js';
import { voiceUuid, type VoicePhase } from './resident-voice.js';
export type ResidentVoiceLifecycleSnapshot = {
    state: 'none';
    call: null;
} | {
    state: 'held';
    call: {
        callId: string;
        generation: number;
        phase: Exclude<VoicePhase, 'closed'>;
        residentGeneration: string;
    };
} | {
    state: 'unknown';
    call: null;
};
export function readResidentVoiceLifecycle(db: DB): ResidentVoiceLifecycleSnapshot {
    try {
        const rows = db.prepare("SELECT id,generation,phase,binding_json FROM resident_voice_calls WHERE phase IS NOT 'closed' LIMIT 2").all() as {
            id: string;
            generation: number;
            phase: Exclude<VoicePhase, 'closed'>;
            binding_json: string;
        }[];
        if (rows.length === 0)
            return { state: 'none', call: null };
        if (rows.length !== 1)
            return { state: 'unknown', call: null };
        const row = rows[0];
        voiceUuid(row.id);
        const binding = JSON.parse(row.binding_json);
        if (!Number.isSafeInteger(row.generation) || row.generation < 1 || !['preparing', 'active', 'ending', 'needs_reconcile'].includes(row.phase) || typeof binding?.residentGeneration !== 'string' || !binding.residentGeneration || binding.residentGeneration.length > 256 || /[\x00-\x1f\x7f]/.test(binding.residentGeneration))
            return { state: 'unknown', call: null };
        return { state: 'held', call: { callId: row.id, generation: row.generation, phase: row.phase, residentGeneration: binding.residentGeneration } };
    }
    catch {
        return { state: 'unknown', call: null };
    }
}
