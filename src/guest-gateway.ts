import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";
import { pathToFileURL } from "node:url";
export const GATEWAY_PORT = 4749;
export const GUEST_PORT = 4748;
export const JSON_LIMIT = 64 * 1024;
export const FILE_LIMIT = 10000000;
const MAX_BUFFERED = 20000000;
const MAX_REQUESTS = 8;
const MAX_CLIENTS = 4096;
const WINDOW = 60000;
const CAPACITY = 120;
const SIGNATURE = Buffer.from("\r\n\r\n\0\r\nQUIT\n", "binary");
const SOURCE = Symbol("proxy-source");
const HEADERS_DEADLINE = Symbol("headers-deadline");
type ProxySocket = Socket & {
    [SOURCE]?: string;
    [HEADERS_DEADLINE]?: ReturnType<typeof setTimeout>;
};
const REFUSAL_CODES = new Set(["scope", "peer_not_allowed", "missing_recipient", "rate_limit", "shape", "unknown_message", "attachment", "auth", "other"]);
const LOG_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const REFUSAL_CAPTURE_LIMIT = 4096;
type Log = (event: {
    event: string;
    ts?: string;
    method?: string;
    route?: string;
    upstream_code?: string | null;
    status?: number;
    duration_ms?: number;
}) => void;
type Options = {
    upstreamPort?: number;
    now?: () => number;
    log?: Log;
    headersMs?: number;
    bodyMs?: number;
};
export function guestRoute(method: string, path: string): string | null {
    if (method === "GET") {
        if (path === "/llms.txt")
            return "help";
        if (/^\/api\/v1\/ledger\/(me|agents|channels|messages|inbox|statuses)$/.test(path))
            return "read";
        if (/^\/api\/v1\/ledger\/messages\/[0-9]+(?:\/attachments\/[0-9a-f]{32})?$/.test(path))
            return "read";
    }
    if (method === "POST" && path === "/api/v1/ledger/messages")
        return "send";
    if (method === "POST" && path === "/api/v1/ledger/uploads")
        return "upload";
    if (method === "PUT" && /^\/api\/v1\/ledger\/(messages\/[0-9]+\/reactions|threads\/[0-9]+\/subscription)$/.test(path))
        return "change";
    return null;
}
function logRoute(target: string): string {
    if (target.length > 8192)
        return "other";
    const path = target.split("?", 1)[0];
    if (path === "/llms.txt")
        return "guide";
    for (const route of ["me", "agents", "channels", "messages", "inbox", "statuses", "uploads"])
        if (path === "/api/v1/ledger/" + route)
            return route;
    if (/^\/api\/v1\/ledger\/messages\/\d+$/.test(path))
        return "message";
    if (/^\/api\/v1\/ledger\/messages\/\d+\/reactions$/.test(path))
        return "reactions";
    if (/^\/api\/v1\/ledger\/threads\/\d+\/subscription$/.test(path))
        return "subscription";
    if (/^\/api\/v1\/ledger\/messages\/\d+\/attachments\/[0-9a-f]{32}$/.test(path))
        return "attachment";
    return "other";
}
function sourceAddress(header: Buffer): string | null {
    if (!header.subarray(0, 12).equals(SIGNATURE) || header[12] !== 0x21)
        return null;
    const length = header.readUInt16BE(14);
    if (header[13] === 0x11 && length >= 12)
        return [...header.subarray(16, 20)].join(".");
    if (header[13] === 0x21 && length >= 36) {
        const address = header.subarray(16, 32);
        if (address.subarray(0, 10).equals(Buffer.alloc(10)) && address.readUInt16BE(10) === 0xffff)
            return [...address.subarray(12)].join(".");
        return Array.from({ length: 8 }, (_, i) => address.readUInt16BE(i * 2).toString(16)).join(":");
    }
    return null;
}
export function createGuestGateway(options: Options = {}) {
    const upstreamPort = options.upstreamPort ?? GUEST_PORT;
    if (!Number.isInteger(upstreamPort) || upstreamPort < 1024 || upstreamPort > 65535 || upstreamPort === 4747)
        throw new Error("Guest gateway upstream must be a guest-only loopback port, never 4747.");
    const now = options.now ?? Date.now, log = options.log ?? (() => { });
    const headersMs = options.headersMs ?? 5000, bodyMs = options.bodyMs ?? 30000;
    if (![headersMs, bodyMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 30000))
        throw new Error("Invalid gateway deadline.");
    const clients = new Map<string, number[]>();
    const connections = new Map<string, number>();
    const activeBySource = new Map<string, number>();
    const bytesBySource = new Map<string, number>();
    const overflow: number[] = [];
    const sockets = new Set<Socket>();
    let inFlight = 0, buffered = 0;
    const rateAllowed = (source: string) => {
        const time = now(), cutoff = time - WINDOW;
        let entries = clients.get(source);
        if (!entries && clients.size >= MAX_CLIENTS) {
            for (const [key, values] of clients)
                if (values[values.length - 1] <= cutoff)
                    clients.delete(key);
            if (clients.size >= MAX_CLIENTS)
                entries = overflow;
        }
        entries ??= [];
        while (entries.length && entries[0] <= cutoff)
            entries.shift();
        if (entries !== overflow)
            clients.set(source, entries);
        if (entries.length >= CAPACITY)
            return false;
        entries.push(time);
        return true;
    };
    const handle = (req: IncomingMessage, res: ServerResponse) => {
        clearTimeout((req.socket as ProxySocket)[HEADERS_DEADLINE]);
        const started = now();
        const method = LOG_METHODS.has(req.method ?? "") ? req.method! : "OTHER";
        const routeClass = logRoute(req.url ?? "");
        let upstreamCode: string | null = null;
        res.setHeader("Connection", "close");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.once("finish", () => {
            log({ event: "request", ts: new Date(now()).toISOString(), method, route: routeClass,
                upstream_code: upstreamCode, status: res.statusCode, duration_ms: Math.max(0, now() - started) });
            req.socket.end();
        });
        const refuse = (status: number, error: string) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ error }));
        };
        const source = (req.socket as ProxySocket)[SOURCE];
        if (!source)
            return refuse(400, "Invalid proxy connection.");
        if (!rateAllowed(source)) {
            res.setHeader("Retry-After", "60");
            return refuse(429, "Rate limit exceeded.");
        }
        const target = req.url ?? "";
        const path = target.split("?", 1)[0];
        const route = target.length <= 8192 ? guestRoute(req.method ?? "", path) : null;
        if (!route)
            return refuse(404, "not found");
        let authorization: string | undefined, authCount = 0;
        for (let i = 0; i < req.rawHeaders.length; i += 2)
            if (req.rawHeaders[i].toLowerCase() === "authorization") {
                authorization = req.rawHeaders[i + 1];
                authCount++;
            }
        if (authCount !== 1 || !/^Bearer +em_access_[0-9a-f]{64} *$/i.test(authorization ?? ""))
            return refuse(401, "An Earmark access token is required.");
        if (inFlight >= MAX_REQUESTS || (activeBySource.get(source) ?? 0) >= 2)
            return refuse(503, "Guest gateway is busy.");
        const limit = route === "upload" ? FILE_LIMIT : JSON_LIMIT;
        const declared = req.headers["content-length"];
        if (declared && (!/^[0-9]+$/.test(declared) || Number(declared) > limit))
            return refuse(413, "Request body too large.");
        inFlight++;
        activeBySource.set(source, (activeBySource.get(source) ?? 0) + 1);
        let size = 0, finished = false;
        let bodyTimer: ReturnType<typeof setTimeout> | undefined;
        const chunks: Buffer[] = [];
        const release = () => {
            if (finished)
                return;
            clearTimeout(bodyTimer);
            finished = true;
            inFlight--;
            buffered -= size;
            chunks.length = 0;
            const active = activeBySource.get(source)! - 1, bytes = (bytesBySource.get(source) ?? 0) - size;
            if (active)
                activeBySource.set(source, active);
            else
                activeBySource.delete(source);
            if (bytes)
                bytesBySource.set(source, bytes);
            else
                bytesBySource.delete(source);
        };
        bodyTimer = setTimeout(() => {
            if (finished)
                return;
            release();
            if (!res.destroyed && !res.writableEnded)
                refuse(408, "Request body timed out.");
        }, bodyMs);
        bodyTimer.unref();
        res.once("close", release);
        req.once("aborted", release);
        req.once("error", release);
        req.on("data", (chunk: Buffer) => {
            if (finished)
                return;
            if (size + chunk.length > limit) {
                release();
                return refuse(413, "Request body too large.");
            }
            if (buffered + chunk.length > MAX_BUFFERED || (bytesBySource.get(source) ?? 0) + chunk.length > FILE_LIMIT) {
                release();
                return refuse(503, "Guest gateway is busy.");
            }
            bytesBySource.set(source, (bytesBySource.get(source) ?? 0) + chunk.length);
            size += chunk.length;
            buffered += chunk.length;
            chunks.push(chunk);
        });
        req.once("end", () => {
            clearTimeout(bodyTimer);
            if (finished)
                return;
            const body = Buffer.concat(chunks, size);
            const headers: http.OutgoingHttpHeaders = {
                authorization, host: `127.0.0.1:${upstreamPort}`, "content-length": String(body.length), connection: "close",
            };
            for (const key of ["content-type", "accept", "origin"])
                if (req.headers[key])
                    headers[key] = req.headers[key];
            const upstream = http.request({ hostname: "127.0.0.1", port: upstreamPort, method: req.method, path: target,
                headers, agent: false, timeout: 30000 }, response => {
                if (res.destroyed) {
                    response.destroy();
                    return;
                }
                res.statusCode = response.statusCode ?? 502;
                for (const key of ["content-type", "content-length", "content-disposition", "content-encoding", "retry-after"])
                    if (response.headers[key])
                        res.setHeader(key, response.headers[key]!);
                const contentType = response.headers["content-type"];
                if (res.statusCode >= 400 && res.statusCode < 600 && typeof contentType === "string"
                    && /^application\/json(?:;|$)/i.test(contentType) && !response.headers["content-encoding"]) {
                    const captured: Buffer[] = [];
                    let capturedBytes = 0, overflow = false;
                    response.on("data", (chunk: Buffer) => {
                        if (overflow)
                            return;
                        if (capturedBytes + chunk.length > REFUSAL_CAPTURE_LIMIT) {
                            overflow = true;
                            captured.length = 0;
                            return;
                        }
                        capturedBytes += chunk.length;
                        captured.push(Buffer.from(chunk));
                    });
                    response.once("end", () => {
                        try {
                            if (!overflow) {
                                const value = JSON.parse(Buffer.concat(captured, capturedBytes).toString("utf8"));
                                if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "code")
                                    && typeof value.code === "string" && REFUSAL_CODES.has(value.code))
                                    upstreamCode = value.code;
                            }
                        }
                        catch { }
                        captured.length = 0;
                    });
                    response.once("close", () => { captured.length = 0; });
                }
                response.once("error", () => res.destroy());
                response.pipe(res);
            });
            upstream.once("timeout", () => upstream.destroy());
            upstream.once("error", () => {
                if (!res.headersSent && !res.destroyed)
                    refuse(502, "Guest listener unavailable.");
                else
                    res.destroy();
            });
            res.once("close", () => upstream.destroy());
            upstream.end(body);
        });
    };
    const app = http.createServer({ maxHeaderSize: 16 * 1024 }, handle);
    app.keepAliveTimeout = 1000;
    app.maxRequestsPerSocket = 1;
    app.on("checkContinue", (req, res) => {
        res.writeHead(417, { connection: "close", "cache-control": "no-store" });
        res.end();
        req.socket.destroy();
    });
    app.on("upgrade", (_req, socket) => socket.destroy());
    app.on("connect", (_req, socket) => socket.destroy());
    app.on("clientError", (_err, socket) => socket.destroy());
    const server = net.createServer(socket => {
        let bucket: string | undefined;
        sockets.add(socket);
        socket.once("close", () => {
            sockets.delete(socket);
            if (bucket) {
                const remaining = connections.get(bucket)! - 1;
                if (remaining)
                    connections.set(bucket, remaining);
                else
                    connections.delete(bucket);
            }
            clearTimeout((socket as ProxySocket)[HEADERS_DEADLINE]);
        });
        socket.on("error", () => { });
        socket.setTimeout(30000, () => socket.destroy());
        const deadline = setTimeout(() => socket.destroy(), 60000);
        deadline.unref();
        socket.once("close", () => clearTimeout(deadline));
        let pending = Buffer.alloc(0);
        const timer = setTimeout(() => socket.destroy(), 3000);
        timer.unref();
        socket.once("close", () => clearTimeout(timer));
        const preface = (chunk: Buffer) => {
            pending = Buffer.concat([pending, chunk]);
            if (pending.length < 16) {
                if (!SIGNATURE.subarray(0, Math.min(12, pending.length)).equals(pending.subarray(0, Math.min(12, pending.length))))
                    socket.destroy();
                return;
            }
            if (!pending.subarray(0, 12).equals(SIGNATURE) || pending.readUInt16BE(14) > 216)
                return void socket.destroy();
            const bytes = 16 + pending.readUInt16BE(14);
            if (pending.length < bytes)
                return;
            const source = sourceAddress(pending.subarray(0, bytes));
            if (!source)
                return void socket.destroy();
            const key = source.includes(":") ? source.split(":").slice(0, 4).join(":") + "/64" : source;
            if ((connections.get(key) ?? 0) >= 8)
                return void socket.destroy();
            bucket = key;
            connections.set(key, (connections.get(key) ?? 0) + 1);
            socket.pause();
            socket.removeListener("data", preface);
            clearTimeout(timer);
            (socket as ProxySocket)[SOURCE] = key;
            const headerTimer = setTimeout(() => socket.destroy(), headersMs);
            headerTimer.unref();
            (socket as ProxySocket)[HEADERS_DEADLINE] = headerTimer;
            const remainder = pending.subarray(bytes);
            pending = Buffer.alloc(0);
            if (remainder.length)
                socket.unshift(remainder);
            app.emit("connection", socket);
            socket.resume();
        };
        socket.on("data", preface);
    });
    server.maxConnections = 64;
    server.on("error", () => log({ event: "listener_error" }));
    return { server, close: () => { for (const socket of sockets)
            socket.destroy(); return new Promise<void>(resolve => server.close(() => resolve())); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv.length !== 2)
        throw new Error("The guest gateway accepts no CLI arguments.");
    let logReady = true;
    process.stdout.on("drain", () => { logReady = true; });
    const writeLog: Log = event => { if (logReady)
        logReady = process.stdout.write(JSON.stringify(event) + "\n"); };
    const gateway = createGuestGateway({ log: writeLog });
    gateway.server.listen(GATEWAY_PORT, "127.0.0.1", () => writeLog({ event: "listening" }));
    gateway.server.once("error", () => { process.exitCode = 1; });
    for (const signal of ["SIGTERM", "SIGINT"] as const)
        process.once(signal, () => { void gateway.close(); });
}
