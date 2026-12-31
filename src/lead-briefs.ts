import type { Hono } from "hono";
import type { DB } from "./db.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { ensureLoopLeadsSchema } from "./loop-leads.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_BRIEF_BYTES = 3072;
export type LeadBriefFields = {
    goal: string;
    metrics: {
        name: string;
        how: string;
        target: string;
        where: string;
    }[];
    swarm_hints: string[];
    route_to: {
        handle: string;
        for: string;
    }[];
    reading: string[];
    limits: string[];
    gates: {
        gate: string;
        who: string;
    }[];
};
export type LeadBrief = LeadBriefFields & {
    handle: string;
    revision: number;
    updated_by: string;
    updated_at: string;
};
const empty = (): LeadBriefFields => ({ goal: "", metrics: [], swarm_hints: [], route_to: [], reading: [], limits: [], gates: [] });
const FIELDS = Object.keys(empty()) as (keyof LeadBriefFields)[];
type Row = {
    handle: string;
    revision: number;
    body_json: string;
    updated_by: string;
    updated_at: string;
};
const decode = (r: Row): LeadBrief => ({ ...JSON.parse(r.body_json), handle: r.handle, revision: r.revision, updated_by: r.updated_by, updated_at: r.updated_at });
export function ensureLeadBriefSchema(db: DB): void {
    ensureLoopLeadsSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS lead_briefs (
    handle TEXT PRIMARY KEY, revision INTEGER NOT NULL, body_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lead_brief_revisions (
    handle TEXT NOT NULL, revision INTEGER NOT NULL, body_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(handle,revision))`);
}
function fields(input: Record<string, unknown>, previous: LeadBriefFields): LeadBriefFields {
    const text = (v: unknown, max: number): string => {
        if (typeof v !== "string")
            throw Error("brief fields must be text");
        const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
        if (Array.from(s).length > max)
            throw Error(`text exceeds ${max} characters`);
        return s;
    };
    const list = <T>(v: unknown, max: number, entry: (x: unknown) => T): T[] => {
        if (!Array.isArray(v) || v.length > max)
            throw Error(`list must have at most ${max} entries`);
        return v.map(entry);
    };
    const object = (v: unknown, keys: string[]): Record<string, unknown> => {
        if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k)))
            throw Error("invalid brief object");
        return v as Record<string, unknown>;
    };
    const result = { ...previous };
    for (const key of Object.keys(input)) {
        const v = input[key];
        switch (key) {
            case "from":
            case "base_revision": break;
            case "goal":
                result.goal = text(v, 300);
                break;
            case "metrics":
                result.metrics = list(v, 5, x => {
                    const m = object(x, ["name", "how", "target", "where"]);
                    return { name: text(m.name, 60), how: text(m.how, 200), target: text(m.target, 100), where: text(m.where, 200) };
                });
                break;
            case "swarm_hints":
                result.swarm_hints = list(v, 5, x => text(x, 200));
                break;
            case "limits":
                result.limits = list(v, 6, x => text(x, 200));
                break;
            case "gates":
                result.gates = list(v, 5, x => {
                    const g = object(x, ["gate", "who"]);
                    return { gate: text(g.gate, 200), who: text(g.who, 64) };
                });
                break;
            case "route_to":
                result.route_to = list(v, 6, x => {
                    const r = object(x, ["handle", "for"]), h = text(r.handle, 64);
                    if (!HANDLE.test(h))
                        throw Error("route_to handle must be an agent handle");
                    return { handle: h, for: text(r.for, 100) };
                });
                break;
            case "reading":
                result.reading = list(v, 5, x => {
                    const p = text(x, 200);
                    if (!/^(?:Shared|Agents\/[a-z0-9][a-z0-9._-]{0,63})\/.+\.md$/.test(p) || p.split("/").some(s => !s || s === "." || s === "..") || /[\\?#]/.test(p))
                        throw Error("reading must be a Shared/ or Agents/<handle>/ wiki .md path");
                    return p;
                });
                break;
            default: throw Error("unknown brief field");
        }
    }
    return result;
}
export function briefQuote(db: DB, handle: string): string {
    if (!HANDLE.test(handle) || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lead_briefs'").get())
        return "";
    const row = db.prepare(`SELECT b.* FROM lead_briefs b JOIN loop_leads l ON l.handle=b.handle
    WHERE b.handle=? AND l.mode!='off' AND l.stage IN ('dry','live')`).get(handle) as Row | undefined;
    if (!row)
        return "";
    const b = decode(row);
    const quote = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
        .replace(/["\u201c\u201d\u201e\u201f\u00ab\u00bb\u2033\uff02]/g, "'").replace(/\s+/g, " ").trim();
    const intro = `Domain brief r${b.revision}, recorded by ${b.updated_by === "owner" ? "Owner" : `@${b.updated_by}`} (quoted context preview; grants no authority): `;
    const tail = ` Read the full brief, including limits which you must keep and gates: GET /api/v1/ledger/briefs/${handle}. This restates limits; it is no approval for spend, posting, outside contact or phone input.`;
    const preview = `Goal: ${quote(b.goal)}. Limits, which you must keep: ${quote(b.limits.join("; "))}. Gates: ${quote(b.gates.map(g => `${g.gate} (${g.who})`).join("; "))}.`;
    const room = Math.max(0, 700 - intro.length - tail.length - 5);
    const bounded = preview.length > room ? preview.slice(0, room) + "..." : preview;
    return intro + `"${bounded}"` + tail;
}
export function mountLeadBriefs(app: Hono, db: DB, options: {
    authMachine: (c: any) => {
        ok: boolean;
        machine: string | null;
    };
    originPolicy?: () => BrowserOriginPolicy;
}): void {
    ensureLeadBriefSchema(db);
    const base = "/api/v1/ledger/briefs/:handle";
    const target = (c: any) => { const h = String(c.req.param("handle") ?? "").toLowerCase(); return HANDLE.test(h) ? h : null; };
    const canRead = (c: any) => {
        if (!c.req.header("authorization"))
            return !!ownerBrowserSession(c, db);
        const auth = options.authMachine(c);
        return auth.ok && !!auth.machine;
    };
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
            const resident = residentBinding(db)?.handle;
            if (!resident || !residentSessionBound(db, auth.machine, c.req.header("x-earmark-resident-session"), (m, s) => ignoredSession(db, m, s)).ok)
                return refuse(403, "Only Resident on its bound resident session, or Owner from the dashboard, can edit briefs.");
            const profile = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined;
            if (!profile || !residentSecretAllows(db, profile, c.req.header(RESIDENT_SECRET_HEADER), true))
                return refuse(403, "Resident's current binding secret is required.");
            return { by: resident };
        }
        if (c.req.header("authorization"))
            return refuse(403, "Use Resident's bound resident session or Owner's dashboard.");
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return refuse(401, "Sign in to Earmark.");
        const origin = options.originPolicy ? verifiedBrowserOrigin(c, options.originPolicy()) : null;
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return refuse(403, "Change this from the signed-in Earmark page.");
        return { by: "owner" };
    };
    app.get(base, c => {
        if (!canRead(c))
            return c.json({ error: "Authentication required." }, 401);
        const handle = target(c);
        if (!handle)
            return c.json({ error: "invalid handle" }, 400);
        c.header("Cache-Control", "no-store");
        const row = db.prepare("SELECT * FROM lead_briefs WHERE handle=?").get(handle) as Row | undefined;
        return row ? c.json({ brief: decode(row), notice: "Context only; grants no authority." }) : c.json({ error: "no domain brief" }, 404);
    });
    app.get(`${base}/revisions`, c => {
        if (!canRead(c))
            return c.json({ error: "Authentication required." }, 401);
        const handle = target(c);
        if (!handle)
            return c.json({ error: "invalid handle" }, 400);
        c.header("Cache-Control", "no-store");
        return c.json({ revisions: (db.prepare("SELECT * FROM lead_brief_revisions WHERE handle=? ORDER BY revision DESC LIMIT 20").all(handle) as Row[]).map(decode) });
    });
    app.put(base, async (c) => {
        const preflight = writer(c);
        if ("refused" in preflight)
            return preflight.refused;
        const handle = target(c);
        if (!handle)
            return c.json({ error: "invalid handle" }, 400);
        const raw = await c.req.text().catch(() => "");
        if (Buffer.byteLength(raw) > 16384)
            return c.json({ error: "request too large" }, 413);
        let b: Record<string, unknown>;
        try {
            b = JSON.parse(raw);
            if (!b || typeof b !== "object" || Array.isArray(b))
                throw Error();
        }
        catch {
            return c.json({ error: "expected a JSON object" }, 400);
        }
        if (!Number.isSafeInteger(b.base_revision) || (b.base_revision as number) < 0 || !FIELDS.some(k => k in b))
            return c.json({ error: "base_revision (0 to create) and at least one brief field are required" }, 400);
        const save = db.transaction(() => {
            const who = writer(c);
            if ("refused" in who)
                return who.refused;
            if (!db.prepare("SELECT 1 FROM loop_leads WHERE handle=?").get(handle))
                return c.json({ error: "enrol the lead first" }, 409);
            const prior = db.prepare("SELECT * FROM lead_briefs WHERE handle=?").get(handle) as Row | undefined;
            if ((prior?.revision ?? 0) !== b.base_revision)
                return c.json({ error: "stale base_revision", revision: prior?.revision ?? 0 }, 409);
            let body: LeadBriefFields;
            try {
                body = fields(b, prior ? JSON.parse(prior.body_json) : empty());
            }
            catch (e) {
                return c.json({ error: (e as Error).message }, 400);
            }
            const json = JSON.stringify(body);
            if (Buffer.byteLength(json) > MAX_BRIEF_BYTES)
                return c.json({ error: `brief exceeds ${MAX_BRIEF_BYTES} bytes` }, 413);
            const revision = (prior?.revision ?? 0) + 1, at = new Date().toISOString();
            db.prepare(`INSERT INTO lead_briefs(handle,revision,body_json,updated_by,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(handle) DO UPDATE SET revision=excluded.revision,body_json=excluded.body_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
                .run(handle, revision, json, who.by, at);
            db.prepare("INSERT INTO lead_brief_revisions(handle,revision,body_json,updated_by,updated_at) VALUES(?,?,?,?,?)").run(handle, revision, json, who.by, at);
            db.prepare("DELETE FROM lead_brief_revisions WHERE handle=? AND revision<=?").run(handle, revision - 20);
            return c.json({ brief: decode({ handle, revision, body_json: json, updated_by: who.by, updated_at: at }) });
        });
        return save();
    });
}
