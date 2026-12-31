import fs from "node:fs";
import { execFileSync } from "node:child_process";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { ignoresPath, ignoredSession } from "./ignore.js";
import { TmuxRuntime, transcriptFile, type Pane } from "./tmux-runtime.js";
import { sessionProcesses, processInPane } from "./session-process.js";
import type { NativeQueueCanaryScope } from "./resident-native-canary.js";
export interface ResidentNativeTargetOptions {
    machine: string;
    profile: () => ResidentProfile;
    runtime?: TmuxRuntime;
    transcriptFile?: typeof transcriptFile;
    sessionProcesses?: typeof sessionProcesses;
    processInPane?: typeof processInPane;
    processStartedAt?: (pid: number) => number;
}
export interface ResidentNativeTarget {
    machine: string;
    sessionUuid: string;
    file: string;
    pane: Pane;
    nativePid: number;
    scope: NativeQueueCanaryScope;
    verify: () => boolean;
}
const startedAt = (pid: number): number => {
    const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 3000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).trim();
    const at = Date.parse(text + " UTC");
    if (!Number.isFinite(at) || at <= 0)
        throw Error("Native process start is unverified.");
    return at;
};
export function resolveResidentNativeTarget(db: DB, options: ResidentNativeTargetOptions): ResidentNativeTarget {
    const runtime = options.runtime ?? new TmuxRuntime(), fileFor = options.transcriptFile ?? transcriptFile, processes = options.sessionProcesses ?? sessionProcesses, belongs = options.processInPane ?? processInPane, start = options.processStartedAt ?? startedAt;
    const inspect = () => {
        const p = options.profile();
        if (p.machine !== options.machine || p.harness !== "codex" || !p.session_uuid || p.launch_id == null || p.launch_bind_nonce_hash ||
            ignoresPath(db, p.machine, p.cwd) || ignoredSession(db, p.machine, p.session_uuid))
            throw Error("The resident native identity is unavailable.");
        const launch = db.prepare("SELECT * FROM launches WHERE id=?").get(p.launch_id) as Record<string, any> | undefined;
        if (!launch || launch.status !== "launched" || launch.machine !== p.machine || launch.harness !== p.harness || launch.cwd !== p.cwd)
            throw Error("The resident launch is unverified.");
        const saved = db.prepare("SELECT s.cwd FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=? AND s.harness=? AND s.session_uuid=?").all(p.machine, p.harness, p.session_uuid) as {
            cwd: string;
        }[];
        if (saved.length !== 1 || saved[0].cwd !== p.cwd)
            throw Error("The saved native identity is unverified.");
        const panes = runtime.panes(true).filter(v => !v.dead && v.harness === p.harness && v.session_uuid === p.session_uuid);
        if (panes.length !== 1)
            throw Error("The resident terminal is ambiguous or unavailable.");
        const pane = panes[0], target = runtime.target(pane.id), identity = db.prepare("SELECT tmux_target,updated_at FROM session_runtime WHERE machine=? AND harness=? AND session_uuid=?").get(p.machine, p.harness, p.session_uuid) as Record<string, any> | undefined;
        if (pane.managed === false || pane.launch_id !== p.launch_id || pane.id !== launch.tmux_pane_id || target !== launch.tmux_target || identity?.tmux_target !== target || !(Date.parse(identity.updated_at) >= pane.created_at))
            throw Error("The native pane ownership changed.");
        const file = fileFor(p.harness, p.session_uuid);
        if (!file)
            throw Error("The saved native transcript is unavailable.");
        const pids = processes(p.harness, p.session_uuid, file);
        if (pids.length !== 1 || !belongs(pids[0], pane.pid))
            throw Error("Exclusive native process ownership is unverified.");
        const stat = fs.statSync(file);
        if (!stat.isFile())
            throw Error("The native transcript is unverified.");
        const scope: NativeQueueCanaryScope = { launchId: p.launch_id, paneId: pane.id, panePid: pane.pid, nativePid: pids[0], startedAt: start(pids[0]) };
        return { p, pane, file, scope, dev: stat.dev, ino: stat.ino, target };
    };
    const before = inspect(), key = (v: ReturnType<typeof inspect>) => JSON.stringify([v.p.machine, v.p.harness, v.p.cwd, v.p.session_uuid, v.p.launch_id, v.p.launch_bind_nonce_hash, v.file, v.dev, v.ino, v.target, v.scope]);
    return { machine: before.p.machine, sessionUuid: before.p.session_uuid!, file: before.file, pane: before.pane, nativePid: before.scope.nativePid, scope: before.scope,
        verify: () => { try {
            return key(inspect()) === key(before);
        }
        catch {
            return false;
        } } };
}
