import type { DB } from "./db.js";
import { speechLeaseHeld } from "./resident-speech-relay.js";
export const CALL_VOICE_HANDLE = "call-voice";
export function ensureAskSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS call_agent_asks (
    id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, call_principal TEXT NOT NULL, call_client TEXT NOT NULL, call_generation INTEGER NOT NULL,
    handle TEXT NOT NULL, sender_machine TEXT NOT NULL, dm_id INTEGER NOT NULL, turn_message_id INTEGER NOT NULL, asked_at INTEGER NOT NULL,
    answer_message_id INTEGER, answered_at INTEGER, delivered_message_id INTEGER, no_answer_noted_at INTEGER,
    UNIQUE(request_id, handle))`);
}
export type CallLease = {
    principal: string;
    clientInstanceId: string;
    generation: number;
};
export function callLeaseLive(db: DB, call: CallLease, now = Date.now()): boolean {
    try {
        return speechLeaseHeld(db, call.principal, call.clientInstanceId, call.generation, now);
    }
    catch {
        return false;
    }
}
export class CallVoiceIdentityError extends Error {
}
const DISPLAY = "Call voice", PURPOSE = "Relays the owner's spoken questions from a live call to the agent they named";
const LEGACY_PURPOSE = "Relays Owner's spoken questions from a live call to the agent they named";
export function callVoiceIdentityOk(db: DB, machine: string): boolean {
    const row = db.prepare("SELECT handle, machine, external, display_name, purpose FROM ledger_agents WHERE handle=? COLLATE NOCASE").get(CALL_VOICE_HANDLE) as {
        handle: string;
        machine: string | null;
        external: number | null;
        display_name: string | null;
        purpose: string | null;
    } | undefined;
    return !!row && row.handle === CALL_VOICE_HANDLE && row.external === 0 && row.machine === machine && row.display_name === DISPLAY && (row.purpose === PURPOSE || row.purpose === LEGACY_PURPOSE);
}
export function ensureCallVoiceAgent(db: DB, machine: string): void {
    const now = new Date().toISOString();
    const existing = db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? COLLATE NOCASE").get(CALL_VOICE_HANDLE);
    if (!existing) {
        db.prepare(`INSERT INTO ledger_agents(handle, machine, external, registered_at, last_seen, display_name, purpose) VALUES (?,?,0,?,?,?,?)`)
            .run(CALL_VOICE_HANDLE, machine, now, now, DISPLAY, PURPOSE);
        return;
    }
    if (!callVoiceIdentityOk(db, machine)) {
        console.warn("[call-voice] refused: the call-voice handle is registered to another identity; nothing sent");
        throw new CallVoiceIdentityError("The call-voice handle is registered to another identity.");
    }
    db.prepare("UPDATE ledger_agents SET last_seen=? WHERE handle=? COLLATE NOCASE").run(now, CALL_VOICE_HANDLE);
}
