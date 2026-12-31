import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
export function ledgerOperator(c: any, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, originPolicy?: () => BrowserOriginPolicy): {
    actor: string;
} | Response {
    const header = c.req.header("authorization") ?? "";
    if (/^Bearer\s/i.test(header)) {
        const who = auth(c), session = c.req.header("x-earmark-resident-session");
        const bound = who.ok && who.machine && session !== undefined
            ? residentSessionBound(db, who.machine, session, (machine, uuid) => ignoredSession(db, machine, uuid)) : { ok: false, reason: "no_resident_session" };
        return bound.ok ? { actor: `resident:${session} (machine:${who.machine})` }
            : c.json({ error: "Operational changes come from Owner's dashboard or are attributed to Resident's resident session. A machine token alone is read-only.",
                reason: bound.reason }, 403);
    }
    if (String(c.req.header("cookie") ?? "").includes("earmark_session=")) {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Your session ended. Sign in again." }, 401);
        const origin = originPolicy ? verifiedBrowserOrigin(c, originPolicy()) : null;
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return c.json({ error: "This needs the signed-in same-origin dashboard, a JSON body and its CSRF token." }, 403);
        const user = cookieUser(c, db);
        return user ? { actor: `user:${user.username}` } : c.json({ error: "Sign in again." }, 401);
    }
    if (header.startsWith("Basic ")) {
        const user = basicUser(c, db);
        if (!user)
            return c.json({ error: "Sign in to Earmark." }, 401);
        if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
            return c.json({ error: "Send a JSON body." }, 400);
        return { actor: `user:${user.username}` };
    }
    return auth(c).ok ? { actor: "owner" } : c.json({ error: "Sign in to Earmark." }, 401);
}
