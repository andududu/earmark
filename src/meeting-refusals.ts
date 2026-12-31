import type { DB } from "./db.js";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const REFUSAL_GRACE_MS = 7 * 86400000;
export const REFUSAL_UNSEEN_MS = 30 * 86400000;
export interface RefusedRecording {
    machine: string;
    id: string;
    recorded_at: string;
    duration_ms: number;
    location: string;
    partial_only: number;
    refused_at: string | null;
    visible_at: string | null;
    delete_after: string | null;
    remaining_ms: number;
    retry_transcribed?: boolean;
    retry_removed: number;
    retry_missing: number;
    retry_loss_id: string | null;
    retry_loss_seen: number;
    retry_accepted: number;
    retry_uploaded_at: string | null;
    retry_id: string | null;
    retry_attempt: string | null;
    retry_epoch: string | null;
    retry_remaining_ms: number;
    retry_enabled: number;
    retry_error: string | null;
    retry_uploaded: number;
    choice: "pending" | "keep" | "delete" | "retry";
    applied: number;
    delete_reason: string | null;
}
export class MeetingRefusals {
    private clocks = new Map<string, number>();
    constructor(private db: DB, private now = Date.now, private mono = () => performance.now(), private canRetry?: (machine: string, id: string) => boolean, private refresh?: (r: RefusedRecording) => void, private ownerDelete?: (r: RefusedRecording) => void) {
        db.exec(`CREATE TABLE IF NOT EXISTS meeting_refusals (
      machine TEXT NOT NULL, id TEXT NOT NULL, recorded_at TEXT NOT NULL, duration_ms INTEGER NOT NULL,
      location TEXT NOT NULL, partial_only INTEGER NOT NULL DEFAULT 0, refused_at TEXT, visible_at TEXT, delete_after TEXT, remaining_ms REAL NOT NULL,
      choice TEXT NOT NULL DEFAULT 'pending', delete_reason TEXT, applied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(machine,id))`);
        if (!(db.prepare("PRAGMA table_info(meeting_refusals)").all() as {
            name: string;
        }[]).some(c => c.name === "refused_at")) {
            db.exec("ALTER TABLE meeting_refusals ADD COLUMN refused_at TEXT");
        }
        const fields = db.prepare("PRAGMA table_info(meeting_refusals)").all() as {
            name: string;
        }[];
        for (const [name, type] of Object.entries({ retry_removed: "INTEGER NOT NULL DEFAULT 0", retry_missing: "INTEGER NOT NULL DEFAULT 0", retry_loss_id: "TEXT", retry_loss_seen: "INTEGER NOT NULL DEFAULT 0", retry_accepted: "INTEGER NOT NULL DEFAULT 0", retry_uploaded_at: "TEXT", retry_id: "TEXT", retry_attempt: "TEXT", retry_epoch: "TEXT", retry_remaining_ms: "REAL NOT NULL DEFAULT 0", retry_enabled: "INTEGER NOT NULL DEFAULT 0", retry_error: "TEXT", retry_uploaded: "INTEGER NOT NULL DEFAULT 0" })) {
            if (!fields.some(c => c.name === name))
                db.exec(`ALTER TABLE meeting_refusals ADD COLUMN ${name} ${type}`);
        }
        db.exec("CREATE INDEX IF NOT EXISTS meeting_refusals_retry_id ON meeting_refusals(retry_id)");
        db.prepare("UPDATE meeting_refusals SET refused_at=?,remaining_ms=?,delete_after=? WHERE refused_at IS NULL AND visible_at IS NULL AND choice='pending'")
            .run(new Date(this.now()).toISOString(), REFUSAL_UNSEEN_MS, new Date(this.now() + REFUSAL_UNSEEN_MS).toISOString());
    }
    deleteMeeting(machine: string, id: string, recordedAt: string): void {
        this.db.prepare(`INSERT INTO meeting_refusals(machine,id,recorded_at,duration_ms,location,remaining_ms,choice,delete_reason)
      VALUES(?,?,?,0,'',0,'delete','meeting_deleted') ON CONFLICT(machine,id) DO UPDATE SET choice='delete',delete_reason='meeting_deleted',applied=0`)
            .run(machine, id, recordedAt);
    }
    deletions(machine: string): string[] {
        return (this.db.prepare("SELECT id FROM meeting_refusals WHERE machine=? AND choice='delete' AND applied=0 AND delete_reason IN ('owner','meeting_deleted')").all(machine) as {
            id: string;
        }[]).map(r => r.id);
    }
    expired(machine: string): string[] {
        return (this.db.prepare("SELECT * FROM meeting_refusals WHERE machine=? AND choice IN ('pending','delete') AND applied=0").all(machine) as RefusedRecording[])
            .map(r => this.tick(r)).filter(r => r.choice === "delete" && ["timeout", "unseen_timeout"].includes(r.delete_reason ?? "")).map(r => r.id);
    }
    has(machine: string, id: string): boolean {
        return !!this.db.prepare("SELECT 1 FROM meeting_refusals WHERE machine=? AND id=?").get(machine, id);
    }
    private row(machine: string, id: string): RefusedRecording | undefined {
        return this.db.prepare("SELECT * FROM meeting_refusals WHERE machine=? AND id=?").get(machine, id) as RefusedRecording | undefined;
    }
    status(machine: string, id: string): RefusedRecording | undefined {
        const r = this.row(machine, id);
        return r ? this.tick(r) : undefined;
    }
    private tick(r: RefusedRecording): RefusedRecording {
        this.refresh?.(r);
        const key = `${r.machine}/${r.id}`, t = this.mono(), previous = this.clocks.get(key);
        if (Number.isFinite(t))
            this.clocks.set(key, previous === undefined ? t : Math.max(previous, t));
        if (r.choice === "pending") {
            const elapsed = previous === undefined || !Number.isFinite(t) ? 0 : Math.max(0, t - previous);
            r.remaining_ms = Math.max(0, r.remaining_ms - elapsed);
            r.delete_after = new Date(this.now() + r.remaining_ms).toISOString();
            if (!r.remaining_ms && (!r.retry_missing || r.retry_loss_seen)) {
                r.choice = "delete";
                r.delete_reason = r.visible_at ? "timeout" : "unseen_timeout";
            }
            this.db.prepare("UPDATE meeting_refusals SET remaining_ms=?,delete_after=?,choice=?,delete_reason=? WHERE machine=? AND id=?")
                .run(r.remaining_ms, r.delete_after, r.choice, r.delete_reason, r.machine, r.id);
        }
        return r;
    }
    report(machine: string, b: Record<string, unknown>): RefusedRecording | null {
        if (typeof b.id !== "string" || !UUID.test(b.id))
            return null;
        let r = this.row(machine, b.id);
        if (r?.choice === "delete" && b.applied === "delete") {
            this.db.prepare("UPDATE meeting_refusals SET applied=1 WHERE machine=? AND id=?").run(machine, b.id);
            return this.row(machine, b.id)!;
        }
        if (b.empty === true) {
            if (r?.choice === "delete") {
                this.db.prepare("UPDATE meeting_refusals SET applied=1 WHERE machine=? AND id=?").run(machine, b.id);
                return this.row(machine, b.id)!;
            }
            this.db.prepare("DELETE FROM meeting_refusals WHERE machine=? AND id=?").run(machine, b.id);
            this.clocks.delete(`${machine}/${b.id}`);
            return null;
        }
        if (!r) {
            if (typeof b.recorded_at !== "string" || !Number.isFinite(Date.parse(b.recorded_at)) ||
                !Number.isSafeInteger(b.duration_ms) || Number(b.duration_ms) < 0 || Number(b.duration_ms) > 7 * 86400000 ||
                typeof b.location !== "string" || !b.location.startsWith("/") || b.location.length > 2048 || /[\x00-\x1f\x7f]/.test(b.location))
                return null;
            this.db.prepare("INSERT INTO meeting_refusals(machine,id,recorded_at,duration_ms,location,remaining_ms,partial_only,refused_at,delete_after,retry_epoch) VALUES(?,?,?,?,?,?,?,?,?,'new')")
                .run(machine, b.id, new Date(b.recorded_at).toISOString(), b.duration_ms, b.location, REFUSAL_UNSEEN_MS, b.partial_only === true ? 1 : 0, new Date(this.now()).toISOString(), new Date(this.now() + REFUSAL_UNSEEN_MS).toISOString());
            r = this.row(machine, b.id)!;
        }
        if (b.kept === true && (r.choice === "pending" || (r.choice === "delete" && ["timeout", "unseen_timeout"].includes(r.delete_reason ?? "")))) {
            this.db.prepare("UPDATE meeting_refusals SET choice='keep',delete_reason=NULL,delete_after=NULL,applied=1 WHERE machine=? AND id=?").run(machine, b.id);
            r = this.row(machine, b.id)!;
        }
        this.refresh?.(r);
        if (r.retry_loss_id && b.retry_notice_seen === r.retry_loss_id) {
            this.db.prepare("UPDATE meeting_refusals SET retry_loss_seen=1 WHERE machine=? AND id=?").run(machine, b.id);
            r.retry_loss_seen = 1;
        }
        r = this.tick(r);
        if (r.choice === "pending" && !r.retry_removed && b.retry_protocol !== 1 && b.retry === true && this.canRetry?.(machine, b.id)) {
            this.db.prepare("DELETE FROM meeting_refusals WHERE machine=? AND id=? AND choice='pending'").run(machine, b.id);
            this.clocks.delete(`${machine}/${b.id}`);
            return { ...r, choice: "retry" };
        }
        if (b.applied === r.choice && r.choice !== "pending") {
            const location = r.choice === "keep" && typeof b.location === "string" && b.location.startsWith("/") && b.location.length <= 2048 && !/[\x00-\x1f\x7f]/.test(b.location) ? b.location : r.location;
            this.db.prepare("UPDATE meeting_refusals SET applied=1,location=? WHERE machine=? AND id=?").run(location, machine, b.id);
            r = this.row(machine, b.id)!;
        }
        return r;
    }
    list(): RefusedRecording[] {
        return (this.db.prepare("SELECT * FROM meeting_refusals WHERE COALESCE(delete_reason,'')<>'meeting_deleted' AND NOT(choice='delete' AND applied=1) ORDER BY recorded_at DESC").all() as RefusedRecording[]).map(r => this.tick(r));
    }
    visible(machine: string, id: string): RefusedRecording | null {
        const stored = this.row(machine, id);
        if (!stored)
            return null;
        const r = this.tick(stored);
        if (!r.visible_at && r.choice === "pending" && r.remaining_ms > 0) {
            const at = new Date(this.now()).toISOString();
            this.db.prepare("UPDATE meeting_refusals SET visible_at=?,delete_after=?,remaining_ms=? WHERE machine=? AND id=?")
                .run(at, new Date(this.now() + REFUSAL_GRACE_MS).toISOString(), REFUSAL_GRACE_MS, machine, id);
            this.clocks.set(`${machine}/${id}`, this.mono());
        }
        return this.tick(this.row(machine, id)!);
    }
    choose(machine: string, id: string, choice: unknown): RefusedRecording | null {
        if (choice !== "keep" && choice !== "delete")
            return null;
        const r = this.row(machine, id);
        if (!r)
            return null;
        if (r.choice === "delete" || (r.choice === "keep" && choice === "keep"))
            return r;
        this.db.prepare("UPDATE meeting_refusals SET choice=?,delete_reason=?,applied=0 WHERE machine=? AND id=?").run(choice, choice === "delete" ? "owner" : null, machine, id);
        const chosen = this.row(machine, id)!;
        if (choice === "delete")
            this.ownerDelete?.(chosen);
        this.refresh?.(chosen);
        return chosen;
    }
}
