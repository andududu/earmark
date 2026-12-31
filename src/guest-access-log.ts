import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { methodClass, routeClass } from "./guest-refusals.js";
export const GUEST_ACCESS_PREFIX = "earmark guest-access:";
type Log = (line: string) => void;
type Conn = {
    id: string;
    opened: number;
    requests: number;
};
function forwardedClient(req: IncomingMessage): string | null {
    const raw = req.headers["x-forwarded-for"];
    const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim() ?? "";
    return first.length <= 45 && isIP(first) ? first : null;
}
function errorCode(error: unknown): string {
    const code = (error as {
        code?: unknown;
    } | null)?.code;
    return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "OTHER";
}
export function attachGuestAccessLog(server: Server, log: Log = (line) => console.error(line)): void {
    const emit = (entry: Record<string, unknown>) => log(`${GUEST_ACCESS_PREFIX} ${JSON.stringify(entry)}`);
    const conns = new WeakMap<Socket, Conn>();
    const run = randomBytes(2).toString("hex");
    let next = 0, open = 0;
    server.on("connection", (socket: Socket) => {
        const conn: Conn = { id: `${run}-${(++next).toString(36)}`, opened: Date.now(), requests: 0 };
        conns.set(socket, conn);
        open++;
        emit({ event: "connect", conn: conn.id, open });
        socket.once("close", (hadError: boolean) => {
            open--;
            emit({ event: "close", conn: conn.id, open, life_ms: Date.now() - conn.opened, requests: conn.requests, error: hadError });
        });
    });
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
        const started = Date.now(), conn = conns.get(req.socket);
        const n = conn ? ++conn.requests : null;
        const funnel = req.headers["tailscale-funnel-request"] !== undefined;
        const client = forwardedClient(req);
        const method = methodClass(req.method), route = routeClass((req.url ?? "").split("?")[0]);
        let done = false;
        const finish = (outcome: "done" | "aborted") => {
            if (done)
                return;
            done = true;
            emit({ event: "request", conn: conn?.id ?? null, n, method, route, status: res.statusCode, ms: Date.now() - started, outcome, funnel, client });
        };
        res.once("finish", () => finish("done"));
        res.once("close", () => finish(res.writableFinished ? "done" : "aborted"));
    });
    server.on("clientError", (error: unknown, socket: Socket) => {
        const code = errorCode(error);
        emit({ event: "client_error", conn: conns.get(socket)?.id ?? null, code });
        const status = code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request";
        const pending = (socket as Socket & {
            _httpMessage?: {
                headersSent?: boolean;
            };
        })._httpMessage;
        if (code !== "ECONNRESET" && socket.writable && !pending?.headersSent)
            socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
    });
}
