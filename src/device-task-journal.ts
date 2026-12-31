import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export type TaskPhase = "claimed" | "started" | "reporting";
export type TaskStart = {
    at: string;
    pid?: number | null;
    launch_id?: number | null;
    path?: string | null;
};
export type TaskReport = {
    status: "succeeded" | "failed";
    result?: unknown;
    error?: string;
};
export type TaskJournalEntry = {
    schemaVersion: 1;
    hub: string;
    taskId: number;
    claimToken: string;
    phase: TaskPhase;
    task: Record<string, unknown>;
    start?: TaskStart;
    report?: TaskReport;
    updatedAt: string;
};
export const defaultTaskJournalDir = () => path.join(os.homedir(), ".earmark", "device-task-journal");
export class DeviceTaskJournal {
    constructor(readonly dir: string = defaultTaskJournalDir()) { }
    private file(id: number) { return path.join(this.dir, `${id}.json`); }
    private ensureDir() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(this.dir);
        if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()))
            throw new Error("Unsafe device task journal directory; permissions were left unchanged");
    }
    private syncDir() {
        const fd = fs.openSync(this.dir, "r");
        try {
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    write(entry: Omit<TaskJournalEntry, "schemaVersion" | "updatedAt">): TaskJournalEntry {
        this.ensureDir();
        const full: TaskJournalEntry = { schemaVersion: 1, ...entry, updatedAt: new Date().toISOString() };
        const target = this.file(entry.taskId), temp = `${target}.${process.pid}.tmp`;
        const fd = fs.openSync(temp, "w", 0o600);
        try {
            fs.writeSync(fd, JSON.stringify(full));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, target);
        this.syncDir();
        return full;
    }
    update(hub: string, id: number, patch: Partial<Pick<TaskJournalEntry, "phase" | "start" | "report">>): TaskJournalEntry | null {
        const current = this.get(hub, id);
        if (!current)
            return null;
        const { schemaVersion: _v, updatedAt: _u, ...rest } = current;
        return this.write({ ...rest, ...patch, start: patch.start ? { ...current.start, ...patch.start } : current.start });
    }
    remove(id: number) {
        try {
            fs.unlinkSync(this.file(id));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            return;
        }
        this.syncDir();
    }
    get(hub: string, id: number): TaskJournalEntry | null {
        return this.entries(hub).find(e => e.taskId === id) ?? null;
    }
    inFlight(): number[] {
        return this.read().filter(e => e.phase === "started").map(e => e.taskId);
    }
    entries(hub: string): TaskJournalEntry[] {
        return this.read().filter(e => e.hub === hub);
    }
    private read(): TaskJournalEntry[] {
        let names: string[];
        try {
            names = fs.readdirSync(this.dir);
        }
        catch {
            return [];
        }
        return names.filter(n => /^\d+\.json$/.test(n)).flatMap(n => {
            try {
                const e = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf8")) as TaskJournalEntry;
                const ok = e?.schemaVersion === 1 && typeof e.hub === "string" && Number.isSafeInteger(e.taskId) && `${e.taskId}.json` === n &&
                    typeof e.claimToken === "string" && ["claimed", "started", "reporting"].includes(e.phase) && e.task && typeof e.task === "object";
                return ok ? [e] : [];
            }
            catch {
                return [];
            }
        }).sort((a, b) => a.taskId - b.taskId);
    }
}
