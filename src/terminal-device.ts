import { INCOGNITO_ROOT } from "./incognito.js";
import { submitPrivateInput, privateInputStatus } from "./incognito-input.js";
import { antigravityWorkspaces, readAgentChat, transcriptFile } from "./agent-chat.js";
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { execFileSync } from "node:child_process";
import { WebSocket } from "ws";
import * as pty from "node-pty";
import { TmuxRuntime } from "./tmux-runtime.js";
import { observedTmuxAgents } from "./tmux-observed.js";
import { findBin } from "./bin.js";
import { observeCanonicalPath } from "./path-evidence.js";
import { incognitoPath, withinLocalFolder as withinFolder } from "./ignore.js";
import { sendTerminal, terminalSize, terminalScroll, type TerminalTarget } from "./terminal-hub.js";
import { terminalOutput } from "./terminal-output.js";
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export const WEB_VIEW_PREFIX = "earmark-web-";
export type TerminalView = {
    write(data: string): void;
    scroll(lines: number): boolean;
    resize(cols: number, rows: number): void;
    ack(bytes: number): void;
    close(): void;
};
class TerminalExited extends Error {
    constructor() { super("The agent exited."); }
}
export class TerminalViewOnly extends Error {
    constructor() { super("View only on this tmux: the agent's pane shares its window with other panes."); }
}
export async function openTerminalView(target: TerminalTarget, cols: number, rows: number, output: (data: string) => void, ended: (reason: string, exited?: boolean) => void, options: {
    runtime?: TmuxRuntime;
    binary?: string;
    socket?: string;
    allowed?: (cwd: string) => boolean;
    observed?: typeof observedTmuxAgents;
} = {}): Promise<TerminalView> {
    const binary = options.binary ?? findBin("tmux");
    if (!binary)
        throw new Error("Install tmux on this device first.");
    const runtime = options.runtime ?? new TmuxRuntime(binary, options.socket), allowed = options.allowed ?? (() => true);
    const matches = [...runtime.panes(true), ...(options.observed ?? observedTmuxAgents)(runtime, allowed)].filter(p => !p.dead && p.session_uuid === target.session_uuid && p.harness === target.harness);
    if (matches.length !== 1 || matches[0].id !== target.pane || matches[0].session !== target.session || matches[0].window !== target.window)
        throw new Error("The live pane changed. Refresh the agent before attaching.");
    const pane = matches[0];
    if (target.pid !== undefined && target.pid !== pane.pid)
        throw Error("The original native process changed.");
    const processIdentity = () => pane.managed === false && pane.process_pid
        ? execFileSync("/bin/ps", ["-p", String(pane.process_pid), "-o", "lstart=,comm="], { encoding: "utf8", timeout: 2000 }).trim() : "";
    const originalProcess = processIdentity();
    if (pane.managed === false && !originalProcess)
        throw new Error("The original harness process is unavailable.");
    const check = () => {
        if (pane.managed === false) {
            let current: string;
            try {
                current = processIdentity();
            }
            catch (error) {
                if ((error as {
                    status?: number;
                }).status === 1)
                    throw new TerminalExited();
                throw error;
            }
            if (current !== originalProcess)
                throw new TerminalExited();
        }
        let row: string;
        try {
            row = runtime.run(["display-message", "-p", "-t", pane.id, "#{pane_id}|#{pane_pid}|#{pane_dead}|#{window_id}|#{@earmark_uuid}|#{pane_current_path}"]);
        }
        catch (error) {
            if (/can't find pane|no server running|error connecting to .*No such file or directory/i.test(String(error)))
                throw new TerminalExited();
            throw error;
        }
        const [id, pid, dead, window, uuid, ...folder] = row.split("|");
        if (!id || dead === "1")
            throw new TerminalExited();
        const cwd = folder.join("|");
        if (id !== pane.id || Number(pid) !== pane.pid || dead !== "0" || window !== pane.window || !cwd || !allowed(cwd))
            throw new Error("The original terminal closed or moved.");
        if (pane.managed !== false && uuid !== target.session_uuid)
            throw new Error("Agent identity changed.");
    };
    check();
    const name = WEB_VIEW_PREFIX + randomUUID(), key = name + "-select";
    let session = "", terminal: pty.IPty | undefined, closed = false, ready = false, pending = 0, watch: NodeJS.Timeout | undefined;
    const outgoing = terminalOutput(data => {
        if (closed)
            return;
        pending += Buffer.byteLength(data);
        output(data);
        if (pending > 262144)
            terminal?.pause();
    });
    let ownsScroll = false, sharedFocus = false;
    const inputBuffer = `${WEB_VIEW_PREFIX}input-${randomUUID()}`;
    const dropInput = () => { try {
        runtime.run(["delete-buffer", "-b", inputBuffer]);
    }
    catch { } };
    const focused = () => runtime.run(["display-message", "-p", "-t", pane.id, "#{pane_active}"]) === "1";
    const sharedWindow = () => sharedFocus && runtime.run(["display-message", "-p", "-t", pane.id, "#{window_panes}"]) !== "1";
    const live = () => {
        if (ownsScroll) {
            check();
            runtime.run(["send-keys", "-t", pane.id, "-X", "cancel"]);
            ownsScroll = false;
        }
    };
    const close = () => {
        try {
            live();
        }
        catch { }
        if (closed)
            return;
        closed = true;
        outgoing.close();
        if (watch)
            clearInterval(watch);
        if (sharedFocus)
            dropInput();
        try {
            terminal?.kill();
        }
        catch { }
        try {
            runtime.run(["unbind-key", "-a", "-T", key]);
        }
        catch { }
        if (session)
            try {
                runtime.run(["has-session", "-t", "=" + target.session]);
                runtime.run(["kill-session", "-t", session]);
            }
            catch { }
    };
    try {
        session = runtime.run(["new-session", "-d", "-P", "-F", "#{session_id}", "-s", name, "-t", "=" + target.session]);
        for (const [option, value] of [["@earmark_managed", "0"], ["@earmark_web_view", "1"], ["status", "off"], ["prefix", "None"], ["prefix2", "None"], ["mouse", "off"], ["destroy-unattached", "off"]])
            runtime.run(["set-option", "-t", session, option, value]);
        const index = runtime.run(["display-message", "-p", "-t", pane.id, "#{window_index}"]);
        runtime.run(["select-window", "-t", `${session}:${index}`]);
        const env = { ...process.env };
        delete env.TMUX;
        delete env.TMUX_PANE;
        terminal = pty.spawn(binary, [...(options.socket ? ["-L", options.socket] : []), "-u", "attach-session", "-E", "-f", "active-pane,ignore-size", "-t", session], { name: "xterm-256color", cols, rows, env });
        terminal.onData(data => {
            if (closed)
                return;
            outgoing.write(data);
        });
        const finish = (error: unknown) => { close(); ended((error as Error).message, error instanceof TerminalExited); };
        terminal.onExit(() => {
            if (closed)
                return;
            outgoing.flush();
            if (ready) {
                try {
                    check();
                }
                catch (error) {
                    finish(error);
                    return;
                }
            }
            close();
            ended(ready ? "Terminal detached." : "tmux could not attach. Update tmux on this device.");
        });
        let client = "";
        for (let n = 0; n < 60 && !closed; n++) {
            const row = runtime.run(["list-clients", "-F", "#{client_pid}|#{client_tty}"]).split("\n").find(line => line.startsWith(`${terminal!.pid}|`));
            if (row) {
                client = row.split("|")[1];
                break;
            }
            await pause(25);
        }
        if (!client || closed)
            throw new Error("tmux did not attach. Update tmux on this device.");
        check();
        sharedFocus = !runtime.run(["display-message", "-p", "-c", client, "#{client_flags}"]).split(",").includes("active-pane");
        if (sharedFocus && !focused())
            throw new Error("This tmux shows one focused pane per window, and the agent's split pane is not the focused one. Select it in tmux to open it here.");
        if (!sharedFocus) {
            runtime.run(["bind-key", "-T", key, "F12", "select-pane", "-t", pane.id]);
            runtime.run(["switch-client", "-c", client, "-T", key]);
            runtime.run(["send-keys", "-K", "-c", client, "F12"]);
            runtime.run(["unbind-key", "-a", "-T", key]);
        }
        runtime.run(["set-option", "-t", session, "destroy-unattached", "on"]);
        runtime.run(["refresh-client", "-t", client]);
        ready = true;
        watch = setInterval(() => { try {
            check();
        }
        catch (e) {
            finish(e);
        } }, 2000);
        watch.unref();
        return {
            write(data) {
                if (closed || !ready)
                    return;
                check();
                if (sharedFocus) {
                    if (sharedWindow())
                        throw new TerminalViewOnly();
                    if (!data)
                        return;
                    live();
                    try {
                        runtime.load(inputBuffer, data);
                        (runtime.ownerInput ?? runtime.run).call(runtime, ["paste-buffer", "-S", "-r", "-d", "-b", inputBuffer, "-t", pane.id]);
                    }
                    catch (error) {
                        dropInput();
                        throw error;
                    }
                    return;
                }
                live();
                terminal!.write(data);
            },
            scroll(lines) {
                if (closed || !ready)
                    return false;
                check();
                if (!lines) {
                    live();
                    return false;
                }
                const [mode, mouse, sgr, width, height] = runtime.run(["display-message", "-p", "-t", pane.id,
                    "#{pane_in_mode}|#{mouse_any_flag}|#{mouse_sgr_flag}|#{pane_width}|#{pane_height}"]).split("|").map(Number);
                if (!mode)
                    ownsScroll = false;
                if (!mode && mouse) {
                    if (sharedWindow())
                        throw new TerminalViewOnly();
                    const button = lines < 0 ? 64 : 65, x = Math.max(1, Math.min(90, Math.floor(width / 2))), y = Math.max(1, Math.min(90, Math.floor(height / 2)));
                    const wheel = sgr ? `\x1b[<${button};${x};${y}M` : `\x1b[M${String.fromCharCode(button + 32, x + 32, y + 32)}`;
                    (runtime.ownerInput ?? runtime.run).call(runtime, ["send-keys", "-t", pane.id, "-l", "--", wheel.repeat(Math.min(50, Math.abs(lines)))]);
                    return false;
                }
                if (!mode) {
                    if (lines > 0)
                        return false;
                    runtime.run(["copy-mode", "-e", "-t", pane.id]);
                    ownsScroll = true;
                }
                runtime.run(["send-keys", "-t", pane.id, "-X", "-N", String(Math.min(50, Math.abs(lines))), lines < 0 ? "scroll-up" : "scroll-down"]);
                const inMode = runtime.run(["display-message", "-p", "-t", pane.id, "#{pane_in_mode}"]) === "1";
                if (!inMode)
                    ownsScroll = false;
                return inMode;
            },
            resize(cols, rows) { if (!closed)
                terminal!.resize(cols, rows); },
            ack(bytes) { pending = Math.max(0, pending - bytes); if (pending < 65536 && !closed)
                terminal!.resume(); }, close,
        };
    }
    catch (e) {
        close();
        throw e;
    }
}
export function startTerminalDevice(hub: string, token: string, options: {
    openView?: typeof openTerminalView;
    readChat?: typeof readAgentChat;
    privateInput?: typeof submitPrivateInput;
    privateStatus?: typeof privateInputStatus;
    privateRuntime?: () => TmuxRuntime;
    transcriptPath?: typeof transcriptFile;
    workspaces?: typeof antigravityWorkspaces;
    fetch?: typeof fetch;
} = {}) {
    let stopped = false, socket: WebSocket | undefined, reconnect: NodeJS.Timeout | undefined, attempts = 0;
    const views = new Map<string, TerminalView | null>();
    const chats = new Map<string, {
        older(before: number): Promise<void>;
        privateInput?(message: any): Promise<void>;
        close(): void;
    }>();
    const close = (id: string) => { views.get(id)?.close(); views.delete(id); chats.get(id)?.close(); chats.delete(id); };
    let policy: {
        at: number;
        value: Promise<{
            ignored_folders: string[];
            ignored_session_uuids?: string[];
        }>;
    } | undefined;
    const collectionPolicy = (fresh = false) => {
        if (!fresh && policy && Date.now() - policy.at < 1000)
            return policy.value;
        const value = (options.fetch ?? fetch)(new URL("/api/v1/ledger/collection-policy", hub), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })
            .then(res => { if (!res.ok)
            throw Error("Could not verify conversation access."); return res.json() as Promise<{
            ignored_folders: string[];
            ignored_session_uuids?: string[];
        }>; });
        policy = { at: Date.now(), value };
        value.catch(() => { if (policy?.value === value)
            policy = undefined; });
        return value;
    };
    const connect = () => {
        if (stopped)
            return;
        const url = new URL("/api/v1/terminals/device", hub);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        const ws = socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, maxPayload: 256 * 1024, handshakeTimeout: 10000, perMessageDeflate: false });
        let lastPing = Date.now();
        const watchdog = setInterval(() => { if (Date.now() - lastPing > 70000)
            ws.terminate(); }, 30000);
        watchdog.unref();
        ws.on("ping", () => { lastPing = Date.now(); });
        ws.on("open", () => { attempts = 0; console.log("earmark terminal: bridge connected"); });
        ws.on("error", () => { });
        ws.on("close", () => {
            clearInterval(watchdog);
            for (const id of [...views.keys(), ...chats.keys()])
                close(id);
            if (!stopped) {
                reconnect = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5)));
                reconnect.unref();
            }
        });
        ws.on("message", async (raw) => {
            let msg: any;
            try {
                msg = JSON.parse(raw.toString());
            }
            catch {
                return ws.close(1008, "Invalid message");
            }
            if (!msg || typeof msg !== "object" || typeof msg.id !== "string")
                return ws.close(1008, "Invalid terminal message");
            if (msg.type === "close") {
                close(msg.id);
                return;
            }
            if (["private-send", "private-status"].includes(msg.type)) {
                await chats.get(msg.id)?.privateInput?.(msg);
                return;
            }
            if (msg.type === "chat-older") {
                await chats.get(msg.id)?.older(msg.before);
                return;
            }
            if (msg.type === "chat-open" || msg.type === "chat-history") {
                const history = msg.type === "chat-history";
                if (history && msg.incognito)
                    return;
                if (chats.has(msg.id) || chats.size >= 16)
                    return;
                let closed = false, busy = false, revision = "", lastRead = 0, timer: NodeJS.Timeout;
                let watcher: FSWatcher | undefined, nudged: NodeJS.Timeout | undefined, missed = false;
                const stop = () => { closed = true; if (timer)
                    clearInterval(timer); if (nudged)
                    clearTimeout(nudged); watcher?.close(); watcher = undefined; };
                const allowed = async () => {
                    const policy = await collectionPolicy(history);
                    const privateAllowed = msg.incognito === true && withinFolder(msg.cwd, INCOGNITO_ROOT) && policy.ignored_session_uuids?.includes(msg.target?.session_uuid);
                    if (msg.incognito && !privateAllowed)
                        throw Error("Private conversation policy is unavailable.");
                    const own = msg.target?.harness === "antigravity" && !privateAllowed ? await (options.workspaces ?? antigravityWorkspaces)(String(msg.target?.session_uuid ?? "")) : [];
                    const folders = [...(typeof msg.cwd === "string" && msg.cwd ? [msg.cwd] : []), ...own];
                    if (!folders.length)
                        throw Error("This agent's working folder is not known yet, so its chat cannot open. It appears once Earmark has read the conversation.");
                    if (history) {
                        if (!policy.ignored_session_uuids || policy.ignored_session_uuids.includes(msg.target.session_uuid))
                            throw Error("Conversation is excluded.");
                        const paths = (paths: string[]) => paths.flatMap(path => {
                            const observed = observeCanonicalPath(path);
                            if (observed.status === "unavailable")
                                throw Error("Could not verify conversation access.");
                            return [path, observed.canonicalPath];
                        });
                        const roots = paths(policy.ignored_folders);
                        if (paths(folders).some(path => incognitoPath(path) || roots.some(root => withinFolder(path, root))))
                            throw Error("Conversation folder is excluded.");
                    }
                    else if (!privateAllowed && policy.ignored_folders.some(folder => folders.some(cwd => withinFolder(cwd, folder))))
                        throw Error("Conversation folder is excluded.");
                };
                const read = async (before?: number) => {
                    if (closed || busy)
                        return;
                    busy = true;
                    lastRead = Date.now();
                    try {
                        await allowed();
                        let page;
                        try {
                            page = await (options.readChat ?? readAgentChat)(msg.target?.harness, msg.target?.session_uuid, before);
                        }
                        catch (error) {
                            if (msg.incognito && (error as Error).message === "Native conversation file is not available on this device.")
                                page = { entries: [], before: null, revision: "startup", limited: false };
                            else
                                throw error;
                        }
                        if (!closed && ws.readyState === WebSocket.OPEN && (before !== undefined || page.revision !== revision)) {
                            if (before === undefined)
                                revision = page.revision;
                            sendTerminal(ws, { id: msg.id, type: "chat-page", page, older: before !== undefined });
                        }
                        if (!history && before === undefined)
                            void attach();
                    }
                    catch (error) {
                        if (!closed) {
                            close(msg.id);
                            sendTerminal(ws, { id: msg.id, type: "closed", reason: history ? "Saved history is unavailable on this device." : (error as Error).message });
                        }
                    }
                    finally {
                        busy = false;
                        if (missed && !closed) {
                            missed = false;
                            nudge();
                        }
                    }
                };
                if (!history) {
                    timer = setInterval(() => void read(), 3000);
                    timer.unref();
                }
                const nudge = () => {
                    if (closed || nudged)
                        return;
                    if (busy) {
                        missed = true;
                        return;
                    }
                    nudged = setTimeout(() => { nudged = undefined; if (closed)
                        return; void read(); }, Math.max(150, 500 - (Date.now() - lastRead)));
                    nudged.unref();
                };
                let watching = false;
                const attach = async () => {
                    if (watching || closed || watcher)
                        return;
                    watching = true;
                    try {
                        const file = await (options.transcriptPath ?? transcriptFile)(msg.target?.harness, msg.target?.session_uuid);
                        if (closed)
                            return;
                        const drop = () => { watcher?.close(); watcher = undefined; watching = false; };
                        watcher = watch(file, event => { if (event === "rename")
                            drop();
                        else
                            nudge(); });
                        watcher.on("error", drop);
                    }
                    catch { }
                    finally {
                        if (!watcher)
                            watching = false;
                    }
                };
                let inputBusy = false;
                chats.set(msg.id, { older: read, close: stop, ...(msg.incognito ? { privateInput: async (message: any) => {
                            if (inputBusy || closed)
                                return;
                            inputBusy = true;
                            try {
                                await allowed();
                                if (closed)
                                    return;
                                const runtime = options.privateRuntime?.() ?? new TmuxRuntime();
                                let status;
                                if (message.type === "private-status")
                                    status = (options.privateStatus ?? privateInputStatus)(msg.cwd, message.request_id, msg.target);
                                else if (options.privateInput)
                                    status = await options.privateInput(runtime, msg.target, msg.cwd, message.request_id, message.text);
                                else {
                                    let live = true;
                                    const view = await (options.openView ?? openTerminalView)(msg.target, 120, 35, () => { }, () => { live = false; });
                                    try {
                                        status = await submitPrivateInput(runtime, msg.target, msg.cwd, message.request_id, message.text, {
                                            authorized: () => live && !closed && ws.readyState === WebSocket.OPEN,
                                            paste: text => { if (runtime.run(["display-message", "-p", "-t", msg.target.pane, "#{bracket_paste_flag}"]) !== "1")
                                                throw Error("Private bracketed paste is unavailable."); view.write(`\x1b[200~${text}\x1b[201~`); return text; }
                                        });
                                    }
                                    finally {
                                        view.close();
                                    }
                                }
                                if (!closed)
                                    sendTerminal(ws, { id: msg.id, type: "private-input", request_id: message.request_id, status });
                            }
                            catch {
                                if (!closed)
                                    sendTerminal(ws, { id: msg.id, type: "private-input", request_id: message.request_id, status: "unconfirmed" });
                            }
                            finally {
                                inputBusy = false;
                            }
                        } } : {}) });
                sendTerminal(ws, { id: msg.id, type: "ready" });
                await read();
                return;
            }
            if (msg.type === "open") {
                if (views.has(msg.id) || views.size >= 64 || !terminalSize(msg))
                    return;
                views.set(msg.id, null);
                try {
                    const res = await (options.fetch ?? fetch)(new URL("/api/v1/ledger/collection-policy", hub), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
                    if (!res.ok)
                        throw new Error("Could not verify device collection policy.");
                    const policy = await res.json() as {
                        ignored_folders: string[];
                        ignored_session_uuids?: string[];
                    };
                    const privateAllowed = msg.incognito === true && withinFolder(msg.cwd, INCOGNITO_ROOT) && policy.ignored_session_uuids?.includes(msg.target?.session_uuid);
                    if (msg.incognito && !privateAllowed)
                        throw Error("Private conversation policy is unavailable.");
                    if (!views.has(msg.id) || ws.readyState !== WebSocket.OPEN)
                        return;
                    const view = await (options.openView ?? openTerminalView)(msg.target, msg.cols, msg.rows, data => sendTerminal(ws, { id: msg.id, type: "output", data }), (reason, exited) => { close(msg.id); sendTerminal(ws, { id: msg.id, type: "closed", reason, exited }); }, { allowed: cwd => !!privateAllowed || !policy.ignored_folders.some(folder => withinFolder(cwd, folder)) });
                    if (!views.has(msg.id) || ws.readyState !== WebSocket.OPEN) {
                        view.close();
                        return;
                    }
                    views.set(msg.id, view);
                    sendTerminal(ws, { id: msg.id, type: "ready" });
                }
                catch (error) {
                    close(msg.id);
                    sendTerminal(ws, { id: msg.id, type: "closed", reason: (error as Error).message, exited: error instanceof TerminalExited });
                }
                return;
            }
            const view = views.get(msg.id);
            if (!view)
                return;
            try {
                if (msg.type === "resize" && terminalSize(msg))
                    view.resize(msg.cols, msg.rows);
                else if (msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 32768) {
                    view.write(msg.data);
                    sendTerminal(ws, { id: msg.id, type: "scroll-state", active: false });
                }
                else if (msg.type === "scroll" && terminalScroll(msg))
                    sendTerminal(ws, { id: msg.id, type: "scroll-state", active: view.scroll(msg.lines) });
                else if (msg.type === "ack" && Number.isInteger(msg.bytes) && msg.bytes > 0 && msg.bytes <= 262144)
                    view.ack(msg.bytes);
            }
            catch (error) {
                if (error instanceof TerminalViewOnly) {
                    sendTerminal(ws, { id: msg.id, type: "view-only", reason: error.message });
                    return;
                }
                close(msg.id);
                sendTerminal(ws, { id: msg.id, type: "closed", reason: "The original terminal is no longer available.", exited: error instanceof TerminalExited });
            }
        });
    };
    connect();
    return () => { stopped = true; if (reconnect)
        clearTimeout(reconnect); for (const id of [...views.keys(), ...chats.keys()])
        close(id); socket?.close(); };
}
