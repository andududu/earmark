import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
export const RESIDENT_SECRET_HEADER = "x-earmark-resident-secret";
const SECRET_KEY = "resident_session_secret:v1";
const REQUIRED_KEY = "resident_secret_required:v1";
export const RESIDENT_SECRET_REISSUE_MS = 5 * 60000;
type Stored = {
    hash: string;
    session_uuid: string;
    launch_id: number;
    issued_at: number;
    first_issued_at: number;
};
export type ResidentSecretCheck = "valid" | "missing" | "wrong" | "unissued";
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
function stored(db: DB): Stored | null {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(SECRET_KEY) as {
            v: string;
        } | undefined)?.v ?? "null");
    }
    catch {
        return null;
    }
}
function currentFor(db: DB, p: Pick<ResidentProfile, "session_uuid" | "launch_id">): Stored | null {
    const s = stored(db);
    return s && p.session_uuid && s.session_uuid === p.session_uuid && s.launch_id === p.launch_id && /^[a-f0-9]{64}$/.test(s.hash) ? s : null;
}
export function issueResidentSecret(db: DB, p: ResidentProfile, firstBind: boolean, now = Date.now()): string | null {
    if (!p.session_uuid || p.launch_id == null)
        return null;
    const previous = currentFor(db, p);
    if (!firstBind && previous && now - previous.first_issued_at > RESIDENT_SECRET_REISSUE_MS)
        return null;
    const secret = randomBytes(32).toString("base64url");
    const value: Stored = { hash: sha(secret), session_uuid: p.session_uuid, launch_id: p.launch_id, issued_at: now,
        first_issued_at: !firstBind && previous ? previous.first_issued_at : now };
    db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(SECRET_KEY, JSON.stringify(value));
    return secret;
}
export function checkResidentSecret(db: DB, p: Pick<ResidentProfile, "session_uuid" | "launch_id">, header: string | undefined): ResidentSecretCheck {
    const s = currentFor(db, p);
    if (!s)
        return "unissued";
    if (!header)
        return "missing";
    if (header.length > 256)
        return "wrong";
    return timingSafeEqual(Buffer.from(sha(header)), Buffer.from(s.hash)) ? "valid" : "wrong";
}
export function residentSecretRequired(db: DB): boolean {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(REQUIRED_KEY) as {
            v: string;
        } | undefined)?.v ?? "null")?.required === true;
    }
    catch {
        return true;
    }
}
export function residentSecretAllows(db: DB, p: ResidentProfile, header: string | undefined, strict: boolean): boolean {
    const check = checkResidentSecret(db, p, header);
    if (check === "valid")
        return true;
    if (strict || check === "wrong")
        return false;
    return !residentSecretRequired(db);
}
export function mountResidentSecret(app: Hono, db: DB, options: {
    operator: (c: any) => boolean;
    profile: () => ResidentProfile;
}): void {
    const base = "/api/v1/ledger/resident/runtime/secret";
    const guard = async (c: any, next: () => Promise<void>) => {
        if (!options.operator(c) || c.req.header("x-earmark-resident-session"))
            return c.json({ error: "Hub operator access required." }, 403);
        c.header("Cache-Control", "no-store");
        await next();
    };
    const status = () => {
        const p = options.profile(), s = stored(db), current = currentFor(db, p);
        return { required: residentSecretRequired(db), issued_for_current_binding: Boolean(current),
            issued_at: current ? new Date(current.issued_at).toISOString() : null,
            stale_issue: Boolean(s && !current), session_uuid: p.session_uuid, launch_id: p.launch_id };
    };
    app.get(base, guard, c => c.json(status()));
    app.patch(base, guard, bodyLimit({ maxSize: 1024, onError: c => c.json({ error: "Settings are too large." }, 413) }), async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b.required !== "boolean" || Object.keys(b).length !== 1)
            return c.json({ error: "Supply required:true or required:false." }, 400);
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(REQUIRED_KEY, JSON.stringify({ required: b.required, updatedAt: Date.now() }));
        return c.json(status());
    });
}
export function residentProofMode(configured: unknown, log: (line: string) => void = console.info, db?: DB): "observe" | "enforce" {
    let fallback: "observe" | "enforce" = "observe";
    if (db && configured === undefined) {
        fallback = db.transaction(() => {
            const key = "resident_proof_default:v1";
            const saved = db.prepare("SELECT v FROM meta WHERE k=?").get(key) as {
                v: string;
            } | undefined;
            if (saved)
                return saved.v === "observe" ? "observe" : "enforce";
            const hasProfile = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get();
            const bound = hasProfile && db.prepare("SELECT 1 FROM resident_profile WHERE session_uuid IS NOT NULL OR launch_id IS NOT NULL").get();
            const previousSecret = db.prepare("SELECT 1 FROM meta WHERE k=?").get(SECRET_KEY);
            const value = bound || previousSecret ? "observe" : "enforce";
            db.prepare("INSERT INTO meta(k,v) VALUES (?,?)").run(key, value);
            return value;
        }).immediate();
    }
    const mode = configured === "enforce" ? "enforce" : configured === undefined ? fallback : "observe";
    const invalid = configured !== undefined && configured !== mode;
    const state = mode === "enforce" ? "enforcing" : "observing only";
    log(`earmark: resident proof mode=${mode} (${state})${invalid ? " (unrecognized setting, check residentProofMode)" : ""}`);
    return mode;
}
export function mountResidentProof(app: Hono, db: DB, mode: "observe" | "enforce", warn: (message: string) => void = console.warn): void {
    const reported = new Map<string, number>();
    app.use("/api/v1/*", async (c, next) => {
        const session = c.req.header("x-earmark-resident-session");
        if (session === undefined)
            return next();
        let reason: ResidentSecretCheck | "stale-session" = "unissued";
        try {
            const binding = db.prepare("SELECT session_uuid,launch_id FROM resident_profile WHERE id='resident'").get() as Pick<ResidentProfile, "session_uuid" | "launch_id"> | undefined;
            if (binding)
                reason = binding.session_uuid === session
                    ? checkResidentSecret(db, binding, c.req.header(RESIDENT_SECRET_HEADER)) : "stale-session";
        }
        catch { }
        if (reason === "valid")
            return next();
        if (mode === "enforce") {
            c.header("Cache-Control", "no-store");
            return c.json({ error: "Current resident credentials required." }, 403);
        }
        const route = c.req.matchedRoutes.filter(r => !r.path.includes("*")).at(-1)?.path ?? "unmatched";
        const caller = proofClient(c.req.header("x-earmark-resident-client"), c.req.header("user-agent"));
        const key = `${route} ${caller} ${reason}`, now = Date.now();
        if (now - (reported.get(key) ?? 0) >= 60000) {
            reported.set(key, now);
            warn(`earmark: resident proof would be refused on ${route} client=${caller} reason=${reason}`);
        }
        return next();
    });
}
function proofClient(label = "", agent = ""): string {
    switch (label) {
        case "resident-agent":
        case "resident-hook":
        case "phone-retry":
        case "job-fallback": return label;
    }
    if (/^curl\//i.test(agent))
        return "curl";
    if (/^python[-/]/i.test(agent))
        return "python";
    if (/^(node|undici)\b/i.test(agent))
        return "node";
    return "other";
}
