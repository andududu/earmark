import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EARMARK_DIR } from "./config.js";
export const SETUP_RUNTIME = path.join(EARMARK_DIR, "setup-runtime.json");
export type SetupRuntime = {
    run: string;
    pid: number;
    port: number;
    polledAt: number;
    processStarted?: string;
};
let started: string | undefined;
const processStarted = () => started ??= spawnSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8", timeout: 2000 }).stdout?.trim() ?? "";
export function recordSetupStart(run: string | undefined, port: number): void {
    if (!run)
        return;
    fs.writeFileSync(SETUP_RUNTIME, JSON.stringify({ run, pid: process.pid, port, polledAt: 0, processStarted: processStarted() }), { mode: 0o600 });
}
export function recordSetupPoll(run: string | undefined, port: number): void {
    if (!run)
        return;
    const tmp = SETUP_RUNTIME + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ run, pid: process.pid, port, polledAt: Date.now(), processStarted: processStarted() }), { mode: 0o600 });
    fs.renameSync(tmp, SETUP_RUNTIME);
}
export function readSetupRuntime(): SetupRuntime | null {
    try {
        return JSON.parse(fs.readFileSync(SETUP_RUNTIME, "utf8"));
    }
    catch {
        return null;
    }
}
export function freshSetupPoll(value: SetupRuntime | null, run: string, pid: number, port: number, since: number, now = Date.now()): boolean {
    return !!value && value.run === run && value.pid === pid && value.port === port &&
        value.polledAt >= since && value.polledAt <= now && now - value.polledAt < 30000;
}
