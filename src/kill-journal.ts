import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
type Phase = "received" | "acknowledged" | "executing" | "reporting";
export type KillEntry = {
    schemaVersion: 1;
    hub: string;
    killId: number;
    claimToken: string;
    phase: Phase;
    row: Record<string, unknown>;
    report?: Record<string, unknown>;
};
export class KillJournal {
    constructor(readonly dir = path.join(os.homedir(), ".earmark", "kill-journal")) { }
    private file(hub: string, id: number) {
        return `${createHash("sha256").update(hub).digest("hex").slice(0, 16)}-${id}.json`;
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
    private ensureDir() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(this.dir);
        if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()))
            throw new Error("Unsafe kill journal directory; permissions were left unchanged");
    }
    write(entry: Omit<KillEntry, "schemaVersion">): KillEntry {
        this.ensureDir();
        const full: KillEntry = { schemaVersion: 1, ...entry };
        const target = path.join(this.dir, this.file(entry.hub, entry.killId)), temp = `${target}.${process.pid}.tmp`;
        const fd = fs.openSync(temp, "wx", 0o600);
        try {
            try {
                fs.writeFileSync(fd, JSON.stringify(full));
                fs.fsyncSync(fd);
            }
            finally {
                fs.closeSync(fd);
            }
            fs.renameSync(temp, target);
            this.syncDir();
        }
        finally {
            try {
                fs.unlinkSync(temp);
            }
            catch { }
        }
        return full;
    }
    beginExecution(entry: KillEntry): boolean {
        this.ensureDir();
        const legacy = path.join(this.dir, `${this.file(entry.hub, entry.killId)}.${entry.claimToken}.once`);
        if (fs.existsSync(legacy))
            return false;
        const digest = createHash("sha256").update(entry.claimToken).digest("hex");
        const fence = path.join(this.dir, `${this.file(entry.hub, entry.killId)}.${digest}.once`);
        let fd: number;
        try {
            fd = fs.openSync(fence, "wx", 0o600);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST")
                return false;
            throw error;
        }
        try {
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        this.syncDir();
        return true;
    }
    remove(hub: string, id: number) {
        try {
            fs.unlinkSync(path.join(this.dir, this.file(hub, id)));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            return;
        }
        this.syncDir();
    }
    entries(hub: string): KillEntry[] {
        let names: string[];
        try {
            names = fs.readdirSync(this.dir);
        }
        catch {
            return [];
        }
        return names.filter(n => n.endsWith(".json")).flatMap(n => {
            try {
                const e = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf8")) as KillEntry;
                return e?.schemaVersion === 1 && e.hub === hub && Number.isSafeInteger(e.killId) && e.killId > 0 &&
                    this.file(hub, e.killId) === n && /^[0-9a-f]{32}$/.test(e.claimToken) &&
                    ["received", "acknowledged", "executing", "reporting"].includes(e.phase) && e.row?.id === e.killId &&
                    (e.phase !== "reporting" || (e.report && typeof e.report.ok === "boolean")) ? [e] : [];
            }
            catch {
                return [];
            }
        }).sort((a, b) => a.killId - b.killId);
    }
}
