import type { Hono } from "hono";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { ensureOwnerInputSchema, ownerProvenance, recordOwnerInput } from "./owner-input.js";
import { recordMessage } from "./team-space.js";
import { ignoredSession } from "./ignore.js";
import { UUID } from "./tmux-runtime.js";
import { NUDGE_PROMPT, queueNudgeWake, type WakeRequest } from "./wake-requests.js";
export const NUDGE_COOLDOWN_MS = 60000;
export const NUDGE_HARNESSES: readonly string[] = ["codex", "claude-code", "antigravity"];
const ROUTE = "/api/v1/ledger/agents/:handle/nudge";
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
type Row = Record<string, any>;
const bearerPresent = (c: any) => /^Bearer\s/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any) => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
function managedPane(db: DB, agent: Row): Row | null {
    const inventory = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=?").get(agent.machine) as {
        panes_json: string;
    } | undefined;
    if (!inventory)
        return null;
    let panes: Row[] = [];
    try {
        panes = JSON.parse(inventory.panes_json);
    }
    catch {
        return null;
    }
    return panes.find(p => p && !p.dead && p.managed !== false && p.harness === agent.harness && p.session_uuid === agent.session_uuid) ?? null;
}
function lastNudge(db: DB, handle: string): Pick<WakeRequest, "id" | "status" | "reason"> & {
    created_at: string;
    updated_at: string;
} | null {
    return (db.prepare(`SELECT id,status,reason,created_at,updated_at FROM wake_requests WHERE kind='nudge' AND to_handle=?
    ORDER BY id DESC LIMIT 1`).get(handle) as any) ?? null;
}
export function mountAgentNudge(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
}): void {
    ensureOwnerInputSchema(db);
    const csrf = (c: any) => {
        const principal = cookieUser(c, db) ? ownerBrowserSession(c, db) : null;
        return principal && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(principal) : null;
    };
    const refusal = (c: any): Response | null => {
        if (bearerPresent(c))
            return c.json({ error: "Only Owner nudges agents. Device and guest tokens cannot." }, 403);
        if (hasSessionCookie(c)) {
            const principal = ownerBrowserSession(c, db);
            if (!principal)
                return c.json({ error: "Your session ended. Sign in again." }, 401);
            const origin = verifiedBrowserOrigin(c, options.originPolicy());
            if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
                return c.json({ error: "Nudge from the signed-in Earmark page." }, 403);
            return cookieUser(c, db) ? null : c.json({ error: "Sign in to Earmark." }, 401);
        }
        if (!basicUser(c, db))
            return c.json({ error: "Sign in to Earmark." }, 401);
        if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
            return c.json({ error: "Send a JSON body." }, 400);
        return null;
    };
    app.get(ROUTE, c => {
        if (bearerPresent(c) || !(cookieUser(c, db) || basicUser(c, db)))
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "private, no-store");
        return c.json({ nudge: lastNudge(db, c.req.param("handle").toLowerCase()), csrf_token: csrf(c) });
    });
    app.post(ROUTE, async (c) => {
        const refused = refusal(c);
        if (refused)
            return refused;
        c.header("Cache-Control", "private, no-store");
        const b = await c.req.json().catch(() => ({})) as Row | null;
        const handle = c.req.param("handle").toLowerCase();
        if (!HANDLE.test(handle))
            return c.json({ error: "Agent not found." }, 404);
        const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Row | undefined;
        if (!agent || (agent.machine && agent.session_uuid && ignoredSession(db, agent.machine, agent.session_uuid)))
            return c.json({ error: "Agent not found." }, 404);
        if (agent.external)
            return c.json({ error: "Guests and outside agents can't be nudged." }, 403);
        const resident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
            ? db.prepare("SELECT handle,session_uuid FROM resident_profile WHERE id='resident'").get() as Row | undefined : undefined;
        if (resident && (resident.handle === handle || (resident.session_uuid && resident.session_uuid === agent.session_uuid)))
            return c.json({ error: "Resident reads its own inbox; send it a message instead." }, 400);
        if (!agent.machine || !NUDGE_HARNESSES.includes(agent.harness) || !UUID.test(agent.session_uuid ?? ""))
            return c.json({ error: "This agent has no live Codex, Claude or Antigravity session to nudge." }, 409);
        const pane = managedPane(db, agent);
        if (!pane)
            return c.json({ error: "Only agents in an Earmark-managed pane can be nudged." }, 409);
        const provenance = ownerProvenance(c, db, NUDGE_PROMPT, null, options.originPolicy);
        if (b?.trusted === false)
            provenance.reasons.push("synthetic_input");
        const result = db.transaction((): {
            wake: WakeRequest;
            message_id: number;
        } | {
            retry_after: number;
        } | null => {
            const last = lastNudge(db, handle);
            const since = last ? Date.now() - Date.parse(last.created_at) : Infinity;
            if (since < NUDGE_COOLDOWN_MS)
                return { retry_after: Math.ceil((NUDGE_COOLDOWN_MS - since) / 1000) };
            const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority)
        VALUES ('human',?,'instruction',?,'message','normal')`).run(handle, NUDGE_PROMPT).lastInsertRowid);
            recordMessage(db, id, []);
            recordOwnerInput(db, [id], "ledger", provenance, "nudge");
            const wake = queueNudgeWake(db, id, handle);
            if (!wake)
                throw Object.assign(new Error("not_wakeable"), { nudge: true });
            return { wake, message_id: id };
        });
        let outcome: ReturnType<typeof result>;
        try {
            outcome = result();
        }
        catch (e) {
            if ((e as {
                nudge?: boolean;
            }).nudge)
                return c.json({ error: "This agent can't be woken right now." }, 409);
            throw e;
        }
        if (!outcome)
            return c.json({ error: "This agent can't be woken right now." }, 409);
        if ("retry_after" in outcome) {
            c.header("Retry-After", String(outcome.retry_after));
            return c.json({ error: "Nudged less than a minute ago.", retry_after: outcome.retry_after, nudge: lastNudge(db, handle) }, 429);
        }
        return c.json({ ok: true, message_id: outcome.message_id, nudge: lastNudge(db, handle), pane_state: String(pane.state ?? "") });
    });
}
