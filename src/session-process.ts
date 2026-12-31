import { runtimeExecFileSync as execFileSync } from "./hub-performance-runtime.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBin } from "./bin.js";
import { UUID, claudeSessionRecords } from "./tmux-runtime.js";
import { claudeRecordStarted, linuxProcessStart, type LinuxProcessStart } from "./process-start.js";
import { residentIdentityWork } from "./resident-performance.js";
import { claudeModelArg } from "./harness-versions.js";
export function openedBy(pids: number[], file: string, proc = "/proc"): number[] {
    let target: fs.Stats;
    try {
        target = fs.statSync(file);
    }
    catch {
        return [];
    }
    const found: number[] = [];
    for (const pid of pids) {
        let fds: string[];
        try {
            fds = fs.readdirSync(`${proc}/${pid}/fd`);
        }
        catch {
            continue;
        }
        for (const fd of fds) {
            let held: fs.Stats;
            try {
                held = fs.statSync(`${proc}/${pid}/fd/${fd}`);
            }
            catch {
                continue;
            }
            if (held.ino === target.ino && held.dev === target.dev) {
                found.push(pid);
                break;
            }
        }
    }
    return found;
}
const AGY_SUBCOMMAND = /^\S+\s+(?:acp|agents?|changelog|help|install|mcp|mic-serve|models|plugins?|remote-control|update)(?:\s|$)/;
export function sessionProcesses(harness: string, uuid: string, file?: string | null, options: {
    ps?: string;
    lsof?: (pids: number[], file: string) => string;
    home?: string | null;
    started?: (pids: number[]) => Map<number, string>;
    linuxStart?: (pid: number) => LinuxProcessStart | undefined;
} = {}): number[] {
    if (!UUID.test(uuid))
        return [];
    const ps = options.ps ?? residentIdentityWork("candidate_ps", () => execFileSync("/bin/ps", ["-axo", "pid=,comm=,args="], { encoding: "utf8", timeout: 4000 }));
    const candidates = ps.split("\n").flatMap((line) => {
        const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
        if (!m)
            return [];
        const comm = m[2], args = m[3], argv0 = args.split(/\s+/, 1)[0];
        const binary = comm.length >= 15 && argv0.startsWith(comm) ? argv0 : comm;
        const match = harness === "codex" ? /(?:^|\/)codex$/.test(binary) && !/\b(?:app-server|exec|mcp-server)\b/.test(args)
            : harness === "antigravity" ? /(?:^|\/)agy$/.test(binary) && !AGY_SUBCOMMAND.test(args) && !/(?:^|\s)(?:-p|--print|--prompt)(?:\s|=|$)/.test(args)
                : harness === "claude-code" && (/(?:^|\/)claude$/.test(binary) || /\/claude\/versions\/[^/]+$/.test(binary)) && !/(?:^|\s)(?:-p|--print)(?:\s|=|$)/.test(args);
        return match ? [{ pid: Number(m[1]), exact: args.split(/\s+/).includes(uuid) }] : [];
    });
    const exact = new Set(candidates.filter((p) => p.exact).map((p) => p.pid));
    if (harness === "antigravity" && file) {
        file = path.resolve(file, "..", "..", "..");
        if (path.basename(file).toLowerCase() !== uuid.toLowerCase())
            file = null;
    }
    if (file && candidates.length && !options.lsof && process.platform === "linux") {
        for (const pid of residentIdentityWork("proc_fd", () => openedBy(candidates.map((p) => p.pid), file)))
            exact.add(pid);
    }
    const lsof = options.lsof || process.platform === "linux" ? null : findBin("lsof");
    if (file && candidates.length && (options.lsof || lsof)) {
        try {
            const pids = candidates.map((p) => p.pid);
            const output = residentIdentityWork("lsof", () => options.lsof ? options.lsof(pids, file)
                : execFileSync(lsof!, ["-a", "-p", pids.join(","), "-F", "p", "--", file], { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] }));
            for (const line of output.split("\n"))
                if (/^p\d+$/.test(line) && pids.includes(Number(line.slice(1))))
                    exact.add(Number(line.slice(1)));
        }
        catch (e: any) {
            if (e.status !== 1)
                throw new Error("Could not verify whether the saved session is already running");
        }
    }
    const unproven = harness === "claude-code" ? candidates.filter((p) => !exact.has(p.pid)).map((p) => p.pid) : [];
    const home = options.home !== undefined ? options.home : options.ps === undefined ? os.homedir() : null;
    if (unproven.length && home) {
        if (process.platform === "linux" && !("ps" in options) && !("started" in options)) {
            const linux = options.linuxStart ?? linuxProcessStart;
            let started: Map<number, string> | undefined;
            for (const pid of unproven) {
                const birth = residentIdentityWork("birth_start", () => linux(pid));
                const records = residentIdentityWork("session_records", () => claudeSessionRecords(pid, home));
                if (records.some(state => claudeRecordIsSession(state, pid, uuid) &&
                    residentIdentityWork("birth_start", () => claudeRecordStarted(state, undefined, birth))))
                    exact.add(pid);
                else if (records.some(state => claudeRecordIsSession(state, pid, uuid) &&
                    typeof state.procStart === "string" && normalized(state.procStart) && !/^\d+$/.test(normalized(state.procStart)))) {
                    started ??= residentIdentityWork("birth_start", () => processStarts(unproven));
                    if (claudeRecordOwns(home, pid, uuid, started.get(pid), residentIdentityWork("birth_start", () => linux(pid))))
                        exact.add(pid);
                }
            }
        }
        else {
            const started = residentIdentityWork("birth_start", () => options.started ? options.started(unproven) : options.ps === undefined ? processStarts(unproven) : new Map<number, string>());
            const linux = options.linuxStart ?? (options.ps === undefined ? linuxProcessStart : () => undefined);
            for (const pid of unproven)
                if (claudeRecordOwns(home, pid, uuid, started.get(pid), residentIdentityWork("birth_start", () => linux(pid))))
                    exact.add(pid);
        }
    }
    return [...exact];
}
const normalized = (value: string) => value.trim().replace(/\s+/g, " ");
function processStarts(pids: number[]): Map<number, string> {
    const starts = new Map<number, string>(), wanted = new Set(pids);
    try {
        const text = execFileSync("/bin/ps", ["-axo", "pid=,lstart="], { encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024,
            env: { ...process.env, TZ: "UTC", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] });
        for (const line of text.split("\n")) {
            const m = line.match(/^\s*(\d+)\s+(\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s*$/);
            if (m && wanted.has(Number(m[1])))
                starts.set(Number(m[1]), normalized(m[2]));
        }
    }
    catch { }
    return starts;
}
function claudeRecordOwns(home: string, pid: number, uuid: string, started: string | undefined, linux: LinuxProcessStart | undefined): boolean {
    if (!started && !linux)
        return false;
    return residentIdentityWork("session_records", () => claudeSessionRecords(pid, home)).some(state => claudeRecordIsSession(state, pid, uuid) &&
        residentIdentityWork("birth_start", () => claudeRecordStarted(state, started, linux)));
}
const claudeRecordIsSession = (state: any, pid: number, uuid: string): boolean => state?.pid === pid &&
    state.kind === "interactive" && state.entrypoint === "cli" && state.sessionId === uuid;
export function processInPane(processPid: number, panePid: number, options: {
    proc?: string | null;
} = {}): boolean {
    if (processPid === panePid)
        return true;
    const proc = options.proc === undefined ? (process.platform === "linux" ? "/proc" : null) : options.proc;
    if (proc !== null)
        return processInProcPane(processPid, panePid, proc);
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], {
        encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
    });
    const parents = new Map(rows.split("\n").flatMap(line => {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
        return match ? [[Number(match[1]), Number(match[2])] as const] : [];
    }));
    for (let depth = 0, pid = processPid; depth < 30 && pid > 1; depth++) {
        if (pid === panePid)
            return true;
        const parent = parents.get(pid);
        if (!parent || parent === pid)
            return false;
        pid = parent;
    }
    return false;
}
function processInProcPane(processPid: number, panePid: number, proc: string): boolean {
    const observed = new Map<number, {
        parent: number;
        start: string;
    }>();
    const read = (pid: number) => {
        if (!Number.isSafeInteger(pid) || pid < 1)
            return undefined;
        try {
            const text = fs.readFileSync(`${proc}/${pid}/stat`, "utf8"), end = text.lastIndexOf(")");
            if (!text.startsWith(`${pid} (`) || end < 0 || text[end + 1] !== " ")
                return undefined;
            const fields = text.slice(end + 2).trim().split(/\s+/), parent = Number(fields[1]);
            if (!/^\d+$/.test(fields[1] ?? "") || !Number.isSafeInteger(parent) || !/^\d+$/.test(fields[19] ?? ""))
                return undefined;
            return { parent, start: fields[19] };
        }
        catch {
            return undefined;
        }
    };
    for (let depth = 0, pid = processPid; depth < 30 && pid > 1; depth++) {
        if (pid === panePid)
            return [...observed].every(([id, before]) => {
                const after = read(id);
                return after?.parent === before.parent && after.start === before.start;
            });
        if (observed.has(pid))
            return false;
        const state = read(pid);
        if (!state || state.parent === pid)
            return false;
        observed.set(pid, state);
        pid = state.parent;
    }
    return false;
}
export function claudePaneModel(pane: {
    harness: string;
    pid: number;
    process_pid?: number;
}, options: {
    ps?: string;
    proc?: string | null;
} = {}): string | null {
    return pane.harness === "claude-code" ? paneModelArg(pane, options) : null;
}
export function agyPaneModel(pane: {
    harness: string;
    pid: number;
    process_pid?: number;
}, options: {
    ps?: string;
    proc?: string | null;
} = {}): string | null {
    return pane.harness === "antigravity" ? paneModelArg(pane, options) : null;
}
function paneModelArg(pane: {
    harness: string;
    pid: number;
    process_pid?: number;
}, options: {
    ps?: string;
    proc?: string | null;
}): string | null {
    const pid = pane.process_pid ?? pane.pid;
    if (!Number.isSafeInteger(pid) || pid < 2)
        return null;
    const claude = (comm: string, argv: string[]) => {
        if (pane.harness === "antigravity")
            return /(?:^|\/)agy$/.test(argv[0] ?? "") || (comm === "agy" && !(argv[0] ?? "").includes("/"));
        const argv0 = argv[0] ?? "", binary = argv0.startsWith(comm) || argv0.endsWith("/" + comm) ? argv0 : comm;
        return (/(?:^|\/)claude$/.test(binary) || /\/claude\/versions\/[^/]+$/.test(binary)) && !argv.some(a => /^(?:-p|--print)(?:=|$)/.test(a));
    };
    const proc = options.ps !== undefined ? null : options.proc === undefined ? (process.platform === "linux" ? "/proc" : null) : options.proc;
    if (proc !== null) {
        try {
            const argv = fs.readFileSync(`${proc}/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
            return claude(fs.readFileSync(`${proc}/${pid}/comm`, "utf8").trim(), argv) ? claudeModelArg(argv.slice(1)) : null;
        }
        catch {
            return null;
        }
    }
    let ps: string;
    try {
        ps = options.ps ?? execFileSync("/bin/ps", ["-axo", "pid=,comm=,args="], { encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    }
    catch {
        return null;
    }
    for (const line of ps.split("\n")) {
        const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
        if (!m || Number(m[1]) !== pid)
            continue;
        const argv = m[3].trim().split(/\s+/);
        return claude(m[2], argv) ? claudeModelArg(argv.slice(1)) : null;
    }
    return null;
}
