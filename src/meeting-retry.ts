import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import type { RefusedRecording } from "./meeting-refusals.js";
export const MEETING_RETRY_MS = 3600000;
export const RETRY_PIECE_BYTES = 120 * 16000 * 2;
export const RETRY_PIECES = 6 * 3600 / 5;
export const RETRY_PROBLEMS = {
    invalid_audio: "The local audio is damaged or has an unsupported piece size. Keep a separate copy for manual recovery.",
    too_large: "The remaining recording is too large for this hub. Keep a separate copy for manual recovery.",
    incomplete_audio: "Some original audio pieces are no longer available. Keep the remaining files for manual recovery.",
    changed_audio: "The local audio changed after a retry began. Keep a separate copy for manual recovery.",
} as const;
export interface RecordingRetry {
    allowed: boolean;
    id?: string;
    attempt?: string;
    chunks?: number;
    uploaded?: boolean;
}
export class MeetingRetries {
    private epoch = randomUUID();
    private clocks = new Map<string, number>();
    constructor(private db: DB, private enabled: () => boolean, private maxBytes: () => number, private prepare: (r: RefusedRecording) => boolean, private mono = () => performance.now()) { }
    deferAfterLoss(r: RefusedRecording): void {
        const t = this.mono();
        if (Number.isFinite(t))
            this.clocks.set(`${r.machine}/${r.id}`, t);
        const enabled = this.enabled() ? 1 : 0;
        this.db.prepare("UPDATE meeting_refusals SET retry_epoch=?,retry_enabled=?,retry_remaining_ms=? WHERE machine=? AND id=?")
            .run(this.epoch, enabled, MEETING_RETRY_MS, r.machine, r.id);
        Object.assign(r, { retry_epoch: this.epoch, retry_enabled: enabled, retry_remaining_ms: MEETING_RETRY_MS });
    }
    consider(r: RefusedRecording, b: Record<string, unknown>): RecordingRetry {
        if (r.retry_removed || r.choice === "delete" || r.choice === "retry" || (r.choice === "pending" && r.remaining_ms <= 0))
            return { allowed: false };
        if (r.retry_uploaded)
            return { allowed: false, uploaded: true, id: r.retry_id ?? undefined };
        if (r.retry_error)
            return { allowed: false };
        const problem = typeof b.retry_error === "string" && Object.hasOwn(RETRY_PROBLEMS, b.retry_error) ? b.retry_error as keyof typeof RETRY_PROBLEMS
            : Number.isSafeInteger(b.retry_bytes) && Number(b.retry_bytes) > this.maxBytes() ? "too_large" : null;
        if (problem) {
            this.db.prepare("UPDATE meeting_refusals SET retry_error=? WHERE machine=? AND id=?").run(RETRY_PROBLEMS[problem], r.machine, r.id);
            return { allowed: false };
        }
        const key = `${r.machine}/${r.id}`, t = this.mono(), last = this.clocks.get(key);
        if (Number.isFinite(t))
            this.clocks.set(key, last === undefined ? t : Math.max(last, t));
        const elapsed = last === undefined || !Number.isFinite(t) ? 0 : Math.max(0, t - last);
        const left = Math.max(0, r.retry_remaining_ms - elapsed);
        const enabled = this.enabled();
        this.db.prepare("UPDATE meeting_refusals SET retry_remaining_ms=?,retry_enabled=? WHERE machine=? AND id=?").run(left, enabled ? 1 : 0, r.machine, r.id);
        if (r.retry_epoch === "new" && b.kept !== true && !b.retry_id) {
            this.db.prepare("UPDATE meeting_refusals SET retry_epoch=?,retry_remaining_ms=? WHERE machine=? AND id=?").run(this.epoch, MEETING_RETRY_MS, r.machine, r.id);
            return { allowed: false };
        }
        if (!enabled || b.retry_protocol !== 1 || !Number.isSafeInteger(b.retry_bytes) || Number(b.retry_bytes) <= 0 || !Number.isSafeInteger(b.retry_chunks) || Number(b.retry_chunks) < 1 || Number(b.retry_chunks) > RETRY_PIECES)
            return { allowed: false };
        const continuing = typeof b.retry_attempt === "string" && b.retry_attempt === r.retry_attempt && r.retry_epoch === this.epoch && left > 0;
        if (!continuing && r.retry_epoch === this.epoch && r.retry_enabled && left > 0)
            return { allowed: false };
        if (!r.retry_id) {
            const proposed = typeof b.retry_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(b.retry_id) ? b.retry_id : randomUUID();
            this.db.prepare("UPDATE meeting_refusals SET retry_id=? WHERE machine=? AND id=?").run(proposed, r.machine, r.id);
            r.retry_id = proposed;
        }
        const attempt = continuing ? r.retry_attempt! : randomUUID();
        if (!continuing)
            this.db.prepare("UPDATE meeting_refusals SET retry_epoch=?,retry_attempt=?,retry_remaining_ms=? WHERE machine=? AND id=?")
                .run(this.epoch, attempt, MEETING_RETRY_MS, r.machine, r.id);
        if (!this.prepare(r))
            return { allowed: false };
        const target = this.db.prepare("SELECT chunks FROM meetings WHERE id=?").get(r.retry_id) as {
            chunks: number;
        };
        return { allowed: true, id: r.retry_id, attempt, chunks: Math.max(target.chunks, Number(b.retry_chunks)) };
    }
}
