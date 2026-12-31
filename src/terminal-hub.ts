import { onMachineRevoked } from "./machine-access.js";
import { STT_LOCAL_PATH } from "./call-stt-local.js";
import { privateAgent } from "./incognito.js";
import { createHash, randomUUID } from "node:crypto";
import type { Server, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { DB } from "./db.js";
import { cookieUser, onAuthSessionsChanged } from "./auth.js";
import { archiveTextAccess, requestConversationRefresh } from "./path-evidence.js";
import { privateReviveTarget } from "./runtime-api.js";
import { ignoredSession, ignoresPath } from "./ignore.js";
import { recordOwnerAgentView } from "./fleet-retire.js";
export type TerminalTarget = {
    pane: string;
    session: string;
    window: string;
    session_uuid: string;
    harness: string;
    pid?: number;
};
export const TERMINAL_BUFFER = 1024 * 1024;
export function sendTerminal(ws: WebSocket, message: unknown): boolean {
    if (ws.readyState !== WebSocket.OPEN)
        return false;
    if (ws.bufferedAmount > TERMINAL_BUFFER) {
        ws.close(4010, "Connection too slow; reconnect to refresh the terminal.");
        return false;
    }
    ws.send(JSON.stringify(message));
    return true;
}
export function terminalScroll(value: any): boolean {
    return Number.isInteger(value?.lines) && Math.abs(value.lines) <= 50;
}
export function terminalSize(value: any): boolean {
    return Number.isInteger(value?.cols) && value.cols >= 20 && value.cols <= 500 && Number.isInteger(value?.rows) && value.rows >= 5 && value.rows <= 200;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type SessionTarget = Pick<TerminalTarget, "session_uuid" | "harness">;
type HistoryTarget = SessionTarget & {
    cwd: string;
};
type Viewer = {
    ws: WebSocket;
    req: IncomingMessage;
    machine: string;
    agent: string;
    target: TerminalTarget | HistoryTarget;
    chat: boolean;
    incognito: boolean;
    ready: boolean;
    timer: NodeJS.Timeout;
};
export class TerminalHub {
    private devices = new Map<string, WebSocket>();
    private viewers = new Map<string, Viewer>();
    private sockets = new Set<WebSocket>();
    private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
    private alive = new WeakSet<WebSocket>();
    private timer: NodeJS.Timeout;
    private removeRevocationListener: () => void;
    private removeSessionListener: () => void;
    constructor(private db: DB) {
        this.removeSessionListener = onAuthSessionsChanged(db, () => {
            for (const [id, viewer] of this.viewers)
                if (!this.authorized(viewer))
                    this.end(id, 4001, "Sign-in ended");
        });
        this.removeRevocationListener = onMachineRevoked(db, machine => {
            const device = this.devices.get(machine);
            this.devices.delete(machine);
            device?.terminate();
            for (const [id, viewer] of this.viewers)
                if (viewer.machine === machine)
                    this.end(id, 4001, "Device access revoked");
        });
        this.timer = setInterval(() => {
            for (const ws of this.sockets) {
                if (!this.alive.has(ws))
                    ws.terminate();
                else {
                    this.alive.delete(ws);
                    ws.ping();
                }
            }
            for (const [id, v] of this.viewers)
                if (!this.authorized(v))
                    this.end(id, 4001, "Access or agent identity changed.");
        }, 30000);
        this.timer.unref();
    }
    status() { return [...this.devices.keys()].map(machine => ({ machine, connected: true })); }
    private dashboard(req: IncomingMessage) {
        return !req.headers.authorization && cookieUser({ req: { header: (key: string) => req.headers[key] } }, this.db);
    }
    private agent(handle: string, expected?: SessionTarget, machine?: string): any {
        const p = privateAgent(this.db, handle);
        if (p) {
            if (!p.live || p.ended_at || !p.session_uuid || !p.target_json || (machine && p.machine !== machine) || (expected && (p.session_uuid !== expected.session_uuid || p.harness !== expected.harness)))
                return null;
            return { ...p, incognito: true, private_target: JSON.parse(p.target_json) };
        }
        const a = this.db.prepare(`SELECT a.*,s.cwd,s.machine_id FROM ledger_agents a LEFT JOIN sessions s ON s.session_uuid=a.session_uuid
      AND s.harness=a.harness AND s.machine_id=(SELECT id FROM machines WHERE name=a.machine) WHERE a.handle=? AND a.external=0`).get(handle) as any;
        if (!a || (machine && a.machine !== machine) || !a.machine || !a.session_uuid || ignoredSession(this.db, a.machine, a.session_uuid) || ignoresPath(this.db, a.machine, a.cwd))
            return null;
        if (expected && (a.session_uuid !== expected.session_uuid || a.harness !== expected.harness))
            return null;
        return a;
    }
    private historyAllowed(a: any): boolean {
        if (a.incognito || !a.machine_id)
            return false;
        if (privateReviveTarget(this.db, {
            id: `${a.machine_id}:${a.harness}:${a.session_uuid}`, machine_id: a.machine_id,
            machine: a.machine, cwd: a.cwd, session_uuid: a.session_uuid,
        }))
            return false;
        const access = archiveTextAccess(this.db, {
            machineId: a.machine_id, machine: a.machine, harness: a.harness, sessionUuid: a.session_uuid,
        });
        if (!access.allowed && access.refreshable)
            requestConversationRefresh(this.db, a.machine, `${a.harness}:${a.session_uuid}`, access.reason);
        return access.allowed;
    }
    private authorized(v: Viewer): boolean {
        if (!this.dashboard(v.req))
            return false;
        const a = this.agent(v.agent, v.target, v.machine);
        return !!a && !!a.incognito === v.incognito &&
            ("pane" in v.target || (v.target.cwd === a.cwd && this.historyAllowed(a)));
    }
    attach(server: Server) {
        server.on("upgrade", (req, socket, head) => {
            const reject = (status: number) => { socket.end(`HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : "Forbidden"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
            let url: URL;
            try {
                url = new URL(req.url || "/", "http://localhost");
            }
            catch {
                return reject(403);
            }
            if (url.pathname === STT_LOCAL_PATH)
                return;
            if (url.pathname === "/api/v1/terminals/device") {
                const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
                const device = token && this.db.prepare("SELECT name FROM machines WHERE token_hash=?").get(hash(token)) as {
                    name: string;
                } | undefined;
                if (!device || req.headers.origin)
                    return reject(401);
                this.wss.handleUpgrade(req, socket as Duplex, head, ws => {
                    this.track(ws);
                    for (const [id, v] of this.viewers)
                        if (v.machine === device.name)
                            this.end(id, 1012, "Device reconnected");
                    this.devices.get(device.name)?.close(1012, "Device reconnected");
                    this.devices.set(device.name, ws);
                    console.log(`earmark terminal: device connected machine=${device.name}`);
                    const recheck = setInterval(() => { if (!this.db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash=?").get(device.name, hash(token!)))
                        ws.close(4001, "Device access revoked"); }, 30000);
                    recheck.unref();
                    ws.on("message", raw => {
                        if (!this.db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash=?").get(device.name, hash(token!)))
                            return ws.terminate();
                        let msg: any;
                        try {
                            msg = JSON.parse(raw.toString());
                        }
                        catch {
                            return ws.close(1008, "Invalid terminal message");
                        }
                        if (!msg || typeof msg !== "object")
                            return ws.close(1008, "Invalid terminal message");
                        const v = this.viewers.get(msg.id);
                        if (!v || v.machine !== device.name || this.devices.get(device.name) !== ws)
                            return;
                        const history = !("pane" in v.target);
                        if (history && !this.authorized(v))
                            return this.end(msg.id, 4001, "Conversation access changed.");
                        if (msg.type === "ready") {
                            v.ready = true;
                            clearTimeout(v.timer);
                            sendTerminal(v.ws, { type: "ready", machine: v.machine, incognito: v.incognito, history });
                        }
                        else if (v.incognito && msg.type === "private-input" && typeof msg.request_id === "string" && ["submitted", "busy", "unconfirmed", "changed"].includes(msg.status))
                            sendTerminal(v.ws, { type: "private-input", request_id: msg.request_id, status: msg.status });
                        else if (v.chat && msg.type === "chat-page" && msg.page && Array.isArray(msg.page.entries) && Buffer.byteLength(JSON.stringify(msg.page)) <= 250000)
                            sendTerminal(v.ws, { type: "chat-page", page: msg.page, older: msg.older === true });
                        else if (!v.chat && msg.type === "output" && typeof msg.data === "string" && msg.data.length <= 65536)
                            sendTerminal(v.ws, { type: "output", data: msg.data });
                        else if (!v.chat && msg.type === "scroll-state" && typeof msg.active === "boolean")
                            sendTerminal(v.ws, { type: "scroll-state", active: msg.active });
                        else if (!v.chat && msg.type === "view-only" && typeof msg.reason === "string")
                            sendTerminal(v.ws, { type: "view-only", reason: msg.reason.slice(0, 200) });
                        else if (msg.type === "closed") {
                            if (msg.exited === true && "pane" in v.target) {
                                const target = v.target;
                                if (v.incognito)
                                    this.db.prepare("UPDATE incognito_chats SET live=0 WHERE handle=? AND session_uuid=?").run(v.agent, v.target.session_uuid);
                                const row = this.db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=?").get(v.machine) as {
                                    panes_json: string;
                                } | undefined;
                                if (row) {
                                    const panes = JSON.parse(row.panes_json).map((p: any) => p.id === target.pane && p.session_uuid === v.target.session_uuid && p.harness === v.target.harness
                                        ? { ...p, dead: true, state: "stopped" } : p);
                                    this.db.prepare("UPDATE tmux_inventory SET panes_json=? WHERE machine=?").run(JSON.stringify(panes), v.machine);
                                }
                            }
                            this.end(msg.id, msg.exited === true ? 4005 : 4004, String(msg.reason || "Terminal detached").slice(0, 110));
                        }
                    });
                    ws.on("close", () => {
                        clearInterval(recheck);
                        if (this.devices.get(device.name) !== ws)
                            return;
                        this.devices.delete(device.name);
                        for (const [id, v] of this.viewers)
                            if (v.machine === device.name)
                                this.end(id, 1012, "Device disconnected; reconnecting.");
                        console.log(`earmark terminal: device disconnected machine=${device.name}`);
                    });
                });
                return;
            }
            const match = url.pathname.match(/^\/api\/v1\/(terminals|chats)\/agent\/([a-z0-9_-]+)$/);
            let origin: URL;
            try {
                origin = new URL(req.headers.origin || "");
            }
            catch {
                return reject(403);
            }
            if (!match || origin.host !== req.headers.host || !["http:", "https:"].includes(origin.protocol))
                return reject(403);
            if (!this.dashboard(req))
                return reject(401);
            const chat = match[1] === "chats";
            const a = this.agent(match[2]);
            if (!a)
                return reject(403);
            const inventory = this.db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(a.machine) as any;
            const panes = inventory && Date.parse(inventory.updated_at) > Date.now() - 90000 ? JSON.parse(inventory.panes_json).filter((p: any) => !p.dead && p.session_uuid === a.session_uuid && p.harness === a.harness) : [];
            const ids = new Map<string, any>(panes.map((p: any) => [p.id, p]));
            const pane = a.incognito ? { id: a.private_target.pane, session: a.private_target.session, window: a.private_target.window } : ids.size === 1 ? [...ids.values()][0] : null;
            this.wss.handleUpgrade(req, socket as Duplex, head, ws => {
                this.track(ws);
                if (!pane) {
                    if (!chat || a.incognito || ids.size)
                        return ws.close(4004, "No unique live terminal is available.");
                    if (!this.historyAllowed(a))
                        return ws.close(4004, "Saved history is unavailable until the device can verify this conversation.");
                }
                const device = this.devices.get(a.machine);
                if (!device)
                    return ws.close(4013, "Device terminal bridge is offline. Update or reconnect its daemon.");
                if (this.viewers.size >= 64 || [...this.viewers.values()].filter(v => v.req.headers.cookie === req.headers.cookie).length >= 16)
                    return ws.close(1008, "Close another terminal view first.");
                const id = randomUUID();
                const session = { session_uuid: a.session_uuid, harness: a.harness };
                const target: TerminalTarget | HistoryTarget = pane
                    ? { ...session, pane: pane.id, session: pane.session, window: pane.window, ...(a.incognito ? { pid: a.private_target.pid } : {}) }
                    : { ...session, cwd: a.cwd };
                const timer = setTimeout(() => this.end(id, 4004, "Device did not attach in time. Try again."), 15000);
                const v: Viewer = { ws, req, machine: a.machine, agent: a.handle, target, chat, incognito: !!a.incognito, ready: false, timer };
                this.viewers.set(id, v);
                console.log(`earmark terminal: opening id=${id} machine=${a.machine} agent=${a.handle}`);
                if (pane) {
                    try {
                        recordOwnerAgentView(this.db, a.handle);
                    }
                    catch (e) {
                        console.warn(`earmark terminal: could not record the view of ${a.handle}: ${(e as Error).message}`);
                    }
                }
                ws.on("message", raw => {
                    if (!this.authorized(v))
                        return this.end(id, 4001, "Access revoked");
                    let msg: any;
                    try {
                        msg = JSON.parse(raw.toString());
                    }
                    catch {
                        return this.end(id, 1008, "Invalid message");
                    }
                    if (!msg || typeof msg !== "object")
                        return this.end(id, 1008, "Invalid terminal message");
                    if (v.chat) {
                        if (v.incognito && ["private-send", "private-status"].includes(msg.type) && typeof msg.request_id === "string" && /^[a-f0-9-]{36}$/.test(msg.request_id) && (msg.type === "private-status" || typeof msg.text === "string" && msg.text.length <= 8192))
                            sendTerminal(device, { id, type: msg.type, request_id: msg.request_id, ...(msg.type === "private-send" ? { text: msg.text } : {}) });
                        else if (msg.type === "chat-older" && Number.isSafeInteger(msg.before) && msg.before >= 0)
                            sendTerminal(device, { id, type: "chat-older", before: msg.before });
                        else
                            this.end(id, 1008, "Invalid chat message");
                        return;
                    }
                    if (msg.type === "resize" && terminalSize(msg))
                        sendTerminal(device, { id, type: "resize", cols: msg.cols, rows: msg.rows });
                    else if (v.ready && msg.type === "scroll" && terminalScroll(msg))
                        sendTerminal(device, { id, type: "scroll", lines: msg.lines });
                    else if (v.ready && msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 32768)
                        sendTerminal(device, { id, type: "input", data: msg.data });
                    else if (msg.type === "ack" && Number.isInteger(msg.bytes) && msg.bytes > 0 && msg.bytes <= 262144)
                        sendTerminal(device, { id, type: "ack", bytes: msg.bytes });
                    else
                        this.end(id, 1008, "Invalid terminal message");
                });
                ws.on("close", () => this.end(id, 1000, "View closed"));
                if (!pane)
                    sendTerminal(device, { type: "chat-history", id, target: session, cwd: a.cwd });
                else
                    sendTerminal(device, chat ? { type: "chat-open", id, target, cwd: a.cwd, incognito: !!a.incognito } : { type: "open", id, target, cols: 120, rows: 35, incognito: !!a.incognito, cwd: a.cwd });
            });
        });
    }
    private track(ws: WebSocket) {
        this.sockets.add(ws);
        this.alive.add(ws);
        ws.on("pong", () => this.alive.add(ws));
        ws.on("error", () => ws.terminate());
        ws.on("close", () => this.sockets.delete(ws));
    }
    private end(id: string, code: number, reason: string) {
        const v = this.viewers.get(id);
        if (!v)
            return;
        this.viewers.delete(id);
        clearTimeout(v.timer);
        const device = this.devices.get(v.machine);
        if (device)
            sendTerminal(device, { type: "close", id });
        v.ws.close(code, [...reason].reduce((s, ch) => Buffer.byteLength(s + ch) <= 120 ? s + ch : s, ""));
        console.log(`earmark terminal: closed id=${id} machine=${v.machine} agent=${v.agent} code=${code}`);
    }
    close() {
        this.removeRevocationListener();
        this.removeSessionListener();
        clearInterval(this.timer);
        for (const id of this.viewers.keys())
            this.end(id, 1012, "Hub restarting");
        for (const ws of this.sockets)
            ws.terminate();
        this.wss.close();
    }
}
