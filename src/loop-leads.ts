import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { currentParentFilter } from "./launch-parents.js";
export const LOOP_MODES = ["run", "bounded", "propose", "off"] as const;
export const LOOP_STAGES = ["off", "dry", "live"] as const;
export type LoopMode = (typeof LOOP_MODES)[number];
export type LoopStage = (typeof LOOP_STAGES)[number];
export type LoopLead = {
    handle: string;
    mode: LoopMode;
    stage: LoopStage;
    enrolled_by: string;
    enrolled_at: string;
    note: string | null;
};
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_BODY_BYTES = 2048;
const OWNER = "owner";
export function ensureLoopLeadsSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS loop_leads (handle TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('run','bounded','propose','off')),
    stage TEXT NOT NULL CHECK (stage IN ('off','dry','live')),
    enrolled_by TEXT NOT NULL, enrolled_at TEXT NOT NULL, note TEXT)`);
}
export function listLoopLeads(db: DB): LoopLead[] {
    ensureLoopLeadsSchema(db);
    return db.prepare("SELECT handle,mode,stage,enrolled_by,enrolled_at,note FROM loop_leads ORDER BY handle").all() as LoopLead[];
}
export function agentLaunched(db: DB, session: string, launchIds: number[] = []): boolean {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launch_parents'").get())
        return false;
    const resident = residentBinding(db);
    const notAssistant = "AND (p.handle IS NULL OR p.handle!=?) AND (p.session_uuid IS NULL OR ? IS NULL OR lower(p.session_uuid)!=lower(?))";
    const r = [resident?.handle ?? "", resident?.sessionUuid ?? null, resident?.sessionUuid ?? null];
    const current = currentParentFilter(db);
    const join = current ? " LEFT JOIN launches l ON l.id=p.launch_id" : "";
    if (db.prepare(`SELECT 1 FROM launch_parents p${join} WHERE p.kind='agent' AND lower(p.child_session_uuid)=lower(?) ${notAssistant}${current} LIMIT 1`).get(session, ...r))
        return true;
    const byLaunch = db.prepare(`SELECT 1 FROM launch_parents p${join} WHERE p.kind='agent' AND p.launch_id=? ${notAssistant}${current} LIMIT 1`);
    return launchIds.some(id => Number.isSafeInteger(id) && !!byLaunch.get(id, ...r));
}
export function mountLoopLeads(app: Hono, db: DB, options: {
    authMachine: (c: any) => {
        ok: boolean;
        machine: string | null;
    };
    originPolicy?: () => BrowserOriginPolicy;
}): void {
    ensureLoopLeadsSchema(db);
    const base = "/api/v1/ledger/loop/leads";
    const writer = (c: any): {
        by: string;
    } | {
        refused: Response;
    } => {
        const refuse = (status: 401 | 403, error: string) => ({ refused: c.json({ error }, status) });
        if (/^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim())) {
            const auth = options.authMachine(c);
            if (!auth.ok || !auth.machine)
                return refuse(401, "A valid machine token is required.");
            const resident = residentBinding(db)?.handle ?? null;
            if (!resident || !residentSessionBound(db, auth.machine, c.req.header("x-earmark-resident-session"), (m, s) => ignoredSession(db, m, s)).ok)
                return refuse(403, "Only Resident on its bound resident session, or Owner from the dashboard, can enrol leads.");
            return { by: resident };
        }
        if (c.req.header("authorization"))
            return refuse(403, "Only Resident on its bound resident session, or Owner from the dashboard, can enrol leads.");
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return refuse(401, "Sign in to Earmark.");
        const origin = options.originPolicy ? verifiedBrowserOrigin(c, options.originPolicy()) : null;
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return refuse(403, "Change this from the signed-in Earmark page.");
        return { by: OWNER };
    };
    const target = (c: any): string | null => { const h = String(c.req.param("handle") ?? "").toLowerCase(); return HANDLE.test(h) ? h : null; };
    app.get(base, c => {
        if (!options.authMachine(c).ok && !ownerBrowserSession(c, db))
            return c.json({ error: "Authentication required." }, 401);
        c.header("Cache-Control", "no-store");
        return c.json({ leads: listLoopLeads(db) });
    });
    app.put(`${base}/:handle`, async (c) => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        const handle = target(c);
        if (!handle)
            return c.json({ error: "handle must be an agent handle" }, 400);
        const raw = await c.req.text().catch(() => "");
        if (Buffer.byteLength(raw) > MAX_BODY_BYTES)
            return c.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
        let b: Record<string, unknown> | null = null;
        try {
            const v = JSON.parse(raw);
            b = v && typeof v === "object" && !Array.isArray(v) ? v : null;
        }
        catch {
            b = null;
        }
        const mode = b?.mode, stage = b?.stage === undefined ? "dry" : b.stage;
        if (typeof mode !== "string" || !(LOOP_MODES as readonly string[]).includes(mode))
            return c.json({ error: `mode is one of ${LOOP_MODES.join(", ")}` }, 400);
        if (typeof stage !== "string" || !(LOOP_STAGES as readonly string[]).includes(stage))
            return c.json({ error: `stage is one of ${LOOP_STAGES.join(", ")} (default dry)` }, 400);
        if (b?.note !== undefined && b.note !== null && typeof b.note !== "string")
            return c.json({ error: "note is text" }, 400);
        const note = typeof b?.note === "string" ? b.note.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || null : null;
        const agent = db.prepare("SELECT session_uuid FROM ledger_agents WHERE handle=? AND external=0").get(handle) as {
            session_uuid: string | null;
        } | undefined;
        if (!agent)
            return c.json({ error: "no registered agent with that handle" }, 404);
        const resident = residentBinding(db);
        if (handle === resident?.handle || (agent.session_uuid && resident?.sessionUuid && agent.session_uuid.toLowerCase() === resident.sessionUuid.toLowerCase()))
            return c.json({ error: "Resident is never an enrolled lead" }, 409);
        if (agent.session_uuid && agentLaunched(db, agent.session_uuid))
            return c.json({ error: "a session launched by an agent (a helper) cannot be enrolled" }, 409);
        db.prepare(`INSERT INTO loop_leads(handle,mode,stage,enrolled_by,enrolled_at,note) VALUES(?,?,?,?,?,?)
      ON CONFLICT(handle) DO UPDATE SET mode=excluded.mode, stage=excluded.stage, enrolled_by=excluded.enrolled_by, enrolled_at=excluded.enrolled_at, note=excluded.note`)
            .run(handle, mode, stage, who.by, new Date().toISOString(), note);
        return c.json({ lead: db.prepare("SELECT handle,mode,stage,enrolled_by,enrolled_at,note FROM loop_leads WHERE handle=?").get(handle) });
    });
    app.delete(`${base}/:handle`, c => {
        const who = writer(c);
        if ("refused" in who)
            return who.refused;
        const handle = target(c);
        if (!handle)
            return c.json({ error: "handle must be an agent handle" }, 400);
        const removed = db.prepare("DELETE FROM loop_leads WHERE handle=?").run(handle).changes > 0;
        return removed ? c.json({ ok: true, handle }) : c.json({ error: "not enrolled" }, 404);
    });
}
