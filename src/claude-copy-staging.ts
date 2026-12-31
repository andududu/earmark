import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { TmuxRuntime } from "./tmux-runtime.js";
export type ClaudeStaging = {
    launch_id: number;
    file: string;
    source: string;
    fork: string;
    ino?: number;
};
const stagingDir = (home: string) => path.join(home, ".earmark", "claude-copy-staging");
const stagingMarker = (home: string, launchId: number) => path.join(stagingDir(home), `${launchId}.json`);
export function writeStaging(home: string, staging: ClaudeStaging) {
    const marker = stagingMarker(home, staging.launch_id), temporary = `${marker}.${randomUUID()}.tmp`;
    fs.mkdirSync(stagingDir(home), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify(staging), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, marker);
}
function stagings(home: string): ClaudeStaging[] {
    let names: string[];
    try {
        names = fs.readdirSync(stagingDir(home));
    }
    catch {
        return [];
    }
    return names.filter((n) => /^\d+\.json$/.test(n)).flatMap((n) => {
        try {
            const s = JSON.parse(fs.readFileSync(path.join(stagingDir(home), n), "utf8"));
            return typeof s?.file === "string" ? [s as ClaudeStaging] : [];
        }
        catch {
            return [];
        }
    });
}
export function stagedClaudeCopies(home = os.homedir()): Set<string> {
    return new Set(stagings(home).map((s) => s.file));
}
export function releaseClaudeCopy(home: string, launchId: number): void {
    const staging = stagings(home).find((s) => s.launch_id === launchId);
    if (!staging)
        return;
    try {
        if (staging.ino !== undefined && fs.lstatSync(staging.file).ino === staging.ino)
            fs.unlinkSync(staging.file);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
    }
    fs.rmSync(stagingMarker(home, launchId), { force: true });
}
export function sweepClaudeCopies(runtime: Pick<TmuxRuntime, "panes">, home = os.homedir()): void {
    const pending = stagings(home);
    if (!pending.length)
        return;
    let live: Set<number>;
    try {
        live = new Set(runtime.panes(true).filter((p) => !p.dead).map((p) => p.launch_id));
    }
    catch {
        return;
    }
    for (const s of pending) {
        if (fs.existsSync(path.join(path.dirname(s.file), `${s.fork}.jsonl`)) || !live.has(s.launch_id)) {
            try {
                releaseClaudeCopy(home, s.launch_id);
            }
            catch (error) {
                console.error(`[copy] #${s.launch_id}: could not remove the placed transcript: ${(error as Error).message}`);
            }
        }
    }
}
