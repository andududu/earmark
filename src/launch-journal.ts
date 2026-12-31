import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export type JournalPhase = "received" | "acknowledged" | "executing" | "reporting";
export type LaunchProgress = {
    pane?: string;
    submitting?: boolean;
    startup_retry?: boolean;
};
export type JournalEntry = {
    schemaVersion: 1;
    hub: string;
    launchId: number;
    claimToken: string;
    phase: JournalPhase;
    row: Record<string, unknown>;
    report?: Record<string, unknown>;
    progress?: LaunchProgress;
    updatedAt: string;
};
export const defaultJournalDir = () => path.join(os.homedir(), ".earmark", "launch-journal");
export class LaunchJournal {
    constructor(readonly dir: string = defaultJournalDir()) { }
    private file(id: number) { return path.join(this.dir, `${id}.json`); }
    private ensureDir() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(this.dir);
        if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()))
            throw new Error("Unsafe launch journal directory; permissions were left unchanged");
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
    write(entry: Omit<JournalEntry, "schemaVersion" | "updatedAt">): JournalEntry {
        this.ensureDir();
        const full: JournalEntry = { schemaVersion: 1, ...entry, updatedAt: new Date().toISOString() };
        const target = this.file(entry.launchId), temp = `${target}.${process.pid}.tmp`;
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
    get(hub: string, id: number): JournalEntry | null {
        return this.entries(hub).find(e => e.launchId === id) ?? null;
    }
    inFlight(freshMs = 10 * 60000, now = Date.now()): number[] {
        let names: string[];
        try {
            names = fs.readdirSync(this.dir);
        }
        catch {
            return [];
        }
        return names.filter(n => /^\d+\.json$/.test(n)).flatMap(n => {
            try {
                const e = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf8")) as JournalEntry;
                return ["acknowledged", "executing"].includes(e?.phase) && now - Date.parse(e.updatedAt) < freshMs ? [e.launchId] : [];
            }
            catch {
                return [];
            }
        });
    }
    entries(hub: string): JournalEntry[] {
        let names: string[];
        try {
            names = fs.readdirSync(this.dir);
        }
        catch {
            return [];
        }
        return names.filter(n => /^\d+\.json$/.test(n)).flatMap(n => {
            try {
                const e = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf8")) as JournalEntry;
                const ok = e?.schemaVersion === 1 && e.hub === hub && Number.isSafeInteger(e.launchId) && `${e.launchId}.json` === n &&
                    typeof e.claimToken === "string" && ["received", "acknowledged", "executing", "reporting"].includes(e.phase) && e.row && typeof e.row === "object";
                return ok ? [e] : [];
            }
            catch {
                return [];
            }
        }).sort((a, b) => a.launchId - b.launchId);
    }
}
