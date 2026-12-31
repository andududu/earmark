import type { Hono } from "hono";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { UUID } from "./tmux-runtime.js";
import { ignoredSession } from "./ignore.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import { LATEST_LAUNCH_PARENT, detachLaunchParent, ensureLaunchParentSchema, nameLaunchParent, reattachLaunchParent, unnameLaunchParent } from "./launch-parents.js";
export const DETACH_PARENT_ROUTE = "/api/v1/ledger/agents/detach-parent";
export const NAME_PARENT_ROUTE = "/api/v1/ledger/agents/name-parent";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type Actor = {
    actor: "resident";
    handle: string;
    session: string;
} | {
    actor: "owner";
    handle: string;
    session: null;
};
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function mountLaunchParentDetach(app: Hono, db: DB, auth: Auth, options: {
    ownDevices: () => string[];
    originPolicy?: () => BrowserOriginPolicy;
}): void {
    ensureLaunchParentSchema(db);
    const bearer = (c: any) => /^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim());
    const resident = (c: any): Actor | null => {
        const a = auth(c);
        if (!a.ok || !a.machine || !options.ownDevices().some(m => m.toLowerCase() === a.machine!.toLowerCase()))
            return null;
        const p = hasTable(db, "resident_profile") ? db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined : undefined;
        if (!p?.session_uuid || !UUID.test(p.session_uuid) || !p.handle || p.launch_id == null || p.machine !== a.machine)
            return null;
        if (!residentSessionBound(db, a.machine, c.req.header("x-earmark-resident-session"), (m, u) => ignoredSession(db, m, u)).ok)
            return null;
        if (!residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), true))
            return null;
        return { actor: "resident", handle: p.handle, session: p.session_uuid.toLowerCase() };
    };
    const owner = (c: any): Response | null => {
        if (/(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "")) {
            const principal = ownerBrowserSession(c, db);
            if (!principal)
                return c.json({ error: "Your session ended. Sign in again." }, 401);
            const origin = options.originPolicy ? verifiedBrowserOrigin(c, options.originPolicy()) : null;
            if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
                return c.json({ error: "Change a parent from the signed-in Earmark page." }, 403);
            return cookieUser(c, db) ? null : c.json({ error: "Sign in to Earmark." }, 401);
        }
        if (!basicUser(c, db))
            return c.json({ error: "Sign in to Earmark." }, 401);
        if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
            return c.json({ error: "Send a JSON body." }, 400);
        return null;
    };
    const authorize = (c: any): {
        actor: Actor;
    } | {
        refused: Response;
    } => {
        if (bearer(c)) {
            const actor = resident(c);
            return actor ? { actor } : { refused: c.json({ error: "Only Resident's strict resident binding or Owner's dashboard can detach or name a parent. Ask Resident.", reason: "resident_binding_required" }, 403) };
        }
        const refused = owner(c);
        return refused ? { refused } : { actor: { actor: "owner", handle: "human", session: null } };
    };
    const target = (b: any): {
        machine: string;
        sessionUuid: string;
        handle: string | null;
    } | string => {
        if (!b || typeof b !== "object" || Array.isArray(b))
            return "Send a JSON object.";
        const byHandle = b.handle !== undefined, bySession = b.machine !== undefined || b.session_uuid !== undefined;
        if (byHandle === bySession)
            return "Name the agent by handle, or by machine and session_uuid (not both).";
        if (byHandle) {
            if (typeof b.handle !== "string" || !HANDLE.test(b.handle))
                return "handle must be a registered agent handle.";
            const a = db.prepare("SELECT handle,machine,session_uuid FROM ledger_agents WHERE handle=? AND external=0").get(b.handle) as {
                handle: string;
                machine: string | null;
                session_uuid: string | null;
            } | undefined;
            if (!a?.machine || !a.session_uuid || !UUID.test(a.session_uuid))
                return "handle must be a registered agent with a session.";
            return { machine: a.machine, sessionUuid: a.session_uuid.toLowerCase(), handle: a.handle };
        }
        if (typeof b.machine !== "string" || !MACHINE.test(b.machine))
            return "machine must be a device name.";
        if (typeof b.session_uuid !== "string" || !UUID.test(b.session_uuid))
            return "session_uuid must be a session UUID.";
        return { machine: b.machine, sessionUuid: b.session_uuid.toLowerCase(), handle: null };
    };
    const read = async (c: any) => { try {
        return await c.req.json();
    }
    catch {
        return null;
    } };
    app.post(DETACH_PARENT_ROUTE, async (c) => {
        const auth = authorize(c);
        if ("refused" in auth)
            return auth.refused;
        c.header("Cache-Control", "private, no-store");
        const b = await read(c);
        const t = target(b);
        if (typeof t === "string")
            return c.json({ error: t }, 400);
        if (b.reason !== undefined && b.reason !== null && (typeof b.reason !== "string" || b.reason.length > 500))
            return c.json({ error: "reason must be text of at most 500 characters." }, 400);
        const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim() : null;
        const previous = db.prepare(LATEST_LAUNCH_PARENT).get(t.sessionUuid, t.machine) as {
            launch_id: number;
            kind: string;
            handle: string | null;
            session_uuid: string | null;
        } | undefined;
        const result = detachLaunchParent(db, t, auth.actor, reason);
        if (!result)
            return c.json({ error: "That session has no recorded launch on that device, so it has no launch parent to detach.", reason: "no_launch_parent" }, 404);
        const d = result.detach;
        console.log(`earmark detach-parent: ${result.changed ? "detached" : "already detached"} ${t.handle ? `@${t.handle} ` : ""}session ${d.session_uuid} on ${d.machine}` +
            ` through launch ${d.after_launch_id}${previous ? ` from ${previous.kind}${previous.handle ? ` @${previous.handle}` : ""} (launch ${previous.launch_id})` : ""}` +
            ` by ${auth.actor.actor}${auth.actor.handle ? ` @${auth.actor.handle}` : ""}${reason ? `: ${reason.slice(0, 120)}` : ""}`);
        return c.json({ ok: true, changed: result.changed, detach: d,
            previous_parent: result.changed && previous ? { launch_id: previous.launch_id, kind: previous.kind, handle: previous.handle, session_uuid: previous.session_uuid } : null });
    });
    app.delete(DETACH_PARENT_ROUTE, async (c) => {
        const auth = authorize(c);
        if ("refused" in auth)
            return auth.refused;
        c.header("Cache-Control", "private, no-store");
        const t = target(await read(c));
        if (typeof t === "string")
            return c.json({ error: t }, 400);
        const removed = reattachLaunchParent(db, t);
        if (!removed)
            return c.json({ error: "That session is not detached.", reason: "not_detached" }, 404);
        console.log(`earmark detach-parent: reattached ${t.handle ? `@${t.handle} ` : ""}session ${removed.session_uuid} on ${removed.machine}` +
            ` (detached ${removed.detached_at} by ${removed.actor_handle ?? removed.actor}) by ${auth.actor.actor}${auth.actor.handle ? ` @${auth.actor.handle}` : ""}`);
        return c.json({ ok: true, reattached: removed });
    });
    const launchId = (b: any): number | string => {
        if (!b || typeof b !== "object" || Array.isArray(b))
            return "Send a JSON object.";
        return typeof b.launch_id === "number" && Number.isSafeInteger(b.launch_id) && b.launch_id > 0 ? b.launch_id : "launch_id must be a launch id.";
    };
    app.post(NAME_PARENT_ROUTE, async (c) => {
        const auth = authorize(c);
        if ("refused" in auth)
            return auth.refused;
        c.header("Cache-Control", "private, no-store");
        const b = await read(c);
        const id = launchId(b);
        if (typeof id === "string")
            return c.json({ error: id }, 400);
        if (typeof b.parent !== "string" || !HANDLE.test(b.parent))
            return c.json({ error: "parent must be a registered agent handle." }, 400);
        if (b.reason !== undefined && b.reason !== null && (typeof b.reason !== "string" || b.reason.length > 500))
            return c.json({ error: "reason must be text of at most 500 characters." }, 400);
        const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim() : null;
        const result = nameLaunchParent(db, id, b.parent, auth.actor, reason);
        if (!result.ok) {
            console.log(`earmark name-parent: refused launch ${id} -> @${b.parent} (${result.reason}) by ${auth.actor.actor}${auth.actor.handle ? ` @${auth.actor.handle}` : ""}`);
            return c.json({ error: result.error, reason: result.reason }, result.status);
        }
        const n = result.name;
        console.log(`earmark name-parent: ${result.changed ? "named" : "already named"} @${n.handle} (session ${n.session_uuid}) as the parent of launch ${n.launch_id}` +
            ` (was ${n.prior_kind}) by ${auth.actor.actor}${auth.actor.handle ? ` @${auth.actor.handle}` : ""}${reason ? `: ${reason.slice(0, 120)}` : ""}`);
        return c.json({ ok: true, changed: result.changed, name: n });
    });
    app.delete(NAME_PARENT_ROUTE, async (c) => {
        const auth = authorize(c);
        if ("refused" in auth)
            return auth.refused;
        c.header("Cache-Control", "private, no-store");
        const id = launchId(await read(c));
        if (typeof id === "string")
            return c.json({ error: id }, 400);
        const removed = unnameLaunchParent(db, id);
        if (!removed)
            return c.json({ error: "That launch's parent was not named after the fact.", reason: "not_named" }, 404);
        console.log(`earmark name-parent: unnamed @${removed.handle} from launch ${id} (back to ${removed.prior_kind}) by ${auth.actor.actor}${auth.actor.handle ? ` @${auth.actor.handle}` : ""}`);
        return c.json({ ok: true, unnamed: removed });
    });
}
