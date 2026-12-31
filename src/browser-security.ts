import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { createHash, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.js";
export interface BrowserOriginPolicy {
    publicOrigin?: string | null;
    extraOrigins?: readonly string[] | null;
    trustLoopbackProxy?: boolean;
    port: number;
}
export interface VerifiedBrowserOrigin {
    origin: string;
    secure: boolean;
    via: "loopback" | "tls" | "loopback-proxy";
}
const loopbackAddress = (address: unknown) => typeof address === "string" && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
const loopbackHost = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);
export function publicBrowserOrigin(value: unknown): string | null {
    if (typeof value !== "string")
        return null;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.origin !== value || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.hostname.endsWith(".") || !/^[a-z0-9.-]+$/.test(url.hostname) || loopbackHost(url.hostname))
            return null;
        return url.origin;
    }
    catch {
        return null;
    }
}
export const MAX_EXTRA_ORIGINS = 8;
export function allowedBrowserOrigins(policy: Pick<BrowserOriginPolicy, "publicOrigin" | "extraOrigins">): string[] {
    const configured = publicBrowserOrigin(policy.publicOrigin);
    if (!configured)
        return [];
    const extras = Array.isArray(policy.extraOrigins) ? policy.extraOrigins.map(publicBrowserOrigin).filter((v): v is string => !!v) : [];
    return [...new Set([configured, ...extras])];
}
export function extraBrowserOrigins(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length > MAX_EXTRA_ORIGINS)
        return null;
    const origins = value.map(publicBrowserOrigin);
    return origins.every((v): v is string => !!v) && new Set(origins).size === origins.length ? origins : null;
}
export function verifiedBrowserOrigin(c: any, policy: BrowserOriginPolicy): VerifiedBrowserOrigin | null {
    const incoming = c.env?.incoming;
    if (!(incoming instanceof IncomingMessage) || !(incoming.socket instanceof Socket))
        return null;
    const socket = incoming.socket;
    if (typeof incoming.url !== "string" || !incoming.url.startsWith("/") || incoming.url.startsWith("//"))
        return null;
    const host = incoming.headers.host;
    if (typeof host !== "string" || !host || incoming.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === "host").length !== 1)
        return null;
    const tls = socket instanceof TLSSocket && socket.encrypted === true;
    let url: URL;
    try {
        url = new URL(c.req.url);
    }
    catch {
        return null;
    }
    if (url.username || url.password || url.host !== host || url.protocol !== (tls ? "https:" : "http:") || url.pathname + url.search !== incoming.url)
        return null;
    const allowed = allowedBrowserOrigins(policy);
    if (tls && allowed.includes(url.origin) && Number(url.port || 443) === socket.localPort)
        return { origin: url.origin, secure: true, via: "tls" };
    const local = loopbackAddress(socket.remoteAddress) && loopbackAddress(socket.localAddress);
    if (!tls && local && loopbackHost(url.hostname) && Number(url.port || 80) === socket.localPort)
        return { origin: url.origin, secure: false, via: "loopback" };
    const proxied = !tls && local && policy.trustLoopbackProxy === true && socket.localPort === policy.port ? allowed.find(o => new URL(o).host === host) : undefined;
    if (proxied)
        return { origin: proxied, secure: true, via: "loopback-proxy" };
    return null;
}
export function ownerBrowserSession(c: any, db: DB): string | null {
    if (c.req.header("authorization"))
        return null;
    const matches = String(c.req.header("cookie") ?? "").split(";").map((v: string) => v.trim()).filter((v: string) => v.startsWith("earmark_session="));
    if (matches.length !== 1 || !/^earmark_session=[a-f0-9]{48,64}$/.test(matches[0]))
        return null;
    const principal = createHash("sha256").update(matches[0].slice("earmark_session=".length)).digest("hex");
    return browserSessionExists(db, principal) ? principal : null;
}
export function browserSessionExists(db: DB, principal: string): boolean { return !!db.prepare("SELECT 1 FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')").get(principal); }
export const browserCsrf = (principal: string) => createHash("sha256").update("earmark-resident-voice-csrf:" + principal).digest("hex");
export function sameBrowserOrigin(c: any, verified: VerifiedBrowserOrigin): boolean {
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none")
        return false;
    const origin = c.req.header("origin");
    return (!origin || origin === verified.origin) && (c.req.method === "GET" || origin === verified.origin);
}
export function validBrowserCsrf(c: any, principal: string, body: "json" | "bytes" = "json"): boolean {
    if (!(body === "bytes" ? /^application\/octet-stream(?:;|$)/i : /^application\/json(?:;|$)/i).test(c.req.header("content-type") ?? ""))
        return false;
    const left = Buffer.from(c.req.header("x-earmark-csrf") ?? ""), right = Buffer.from(browserCsrf(principal));
    return left.length === right.length && timingSafeEqual(left, right);
}
