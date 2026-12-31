import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { type BrowserOriginPolicy, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin } from "./browser-security.js";
import { suggestAgentName, takenAgentNames } from "./agent-names.js";
import { RoutingError, createRoutedLaunch, declarePolicy, initLaunchRouting, listPolicies, readRequest, setPolicyEnabled, type OwnerCredential, type RoutingDeps, } from "./launch-routing.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
const BODY_MAX = 16 * 1024;
function ownerRead(c: any, db: DB): {
    id: number;
} | null {
    if ((c.req.header("authorization") ?? "").toLowerCase().startsWith("bearer "))
        return null;
    return cookieUser(c, db) ?? basicUser(c, db);
}
function ownerWrite(c: any, db: DB, policy: () => BrowserOriginPolicy): OwnerCredential | Response {
    if ((c.req.header("authorization") ?? "").toLowerCase().startsWith("bearer "))
        return c.json({ error: "A device or guest token cannot manage routing. Sign in to Earmark." }, 401);
    if (cookieUser(c, db) && !ownerBrowserSession(c, db))
        return c.json({ error: "Your session ended. Sign in to manage routing." }, 401);
    const cookie = ownerBrowserSession(c, db);
    if (cookie) {
        const origin = verifiedBrowserOrigin(c, policy());
        if (!origin || !sameBrowserOrigin(c, origin))
            return c.json({ error: "Manage routing from the Earmark dashboard." }, 403);
        if (!validBrowserCsrf(c, cookie))
            return c.json({ error: "That request could not be verified. Reload and try again." }, 403);
        return { principal: cookie, recheck: () => ownerBrowserSession(c, db) ?? "" };
    }
    if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
        return c.json({ error: "Send a JSON body." }, 400);
    const user = basicUser(c, db);
    if (user)
        return { principal: `user:${user.id}`, recheck: () => {
                const again = basicUser(c, db);
                return again ? `user:${again.id}` : "";
            } };
    return c.json({ error: "Sign in to Earmark to manage routing." }, 401);
}
const failed = (c: any, error: unknown) => {
    if (error instanceof RoutingError)
        return c.json({ error: error.message, ...(error.reason ? { reason: error.reason } : {}) }, error.status as any);
    throw error;
};
export function mountLaunchRouting(app: Hono, db: DB, auth: Auth, options: {
    originPolicy: () => BrowserOriginPolicy;
    deps?: () => RoutingDeps | null;
}): void {
    initLaunchRouting(db);
    const limit = bodyLimit({ maxSize: BODY_MAX, onError: c => c.json({ error: "Routing request is too large." }, 413) });
    const base = "/api/v1/ledger/launch-routing";
    const quiet = (c: any) => { c.header("Cache-Control", "private, no-store"); };
    app.get(`${base}/policies`, c => {
        quiet(c);
        const owner = ownerRead(c, db);
        if (!owner)
            return c.json({ error: "Sign in to Earmark to see routing policies." }, 401);
        return c.json({ policies: listPolicies(db) });
    });
    app.post(`${base}/policies`, limit, async (c) => {
        quiet(c);
        let body: any;
        try {
            body = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const owner = ownerWrite(c, db, options.originPolicy);
        if (owner instanceof Response)
            return owner;
        try {
            return c.json({ policy: declarePolicy(db, body ?? {}, owner) }, 201);
        }
        catch (error) {
            return failed(c, error);
        }
    });
    app.post(`${base}/policies/:id/enabled`, limit, async (c) => {
        quiet(c);
        let body: any;
        try {
            body = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const owner = ownerWrite(c, db, options.originPolicy);
        if (owner instanceof Response)
            return owner;
        if (typeof body?.enabled !== "boolean")
            return c.json({ error: "enabled must be true or false." }, 400);
        try {
            return c.json({ policy: setPolicyEnabled(db, Number(c.req.param("id")), body.enabled, body.expect_revision, owner) });
        }
        catch (error) {
            return failed(c, error);
        }
    });
    app.post(`${base}/requests`, limit, async (c) => {
        quiet(c);
        const before = auth(c);
        if (!before.ok || !before.machine)
            return c.json({ error: "machine token required" }, 401);
        let raw: string;
        try {
            raw = await c.req.text();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const a = auth(c);
        if (!a.ok || !a.machine || a.machine !== before.machine)
            return c.json({ error: "machine token required" }, 401);
        let body: any;
        try {
            body = JSON.parse(raw);
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const deps = options.deps?.() ?? null;
        if (!deps)
            return c.json({ error: "Routing is not configured.", reason: "routing_not_configured" }, 403);
        try {
            const { request, replayed, considered } = createRoutedLaunch(db, a.machine, raw, body ?? {}, deps, () => auth(c).machine);
            return c.json({ request, replayed, considered }, replayed ? 200 : 201);
        }
        catch (error) {
            return failed(c, error);
        }
    });
    app.get(`${base}/requests/:id`, c => {
        quiet(c);
        const a = auth(c);
        if (!a.ok || !a.machine)
            return c.json({ error: "machine token required" }, 401);
        const request = readRequest(db, a.machine, c.req.param("id"));
        if (!request)
            return c.json({ error: "unknown request" }, 404);
        return c.json({ request });
    });
}
export const routingName = (db: DB) => () => suggestAgentName(takenAgentNames(db));
