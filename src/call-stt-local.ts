import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { DB } from "./db.js";
import { browserSessionExists, ownerBrowserSession } from "./browser-security.js";
import { speechLeaseHeld } from "./resident-speech-relay.js";
export const STT_LOCAL_PATH = "/api/v1/ledger/resident/voice/speech/stt-local";
export const STT_TICKET_MS = 30000;
export const STT_CONNECT_MS = 1500;
export const STT_PING_EVERY_MS = 5000, STT_PONG_WITHIN_MS = 3000, STT_LEASE_CHECK_MS = 2000;
export const STT_MAX_FRAME_BYTES = 64000;
const SERVER_EVENTS = new Set(["vad", "partial", "final", "pong", "error"]);
export interface LocalSttConfig {
    url: string;
    healthUrl: string;
    connectMs: number;
    prompt: string | null;
    corrections: Record<string, string>;
}
export function localSttConfig(raw: unknown): LocalSttConfig | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.url !== "string")
        return null;
    let url: URL;
    try {
        url = new URL(r.url);
    }
    catch {
        return null;
    }
    if ((url.protocol !== "ws:" && url.protocol !== "wss:") || url.username || url.password)
        return null;
    const connectMs = r.connectMs === undefined ? STT_CONNECT_MS : r.connectMs;
    if (!Number.isSafeInteger(connectMs) || (connectMs as number) < 200 || (connectMs as number) > 5000)
        return null;
    if (r.prompt !== undefined && r.prompt !== null && (typeof r.prompt !== "string" || r.prompt.length > 500))
        return null;
    const corrections: Record<string, string> = {};
    if (r.corrections !== undefined && r.corrections !== null) {
        if (typeof r.corrections !== "object" || Array.isArray(r.corrections))
            return null;
        const entries = Object.entries(r.corrections as Record<string, unknown>);
        if (entries.length > 50)
            return null;
        for (const [from, to] of entries) {
            if (!/^[\p{L}\p{N}' -]{1,40}$/u.test(from) || typeof to !== "string" || !/^[\p{L}\p{N}' -]{1,40}$/u.test(to))
                return null;
            corrections[from] = to;
        }
    }
    const health = new URL(url.toString());
    health.protocol = url.protocol === "wss:" ? "https:" : "http:";
    health.pathname = "/health";
    health.search = "";
    return { url: url.toString(), healthUrl: health.toString(), connectMs: connectMs as number,
        prompt: (r.prompt as string | null | undefined) ?? null, corrections };
}
export function applyCorrections(text: string, corrections: Record<string, string>): string {
    let out = text;
    for (const [from, to] of Object.entries(corrections)) {
        const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu"), to);
    }
    return out;
}
type Lease = {
    clientInstanceId: string;
    generation: number;
};
type Ticket = Lease & {
    principal: string;
    model: string | null;
    expires: number;
};
export interface SttHooks {
    event?(lease: Lease, event: Record<string, unknown>): void;
    log?(message: string): void;
}
export class LocalSttProxy {
    private readonly tickets = new Map<string, Ticket>();
    private readonly failed = new Set<string>();
    private readonly wss = new WebSocketServer({ noServer: true, maxPayload: STT_MAX_FRAME_BYTES });
    private readonly now: () => number;
    constructor(private readonly db: DB, private readonly config: () => LocalSttConfig | null, private readonly options: SttHooks & {
        now?: () => number;
        fetch?: typeof fetch;
        upstream?: (url: string, connectMs: number) => WebSocket;
    } = {}) { this.now = options.now ?? Date.now; }
    useRecorder(event: (lease: Lease, e: Record<string, unknown>) => void) { this.options.event = event; }
    configured(): boolean { try {
        return !!this.config();
    }
    catch {
        return false;
    } }
    private key(l: Lease) { return `${l.clientInstanceId}:${l.generation}`; }
    private say(m: string) { try {
        this.options.log?.(m);
    }
    catch { } }
    private note(l: Lease, e: Record<string, unknown>) { try {
        this.options.event?.(l, { kind: "stt", ...e });
    }
    catch { } }
    markFailed(l: Lease, reason: string) {
        if (this.failed.has(this.key(l)))
            return;
        this.failed.add(this.key(l));
        if (this.failed.size > 64)
            this.failed.delete(this.failed.values().next().value!);
        this.say(`call stt: local ${reason}; ElevenLabs for the rest of this call`);
        this.note(l, { event: "fallback", reason });
    }
    async offer(principal: string, lease: Lease, model: string | null): Promise<{
        url: string;
        model: string | null;
    } | {
        fallback: string;
    }> {
        const config = this.config();
        if (!config)
            return { fallback: "not_configured" };
        if (this.failed.has(this.key(lease)))
            return { fallback: "failed_this_call" };
        const call = this.options.fetch ?? globalThis.fetch;
        try {
            const res = await call(config.healthUrl, { signal: AbortSignal.timeout(config.connectMs), redirect: "error" });
            const body = await res.json().catch(() => null) as {
                ok?: unknown;
            } | null;
            if (!res.ok || body?.ok !== true) {
                this.markFailed(lease, "unhealthy");
                return { fallback: "unhealthy" };
            }
        }
        catch {
            this.markFailed(lease, "unreachable");
            return { fallback: "unreachable" };
        }
        const at = this.now();
        for (const [t, v] of this.tickets)
            if (v.expires <= at)
                this.tickets.delete(t);
        const ticket = randomBytes(24).toString("base64url");
        this.tickets.set(ticket, { ...lease, principal, model, expires: at + STT_TICKET_MS });
        return { url: `${STT_LOCAL_PATH}?ticket=${ticket}`, model };
    }
    attach(server: Server) {
        server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            let url: URL;
            try {
                url = new URL(req.url || "/", "http://localhost");
            }
            catch {
                return;
            }
            if (url.pathname !== STT_LOCAL_PATH)
                return;
            this.upgrade(req, socket, head, url).catch(() => {
                try {
                    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                }
                catch { }
                try {
                    socket.destroy();
                }
                catch { }
            });
        });
    }
    private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
        const reject = (status: number, text: string) => { try {
            socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        }
        catch { } };
        if (req.headers.authorization)
            return reject(401, "Unauthorized");
        let origin: URL;
        try {
            origin = new URL(String(req.headers.origin || ""));
        }
        catch {
            return reject(403, "Forbidden");
        }
        if (origin.host !== req.headers.host || !["http:", "https:"].includes(origin.protocol))
            return reject(403, "Forbidden");
        const principal = ownerBrowserSession({ req: { header: (k: string) => req.headers[k.toLowerCase()] } }, this.db);
        if (!principal)
            return reject(401, "Unauthorized");
        const id = url.searchParams.get("ticket") ?? "", ticket = this.tickets.get(id);
        this.tickets.delete(id);
        if (!ticket || ticket.expires <= this.now() || ticket.principal !== principal)
            return reject(403, "Forbidden");
        const lease: Lease = { clientInstanceId: ticket.clientInstanceId, generation: ticket.generation };
        const held = () => {
            try {
                return browserSessionExists(this.db, principal) && speechLeaseHeld(this.db, principal, lease.clientInstanceId, lease.generation, this.now());
            }
            catch {
                return false;
            }
        };
        if (!held())
            return reject(409, "Conflict");
        const config = this.config();
        if (!config)
            return reject(503, "Service Unavailable");
        const target = new URL(config.url);
        if (ticket.model)
            target.searchParams.set("model", ticket.model);
        let up: WebSocket;
        try {
            up = await new Promise<WebSocket>((resolve, reject_) => {
                const ws = this.options.upstream?.(target.toString(), config.connectMs) ?? new WebSocket(target.toString(), { handshakeTimeout: config.connectMs });
                const fail = () => reject_(new Error("unreachable"));
                ws.once("open", () => { ws.off("error", fail); resolve(ws); });
                ws.once("error", fail);
            });
        }
        catch {
            this.markFailed(lease, "refused");
            return reject(503, "Service Unavailable");
        }
        if (!held()) {
            try {
                up.close();
            }
            catch { }
            return reject(409, "Conflict");
        }
        this.wss.handleUpgrade(req, socket, head, page => this.pipe(page, up, lease, config, held, ticket.model));
    }
    private pipe(page: WebSocket, up: WebSocket, lease: Lease, config: LocalSttConfig, held: () => boolean, model: string | null) {
        let closed = false, awaitingPong: ReturnType<typeof setTimeout> | null = null, speechEndAt: number | null = null;
        const finish = (code: number, reason: string, failed?: string) => {
            if (closed)
                return;
            closed = true;
            clearInterval(ping);
            clearInterval(leaseCheck);
            if (awaitingPong)
                clearTimeout(awaitingPong);
            if (failed)
                this.markFailed(lease, failed);
            try {
                page.close(code, reason);
            }
            catch { }
            try {
                up.close();
            }
            catch { }
        };
        const send = (ws: WebSocket, data: string | Buffer) => { if (ws.readyState === WebSocket.OPEN)
            ws.send(data); };
        send(up, JSON.stringify({ type: "config", ...(model ? { model } : {}), ...(config.prompt ? { prompt: config.prompt } : {}) }));
        this.note(lease, { event: "open", model: model ?? "default" });
        const ping = setInterval(() => {
            try {
                send(up, JSON.stringify({ type: "ping" }));
                if (!awaitingPong)
                    awaitingPong = setTimeout(() => finish(4013, "Local transcription stopped answering; reconnecting with ElevenLabs.", "no_pong"), STT_PONG_WITHIN_MS);
            }
            catch {
                finish(4013, "Local transcription failed; reconnecting with ElevenLabs.", "error");
            }
        }, STT_PING_EVERY_MS);
        const leaseCheck = setInterval(() => {
            try {
                if (!held())
                    finish(4001, "This call is no longer active.");
            }
            catch {
                finish(4001, "This call is no longer active.");
            }
        }, STT_LEASE_CHECK_MS);
        page.on("message", (data: RawData, binary: boolean) => {
            if (closed)
                return;
            if (binary) {
                send(up, Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
                return;
            }
            let msg: {
                type?: unknown;
            } | null = null;
            try {
                msg = JSON.parse(String(data));
            }
            catch {
                msg = null;
            }
            if (msg?.type === "end")
                send(up, JSON.stringify({ type: "end" }));
        });
        up.on("message", (data: RawData, binary: boolean) => {
            if (closed || binary)
                return;
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(String(data));
            }
            catch {
                return;
            }
            if (!msg || typeof msg.type !== "string" || !SERVER_EVENTS.has(msg.type))
                return;
            if (msg.type === "pong") {
                if (awaitingPong) {
                    clearTimeout(awaitingPong);
                    awaitingPong = null;
                }
                return;
            }
            if (typeof msg.text === "string")
                msg = { ...msg, text: applyCorrections(msg.text, config.corrections) };
            if (msg.type === "vad" && msg.speech === false)
                speechEndAt = this.now();
            if (msg.type === "final") {
                const afterVad = speechEndAt === null ? null : this.now() - speechEndAt;
                speechEndAt = null;
                if (msg.empty !== true) {
                    this.say(`call stt: local final ${afterVad ?? "?"} ms after the server's end-of-speech event reached the hub (decode ${typeof msg.decode_ms === "number" ? msg.decode_ms : "?"} ms)`);
                    this.note(lease, { event: "final", afterServerVadMs: afterVad, decodeMs: typeof msg.decode_ms === "number" ? msg.decode_ms : null, model: typeof msg.model === "string" ? msg.model : null });
                }
            }
            send(page, JSON.stringify(msg));
        });
        up.on("close", () => finish(4013, "Local transcription closed; reconnecting with ElevenLabs.", "closed"));
        up.on("error", () => finish(4013, "Local transcription failed; reconnecting with ElevenLabs.", "error"));
        page.on("close", () => finish(1000, "Call ended."));
        page.on("error", () => finish(1011, "Call socket error."));
    }
}
