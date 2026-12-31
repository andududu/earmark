import type { DB } from "./db.js";
import { ResidentStore } from "./resident-store.js";
import { speechFirstProgressAt } from "./resident-speech-relay.js";
import { residentRequestRevision } from "./resident-replies.js";
export interface CallLatencyMarks {
    speechFinalAtClient: number | null;
    intakeAt: number | null;
    inboxReadAt: number | null;
    canonicalUserAt: number | null;
    modelReceiptAt: number | null;
    serverFirstItemAt: number | null;
    firstAudioAt: number | null;
}
export interface CallLatencyReport {
    marks: CallLatencyMarks;
    legs: {
        waitingForInboxRead: number | null;
        waitingForCanonicalReceipt: number | null;
        canonicalToFirstItem: number | null;
        residentToFirstItem: number | null;
        itemToAudioRequest: number | null;
        synthesis: number | null;
        serverTotal: number | null;
    };
    clientLegUnavailable: "different clocks";
    stage: "unknown" | "awaiting_intake" | "queued_for_idle_resident" | "resident_working" | "synthesising" | "complete";
    queuedBehindActiveWork: boolean;
}
const ms = (a: number | null, b: number | null) => a !== null && b !== null && b >= a ? b - a : null;
export function callLatencyReport(db: DB, utteranceId: string, observed: {
    speechFinalAtClient?: number | null;
    audioRequestedAt?: number | null;
    firstAudioAt?: number | null;
} = {}): CallLatencyReport {
    const marks: CallLatencyMarks = {
        speechFinalAtClient: Number.isSafeInteger(observed.speechFinalAtClient as number) ? observed.speechFinalAtClient! : null,
        intakeAt: null, inboxReadAt: null, canonicalUserAt: null, modelReceiptAt: null, serverFirstItemAt: null,
        firstAudioAt: Number.isSafeInteger(observed.firstAudioAt as number) ? observed.firstAudioAt! : null,
    };
    let answered = false, active = false;
    try {
        const row = db.prepare("SELECT request_id FROM resident_speech_utterances WHERE utterance_id=?")
            .get(utteranceId) as {
            request_id: number;
        } | undefined;
        if (row) {
            const store = new ResidentStore(db), request = store.request(row.request_id);
            if (request) {
                const created = Date.parse(request.created_at);
                marks.intakeAt = Number.isFinite(created) ? created : null;
                answered = request.status === "answered";
                const read = db.prepare("SELECT revision,read_at FROM resident_request_reads WHERE request_id=?")
                    .get(request.id) as {
                    revision: string;
                    read_at: number;
                } | undefined;
                const revision = residentRequestRevision(request);
                if (read && read.revision === revision && Number.isSafeInteger(read.read_at))
                    marks.inboxReadAt = read.read_at;
                try {
                    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_dispatch_receipts'").get()) {
                        const profile = store.getProfile();
                        const receipt = db.prepare(`SELECT r.native_at,r.read_at FROM resident_dispatch_receipts r
              JOIN resident_dispatch_work w ON w.dispatch_id=r.id
              WHERE w.kind='owner' AND w.ref_id=? AND w.revision=? AND r.machine=? AND r.session_uuid=?
                AND r.launch_id=? AND r.binding_sha256 IS NOT NULL AND r.native_state!='cancelled'
              ORDER BY r.created_at DESC LIMIT 1`)
                            .get(request.id, revision, profile.machine, profile.session_uuid, profile.launch_id) as {
                            native_at: number | null;
                            read_at: number | null;
                        } | undefined;
                        if (Number.isSafeInteger(receipt?.native_at as number))
                            marks.canonicalUserAt = receipt!.native_at;
                        if (Number.isSafeInteger(receipt?.read_at as number))
                            marks.modelReceiptAt = receipt!.read_at;
                    }
                }
                catch { }
                const answeredAt = answered && Number.isFinite(Date.parse(request.answered_at ?? ""))
                    ? Date.parse(request.answered_at!) : null;
                const progressAt = speechFirstProgressAt(db, request.id);
                const first = [answeredAt, progressAt].filter((n): n is number => n !== null);
                marks.serverFirstItemAt = first.length ? Math.min(...first) : null;
            }
        }
        active = Boolean(db.prepare(`SELECT 1 FROM meta WHERE k IN
      ('resident_wake_pending','resident_steering_pending','resident_native_pair_pending:v1') LIMIT 1`).get());
    }
    catch { }
    const audioRequestedAt = Number.isSafeInteger(observed.audioRequestedAt as number) ? observed.audioRequestedAt! : null;
    const received = marks.canonicalUserAt ?? marks.modelReceiptAt ?? marks.inboxReadAt;
    const legs = {
        waitingForInboxRead: ms(marks.intakeAt, marks.inboxReadAt),
        waitingForCanonicalReceipt: ms(marks.intakeAt, marks.canonicalUserAt ?? marks.modelReceiptAt),
        canonicalToFirstItem: ms(marks.canonicalUserAt ?? marks.modelReceiptAt, marks.serverFirstItemAt),
        residentToFirstItem: ms(marks.inboxReadAt, marks.serverFirstItemAt),
        itemToAudioRequest: ms(marks.serverFirstItemAt, audioRequestedAt),
        synthesis: ms(audioRequestedAt, marks.firstAudioAt),
        serverTotal: ms(marks.intakeAt, marks.firstAudioAt),
    };
    const stage: CallLatencyReport["stage"] = marks.firstAudioAt !== null ? "complete"
        : received !== null ? (answered ? "synthesising" : "resident_working")
            : marks.intakeAt !== null ? "queued_for_idle_resident"
                : "awaiting_intake";
    return { marks, legs, stage, clientLegUnavailable: "different clocks",
        queuedBehindActiveWork: active && received === null && marks.intakeAt !== null };
}
