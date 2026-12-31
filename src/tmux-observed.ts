import { runtimeExecFileSync as execFileSync } from "./hub-performance-runtime.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBin } from "./bin.js";

import { TmuxRuntime, UUID, claudeSessionRecords, type Pane } from "./tmux-runtime.js";
import { harnessProfileHome } from "./harness-profile.js";
import { claudeRecordStarted, linuxProcessStart, type LinuxProcessStart } from "./process-start.js";
type Process = {
    pid: number;
    parent: number;
    started: string;
    harness: string | null;
    args: string;
};
const normalized = (value: string) => value.trim().replace(/\s+/g, " ");
const OBSERVED_FORMAT = "#{pane_id}|#{pane_pid}|#{pane_dead}|#{@earmark_managed}|#{session_name}|#{window_id}|#{pane_current_path}";
function observationPanes(rows: string, allowed: (cwd: string) => boolean, managed?: Set<string>) {
    return rows.split("\n").flatMap((line) => {
        const [id, pid, dead, tag, session, window, ...cwdParts] = line.split("|");
        const cwd = cwdParts.join("|"), owned = tag === "1";
        return session !== undefined && !session.startsWith("earmark-web-") && /^%\d+$/.test(id) && dead === "0" && (!owned || managed?.has(id)) && cwd && allowed(cwd)
            ? [{ id, pid: Number(pid), session, window, cwd, owned }] : [];
    });
}
export async function observedTmuxAgentsAsync(runtime: TmuxRuntime, allowed: (cwd: string) => boolean, options: Parameters<typeof observedTmuxAgents>[2] = {}): Promise<Pane[]> {
    let rows: string;
    try {
        rows = await runtime.runAsync(["list-panes", "-a", "-F", OBSERVED_FORMAT]);
    }
    catch (error) {
        if (/no server running|error connecting to .*No such file or directory/i.test(String(error)))
            return [];
        throw error;
    }
    if (!observationPanes(rows, allowed, options.managed).length)
        return [];
    const ps = options.ps ?? (await promisify(execFile)("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm=,args="], {
        encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    })).stdout;
    return observedTmuxAgents({ run: () => rows } as unknown as TmuxRuntime, allowed, { ...options, ps,
        linuxStart: options.linuxStart ?? (options.ps === undefined ? linuxProcessStart : () => undefined) });
}
const ANTIGRAVITY_SUBCOMMANDS = new Set(["acp", "agent", "agents", "changelog", "help", "install", "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "update"]);
function antigravityTui(args: string): boolean {
    const words = args.split(" ").slice(1);
    if (words.some(w => /^(?:-p|--print|--prompt)(?:=|$)/.test(w)))
        return false;
    return !(words[0] && ANTIGRAVITY_SUBCOMMANDS.has(words[0]));
}
export function antigravityConversation(open: readonly string[], home: string, allowed: (cwd: string) => boolean): string | "excluded" {
    const root = path.join(home, ".gemini", "antigravity-cli"), presence = path.join(root, "presence") + path.sep;
    const ids = new Set<string>();
    for (const file of open) {
        if (!file.startsWith(presence) || !file.endsWith(".lock"))
            continue;
        const id = file.slice(presence.length, -".lock".length);
        if (!UUID.test(id))
            continue;
        try {
            if (fs.statSync(path.join(root, "conversations", `${id}.db`)).isFile())
                ids.add(id.toLowerCase());
        }
        catch { }
    }
    if (ids.size !== 1)
        return "";
    const [id] = ids;
    try {
        const folders = JSON.parse(fs.readFileSync(path.join(root, "cache", "last_conversations.json"), "utf8"));
        if (folders && typeof folders === "object" && !Array.isArray(folders))
            for (const [folder, value] of Object.entries(folders))
                if (typeof value === "string" && value.toLowerCase() === id && !allowed(folder))
                    return "excluded";
    }
    catch { }
    return id;
}
function firstRecord(fd: number): any {
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < 2 * 1024 * 1024; offset += 65536) {
        const buffer = Buffer.alloc(65536), size = fs.readSync(fd, buffer, 0, buffer.length, offset);
        if (!size)
            break;
        const newline = buffer.subarray(0, size).indexOf(10);
        chunks.push(buffer.subarray(0, newline < 0 ? size : newline));
        if (newline >= 0)
            return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    return null;
}
export function observedTmuxAgents(runtime: TmuxRuntime, allowed: (cwd: string) => boolean, options: {
    ps?: string;
    lsof?: (pids: number[]) => string;
    home?: string;
    managed?: Set<string>;
    proc?: string;
    linuxStart?: (pid: number) => LinuxProcessStart | undefined;
    recordsOnly?: boolean;
} = {}): Pane[] {
    const home = options.home ?? os.homedir();
    let rows: string;
    try {
        rows = runtime.run(["list-panes", "-a", "-F", OBSERVED_FORMAT]);
    }
    catch (error) {
        if (/no server running|error connecting to .*No such file or directory/i.test(String(error)))
            return [];
        throw error;
    }
    const panes = observationPanes(rows, allowed, options.managed);
    if (!panes.length)
        return [];
    const processes = new Map<number, Process>();
    const linuxStart = options.linuxStart ?? (options.ps === undefined ? linuxProcessStart : () => undefined);
    const ps = options.ps ?? execFileSync("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm=,args="], {
        encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, TZ: "UTC", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of ps.split("\n")) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(\S+)\s+(.*)$/);
        if (!m)
            continue;
        const [, pid, parent, started, comm, args] = m;
        const first = args.split(" ")[0], binary = comm.length >= 15 && first.startsWith(comm) ? first : comm;
        const harness = /(?:^|\/)codex$/.test(binary) && !/\b(?:app-server|exec|mcp-server)\b/.test(args) ? "codex"
            : /(?:^|\/)claude$|\/claude\/versions\/[^/]+$/.test(binary) && !/(?:^|\s)(?:-p|--print)(?:\s|=|$)/.test(args) ? "claude-code"
                : /(?:^|\/)agy$/.test(binary) && antigravityTui(args) ? "antigravity" : null;
        processes.set(Number(pid), { pid: Number(pid), parent: Number(parent), started: normalized(started), harness, args });
    }
    const ancestorPane = (pid: number) => {
        for (let n = 0; n < 30 && pid > 1; n++) {
            const pane = panes.find((p) => p.pid === pid);
            if (pane)
                return pane;
            const parent = processes.get(pid)?.parent;
            if (!parent || parent === pid)
                break;
            pid = parent;
        }
        return null;
    };
    const candidates = [...processes.values()].filter((p) => p.harness).flatMap((proc) => {
        const pane = ancestorPane(proc.pid);
        return pane && (!pane.owned || pane.pid === proc.pid) ? [{ proc, pane }] : [];
    });
    if (!candidates.length)
        return [];
    const files = new Map<number, string[]>();
    try {
        const pids = candidates.map(({ proc }) => proc.pid);
        if (!options.lsof && (options.proc !== undefined || process.platform === "linux")) {
            for (const pid of pids) {
                const directory = path.join(options.proc ?? "/proc", String(pid), "fd");
                let descriptors: string[];
                try {
                    descriptors = fs.readdirSync(directory);
                }
                catch {
                    continue;
                }
                const paths: string[] = [];
                for (const descriptor of descriptors) {
                    try {
                        paths.push(fs.readlinkSync(path.join(directory, descriptor)));
                    }
                    catch { }
                }
                files.set(pid, paths);
            }
        }
        else {
            const binary = findBin("lsof");
            const text = options.lsof ? options.lsof(pids) : binary ? execFileSync(binary, ["-a", "-p", pids.join(","), "-F", "pn"], { encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }) : "";
            let pid = 0;
            for (const line of text.split("\n")) {
                if (/^p\d+$/.test(line))
                    pid = Number(line.slice(1));
                else if (line.startsWith("n") && pid) {
                    const list = files.get(pid) || [];
                    list.push(line.slice(1));
                    files.set(pid, list);
                }
            }
        }
    }
    catch { }
    const codexHomes = new Set([path.join(home, ".codex"), harnessProfileHome("codex", home, home === os.homedir() ? process.env : {})]);
    const codexFolders = [...codexHomes].flatMap(base => ["sessions", "archived_sessions"].map(dir => path.join(base, dir) + path.sep));
    return candidates.flatMap(({ proc, pane }) => {
        if (candidates.filter((c) => c.pane.id === pane.id).length !== 1)
            return [];
        let uuid = "", excluded = false;
        const arg = options.recordsOnly ? undefined : proc.args.match(/(?:^|\s)(?:resume|--resume|--session-id)(?:\s+|=)([a-f0-9-]{36})(?=\s|$)/i)?.[1];
        if (arg && UUID.test(arg))
            uuid = arg;
        if (proc.harness === "antigravity") {
            const found = antigravityConversation(files.get(proc.pid) || [], home, allowed);
            if (found === "excluded")
                excluded = true;
            uuid = found === "excluded" ? "" : found;
        }
        else if (proc.harness === "codex") {
            const ids = new Set<string>();
            for (const file of files.get(proc.pid) || []) {
                
                if (!file.endsWith(".jsonl") || (!codexFolders.some(dir => file.startsWith(dir))))
                    continue;
                let fd: number | undefined;
                try {
                    fd = fs.openSync(file, "r");
                    const first = firstRecord(fd);
                    
                    if (first?.type === "session_meta" && first.payload?.source === "cli" && UUID.test(first.payload?.id || "")) {
                        if (first.payload.cwd && !allowed(first.payload.cwd))
                            excluded = true;
                        const born = Date.parse(proc.started + " UTC");
                        const created = Date.parse(first.payload.timestamp ?? "");
                        if (!pane.owned || options.recordsOnly || (Number.isFinite(born) && Number.isFinite(created) && created >= born))
                            ids.add(first.payload.id);
                    }
                }
                catch { }
                finally {
                    if (fd !== undefined)
                        fs.closeSync(fd);
                }
            }
            if (ids.size === 1)
                uuid = [...ids][0];
            else if (ids.size > 1)
                uuid = "";
        }
        else {
            const records = claudeSessionRecords(proc.pid, home);
            try {
                const state = records.find(r => r?.pid === proc.pid && claudeRecordStarted(r, proc.started, linuxStart(proc.pid))) ?? records[0];
                if (!state)
                    throw new Error("no record");
                if (typeof state.cwd === "string" && state.cwd && !allowed(state.cwd))
                    excluded = true;
                if (state.pid === proc.pid && state.kind === "interactive" && state.entrypoint === "cli" &&
                    claudeRecordStarted(state, proc.started, linuxStart(proc.pid)) && (String(state.tmux).endsWith(`.${pane.id}`) || pane.owned) && UUID.test(state.sessionId || "") && allowed(state.cwd || ""))
                    uuid = state.sessionId;
                else
                    uuid = "";
            }
            catch { }
        }
        if (excluded)
            return [];
        return [{ id: pane.id, session: pane.session, window: pane.window, name: proc.harness!, dead: false, pid: pane.pid,
                process_pid: proc.pid, harness: proc.harness!, session_uuid: uuid, launch_id: 0, heartbeat: true, created_at: 0, managed: pane.owned }];
    });
}
