import type { Context } from "hono";
import type { DB } from "./db.js";
export const GUEST_REFUSAL_REASONS = ["scope", "peer_not_allowed", "missing_recipient", "rate_limit", "shape", "unknown_message", "attachment", "auth", "other"] as const;
export type GuestRefusalReason = typeof GUEST_REFUSAL_REASONS[number];
type Diagnostic = {
    reason?: GuestRefusalReason;
    token_id?: number;
    recipient?: string | null;
    body_len?: number | null;
    logged?: boolean;
};
export type GuestRefusal = {
    event: "guest_refusal";
    ts: string;
    route: string;
    method: string;
    status: number;
    reason: GuestRefusalReason;
    token_id: number | null;
    recipient: string | null;
    body_len: number | null;
};
const contexts = new WeakMap<Context, Diagnostic>();
const rings = new WeakMap<DB, GuestRefusal[]>();
export function guestRefusalContext(c: Context): Diagnostic {
    let diagnostic = contexts.get(c);
    if (!diagnostic) {
        diagnostic = {};
        contexts.set(c, diagnostic);
    }
    return diagnostic;
}
export function routeClass(path: string): string {
    if (path === "/llms.txt")
        return "guide";
    if (path === "/api/v1/guest-refusals")
        return "refusals";
    const base = "/api/v1/ledger/";
    for (const route of ["me", "agents", "channels", "messages", "inbox", "statuses", "uploads"])
        if (path === base + route)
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
export function methodClass(method: string | undefined): string {
    return method && ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(method) ? method : "OTHER";
}
export function recordGuestRefusal(db: DB, c: Context, response: Response, fallback: GuestRefusalReason = "other"): Response {
    const diagnostic = guestRefusalContext(c);
    if (response.status < 400 || diagnostic.logged)
        return response;
    diagnostic.logged = true;
    const entry: GuestRefusal = {
        event: "guest_refusal", ts: new Date().toISOString(), route: routeClass(c.req.path),
        method: methodClass(c.req.method),
        status: response.status, reason: diagnostic.reason ?? fallback,
        token_id: diagnostic.token_id ?? null, recipient: diagnostic.recipient ?? null, body_len: diagnostic.body_len ?? null,
    };
    const ring = rings.get(db) ?? [];
    ring.push(entry);
    if (ring.length > 200)
        ring.shift();
    rings.set(db, ring);
    console.error(JSON.stringify(entry));
    return response;
}
export function guestRefusals(db: DB, limit = 50): GuestRefusal[] {
    return (rings.get(db) ?? []).slice(-limit).reverse().map(entry => ({ ...entry }));
}
