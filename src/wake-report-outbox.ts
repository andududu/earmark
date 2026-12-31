import fs from "node:fs";
import path from "node:path";
import { UUID } from "./tmux-runtime.js";
import type { WakeUpdate } from "./wake-requests.js";
type Entry = {
    id: number;
    phase: "claimed" | "sending" | "settled";
    update: WakeUpdate;
    updated_at: string;
};
export type TrackedWake = {
    submitted_at: string | null;
    status: string;
} | null;
const OUTCOMES = ["pending/changed", "unconfirmed/changed", "unconfirmed/unconfirmed", "submitted/submitted"];
const MAX_AGE_MS = 48 * 3600000;
export class WakeReportOutbox {
    private rows = new Map<number, Entry>();
    constructor(private file: string | null, private now: () => number = Date.now) {
        if (!file)
            return;
        try {
            const data = JSON.parse(fs.readFileSync(file, "utf8"));
            if (Array.isArray(data))
                for (const e of data)
                    if (e && Number.isSafeInteger(e.id) && ["claimed", "sending", "settled"].includes(e.phase) && e.update?.id === e.id &&
                        OUTCOMES.includes(`${e.update.status}/${e.update.reason}`) && (e.update.wake_id === undefined || UUID.test(e.update.wake_id)))
                        this.rows.set(e.id, e);
        }
        catch { }
    }
    private save() {
        if (!this.file)
            return;
        const directory = path.dirname(this.file), temporary = this.file + ".next";
        fs.mkdirSync(directory, { recursive: true });
        const fd = fs.openSync(temporary, "w", 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify([...this.rows.values()]));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, this.file);
        const dir = fs.openSync(directory, "r");
        try {
            fs.fsyncSync(dir);
        }
        finally {
            fs.closeSync(dir);
        }
    }
    private set(ids: number[], phase: Entry["phase"], update: (id: number) => WakeUpdate) {
        const at = new Date(this.now()).toISOString(), before = new Map(this.rows);
        for (const id of ids)
            this.rows.set(id, { id, phase, update: update(id), updated_at: at });
        try {
            this.save();
        }
        catch (error) {
            this.rows = before;
            throw error;
        }
    }
    claimed(ids: number[]) { this.set(ids, "claimed", id => ({ id, status: "pending", reason: "changed" })); }
    sending(ids: number[], wakeId: string) { this.set(ids, "sending", id => ({ id, status: "unconfirmed", reason: "unconfirmed", wake_id: wakeId })); }
    settle(ids: number[], status: WakeUpdate["status"], reason: string, wakeId?: string) {
        this.set(ids, "settled", id => ({ id, status, reason, ...(wakeId ? { wake_id: wakeId } : {}) }));
    }
    forget(ids: number[]) { if (!ids.length)
        return; for (const id of ids)
        this.rows.delete(id); this.save(); }
    phase(id: number): Entry["phase"] | null { return this.rows.get(id)?.phase ?? null; }
    resolve(tracked: (wakeId: string) => TrackedWake) {
        const sending = [...this.rows.values()].filter(e => e.phase === "sending");
        for (const e of sending) {
            const wake = tracked(e.update.wake_id!);
            if (wake?.submitted_at)
                this.settle([e.id], "submitted", "submitted", e.update.wake_id);
            else if (wake && !["pending", "running"].includes(wake.status))
                this.settle([e.id], e.update.status, e.update.reason, e.update.wake_id);
        }
    }
    ready(tracked: (wakeId: string) => TrackedWake): WakeUpdate[] {
        const stale = [...this.rows.values()].filter(e => this.now() - Date.parse(e.updated_at) > MAX_AGE_MS);
        if (stale.length)
            try {
                this.forget(stale.map(e => e.id));
            }
            catch { }
        return [...this.rows.values()].flatMap(e => e.phase !== "sending" || !tracked(e.update.wake_id!) ? [e.update] : []);
    }
    acknowledge(updates: WakeUpdate[]) { this.forget(updates.map(u => u.id)); }
}
