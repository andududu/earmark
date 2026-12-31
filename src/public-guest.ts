import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { resolveBearer, serveGuest } from "./access-tokens.js";
import { publicBrowserOrigin } from "./browser-security.js";
import { guestRefusalContext, recordGuestRefusal } from "./guest-refusals.js";
import { GUEST_UPLOAD_LIMITS } from "./guest-uploads.js";
export const PUBLIC_GUEST_BODY_LIMIT = 64 * 1024;
const UPLOAD_PATH = "/api/v1/ledger/uploads";
const GUEST_BEARER = /^Bearer\s+(em_access_[a-f0-9]{64})\s*$/i;
export function createPublicGuestApp(db: DB, publicUrl?: string | null, pinnedContacts: () => readonly string[] = () => [], ownDevices: () => readonly string[] = () => [], ownerContacts: () => readonly string[] = () => []): Hono {
    const origin = publicBrowserOrigin(publicUrl) ?? undefined;
    const app = new Hono();
    app.use("*", async (c, next) => {
        await next();
        recordGuestRefusal(db, c, c.res);
        const h = c.res.headers;
        h.set("Cache-Control", "no-store");
        h.set("X-Content-Type-Options", "nosniff");
        h.set("X-Frame-Options", "DENY");
        h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
        h.set("Referrer-Policy", "no-referrer");
    });
    const small = bodyLimit({ maxSize: PUBLIC_GUEST_BODY_LIMIT, onError: (c) => { guestRefusalContext(c).reason = "shape"; return c.json({ error: "Request body too large.", code: "shape" }, 413); } });
    const upload = bodyLimit({ maxSize: GUEST_UPLOAD_LIMITS.fileBytes, onError: (c) => { guestRefusalContext(c).reason = "attachment"; return c.json({ error: "Files are limited to 10 MB each.", code: "attachment" }, 413); } });
    app.use("*", (c, next) => (c.req.method === "POST" && c.req.path === UPLOAD_PATH ? upload : small)(c, next));
    app.all("*", async (c) => {
        const bearer = GUEST_BEARER.exec(c.req.header("authorization") ?? "");
        if (!bearer) {
            guestRefusalContext(c).reason = "auth";
            return c.json({ error: "An Earmark access token is required (Authorization: Bearer em_access_…).", code: "auth" }, 401);
        }
        const found = resolveBearer(db, bearer[1]);
        if (found.kind !== "guest") {
            guestRefusalContext(c).reason = "auth";
            return c.json({ error: "invalid or expired access token", code: "auth" }, 401);
        }
        return serveGuest(c, db, found, { origin, pinnedContacts, ownDevices, ownerContacts });
    });
    return app;
}
export function publicGuestListener(value: unknown, hubPort: number): {
    port: number;
    url: string | null;
} | null {
    if (!value || typeof value !== "object")
        return null;
    const { port, url } = value as {
        port?: unknown;
        url?: unknown;
    };
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 || port === hubPort)
        return null;
    return { port, url: publicBrowserOrigin(url) };
}
