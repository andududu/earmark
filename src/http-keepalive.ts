import type { Server } from "node:http";
export const PROXY_KEEP_ALIVE_MS = 120000;
export function outlastProxyIdle(server: Server): void {
    server.keepAliveTimeout = PROXY_KEEP_ALIVE_MS;
}
