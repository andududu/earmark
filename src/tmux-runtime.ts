import { harnessProfileHome } from "./harness-profile.js";
import { currentHarnessQuota } from "./harness-versions.js";
import { currentGoogleQuota, googleClippedHolds, googleComposer, type GoogleComposer, googleMode, GOOGLE_SUBSCRIPTION_SETTINGS, googleSubscriptionEnvironment } from "./antigravity-launch.js";
import { googleComposerMatch, googleWorking } from "./antigravity-wake.js";
import { runtimeExecFileSync as execFileSync } from "./hub-performance-runtime.js";
import { residentIdentityWork } from "./resident-performance.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { findBin } from "./bin.js";
import { antigravityEffort, effortError, validEffort } from "./launch-defaults.js";
import { foregroundLauncher, validPaneReuse, type PaneReuse } from "./pane-reuse.js";
import { preparePaneInput, typedPane } from "./pane-input.js";
export type Pane = {
    id: string;
    session: string;
    window: string;
    name: string;
    dead: boolean;
    exit_status?: number;
    pid: number;
    harness: string;
    session_uuid: string;
    launch_id: number;
    heartbeat: boolean;
    created_at: number;
    managed?: boolean;
    process_pid?: number;
};
export type InputStatus = {
    pid: number;
    cursor_x: number;
    cursor_y: number;
    mode: "normal" | "copy-mode" | "view-mode" | "unknown";
};
export function parseInputStatus(value: string, id: string): InputStatus | null {
    const fields = value.split("|"), [pane, pid, x, y, active, mode] = fields;
    if (fields.length !== 6 || pane !== id || !/^%\d+$/.test(id) ||
        ![pid, x, y].every(v => /^\d+$/.test(v ?? "")) ||
        ![pid, x, y].every(v => Number.isSafeInteger(Number(v))) || Number(pid) <= 0 || !["0", "1"].includes(active))
        return null;
    return { pid: Number(pid), cursor_x: Number(x), cursor_y: Number(y),
        mode: active === "0" && mode === "" ? "normal" : active === "1" && (mode === "copy-mode" || mode === "view-mode") ? mode : "unknown" };
}
export const PANES_PER_SESSION = 16;
export const RESIDENT_SESSION = "earmark-resident";
export const LEGACY_RESIDENT_SESSION = "earmark-assistant";
export const isResidentSession = (name: string) => name === RESIDENT_SESSION || name === LEGACY_RESIDENT_SESSION;
export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const CODEX_MODEL_FOOTER = /^(?:GPT-[A-Za-z0-9._-]+ (?:low|medium|high|xhigh|max|ultra)(?: fast)?) · (?:~(?=$|\/| · )|\/).*$/i;
export const CODEX_STATUS_FOOTER = /^(?:(?:← for agents · )?\? for (?:shortcuts|s)(?:\s+⚠\uFE0F? [1-9]\d*(?: warnings? · f2 to view| · f2))?|⚠\uFE0F? [1-9]\d*(?: warnings? · f2 to view| · f2))$/;
export function codexBlockedRows(lines: string[], working = false): boolean {
    let boundary = 0;
    for (let i = 0; i < lines.length; i++)
        if (/^\s*Worked for .+ • \d{1,2}:\d{2}\b/.test(lines[i]))
            boundary = i + 1;
    return lines.slice(boundary).some(line => {
        const text = line.trim();
        if (/^(?:[•●]\s*)?(?:Working|Thinking|Running|Waiting|Reconnecting)\b.*\besc to (?:interrupt|cancel)\b/i.test(text))
            return !working;
        return /^(?:\d+[.)]\s*)?(?:Allow once|Always allow|Approve(?:\s|$)|Trust this folder|Trust the contents|Sign in|Log in|Not logged in|Login required|Reconnecting|Press Enter to continue|Update available|Rate limit reached|Usage limit reached|Bypass permissions mode)(?:\b|$)/i.test(text);
    });
}
export type Room = {
    name: string;
    key: string;
};
export const ROOM_COHORTS = 99;
export function validRoom(room: Room): boolean {
    if (typeof room?.name !== "string" || typeof room.key !== "string")
        return false;
    if (room.key === "hq")
        return room.name === "earmark-hq";
    if (room.key === "subagents")
        return room.name === "earmark-subagents";
    const handle = /^parent:([a-z0-9]+(?:-[a-z0-9]+)*)@[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(room.key)?.[1];
    return !!handle && handle.length <= 40 && room.name === `earmark-${handle}` &&
        !["hq", "subagents", "resident", "assistant", "web"].includes(handle) && !handle.startsWith("web-") && !/^\d/.test(handle);
}
export const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
export const paneName = (s: string) => s.replace(/[\x00-\x1f\x7f|:.]/g, "-").trim().slice(0, 60) || "agent";
export const PANE_START_FORMAT = "#{?@earmark_start,#{==:#{@earmark_start},#{pane_start_command}},0}|#{?@earmark_start_path,#{==:#{@earmark_start_path},#{pane_start_path}},0}";
const MANAGED_PANE_FORMAT = "#{@earmark_managed}|#{pane_id}|#{session_name}|#{window_id}|#{@earmark_name}|#{pane_dead}|#{pane_pid}|#{@earmark_harness}|#{@earmark_uuid}|#{@earmark_launch}|#{@earmark_heartbeat}|#{@earmark_created}|#{@earmark_pid}|#{pane_dead_status}|" + PANE_START_FORMAT;
export function recordPaneStart(runtime: {
    run(args: string[]): string;
}, id: string): void {
    if (!/^%\d+$/.test(id))
        throw new Error("An exact tmux pane id is required");
    runtime.run(["set-option", "-p", "-F", "-t", id, "@earmark_start", "#{pane_start_command}"]);
    runtime.run(["set-option", "-p", "-F", "-t", id, "@earmark_start_path", "#{pane_start_path}"]);
}
export function ownedPanePid(dead: string, panePid: string, ownerPid: string, sameCommand: string, sameFolder: string): number | null {
    if (ownerPid !== "" && !/^\d+$/.test(ownerPid))
        return null;
    if (panePid !== "" && panePid === ownerPid)
        return Number(ownerPid);
    if (dead === "1" && panePid === "" && sameCommand === "1" && sameFolder === "1")
        return ownerPid === "" ? 0 : Number(ownerPid);
    return null;
}
function managedPanes(text: string): Pane[] {
    return text.split("\n").filter(Boolean).flatMap((line) => {
        const [managed, id, session, window, name, dead, panePid, harness, session_uuid, launch, heartbeat, created, ownerPid, exit, sameCommand, sameFolder] = line.split("|");
        const pid = ownedPanePid(dead, panePid, ownerPid, sameCommand, sameFolder);
        return session !== undefined && !session.startsWith("earmark-web-") && managed === "1" && Number(launch) > 0 && pid !== null ? [{ id, session, window, name, dead: dead === "1", ...(dead === "1" && /^\d+$/.test(exit ?? "") ? { exit_status: Number(exit) } : {}), pid, harness, session_uuid, launch_id: Number(launch), heartbeat: heartbeat === "1", created_at: Number(created) }] : [];
    });
}
let loginPath: string | undefined;
export function agentPath(tmux: string | null): string {
    loginPath ??= (() => {
        try {
            const value = execFileSync("zsh", ["-lc", 'printf %s "$PATH"'], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
            return value.startsWith("/") ? value : "";
        }
        catch {
            return "";
        }
    })();
    const folders = (loginPath || process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin").split(":").filter(Boolean);
    return [...new Set([...(tmux ? [path.dirname(tmux)] : []), ...folders])].join(":");
}
type TmuxReadOperation = {
    kind: "run";
    args: string[];
} | {
    kind: "screen" | "alive";
    id: string;
};
type TmuxRead<T> = Generator<TmuxReadOperation, T, string | boolean>;
function* command(args: string[]): TmuxRead<string> { return (yield { kind: "run", args }) as string; }
function* screenRead(id: string): TmuxRead<string> { return (yield { kind: "screen", id }) as string; }
function* aliveRead(id: string): TmuxRead<boolean> { return (yield { kind: "alive", id }) as boolean; }
function readSync<T>(runtime: TmuxRuntime, read: TmuxRead<T>, run?: (args: string[]) => string, screen?: (id: string) => string): T {
    let step = read.next();
    while (!step.done) {
        let value: string | boolean;
        try {
            const op = step.value;
            if (op.kind === "run")
                value = run ? run(op.args) : runtime.run(op.args);
            else if (op.kind === "screen")
                value = screen ? screen(op.id) : runtime.screen(op.id);
            else if (!run)
                value = runtime.alive(op.id);
            else {
                try {
                    value = run(["display-message", "-p", "-t", op.id, "#{pane_dead}"]) === "0";
                }
                catch {
                    value = false;
                }
            }
        }
        catch (error) {
            step = read.throw(error);
            continue;
        }
        step = read.next(value);
    }
    return step.value;
}
async function readAsync<T>(runtime: TmuxRuntime, read: TmuxRead<T>): Promise<T> {
    let step = read.next();
    while (!step.done) {
        let value: string | boolean;
        try {
            const op = step.value;
            value = await (op.kind === "run" ? runtime.runAsync(op.args) : op.kind === "screen" ? runtime.screenAsync(op.id) : runtime.aliveAsync(op.id));
        }
        catch (error) {
            step = read.throw(error);
            continue;
        }
        step = read.next(value);
    }
    return step.value;
}
export class TmuxRuntime {
    private ownerTyping = false;
    constructor(private binary = findBin("tmux"), private socket?: string) { }
    inputStatus(id: string): InputStatus | null {
        if (this.run !== TmuxRuntime.prototype.run)
            return null;
        try {
            return parseInputStatus(this.run(["display-message", "-p", "-t", id,
                "#{pane_id}|#{pane_pid}|#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_mode}"]), id);
        }
        catch {
            return null;
        }
    }
    run(args: string[], env?: NodeJS.ProcessEnv): string {
        if (!this.binary)
            throw new Error("tmux is not installed on this device");
        this.guardInput(args);
        return execFileSync(this.binary, [...(this.socket ? ["-L", this.socket] : []), ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) }).trimEnd();
    }
    prepareInput(id: string) { return preparePaneInput(args => this.run(args), id); }
    inViewMode(id: string): boolean { return this.run(["display-message", "-p", "-t", id, "#{pane_mode}"]) === "view-mode"; }
    ownerInput(args: string[]): string {
        const previous = this.ownerTyping;
        this.ownerTyping = true;
        try {
            return this.run(args);
        }
        finally {
            this.ownerTyping = previous;
        }
    }
    private guardInput(args: string[]): void {
        const id = typedPane(args);
        if (id !== null && this.ownerTyping) {
            let viewer = false;
            try {
                viewer = this.inViewMode(id);
            }
            catch { }
            if (viewer)
                this.prepareInput(id);
            return;
        }
        if (id !== null && this.prepareInput(id) === "scrolling")
            throw new Error("somebody is scrolling");
    }
    claudeReadSequence(id: string, alive = false): ((args: string[]) => string) | undefined {
        if (this.run !== TmuxRuntime.prototype.run || this.alive !== TmuxRuntime.prototype.alive ||
            this.screen !== TmuxRuntime.prototype.screen || !/^%\d+$/.test(id))
            return undefined;
        const position = ["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"];
        const capture = ["capture-pane", "-e", "-p", "-t", id];
        const commands = [...(alive ? [["display-message", "-p", "-t", id, "#{pane_dead}"]] : []),
            position, capture, position, capture, position];
        const group = commands.slice(0, alive ? 3 : 2);
        let next = 0, attempted = false, values: string[] | undefined;
        return args => {
            const expected = commands[next];
            if (!expected || args.length !== expected.length || args.some((arg, i) => arg !== expected[i]))
                throw new Error("Tmux read sequence changed");
            if (!attempted) {
                attempted = true;
                try {
                    const prefix = `__earmark_read_${randomUUID()}_`, markers = group.map((_, i) => `${prefix}${i}__`);
                    markers.push(`${prefix}${group.length}__`);
                    const batch = ["display-message", "-p", markers[0]];
                    for (const [i, command] of group.entries())
                        batch.push(";", ...command, ";", "display-message", "-p", markers[i + 1]);
                    let text = this.run(batch);
                    if (text.split(prefix).length !== markers.length + 1)
                        throw new Error("Ambiguous tmux read frame");
                    const output: string[] = [];
                    for (const [i] of group.entries()) {
                        if (!text.startsWith(markers[i] + "\n"))
                            throw new Error("Missing tmux read frame");
                        text = text.slice(markers[i].length + 1);
                        const end = text.indexOf("\n" + markers[i + 1]);
                        if (end < 0)
                            throw new Error("Incomplete tmux read frame");
                        output.push(text.slice(0, end).trimEnd());
                        text = text.slice(end + 1);
                    }
                    if (text !== markers.at(-1))
                        throw new Error("Trailing tmux read frame");
                    values = output;
                }
                catch { }
            }
            const index = next++;
            return values && index < values.length ? values[index] : this.run(args);
        };
    }
    async runAsync(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
        if (this.run !== TmuxRuntime.prototype.run)
            return this.run(args, env);
        if (!this.binary)
            throw new Error("tmux is not installed on this device");
        this.guardInput(args);
        const { stdout } = await promisify(execFile)(this.binary, [...(this.socket ? ["-L", this.socket] : []), ...args], { encoding: "utf8", timeout: 5000, ...(env ? { env } : {}) });
        return stdout.trimEnd();
    }
    async panesAsync(strict = false): Promise<Pane[]> {
        if (this.panes !== TmuxRuntime.prototype.panes)
            return this.panes(strict);
        let text: string;
        try {
            text = await this.runAsync(["list-panes", "-a", "-F", MANAGED_PANE_FORMAT]);
        }
        catch (error) {
            if (strict && !/no server running|error connecting to .*No such file or directory/i.test(String(error)))
                throw new Error("Tmux inventory unavailable");
            return [];
        }
        return managedPanes(text);
    }
    load(buffer: string, data: string): void {
        if (!this.binary)
            throw new Error("tmux is not installed on this device");
        execFileSync(this.binary, [...(this.socket ? ["-L", this.socket] : []), "load-buffer", "-b", buffer, "-"], { input: Buffer.from(data, "utf8"), timeout: 5000, stdio: ["pipe", "pipe", "pipe"] });
    }
    sessions(includeResident = true): string[] {
        let text: string;
        try {
            text = this.run(["list-sessions", "-F", "#{session_id}|#{session_name}"]);
        }
        catch (error) {
            if (/no server running|error connecting to .*No such file or directory/i.test(String(error)))
                return [];
            throw error;
        }
        return text.split("\n").flatMap((line) => {
            const match = line.match(/^(\$\d+)\|(.*)$/);
            return match && this.run(["show-option", "-qv", "-t", match[1], "@earmark_managed"]) === "1" &&
                (includeResident || (!isResidentSession(match[2]) && this.run(["show-option", "-qv", "-t", match[1], "@earmark_resident"]) !== "resident"))
                ? [match[2]] : [];
        })
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    }
    private startSession(session: string, name: string, cwd: string, command: string, resident = false, room = ""): string {
        const id = this.run(["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", session, "-n", name, "-c", cwd, "-x", "140", "-y", "40", command]);
        try {
            this.run(["set-option", "-t", session, "@earmark_managed", "1"]);
            if (resident)
                this.run(["set-option", "-t", session, "@earmark_resident", "resident"]);
            if (room)
                this.run(["set-option", "-t", session, "@earmark_room", room]);
            this.run(["set-option", "-t", session, "renumber-windows", "off"]);
            this.run(["set-option", "-t", session, "destroy-unattached", "off"]);
        }
        catch (error) {
            try {
                this.kill(id);
            }
            catch { }
            throw error;
        }
        return id;
    }
    private newSession(name: string, cwd: string, command: string): string {
        for (let n = 1; n < 10000; n++) {
            const session = `earmark-${String(n).padStart(2, "0")}`;
            try {
                this.run(["has-session", "-t", `=${session}`]);
                continue;
            }
            catch { }
            return this.startSession(session, name, cwd, command);
        }
        throw new Error("No free Earmark tmux session name");
    }
    private roomPane(room: Room, name: string, cwd: string, command: string): string {
        if (!validRoom(room))
            throw new Error("Invalid managed room");
        for (let n = 1; n <= ROOM_COHORTS; n++) {
            const session = n === 1 ? room.name : `${room.name}--${n}`;
            let exists = false;
            try {
                this.run(["has-session", "-t", `=${session}`]);
                exists = true;
            }
            catch { }
            if (!exists)
                return this.startSession(session, name, cwd, command, false, room.key);
            const option = (key: string) => this.run(["show-option", "-qv", "-t", `=${session}:`, key]);
            if (option("@earmark_managed") !== "1" || option("@earmark_resident") !== "" || option("@earmark_room") !== room.key)
                continue;
            if (this.run(["list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_id}"]).split("\n").length >= PANES_PER_SESSION)
                continue;
            return this.run(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `=${session}:`, "-n", name, "-c", cwd, command]);
        }
        throw new Error(`Managed room ${room.name} has no free cohort; inspect it before launching more agents.`);
    }
    private clearDeadResident(session: string): void {
        let exists = false;
        try {
            this.run(["has-session", "-t", `=${session}`]);
            exists = true;
        }
        catch { }
        if (!exists)
            return;
        const owned = () => this.run(["show-option", "-qv", "-t", session, "@earmark_managed"]) === "1" &&
            this.run(["show-option", "-qv", "-t", session, "@earmark_resident"]) === "resident";
        const snapshot = () => this.run(["list-panes", "-s", "-t", `=${session}`, "-F",
            "#{pane_id}|#{pane_dead}|#{pane_pid}|#{@earmark_managed}|#{@earmark_pid}|#{@earmark_launch}|#{@earmark_resident}|" + PANE_START_FORMAT]);
        const before = snapshot(), rows = before.split("\n");
        const [id, dead, pid, managed, ownerPid, launch, resident, sameCommand, sameFolder] = rows[0].split("|");
        if (!owned() || rows.length !== 1 || !/^%\d+$/.test(id) || dead !== "1" || managed !== "1" ||
            resident !== "resident" || !(Number(ownerPid) > 0) || ownedPanePid(dead, pid, ownerPid, sameCommand, sameFolder) === null || !(Number(launch) > 0) ||
            snapshot() !== before || !owned())
            throw new Error(`${session} is occupied or its resident ownership cannot be verified. Inspect it before retrying.`);
        this.kill(id);
    }
    private newResidentSession(name: string, cwd: string, command: string): string {
        this.clearDeadResident(LEGACY_RESIDENT_SESSION);
        this.clearDeadResident(RESIDENT_SESSION);
        return this.startSession(RESIDENT_SESSION, name, cwd, command, true);
    }
    panes(strict = false): Pane[] {
        let text: string;
        try {
            text = this.run(["list-panes", "-a", "-F", MANAGED_PANE_FORMAT]);
        }
        catch (error) {
            if (strict && !/no server running|error connecting to .*No such file or directory/i.test(String(error)))
                throw new Error("Tmux inventory unavailable");
            return [];
        }
        return managedPanes(text);
    }
    reservePane(id: string, timeoutMs = 90000): PaneReuse {
        if (!/^%\d+$/.test(id))
            throw new Error("An exact tmux pane id is required");
        const [actual, pid, socket] = this.run(["display-message", "-p", "-t", id, "#{pane_id}|#{pane_pid}|#{socket_path}"]).split("|");
        const reuse = { id, pid: Number(pid), launcher_pid: process.pid, socket, nonce: randomUUID(), expires_at: Date.now() + Math.min(timeoutMs, 120000) };
        if (actual !== id || !foregroundLauncher(reuse.pid, reuse.launcher_pid))
            throw new Error("Run earmark new from this pane's foreground shell, or use --detach to create another window.");
        this.run(["set-option", "-p", "-t", id, "@earmark_reuse_nonce", reuse.nonce]);
        return reuse;
    }
    releasePane(reuse: PaneReuse): void {
        try {
            if (this.run(["show-option", "-p", "-qv", "-t", reuse.id, "@earmark_reuse_nonce"]) === reuse.nonce)
                this.run(["set-option", "-p", "-u", "-t", reuse.id, "@earmark_reuse_nonce"]);
        }
        catch { }
    }
    private verifyReuse(reuse: PaneReuse): void {
        if (!validPaneReuse(reuse) || reuse.expires_at < Date.now())
            throw new Error("The pane reservation expired; run earmark new again.");
        const expected = `${reuse.id}|${reuse.pid}|0|${reuse.socket}|${reuse.nonce}`;
        const actual = this.run(["display-message", "-p", "-t", reuse.id, "#{pane_id}|#{pane_pid}|#{pane_dead}|#{socket_path}|#{@earmark_reuse_nonce}"]);
        if (actual !== expected || !foregroundLauncher(reuse.pid, reuse.launcher_pid))
            throw new Error("The original earmark new command or pane changed; its terminal was left alone.");
        const reserved = this.run(["list-panes", "-a", "-F", "#{pane_id}|#{session_id}|#{session_name}"]).split("\n").some(line => {
            const match = line.match(/^(%\d+)\|(\$\d+)\|(.*)$/);
            return match?.[1] === reuse.id && (isResidentSession(match[3]) ||
                this.run(["show-option", "-qv", "-t", match[2], "@earmark_resident"]) === "resident");
        });
        if (reserved)
            throw new Error(`${RESIDENT_SESSION} is reserved for the resident. Use --detach to start another agent.`);
    }
    namePane(id: string, name: string): void {
        const plainName = paneName(name);
        const label = plainName;
        this.run(["select-pane", "-t", id, "-T", label]);
        this.run(["set-option", "-p", "-t", id, "@earmark_name", plainName]);
        if (this.run(["display-message", "-p", "-t", id, "#{window_panes}"]) === "1")
            this.run(["rename-window", "-t", id, label]);
    }
    create(l: {
        id: number;
        name: string;
        cwd: string;
        harness: string;
        session_uuid?: string | null;
        heartbeat: boolean;
        agent_name?: string | null;
        reuse?: PaneReuse | null;
        resident?: boolean;
        room?: Room | null;
        config_home?: string | null;
        google_mode?: string | null;
    }, argv: string[]): Pane {
        const google = l.harness === "antigravity" ? googleMode(l.google_mode) : null;
        if (l.harness === "antigravity" ? !google : l.google_mode != null)
            throw new Error("Invalid Antigravity mode");
        if (l.config_home != null && (!path.isAbsolute(l.config_home) || !["claude-code", "codex"].includes(l.harness)))
            throw new Error("A harness home must be an absolute path for Claude or Codex.");
        if (l.resident && l.reuse)
            throw new Error(`Resident launches cannot reuse another pane; Resident requires ${RESIDENT_SESSION}.`);
        if (l.room && (l.resident || l.reuse))
            throw new Error("A managed room is only for fresh, ordinary launches.");
        if (l.room && !validRoom(l.room))
            throw new Error("Invalid managed room");
        const existing = this.panes().find((p) => p.launch_id === l.id);
        if (existing)
            throw new Error(`Launch already has pane ${existing.id}; inspect it instead of starting another.`);
        if (l.reuse)
            this.verifyReuse(l.reuse);
        const sessions = l.reuse || l.resident || l.room ? [] : this.sessions(false)
            .filter(s => this.run(["show-option", "-qv", "-t", `=${s}:`, "@earmark_room"]) === "");
        let session = sessions.find((s) => this.run(["list-panes", "-s", "-t", `=${s}`, "-F", "#{pane_id}"]).split("\n").length < PANES_PER_SESSION);
        const homeVariable = l.harness === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
        const unset = l.config_home === null && ["claude-code", "codex"].includes(l.harness) ? ["/usr/bin/env", "-u", homeVariable] : [];
        const googleEnv = l.harness === "antigravity" ? googleSubscriptionEnvironment(agentPath(this.binary)) : [];
        const name = paneName(l.name), command = `exec ${[...googleEnv, ...unset, ...argv].map(quote).join(" ")}`;
        let id: string | undefined;
        try {
            if (l.reuse)
                id = l.reuse.id;
            else if (l.resident)
                id = this.newResidentSession(name, l.cwd, "exec /bin/sleep 60");
            else if (l.room)
                id = this.roomPane(l.room, name, l.cwd, "exec /bin/sleep 60");
            else if (session)
                id = this.run(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", session + ":", "-n", name, "-c", l.cwd, "exec /bin/sleep 60"]);
            else
                id = this.newSession(name, l.cwd, "exec /bin/sleep 60");
            this.run(["set-option", "-p", "-t", id, "remain-on-exit", "on"]);
            this.run(["set-window-option", "-t", id, "automatic-rename", "off"]);
            this.run(["set-window-option", "-t", id, "allow-rename", "off"]);
            this.run(["set-window-option", "-t", id, "pane-border-status", "top"]);
            const created = String(Date.now());
            if (l.reuse)
                this.verifyReuse(l.reuse);
            this.run(["set-option", "-p", "-t", id, "@earmark_launch", String(l.id)]);
            if (google)
                this.run(["set-option", "-p", "-t", id, "@earmark_google_mode", google]);
            const home = l.config_home ? ["-e", `${homeVariable}=${l.config_home}`] : [];
            this.run(["respawn-pane", "-k", "-t", id, "-c", l.cwd, "-e", `EARMARK_AGENT_NAME=${l.agent_name || ""}`, ...home, command], { ...process.env, PATH: agentPath(this.binary) });
            for (const [key, value] of Object.entries({ managed: "1", launch: String(l.id), harness: l.harness, uuid: l.session_uuid ?? "", heartbeat: l.heartbeat ? "1" : "0", resident: l.resident ? "resident" : "", created, last_wake: "0", last_mail: "0" }))
                this.run(["set-option", "-p", "-t", id, `@earmark_${key}`, value]);
            this.namePane(id, name);
            this.run(["set-option", "-p", "-t", id, "@earmark_pid", this.run(["display-message", "-p", "-t", id, "#{pane_pid}"])]);
            recordPaneStart(this, id);
            if (l.reuse)
                this.releasePane(l.reuse);
            const pane = this.panes().find((p) => p.id === id);
            if (!pane)
                throw new Error("New tmux pane disappeared during startup");
            return pane;
        }
        catch (error) {
            if (id && !l.reuse) {
                try {
                    this.kill(id);
                }
                catch { }
            }
            throw error;
        }
    }
    target(id: string): string {
        if (!/^%\d+$/.test(id))
            throw new Error("An exact tmux pane id is required");
        const row = this.run(["list-panes", "-a", "-F", "#{pane_id}|#{session_name}:#{window_index}.#{pane_index}"])
            .split("\n").find(line => line.startsWith(`${id}|`) && !line.slice(id.length + 1).startsWith("earmark-web-"));
        if (!row)
            throw new Error("The original tmux pane is unavailable");
        return row.slice(id.length + 1);
    }
    async targetAsync(id: string): Promise<string> {
        if (this.target !== TmuxRuntime.prototype.target)
            return this.target(id);
        if (!/^%\d+$/.test(id))
            throw new Error("An exact tmux pane id is required");
        const row = (await this.runAsync(["list-panes", "-a", "-F", "#{pane_id}|#{session_name}:#{window_index}.#{pane_index}"]))
            .split("\n").find(line => line.startsWith(`${id}|`) && !line.slice(id.length + 1).startsWith("earmark-web-"));
        if (!row)
            throw new Error("The original tmux pane is unavailable");
        return row.slice(id.length + 1);
    }
    screen(id: string): string { return this.run(["capture-pane", "-p", "-t", id]); }
    paneCwd(id: string): string | null {
        if (!/^%\d+$/.test(id))
            return null;
        const v = this.run(["display-message", "-p", "-t", id, "#{pane_current_path}"]).trim();
        return v.startsWith("/") ? v : null;
    }
    async screenAsync(id: string): Promise<string> {
        if (this.screen !== TmuxRuntime.prototype.screen)
            return this.screen(id);
        return this.runAsync(["capture-pane", "-p", "-t", id]);
    }
    async aliveAsync(id: string): Promise<boolean> {
        if (this.alive !== TmuxRuntime.prototype.alive)
            return this.alive(id);
        try {
            return await this.runAsync(["display-message", "-p", "-t", id, "#{pane_dead}"]) === "0";
        }
        catch {
            return false;
        }
    }
    alive(id: string): boolean {
        try {
            return this.run(["display-message", "-p", "-t", id, "#{pane_dead}"]) === "0";
        }
        catch {
            return false;
        }
    }
    closeOnExit(id: string): void {
        const pane = this.panes(true).find(p => p.id === id && !p.dead);
        if (!pane)
            throw new Error("The original managed pane is no longer running");
        this.run(["set-option", "-p", "-t", pane.id, "remain-on-exit", "off"]);
    }
    kill(id: string): void {
        if (!/^%\d+$/.test(id))
            throw new Error("An exact tmux pane id is required");
        this.run(["kill-pane", "-t", id]);
    }
    private composerLines(id: string, maxLines: number, allowPaste = false, raw = false, options: {
        waitingEndsTurn?: boolean;
        why?: (reason: string) => void;
    } = {}): string[] | null {
        const no = (reason: string) => { options.why?.(reason); return null; };
        if (!this.alive(id))
            return no("pane not alive");
        const position = () => this.run(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}"]);
        const before = position(), [x, y, mode] = before.split("|").map(Number);
        const lines = this.screen(id).split("\n");
        if (mode !== 0 || !Number.isInteger(y) || y < 0)
            return no(`cursor unusable (mode ${mode}, row ${y})`);
        if (before !== position())
            return no("cursor moved during the read");
        if ((lines[y] ?? "").slice(x).trim())
            return no(`text after the cursor (column ${x}, row ${y})`);
        if (/[^\s─━]/.test(lines[y + 1] ?? ""))
            return no(`row under the cursor row is not blank or a rule (row ${y + 1})`);
        let start = y;
        while (start >= 0 && y - start < maxLines && !/^\s*[›❯>]\s/.test(lines[start] ?? ""))
            start--;
        if (start < 0 || y - start >= maxLines)
            return no(`no prompt marker within ${maxLines} rows above the cursor (row ${y})`);
        if ((lines[start] ?? "").trimStart().startsWith("› ")) {
            const composer = readCodexComposer(this, id);
            if (!composer || composer.attachment || composer.cursorY !== composer.end || (composer.hidden && !allowPaste))
                return no("codex composer unreadable, attached, hidden or cursor not at its end");
            const currentLine = composer.rows[composer.cursorY - composer.start] ?? "";
            if (currentLine.slice(composer.cursorX).trim())
                return no("codex composer has text after the cursor");
            return raw ? null : composer.rows.map((row, i) => (i === 0 ? row.slice(2) : row).trim());
        }
        const below = lines.slice(y + 1);
        const codexWarningFooter = below.length === 3 && !below[0].trim() &&
            CODEX_MODEL_FOOTER.test(below[1].trim()) &&
            CODEX_STATUS_FOOTER.test(below[2].trim());
        if (!/^[─━]+$/.test((below[0] ?? "").trim()) && (below.length > 2 || below[0]?.trim()) && !codexWarningFooter)
            return no(`no closing rule under the composer (row ${y + 1})`);
        if ((lines[start] ?? "").trimStart().startsWith("› ")) {
            if (codexBlockedRows(lines.slice(Math.max(0, start - 12), start)))
                return no("codex control rows above the composer");
        }
        else {
            const control = CLAUDE_COMPOSER_CONTROL.exec(claudeControlRows(lines, start, y, options.waitingEndsTurn));
            if (control)
                return no(`control words "${control[0].toLowerCase()}" in the live rows (composer rows ${start}-${y}${options.waitingEndsTurn ? "; waiting line ends the turn" : ""})`);
        }
        if (raw)
            return lines.slice(start, y + 1);
        return lines.slice(start, y + 1).map((line, i) => (i === 0 ? line.replace(/^\s*[›❯>]\s*/, "") : line).trim());
    }
    composerDraft(id: string, harness?: string): boolean {
        if (harness === "antigravity") {
            const composer = readSync(this, googleComposerRead(id));
            return !!composer && !composer.empty && !!composer.text;
        }
        return this.composerDraftText(id) !== null;
    }
    composerDraftText(id: string): {
        text: string;
        hidden: boolean;
    } | null {
        const parts = this.composerLines(id, 60, true);
        if (!parts || !parts.join("").trim())
            return null;
        const [x, y] = this.run(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}"]).split("|").map(Number);
        if (!Number.isSafeInteger(y) || dimTextRegion(this.run(["capture-pane", "-e", "-p", "-t", id]), y - parts.length + 1, y, 2))
            return null;
        const rows = this.composerLines(id, 60, true, true);
        const first = rows?.[0].match(/^\s*❯[ \u00a0]/)?.[0];
        if (!rows || rows.length !== parts.length || !first || rows.slice(1).some(row => row.trim() && !row.startsWith("  "))) {
            return { text: parts.join("\n"), hidden: true };
        }
        const margins = rows.map((_, i) => i === 0 ? first.length : 2);
        const lines = rows.map((row, i) => row.slice(margins[i]).replace(/ +$/, ""));
        const last = rows.length - 1, exact = rows.length === 1 && Number.isSafeInteger(x) && /^[\x20-\x7e\u00a0-\u00ac\u00ae-\u02ff]*$/.test(lines[last]);
        if (exact)
            lines[last] += " ".repeat(Math.max(0, x - margins[last] - lines[last].length));
        const text = lines.join("\n");
        return { text, hidden: !exact || /\[Pasted (?:text|Content)|\[Image(?: #|\])|\[Attachment/i.test(text) };
    }
    composerContains(id: string, expected: string, harness?: string): boolean {
        return this.composerState(id, expected, harness === "antigravity" ? { harness } : {}) === "complete";
    }
    composerOwnPrefix(id: string, expected: string): number | null {
        if (!/^[\x20-\x7e]+$/.test(expected))
            return null;
        const [x, y, mode] = this.run(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}"]).split("|").map(Number);
        if (mode !== 0 || !Number.isSafeInteger(x) || !Number.isSafeInteger(y))
            return null;
        const line = this.screen(id).split("\n")[y] ?? "";
        const marker = /^([›❯])[ \u00a0]/.exec(line);
        if (!marker)
            return null;
        const raw = line.slice(2).replace(/ +$/, "");
        if (!raw || raw.length >= expected.length || !expected.startsWith(raw) || x !== 2 + raw.length)
            return null;
        const parts = this.composerLines(id, 12);
        if (!parts || parts.length !== 1 || parts[0] !== raw)
            return null;
        const draft = this.composerDraftText(id);
        if (!draft || (!draft.hidden && draft.text.replace(/ +$/, "") !== raw))
            return null;
        return raw.length;
    }
    composerState(id: string, expected: string, options: {
        waitingEndsTurn?: boolean;
        why?: (reason: string) => void;
        harness?: string;
        codexSplit?: boolean;
    } = {}): "complete" | "prefix" | null {
        const no = (reason: string) => { options.why?.(reason); return null; };
        if (options.codexSplit && options.harness !== "antigravity") {
            const whole = codexWholePaste(this, id, expected);
            if (whole?.complete)
                return "complete";
            if (whole) {
                options.why?.(`codex paste placeholder for ${whole.placeholder} of the prompt's ${whole.points} characters, nothing after it`);
                return "prefix";
            }
            const split = codexSplitPaste(this, id, expected);
            if (split?.complete)
                return "complete";
            if (split) {
                options.why?.(`codex paste placeholder for the first ${split.placeholder} characters, then ${split.drawn} of the remaining ${split.tail} drawn`);
                return "prefix";
            }
        }
        if (options.harness === "antigravity") {
            const composer = readSync(this, googleComposerRead(id));
            if (!composer)
                return no("antigravity composer unreadable (no settled ruled frame with its mode footer)");
            if (composer.empty || !composer.text)
                return no("antigravity composer empty (nothing drawn yet)");
            if (composer.clipped)
                return no(`antigravity composer taller than its box (${composer.clipped.hidden} rows not shown)`);
            return googleComposerMatch(composer.text, expected) ?? no(`antigravity composer does not read as the expected text (${composer.text.length} characters shown)`);
        }
        let gap = false, cursor = "";
        if (/^[\x20-\x7e]+$/.test(expected)) {
            const [x, y] = this.run(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}"]).split("|").map(Number);
            const line = this.screen(id).split("\n")[y] ?? "", end = line.trimEnd().length;
            if (x < end)
                return no(`cursor before the end of its row's text (column ${x} of ${end}, row ${y})`);
            if (/^\s*[›❯>][ \u00a0] /.test(line))
                return no("composer starts with a typed blank");
            gap = x > end;
            cursor = `cursor column ${x}, row ${y}; that row's text ends at column ${end}`;
        }
        const parts = this.composerLines(id, 12, false, false, { waitingEndsTurn: options.waitingEndsTurn, why: options.why });
        if (!parts)
            return null;
        let remaining = expected, row = 0;
        for (const part of parts) {
            if (!remaining.startsWith(part))
                return no(`composer row ${row + 1} of ${parts.length} is not the next part of the expected text (${expected.length - remaining.length} of ${expected.length} characters matched)`);
            remaining = remaining.slice(part.length).trimStart();
            row++;
        }
        if (!remaining) {
            if (!gap)
                return "complete";
            options.why?.(`blank cells before the cursor after the whole expected text (${cursor})`);
            return "prefix";
        }
        return remaining.length < expected.length ? "prefix" : no(`composer empty (${parts.length} row${parts.length === 1 ? "" : "s"}, nothing drawn yet)`);
    }
    paste(id: string, text: string, buffer: string): string {
        const bracketed = this.run(["display-message", "-p", "-t", id, "#{bracket_paste_flag}"]) === "1";
        const sent = bracketed ? text : text.replace(/\s*\n\s*/g, " ");
        if (Buffer.byteLength(sent, "utf8") > 8000)
            this.load(buffer, sent);
        else
            this.run(["set-buffer", "-b", buffer, "--", sent]);
        this.run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", id]);
        return sent;
    }
    growGoogleLaunch(id: string, launchId: number): (() => void) | null {
        const fields = "#{window_id}|#{pane_pid}|#{@earmark_launch}|#{window_panes}|#{window_linked}|#{session_attached}|#{pane_in_mode}|#{pane_dead}|#{window_height}|#{window-size}";
        const state = () => this.run(["display-message", "-p", "-t", id, fields]);
        try {
            const initial = state(), [window, pid, , , , , , , height] = initial.split("|");
            const identity = `${window}|${pid}|${launchId}|1|0|0|0|0`;
            if (!/^@\d+$/.test(window) || !/^\d+$/.test(pid) || !/^\d+$/.test(height) ||
                Number(height) < 10 || Number(height) >= 84 || initial !== `${identity}|${height}|latest` ||
                this.run(["show-options", "-wqv", "-t", window, "window-size"]) || state() !== initial)
                return null;
            this.run(["resize-window", "-t", window, "-y", "84"]);
            return () => {
                try {
                    const now = state().split("|");
                    now[4] = now[5] = "0";
                    if (now.join("|") !== `${identity}|84|manual`)
                        return;
                    this.run(["resize-window", "-t", window, "-y", height, ";", "set-window-option", "-u", "-t", window, "window-size"]);
                }
                catch { }
            };
        }
        catch {
            return null;
        }
    }
    googleExpandedPasteMatches(id: string, launchId: number, text: string): boolean {
        const composer = readSync(this, googleComposerRead(id, { launchId }));
        if (!composer || composer.empty || composer.clipped)
            return false;
        let offset = 0;
        for (const [index, row] of composer.text.split("\n").entries()) {
            if (index && text[offset] !== " " && text[offset] !== "\n")
                return false;
            if (index)
                offset++;
            if (!text.startsWith(row, offset))
                return false;
            offset += row.length;
        }
        return offset === text.length;
    }
    googleFirstPasteMatches(id: string, launchId: number, text: string): boolean {
        const marker = `[Pasted text #1 ${[...text].length} chars]`;
        return readSync(this, googleComposerRead(id, { launchId, marker }))?.text === marker;
    }
    composerHoldsPaste(id: string, text: string, harness?: string, onClipped?: () => void): boolean {
        if (harness === "antigravity") {
            const composer = readSync(this, googleComposerRead(id));
            if (!composer || composer.empty)
                return false;
            if (composer.clipped && onClipped) {
                onClipped();
                return false;
            }
            if (composer.clipped)
                return composer.width !== undefined && googleClippedHolds(composer.clipped, text, composer.width);
            const placeholder = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/.exec(composer.text);
            return placeholder ? Number(placeholder[1] ?? 0) === text.split("\n").length
                : composer.text.replace(/\s+/g, "") === text.replace(/\s+/g, "");
        }
        const parts = this.composerLines(id, 60, true);
        if (!parts)
            return false;
        const shown = parts.join(" ").trim();
        const claude = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/.exec(shown);
        if (claude)
            return Number(claude[1] ?? 0) === (text.match(/\n/g) ?? []).length;
        const codex = /^\[Pasted Content (\d+) chars\]$/.exec(shown);
        if (codex)
            return Number(codex[1]) === [...text].length;
        const squash = (value: string) => value.replace(/\s+/g, "");
        return squash(parts.join("")) === squash(text);
    }
    idle(id: string, harness?: string): boolean {
        return readSync(this, idleRead(id, harness), harness === "claude-code" ? this.claudeReadSequence(id, true) : undefined);
    }
    wakeIdle(id: string, harness?: string): boolean {
        if (this.idle !== TmuxRuntime.prototype.idle)
            return this.idle(id, harness);
        return readSync(this, idleRead(id, harness, true), harness === "claude-code" ? this.claudeReadSequence(id, true) : undefined);
    }
    async wakeIdleAsync(id: string, harness?: string): Promise<boolean> {
        if (this.idle !== TmuxRuntime.prototype.idle || this.wakeIdle !== TmuxRuntime.prototype.wakeIdle)
            return this.wakeIdle(id, harness);
        return readAsync(this, idleRead(id, harness, true));
    }
    providerLimitIdle(id: string, harness: string, model?: string | null): boolean {
        if (harness === "antigravity") {
            const notice = currentGoogleQuota(this.screen(id));
            try {
                return !!notice && readSync(this, idleRead(id, harness)) && currentGoogleQuota(this.screen(id)) === notice;
            }
            catch {
                return false;
            }
        }
        const quota = currentHarnessQuota(this.screen(id), model);
        if (!quota)
            return false;
        const mask = (screen: string) => {
            if (currentHarnessQuota(screen, model) !== quota)
                throw new Error("Provider notice changed");
            return screen.split("\n").map(row => currentHarnessQuota(row, model) ? (row.match(/\x1b\[[0-?]*[ -/]*[@-~]/g) ?? []).join("") : row).join("\n");
        };
        try {
            return readSync(this, idleRead(id, harness), args => {
                const value = this.run(args);
                return args[0] === "capture-pane" ? mask(value) : value;
            }, pane => mask(this.screen(pane)));
        }
        catch {
            return false;
        }
    }
    resumeStartupReady(id: string): {
        ready: boolean;
        reason: string;
    } { return claudeResumeReady(this, id); }
    async idleAsync(id: string, harness?: string): Promise<boolean> {
        if (this.idle !== TmuxRuntime.prototype.idle)
            return this.idle(id, harness);
        return readAsync(this, idleRead(id, harness));
    }
}
function* idleRead(id: string, harness?: string, wake = false): TmuxRead<boolean> {
    if (!(yield* aliveRead(id)))
        return false;
    if (harness === "antigravity")
        return Boolean((yield* googleComposerRead(id))?.empty) && !googleWorking(yield* screenRead(id));
    if (harness === "claude-code")
        return yield* claudeComposerIdleRead(id, wake);
    if (harness === "codex") {
        const composer = yield* codexComposerRead(id);
        return Boolean(composer?.empty && !composer.hidden);
    }
    const [x, y, mode] = (yield* command(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}"])).split("|").map(Number);
    const screen = (yield* screenRead(id)), lines = screen.split("\n"), line = lines[y] ?? "";
    if (/^❯[ \u00a0]/.test(line))
        return yield* claudeComposerIdleRead(id, wake);
    if (line.startsWith("› ")) {
        const composer = yield* codexComposerRead(id);
        return Boolean(composer?.empty && !composer.hidden);
    }
    const after = line.slice(x).trim();
    const codexGhost = x === 2 && line.startsWith("› ") && CODEX_MODEL_FOOTER.test((lines[y + 2] ?? "").trim());
    if (codexGhost && (lines.length > y + 4 || (lines.length === y + 4 && !CODEX_STATUS_FOOTER.test(lines[y + 3].trim()))))
        return false;
    const placeholder = !after || ((codexGhost || /^(?:Ask (?:Codex|anything)|Try ["“]|What would you like|Implement |Explain |Find and fix |Write tests for |Improve documentation|Use \/skills)/.test(after)) && dimTextAfter((yield* command(["capture-pane", "-e", "-p", "-t", id])), y, x));
    return mode === 0 && x <= 2 && /^\s*[›❯>]\s*$/.test(line.slice(0, x)) && placeholder && !/[^\s─━]/.test(lines[y + 1] ?? "") &&
        !/esc to interrupt|esc to cancel|allow once|approve|trust this folder|sign in|log in|not logged in|login required|rate limit reached|usage limit reached|reconnecting|bypass permissions mode/i.test(lines.slice(-12).join("\n"));
}
export function sameGoogleSnapshot(ansi: string, screen: string): boolean {
    const rows = (text: string) => text.split("\n").map(row => row.trimEnd()).join("\n").trimEnd();
    return rows(ansi.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")) === rows(screen);
}
function* googleComposerRead(id: string, firstPaste?: {
    launchId: number;
    marker?: string;
}): TmuxRead<(GoogleComposer & {
    width?: number;
}) | null> {
    if (!(yield* aliveRead(id)))
        return null;
    const fields = "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{@earmark_google_mode}";
    const args = ["display-message", "-p", "-t", id, firstPaste ? fields + "|#{@earmark_launch}|#{bracket_paste_flag}" : fields];
    const before = yield* command(args), screen = yield* screenRead(id);
    const ansi = yield* command(["capture-pane", "-e", "-p", "-t", id]);
    const composer = googleComposer(screen, ansi, before);
    if (firstPaste) {
        const [x, y, , , launch, bracketed] = before.split("|");
        if (!composer || composer.clipped || launch !== String(firstPaste.launchId) || bracketed !== "1" ||
            googleWorking(screen))
            return null;
        if (firstPaste.marker) {
            const row = "> " + firstPaste.marker;
            if (screen.split("\n")[Number(y)] !== row || Number(x) !== row.length)
                return null;
        }
        else {
            const rows = screen.split("\n"), end = Number(y) + 1;
            const start = end - composer.text.split("\n").length;
            const shown = rows.slice(start, end);
            if (start < 0 || !shown[0]?.startsWith("> ") ||
                shown.slice(1).some(row => row && !row.startsWith("  ")))
                return null;
            composer.text = shown.map(row => row.slice(2)).join("\n");
        }
    }
    let width: number | undefined;
    if (composer?.clipped) {
        if (googleWorking(screen))
            return null;
        width = Number(yield* command(["display-message", "-p", "-t", id, "#{pane_width}"]));
        if (!Number.isSafeInteger(width))
            return null;
    }
    if (before !== (yield* command(args)) || screen !== (yield* screenRead(id)) || !sameGoogleSnapshot(ansi, screen))
        return null;
    return composer && width !== undefined ? { ...composer, width } : composer;
}
export function claudeComposerIdle(runtime: TmuxRuntime, id: string, wake = false): boolean {
    return readSync(runtime, claudeComposerIdleRead(id, wake), runtime.claudeReadSequence?.(id));
}
const backgroundLogged = new Map<string, string>();
function logBackground(id: string, wake: boolean, key: string | null, message = ""): void {
    const tag = `${wake ? "wake" : "idle"}:${id}`;
    if (key === null) {
        backgroundLogged.delete(tag);
        return;
    }
    if (backgroundLogged.get(tag) === key)
        return;
    if (backgroundLogged.size > 500)
        backgroundLogged.clear();
    backgroundLogged.set(tag, key);
    console.error(`earmark: claude composer ${id} (${wake ? "wake check" : "idle check"}): ${message}`);
}
function* claudeComposerIdleRead(id: string, wake = false): TmuxRead<boolean> {
    const position = ["display-message", "-p", "-t", id,
        "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"];
    const before = yield* command(position), [x, y, mode, width, height] = before.split("|").map(Number);
    if (x !== 2 || mode !== 0 || !Number.isSafeInteger(y) || y < 1 ||
        !Number.isSafeInteger(width) || width < 4 || !Number.isSafeInteger(height) || y + 1 >= height)
        return false;
    const capture = ["capture-pane", "-e", "-p", "-t", id];
    const ansi = yield* command(capture);
    const plain = ansi.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g, "");
    const lines = plain.split("\n"), line = lines[y] ?? "";
    if (!/^❯[ \u00a0]/.test(line) || !new RegExp(`^[─━]{${width}}$`).test(lines[y - 1] ?? "") ||
        !new RegExp(`^[─━]{${width}}$`).test(lines[y + 1] ?? ""))
        return false;
    const area = lines.slice(Math.max(0, y - 3)).join("\n");
    if (/\[Image(?: #|\])|\[Attachment|\[Pasted /i.test(area))
        return false;
    const region = claudeComposerRegion(lines, y, wake);
    if (!region.done && !region.bounded) {
        logBackground(id, wake, "held", "busy: background work on screen and no finished-turn line");
        return false;
    }
    const signal = claudeBusySignal(region.live, lines.slice(y + 2));
    const card = signal === "control" && CLAUDE_FEEDBACK_CARD.test([...region.live, ...lines.slice(y + 2)].join("\n"));
    if (region.waiting)
        logBackground(id, wake, `waiting:${signal ?? "none"}:${region.live[0]}`, `main turn ended with background work pending ("${region.live[0]}"); ` +
            (signal ? `busy: ${card ? "Claude's feedback draft card over the composer (never answered here: a digit would answer it; the fast watch alone may press 0 once after 60 s)" : `${signal} signal`}`
                : "no busy signal: idle if the composer is empty and the screen holds still"));
    else if (signal)
        logBackground(id, wake, `signal:${card ? "feedback" : signal}`, card
            ? `busy: Claude's feedback draft card over the composer (1 review · 2 send · 0 dismiss); never answered here; the fast watch presses 0 once after 60 s (stuckPrompts.feedbackCardDismiss), else a person presses 0 in the pane`
            : `busy: ${signal} signal${region.done ? " under a finished-turn line" : ""}`);
    else
        logBackground(id, wake, null);
    if (signal)
        return false;
    if (!claudeEmptyRendition(ansi, y, line.length === 2))
        return false;
    if (before !== (yield* command(position))) {
        logUnstable(id, wake, "cursor or pane size moved during the read");
        return false;
    }
    const again = yield* command(capture);
    if (ansi !== again) {
        if (!wake || !claudeWakeCapturesSame(ansi, again)) {
            logUnstable(id, wake, `screen moved during the read (${differingRows(ansi, again)})`);
            return false;
        }
        logUnstable(id, wake, "agent list ticked during the read; rows above it unchanged: still idle");
    }
    if (before !== (yield* command(position))) {
        logUnstable(id, wake, "cursor or pane size moved during the read (second look)");
        return false;
    }
    return true;
}
const unstableLogged = new Map<string, number>();
function logUnstable(id: string, wake: boolean, message: string): void {
    if (!wake)
        return;
    const key = `${id}|${message.replace(/\(.*\)/, "")}`, at = Date.now();
    if (at - (unstableLogged.get(key) ?? -Infinity) < 60000)
        return;
    if (unstableLogged.size > 500)
        unstableLogged.clear();
    unstableLogged.set(key, at);
    console.error(`earmark: claude composer ${id} (wake check): ${message}`);
}
export function claudeResumeReady(runtime: TmuxRuntime, id: string): {
    ready: boolean;
    reason: string;
} {
    try {
        return readSync(runtime, claudeResumeReadyRead(id), runtime.claudeReadSequence?.(id, true));
    }
    catch (error) {
        return { ready: false, reason: `unreadable (${error instanceof Error ? error.message.slice(0, 80) : "error"})` };
    }
}
export const CLAUDE_RESUME_TAIL = 6;
const CLAUDE_LIMIT_MENU = /Stop and wait for (?:the )?limit to reset|What do you want to do\?/i;
const CLAUDE_NUMBERED_CHOICE = /^\s*[❯›>]?\s*[1-9][.)]\s+\S/;
function* claudeResumeReadyRead(id: string): TmuxRead<{
    ready: boolean;
    reason: string;
}> {
    if (!(yield* aliveRead(id)))
        return { ready: false, reason: "pane is not alive" };
    const position = ["display-message", "-p", "-t", id,
        "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"];
    const before = yield* command(position), [x, y, mode, width, height] = before.split("|").map(Number);
    if (x !== 2 || mode !== 0 || !Number.isSafeInteger(y) || y < 1 ||
        !Number.isSafeInteger(width) || width < 4 || !Number.isSafeInteger(height) || y + 1 >= height)
        return { ready: false, reason: "cursor is not at the start of a composer" };
    const capture = ["capture-pane", "-e", "-p", "-t", id];
    const ansi = yield* command(capture);
    const plain = ansi.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g, "");
    const lines = plain.split("\n"), line = lines[y] ?? "";
    if (!/^❯[  ]/.test(line) || !new RegExp(`^[─━]{${width}}$`).test(lines[y - 1] ?? "") ||
        !new RegExp(`^[─━]{${width}}$`).test(lines[y + 1] ?? ""))
        return { ready: false, reason: "no composer frame at the cursor" };
    if (/\[Image(?: #|\])|\[Attachment|\[Pasted /i.test(lines.slice(Math.max(0, y - 3)).join("\n")))
        return { ready: false, reason: "an image, attachment or paste placeholder by the composer" };
    const tail = lines.slice(0, y - 1).filter(rowShown).slice(-CLAUDE_RESUME_TAIL), below = lines.slice(y + 2);
    const signal = claudeBusySignal(tail, below);
    if (signal)
        return { ready: false, reason: `${signal} signal on the last rows` };
    if (CLAUDE_LIMIT_MENU.test([...tail, ...below].join("\n")))
        return { ready: false, reason: "usage-limit choice menu" };
    if (below.some(row => CLAUDE_NUMBERED_CHOICE.test(row)))
        return { ready: false, reason: "a numbered choice under the composer" };
    if (!claudeEmptyRendition(ansi, y, line.length === 2))
        return { ready: false, reason: "the composer holds text" };
    if (before !== (yield* command(position)) || ansi !== (yield* command(capture)) || before !== (yield* command(position)))
        return { ready: false, reason: "the screen changed during the read" };
    return { ready: true, reason: "empty composer; no control, spinner, menu or dialog on the last rows; history above not read for background work" };
}
const CLAUDE_CONTROL = /esc to interrupt|esc to cancel|allow once|always allow|approve|trust this folder|sign in|log in|not logged in|login required|rate limit reached|usage limit reached|reconnecting|bypass permissions mode|press enter to continue|\b1 (?:to )?review\s*[·|]\s*2 (?:to )?send\b/i;
const CLAUDE_CHOICE = /^\s*[❯›>]?\s*[1-9][.)]\s+(?:Yes|No)\b/;
const CLAUDE_FEEDBACK_CARD = /\b1 (?:to )?review\s*[·|]\s*2 (?:to )?send\b/i;
const CLAUDE_SPINNER = /^[✻✢✳✶✽✺✹✷✸·*] \S[^\n]*…/u;
const CLAUDE_TIMER = /\((?:\d+h )?(?:\d+m )?\d+s · (?:[↑↓] [\d.]+k? tokens|thinking|thought)/;
const CLAUDE_RUNNING = /^\s*⎿\s+(?:Running|Waiting)…|Compacting conversation/;
export function claudeBusySignal(live: string[], below: string[]): "control" | "working" | "menu" | null {
    const rows = [...live, ...below];
    if (CLAUDE_CONTROL.test(rows.join("\n")) || below.some(row => CLAUDE_CHOICE.test(row)))
        return "control";
    if (live.some(row => CLAUDE_SPINNER.test(row) || CLAUDE_RUNNING.test(row)) || rows.some(row => CLAUDE_TIMER.test(row)))
        return "working";
    if (below.some(row => /^\s*[❯›>](?:\s|$)/.test(row)))
        return "menu";
    return null;
}
const CLAUDE_TASKS = "(?:(?:1 shell|(?:[2-9]|[1-9][0-9]+) shells)(?:, (?:1 monitor|(?:[2-9]|[1-9][0-9]+) monitors))?|1 monitor|(?:[2-9]|[1-9][0-9]+) monitors)";
const CLAUDE_DONE_DAY = "(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day(?:, (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [1-9][0-9]?(?: at|,))? )?";
export const CLAUDE_TURN_DONE = new RegExp(`^✻ \\p{L}+ for (?:\\d+h )?(?:\\d+m )?\\d+s · done ${CLAUDE_DONE_DAY}\\d{1,2}:\\d{2} [AP]M` +
    `(?: · (?:1 message|[1-9][0-9]* messages) hidden \\(/focus to show\\))?(?: · ${CLAUDE_TASKS} still running)?$`, "u");
export const CLAUDE_TURN_WAITING = new RegExp("^✻ Waiting for" +
    "(?: (?:1 background agent|(?:[2-9]|[1-9][0-9]+) background agents)(?: and (?:1 dynamic workflow|(?:[2-9]|[1-9][0-9]+) dynamic workflows))?" +
    "| (?:1 dynamic workflow|(?:[2-9]|[1-9][0-9]+) dynamic workflows))" +
    " to finish(?: · (?:1 message|[1-9][0-9]* messages) hidden \\(/focus to show\\))?$", "u");
export const CLAUDE_NOTICE_ROWS = 3;
const CLAUDE_BACKGROUND = /still running|\b\d+ (?:background )?(?:shell|monitor|agent|task)s?\b/i;
const CLAUDE_FINISHED_CALLS = /\bRan \d+ shell commands?\b/g;
const rowShown = (row: string) => Boolean(row.trim()) && !/^[─━]+$/.test(row.trim());
export function claudeNoticeRowsBounded(rows: string[]): boolean {
    return rows.filter(rowShown).length <= CLAUDE_NOTICE_ROWS;
}
const CLAUDE_COMPACTED = /^[⏺●∷] Compacted while idle, before the prompt cache expired(?: ·[ \u00a0]turn off with "idleCompaction": false in settings\.json)?$/;
const CLAUDE_COMPACTION_TASK = /^[⏺●] Task ".+" still running in background$/;
const CLAUDE_COMPACTION_ROWS = 40;
function claudeCompactionBlock(lines: string[], end: number): {
    done: number;
    closing: number;
} | null {
    const bottom = Math.max(0, end - CLAUDE_COMPACTION_ROWS);
    let closing = -1;
    for (let i = end - 1; i >= bottom; i--) {
        if (CLAUDE_TURN_DONE.test(lines[i] ?? ""))
            return null;
        if (CLAUDE_COMPACTED.test((lines[i] ?? "").trimEnd())) {
            closing = i;
            break;
        }
    }
    if (closing < 0)
        return null;
    for (let i = closing - 1; i >= bottom; i--) {
        const row = lines[i] ?? "";
        if (CLAUDE_TURN_DONE.test(row))
            return { done: i, closing };
        if (row.trim() && !/^ *⎿ /.test(row) && !/^ {4,}\S/.test(row) && !CLAUDE_COMPACTION_TASK.test(row.trimEnd()))
            return null;
    }
    return null;
}
const CLAUDE_COMPACT_DONE = /^ {2}⎿[ \u00a0]{2}Compacted \(ctrl\+o to see full summary\)$/;
const CLAUDE_COMPACT_PROMPT = /^❯[ \u00a0]\/compact(?:[ \u00a0]|$)/;
function claudeTypedCompactLine(lines: string[], end: number): number {
    const bottom = Math.max(0, end - CLAUDE_COMPACTION_ROWS);
    let marker = -1;
    for (let i = end - 1; i >= bottom && marker < 0; i--) {
        const row = (lines[i] ?? "").trimEnd();
        if (CLAUDE_TURN_DONE.test(row) || CLAUDE_TURN_WAITING.test(row) || CLAUDE_COMPACTED.test(row) || /^❯/.test(row))
            return -1;
        if (CLAUDE_COMPACT_DONE.test(row))
            marker = i;
    }
    if (marker < 0)
        return -1;
    for (let i = marker - 1; i >= Math.max(0, marker - CLAUDE_COMPACTION_ROWS); i--) {
        const row = (lines[i] ?? "").trimEnd();
        if (/^❯/.test(row))
            return CLAUDE_COMPACT_PROMPT.test(row) ? marker : -1;
        if (/^\s*⎿/.test(row) || CLAUDE_TURN_DONE.test(row) || CLAUDE_TURN_WAITING.test(row) || CLAUDE_COMPACTED.test(row))
            return -1;
    }
    return -1;
}
function claudeCompactedLine(lines: string[], end: number): number {
    for (let i = end - 1; i >= Math.max(0, end - CLAUDE_COMPACTION_ROWS); i--) {
        if (CLAUDE_TURN_DONE.test(lines[i] ?? ""))
            return -1;
        if (CLAUDE_COMPACTED.test((lines[i] ?? "").trimEnd()))
            return i;
    }
    return -1;
}
export function claudeTurnRegion(lines: string[], end: number, options: {
    waitingEndsTurn?: boolean;
} = {}): {
    live: string[];
    bounded: boolean;
    done: boolean;
    waiting: boolean;
} {
    let source = lines, block = claudeCompactionBlock(lines, end);
    if (!block) {
        const cut = claudeCutPanelBorder(lines, end), found = cut ? claudeCompactionBlock(cut, end) : null;
        if (found && lines.slice(found.done, end).every((row, i) => !rowShown(row) || cut![found.done + i] !== row)) {
            source = cut!;
            block = found;
        }
    }
    if (block) {
        const after = source.slice(block.closing + 1, end);
        return { live: [source[block.done], ...after], bounded: claudeNoticeRowsBounded(after), done: true, waiting: false };
    }
    const closing = claudeCompactedLine(lines, end);
    if (closing >= 0) {
        const after = lines.slice(closing + 1, end);
        return { live: [lines[closing], ...after], bounded: claudeNoticeRowsBounded(after), done: true, waiting: false };
    }
    const typed = claudeTypedCompactLine(lines, end);
    if (typed >= 0) {
        const after = lines.slice(typed + 1, end);
        return { live: [lines[typed], ...after], bounded: claudeNoticeRowsBounded(after), done: true, waiting: false };
    }
    let text = end;
    if (/^[─━]{8,}$/.test((lines[text - 1] ?? "").trim()))
        text--;
    while (text > 0 && !(lines[text - 1] ?? "").trim())
        text--;
    const above = lines.slice(Math.max(0, text - 12), end);
    const ended = (row: string) => CLAUDE_TURN_DONE.test(row) || (!!options.waitingEndsTurn && CLAUDE_TURN_WAITING.test(row.trimEnd()));
    const turn = (rows: string[]) => {
        let from = 0, done = false;
        for (let i = rows.length - 1; i >= 0; i--)
            if (ended(rows[i])) {
                from = i;
                done = true;
                break;
            }
        return { live: rows.slice(from), bounded: !done || claudeNoticeRowsBounded(rows.slice(from + 1)), done,
            waiting: done && !CLAUDE_TURN_DONE.test(rows[from]) };
    };
    const plain = turn(above);
    const panel = plain.done ? null : claudeWithoutSidePanel(above) ?? claudeWithoutTrailingBorder(above) ?? claudeConversationColumn(above, lines.slice(0, end));
    const cut = panel ? turn(panel) : null;
    const { live, bounded, done, waiting } = cut?.done ? cut : plain;
    if (done)
        return { live, bounded, done, waiting };
    const visible = lines.slice(0, end);
    let from = 0, at = -1;
    for (let i = visible.length - 1; i >= 0; i--) {
        const bare = visible[i].replace(/[ \t]*│[ \t]*$/, "");
        if (CLAUDE_TURN_DONE.test(bare.trimEnd())) {
            from = i;
            if (bare !== visible[i])
                at = visible[i].lastIndexOf("│");
            break;
        }
    }
    const panelAbove = at < 0 ? [] : visible.slice(0, from).map(row => { const bar = row.indexOf("│"); return bar < 0 ? row : row.slice(bar + 1); });
    return { live, bounded: !CLAUDE_BACKGROUND.test([...panelAbove, ...visible.slice(from)].join("\n").replace(CLAUDE_FINISHED_CALLS, "")), done: false, waiting: false };
}
function claudeCutPanelBorder(lines: string[], end: number): string[] | null {
    const bottom = Math.max(0, end - CLAUDE_COMPACTION_ROWS);
    let nearest = "";
    for (let i = end - 1; i >= bottom && !nearest; i--)
        if (rowShown(lines[i] ?? ""))
            nearest = lines[i];
    const at = nearest.indexOf("│");
    if (at < 2 || nearest.slice(at + 1).trim())
        return null;
    return lines.map((row, i) => i >= bottom && i < end && row.indexOf("│") === at && !row.slice(at + 1).trim() ? row.slice(0, at).trimEnd() : row);
}
export function claudeWithoutTrailingBorder(rows: string[]): string[] | null {
    const shown = rows.filter(rowShown);
    const last = (row: string) => { const t = row.trimEnd(); return t.endsWith("│") ? t.length - 1 : -1; };
    const at = shown.length ? last(shown[0]) : -1;
    if (at < 2 || !shown.every(row => last(row) === at && !/^.{0,1}│/.test(row)))
        return null;
    const cut = rows.map(row => rowShown(row) ? row.slice(0, at).trimEnd() : row);
    let done = -1;
    for (let i = cut.length - 1; i >= 0 && done < 0; i--)
        if (CLAUDE_TURN_DONE.test(cut[i]))
            done = i;
    return done >= 0 && rows[done].indexOf("│") === at ? cut : null;
}
export function claudeConversationColumn(rows: string[], visible: string[] = rows): string[] | null {
    const shown = rows.filter(rowShown);
    const at = shown[0]?.indexOf("│") ?? -1;
    if (at < 2 || !shown.every(row => row.indexOf("│") === at))
        return null;
    const panelSide = visible.map(row => { const bar = row.indexOf("│"); return bar < 0 ? "" : row.slice(bar + 1); }).join("\n");
    if (CLAUDE_BACKGROUND.test(panelSide.replace(CLAUDE_FINISHED_CALLS, "")))
        return null;
    const cut = rows.map(row => rowShown(row) ? row.slice(0, at).trimEnd() : row);
    let done = -1;
    for (let i = cut.length - 1; i >= 0 && done < 0; i--)
        if (CLAUDE_TURN_DONE.test(cut[i]))
            done = i;
    if (done < 0 || CLAUDE_BACKGROUND.test(cut.slice(done).join("\n").replace(CLAUDE_FINISHED_CALLS, "")))
        return null;
    return cut;
}
export function claudeWithoutSidePanel(rows: string[]): string[] | null {
    const shown = rows.filter(rowShown);
    const at = shown[0]?.indexOf("│") ?? -1;
    if (at < 2 || !shown.every(row => row.indexOf("│") === at && !row.slice(at + 1).trim()))
        return null;
    return rows.map(row => rowShown(row) ? row.slice(0, at).trimEnd() : row);
}
function claudeComposerRegion(lines: string[], start: number, wake: boolean, cursor = start) {
    if (!wake)
        return claudeTurnRegion(lines, start);
    const marker = claudeTypedCompactLine(lines, start);
    const rule = lines[start - 1] ?? "";
    let scan = lines;
    if (marker >= 0 && CLAUDE_RULE_ROW.test(rule) && rule === lines[cursor + 1] && /^❯[ \u00a0]/.test(lines[start])) {
        for (let i = marker + 1; i < start - 1; i++) {
            const row = lines[i];
            const file = /^ {2}⎿[ \u00a0]{2}Referenced file ([A-Za-z0-9_./-]+)$/.exec(row);
            if (!file || row.length > rule.length)
                break;
            let path = file[1];
            const first = i;
            if (row.length === rule.length) {
                const next = lines[i + 1] ?? "";
                if (next.length >= rule.length || /^ {5}approve$/i.test(next) || !/^ {5}[A-Za-z0-9_./-]+$/.test(next))
                    break;
                path += next.slice(5);
                i++;
            }
            if (!/[./]/.test(path) || /(?:^|\/)\.{0,2}$/.test(path))
                break;
            if (!/approve/i.test(path))
                continue;
            if (scan === lines)
                scan = lines.slice();
            for (let j = first; j <= i; j++)
                scan[j] = lines[j].replace(/approve/gi, "_______");
        }
    }
    return claudeTurnRegion(scan, start, { waitingEndsTurn: true });
}
function claudeControlRows(lines: string[], start: number, y: number, waitingEndsTurn = false): string {
    return [...claudeComposerRegion(lines, start, waitingEndsTurn, y).live, ...lines.slice(y + 1)].join("\n");
}
const CLAUDE_COMPOSER_CONTROL = /esc to interrupt|esc to cancel|allow once|approve|trust this folder|sign in|log in|reconnecting/i;
const CLAUDE_RULE_ROW = /^[─━]{4,}$/;
const CLAUDE_AGENT_LIST_ROW = /^  [⏺◯] \S/u;
const CLAUDE_AGENT_TICK = /\s+(?:\d+d \d+h \d+m|(?:\d+h )?(?:\d+m )?\d+s) · [↑↓] [\d.]+[kKmMbB]? tokens\s*$/u;
const CLAUDE_AGENT_TICK_EXACT = new RegExp(CLAUDE_AGENT_TICK.source.replace(/\\s\*\$$/, "$"), "u");
function claudeAgentListRow(lines: string[]): number {
    let y = -1;
    for (let i = lines.length - 2; i >= 1 && y < 0; i--)
        if (/^❯[ \u00a0]/.test(lines[i]) && CLAUDE_RULE_ROW.test(lines[i - 1]) && lines[i + 1] === lines[i - 1])
            y = i;
    if (y < 0)
        return -1;
    const list = lines.slice(y + 2).findIndex(row => /^  ⏺ \S/u.test(row));
    if (list < 0)
        return -1;
    const at = y + 2 + list;
    return lines.slice(at).every(row => !row.trim() || CLAUDE_AGENT_LIST_ROW.test(row)) ? at : -1;
}
export function claudeWakeScreenKey(screen: string): string | null {
    const lines = screen.split("\n"), at = claudeAgentListRow(lines);
    if (at < 0)
        return null;
    return [...lines.slice(0, at), ...lines.slice(at).map(row => row.replace(CLAUDE_AGENT_TICK, " ‹ticking›"))].join("\n");
}
export function claudeWakeCapturesSame(a: string, b: string): boolean {
    if (a === b)
        return true;
    const strip = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g, "");
    const ra = a.split("\n"), rb = b.split("\n");
    if (ra.length !== rb.length)
        return false;
    const pa = ra.map(strip), pb = rb.map(strip), at = claudeAgentListRow(pa);
    if (at < 0 || at !== claudeAgentListRow(pb))
        return false;
    for (let i = 0; i < at; i++)
        if (ra[i] !== rb[i])
            return false;
    const tick = (row: string) => row.replace(CLAUDE_AGENT_TICK_EXACT, " ‹ticking›");
    return pa.slice(at).every((row, i) => tick(row) === tick(pb[at + i]));
}
export function differingRows(a: string, b: string, limit = 6): string {
    const ra = a.split("\n"), rb = b.split("\n"), rows: number[] = [];
    for (let i = 0; i < Math.max(ra.length, rb.length) && rows.length < limit; i++)
        if (ra[i] !== rb[i])
            rows.push(i);
    return rows.length ? `row${rows.length > 1 ? "s" : ""} ${rows.join(", ")}${rows.length === limit ? " …" : ""} of ${Math.max(ra.length, rb.length)}` : "no row (same text)";
}
const CLAUDE_STATUS_CONTROL = /⏵⏵|⏸|❯|\? for shortcuts|esc to interrupt|esc to cancel|allow once|approve|trust this folder|sign in|log in|not logged in|login required|rate limit reached|usage limit reached|reconnecting|bypass permissions|accept edits|auto mode|plan mode|manual mode/i;
export function claudeFooterRow(below: string[]): string | null {
    const shown = below.filter(row => row.trim());
    if (shown.length < 1 || shown.length > 3)
        return null;
    return shown.slice(0, -1).every(row => !CLAUDE_STATUS_CONTROL.test(row)) ? shown[shown.length - 1] : null;
}
export const CLAUDE_BYPASS_MODE = "⏵⏵ bypass permissions on";
export const CLAUDE_ANY_MODE = "(?:⏵⏵ (?:bypass permissions|accept edits|auto mode|don't ask)|⏸ (?:plan mode|manual mode)) on";
export function claudeSupportedFooter(row: string, mode = CLAUDE_BYPASS_MODE): boolean {
    if (new RegExp(`^\\s*${mode} \\(shift\\+tab to cycle\\)(?: .*)?$`).test(row))
        return true;
    const any = mode === CLAUDE_ANY_MODE;
    if (any && row === "  ? for shortcuts")
        return true;
    const shells = "(?:1 shell|(?:[2-9]|[1-9][0-9]+) shells)";
    const monitors = "(?:1 monitor|(?:[2-9]|[1-9][0-9]+) monitors)";
    const agents = "(?:1 agent|(?:[2-9]|[1-9][0-9]) agents)";
    if (any && new RegExp(`^  ⏸ manual mode on(?: · ← ${agents})?$`).test(row))
        return true;
    const artifact = "(?: · ⧉ [A-Za-z0-9][A-Za-z0-9._-]{0,63})?";
    const hints = `(?:(?: · ↓ to manage)?(?: · ← ${agents})?| · ← ${agents} · ↓ to manage)`;
    return new RegExp(`^  ${any ? `(?:${mode} · )?` : `${mode} · `}(?:${shells}(?:, ${monitors})?|${monitors})${artifact}${hints}$`).test(row);
}
export function claudeEmptyRendition(ansi: string, y: number, blank: boolean): boolean {
    const attributes = new Set<number>();
    const apply = (parameters: string) => {
        if (!/^[0-9;]*$/.test(parameters)) {
            attributes.add(-1);
            return;
        }
        const values = (parameters || "0").split(";").map(Number);
        for (let k = 0; k < values.length; k++) {
            const v = values[k];
            if (v === 38 || v === 48 || v === 58) {
                const count = values[k + 1] === 2 ? 3 : values[k + 1] === 5 ? 1 : 0;
                if (!count || values.slice(k + 2, k + 2 + count).length !== count ||
                    values.slice(k + 2, k + 2 + count).some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
                    attributes.add(-1);
                    return;
                }
                k += count + 1;
            }
            else if (v === 0)
                attributes.clear();
            else if (v === 22) {
                attributes.delete(1);
                attributes.delete(2);
            }
            else if ([23, 24, 25, 27, 28, 29, 55].includes(v))
                attributes.delete(v === 55 ? 53 : v - 20);
            else if (![39, 49, 59].includes(v) && !(v >= 30 && v <= 37) && !(v >= 40 && v <= 47) &&
                !(v >= 90 && v <= 97) && !(v >= 100 && v <= 107))
                attributes.add(v);
        }
    };
    const rows = ansi.split("\n");
    for (const sgr of rows.slice(0, y).join("\n").matchAll(/\x1b\[([0-?]*[ -/]*)m/g))
        apply(sgr[1]);
    const row = rows[y] ?? "";
    let column = 0, found = false;
    for (let i = 0; i < row.length;) {
        const sgr = row.slice(i).match(/^\x1b\[([0-9;]*)m/);
        if (sgr) {
            apply(sgr[1]);
            i += sgr[0].length;
            continue;
        }
        const ch = String.fromCodePoint(row.codePointAt(i)!);
        i += ch.length;
        if (/[\x00-\x1f\x7f]/.test(ch))
            return false;
        if (column < 2) {
            if (attributes.size)
                return false;
        }
        else {
            if (blank || attributes.size !== 1 || !attributes.has(2))
                return false;
            if (ch.trim())
                found = true;
        }
        column++;
    }
    return blank ? column === 2 && attributes.size === 0 : found;
}
const CODEX_STATUS_CONTROL = /esc to (?:interrupt|cancel)|allow once|always allow|approve|trust this|sign in|log in|not logged in|login required|reconnecting|press enter|rate limit reached|usage limit reached/i;
export function codexStatusRow(row: string, working = false): boolean {
    const text = row.trim();
    if (!text || CODEX_MODEL_FOOTER.test(text) || /^[›❯>](?:\s|$)/.test(text) || CODEX_STATUS_CONTROL.test(text))
        return false;
    if (/\btab to queue message\b/.test(text))
        return working && text === "tab to queue message";
    return true;
}
export type CodexComposer = {
    position: string;
    start: number;
    end: number;
    cursorX: number;
    cursorY: number;
    rows: string[];
    ansi: string;
    screen: string;
    empty: boolean;
    hidden: boolean;
    attachment: boolean;
};
export function readCodexComposer(runtime: TmuxRuntime, id: string, working = false): CodexComposer | null {
    return readSync(runtime, codexComposerRead(id, working));
}
function* codexComposerRead(id: string, working = false): TmuxRead<CodexComposer | null> {
    if (!(yield* aliveRead(id)))
        return null;
    const position = ["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"];
    const before = yield* command(position), [x, y, mode] = before.split("|").map(Number);
    if (mode !== 0 || !Number.isSafeInteger(x) || x < 0 || !Number.isSafeInteger(y) || y < 0)
        return null;
    const ansi = yield* command(["capture-pane", "-e", "-p", "-t", id]);
    const screen = ansi.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g, "");
    const lines = screen.split("\n");
    let model = lines.length - 1;
    if (codexStatusRow(lines[model] ?? "", working))
        model--;
    const footer = (lines[model] ?? "").trim();
    
    if (!CODEX_MODEL_FOOTER.test(footer) || lines[model - 1]?.trim())
        return null;
    const end = model - 2;
    if (y > end || y < 0)
        return null;
    let start = y;
    while (start >= 0 && end - start < 60 && !lines[start].startsWith("› "))
        start--;
    if (start < 0 || end - start >= 60 || codexBlockedRows(lines.slice(Math.max(0, start - 12), start), working))
        return null;
    if (before !== (yield* command(position)))
        return null;
    const rows = lines.slice(start, end + 1);
    if (rows.some(row => /[↑↓▴▾▲▼]$/.test(row.trimEnd())))
        return null;
    const visible = rows.map((row, i) => i ? row.trim() : row.slice(2).trim()).join("");
    const empty = start === y && x === 2 && ((visible === "" && start === end) || dimTextRegion(ansi, start, end, 2));
    const inputArea = rows.join("\n") + "\n" + lines.slice(Math.max(0, start - 3), start).join("\n");
    const attachment = /\[Image #|\[Image\]|\[Attachment/i.test(inputArea);
    return { position: before, start, end, cursorX: x, cursorY: y, rows, ansi, screen, empty,
        attachment, hidden: attachment || /\[Pasted (?:Content|text)/i.test(inputArea) };
}
export function codexSplitPaste(runtime: TmuxRuntime, id: string, expected: string): {
    placeholder: number;
    tail: number;
    drawn: number;
    complete: boolean;
} | null {
    const points = [...expected];
    let composer: CodexComposer | null;
    try {
        composer = readCodexComposer(runtime, id);
    }
    catch {
        return null;
    }
    if (!composer || composer.attachment || composer.empty || composer.cursorY !== composer.end)
        return null;
    if (composer.rows.some((row, i) => !/^[\x20-\x7e]*$/.test(i ? row : row.slice(2))))
        return null;
    const current = composer.rows[composer.cursorY - composer.start] ?? "", end = current.trimEnd().length;
    if (composer.cursorX < end)
        return null;
    const parts = composer.rows.map((row, i) => (i ? row : row.slice(2)).trim());
    const head = /^\[Pasted Content (\d+) chars\]/.exec(parts[0]);
    if (!head)
        return null;
    const placeholder = Number(head[1]);
    if (!Number.isSafeInteger(placeholder) || placeholder <= 0 || placeholder >= points.length)
        return null;
    const tail = points.slice(placeholder).join("");
    if (!/^[\x20-\x7e]+$/.test(tail))
        return null;
    parts[0] = parts[0].slice(head[0].length);
    if (!parts.join(""))
        return null;
    let remaining = tail;
    for (const part of parts) {
        if (!remaining.startsWith(part))
            return null;
        remaining = remaining.slice(part.length).trimStart();
    }
    const drawn = tail.length - remaining.length;
    return { placeholder, tail: tail.length, drawn, complete: !remaining && composer.cursorX === end };
}
export function codexWholePaste(runtime: TmuxRuntime, id: string, expected: string): {
    placeholder: number;
    points: number;
    complete: boolean;
} | null {
    const points = [...expected].length;
    let composer: CodexComposer | null;
    try {
        composer = readCodexComposer(runtime, id);
    }
    catch {
        return null;
    }
    if (!composer || composer.attachment || composer.empty || composer.start !== composer.end || composer.cursorY !== composer.end)
        return null;
    const row = composer.rows[0] ?? "";
    const head = /^\[Pasted Content (\d+) chars\]$/.exec(row.slice(2).trimEnd());
    if (!row.startsWith("› ") || !head || composer.cursorX !== 2 + head[0].length)
        return null;
    const placeholder = Number(head[1]);
    if (!Number.isSafeInteger(placeholder) || placeholder <= 0 || placeholder > points)
        return null;
    return { placeholder, points, complete: placeholder === points };
}
function dimTextRegion(ansi: string, start: number, end: number, firstColumn: number): boolean {
    let dim = false, row = 0, column = 0, found = false;
    for (let i = 0; i < ansi.length;) {
        const sgr = ansi.slice(i).match(/^\x1b\[([0-9;]*)m/);
        if (sgr) {
            const values = (sgr[1] || "0").split(";").map(Number);
            for (let k = 0; k < values.length; k++) {
                const v = values[k];
                if (v === 38 || v === 48 || v === 58) {
                    k += values[k + 1] === 2 ? 4 : 2;
                    continue;
                }
                if (v === 0 || v === 22)
                    dim = false;
                if (v === 2)
                    dim = true;
            }
            i += sgr[0].length;
            continue;
        }
        const ch = ansi[i++];
        if (ch === "\n") {
            row++;
            column = 0;
            if (row > end)
                break;
            continue;
        }
        if (row >= start && row <= end && (row > start || column >= firstColumn) && ch.trim()) {
            if (!dim)
                return false;
            found = true;
        }
        column++;
    }
    return found;
}
export function dimTextAfter(ansi: string, row: number, column: number): boolean {
    let dim = false, y = 0, x = 0, found = false;
    for (let i = 0; i < ansi.length;) {
        const sgr = ansi.slice(i).match(/^\x1b\[([0-9;]*)m/);
        if (sgr) {
            const values = (sgr[1] || "0").split(";").map(Number);
            for (let k = 0; k < values.length; k++) {
                const v = values[k];
                if (v === 38 || v === 48 || v === 58) {
                    k += values[k + 1] === 2 ? 4 : 2;
                    continue;
                }
                if (v === 0 || v === 22)
                    dim = false;
                if (v === 2)
                    dim = true;
            }
            i += sgr[0].length;
            continue;
        }
        const ch = ansi[i++];
        if (ch === "\n") {
            y++;
            x = 0;
            if (y > row)
                break;
            continue;
        }
        if (y === row && x >= column && ch.trim()) {
            if (!dim)
                return false;
            found = true;
        }
        x++;
    }
    return found;
}
let configuredHomes: {
    claude: string[];
    codex: string[];
} = { claude: [], codex: [] };
export function configureTranscriptRoots(config: {
    claude?: unknown;
    codex?: unknown;
} | undefined, home = os.homedir()): void {
    const list = (value: unknown) => Array.isArray(value) ? value
        .filter((dir): dir is string => typeof dir === "string")
        .map(dir => dir.startsWith("~/") ? path.join(home, dir.slice(2)) : dir)
        .filter(dir => path.isAbsolute(dir)).map(dir => path.normalize(dir)) : [];
    configuredHomes = { claude: list(config?.claude), codex: list(config?.codex) };
}
export function harnessHomes(harness: string, home = os.homedir()): string[] {
    return residentIdentityWork("config_home", () => {
        const base = harness === "claude-code" ? ".claude" : harness === "codex" ? ".codex" : null;
        if (!base)
            return [];
        let siblings: string[] = [];
        try {
            siblings = fs.readdirSync(home, { withFileTypes: true })
                .filter(e => e.isDirectory() && e.name.startsWith(base + "-") && /^[A-Za-z0-9._-]+$/.test(e.name))
                .map(e => path.join(home, e.name)).sort();
        }
        catch { }
        const variable = process.env[harness === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
        return [...new Set([
                ...(home === os.homedir() && variable ? [harnessProfileHome(harness as "codex" | "claude-code", home)] : []),
                path.join(home, base), ...siblings, ...configuredHomes[harness === "codex" ? "codex" : "claude"],
            ])];
    });
}
function realDirectory(dir: string): boolean {
    try {
        return fs.lstatSync(dir).isDirectory();
    }
    catch {
        return false;
    }
}
export function harnessRoots(harness: string, home = os.homedir()): {
    home: string;
    root: string;
    flat: boolean;
}[] {
    return harnessHomes(harness, home).filter(realDirectory).flatMap(dir => (harness === "codex"
        ? [{ root: path.join(dir, "sessions"), flat: false }, { root: path.join(dir, "archived_sessions"), flat: true }]
        : [{ root: path.join(dir, "projects"), flat: false }]).filter(r => realDirectory(r.root)).map(r => ({ home: dir, ...r })));
}
export function claudeSessionRecords(pid: number, home = os.homedir()): any[] {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return [];
    return harnessHomes("claude-code", home).filter(dir => realDirectory(dir) && realDirectory(path.join(dir, "sessions"))).flatMap(dir => {
        let fd: number | undefined;
        try {
            fd = fs.openSync(path.join(dir, "sessions", `${pid}.json`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            if (!fs.fstatSync(fd).isFile())
                return [];
            return [JSON.parse(fs.readFileSync(fd, "utf8"))];
        }
        catch {
            return [];
        }
        finally {
            if (fd !== undefined)
                fs.closeSync(fd);
        }
    });
}
const transcriptCache = new Map<string, {
    file: string;
    home: string;
    root: string;
}>();
export function transcriptFile(harness: string, uuid: string, home = os.homedir()): string | null {
    if (!UUID.test(uuid))
        return null;
    const key = `${home}:${harness}:${uuid}`, cached = transcriptCache.get(key);
    if (cached) {
        const parts = path.relative(cached.root, path.dirname(cached.file)).split(path.sep).filter(Boolean);
        const dirs = parts.map((_, i) => path.join(cached.root, ...parts.slice(0, i + 1)));
        try {
            if ([cached.home, cached.root, ...dirs].every(realDirectory) && fs.lstatSync(cached.file).isFile())
                return cached.file;
        }
        catch { }
        transcriptCache.delete(key);
    }
    const roots = harnessRoots(harness, home);
    const visit = (dir: string, depth: number): string | null => {
        if (depth > 5)
            return null;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return null;
        }
        for (const e of entries) {
            if (e.isSymbolicLink() || e.name === "subagents")
                continue;
            const file = path.join(dir, e.name);
            if (e.isDirectory()) {
                const found = visit(file, depth + 1);
                if (found)
                    return found;
            }
            else if (e.isFile() && e.name.endsWith(`${uuid}.jsonl`))
                return file;
        }
        return null;
    };
    for (const { home: dir, root } of roots) {
        const file = visit(root, 0);
        if (file) {
            transcriptCache.set(key, { file, home: dir, root });
            return file;
        }
    }
    return null;
}
export const ASTRA_CONTEXT_WINDOW = 500000;
const ASTRA_MODEL = /^gpt-\d+(?:\.\d+)*-astra$/;
export function harnessArguments(harness: string, resume: string | null, model?: string | null, effort?: string | null, fork?: string | null, mode?: string | null, longContext = false, savedModel: string | null = null, bypassApprovals = false): string[] {
    if (harness === "antigravity") {
        const google = googleMode(mode);
        if ((resume && !UUID.test(resume)) || fork || !model || antigravityEffort(model) === null || effort !== antigravityEffort(model) || !google)
            throw new Error("Unsupported Antigravity launch options");
        const safeSettings = { ...GOOGLE_SUBSCRIPTION_SETTINGS, toolPermission: "strict" };
        return [...(resume ? ["--conversation", resume] : []), "--model", model, "--effort", effort as string, "--mode", google, "--settings", JSON.stringify(bypassApprovals ? GOOGLE_SUBSCRIPTION_SETTINGS : safeSettings)];
    }
    if (mode != null)
        throw new Error("A launch mode applies to Antigravity only");
    if (!["codex", "claude-code"].includes(harness))
        throw new Error("Revive supports Codex and Claude Code");
    if (resume && !UUID.test(resume))
        throw new Error("Invalid saved session id");
    if (fork && (harness !== "claude-code" || !resume || !UUID.test(fork) || fork === resume))
        throw new Error("Invalid forked session id");
    if (effort && !validEffort(harness, effort))
        throw new Error(effortError(harness).replace(/^i/, "I"));
    const windowModel = model ?? (resume ? savedModel : null);
    const context = harness !== "codex" ? null
        : resume && longContext && (windowModel == null || windowModel === "gpt-6.3-astra") ? 872000
            : windowModel && ASTRA_MODEL.test(windowModel) ? ASTRA_CONTEXT_WINDOW : null;
    const permission = bypassApprovals
        ? [harness === "codex" ? "--dangerously-bypass-approvals-and-sandbox" : "--dangerously-skip-permissions"]
        : harness === "codex" ? ["--ask-for-approval", "on-request", "--sandbox", "workspace-write"] : ["--permission-mode", "manual"];
    return [...(resume ? harness === "codex" ? ["resume", resume] : ["--resume", resume] : []), ...(fork ? ["--fork-session", "--session-id", fork] : []), ...permission, ...(model ? ["--model", model] : []),
        ...(effort ? harness === "codex" ? ["-c", `model_reasoning_effort="${effort}"`] : ["--effort", effort] : []),
        ...(context ? ["-c", `model_context_window=${context}`] : [])];
}
