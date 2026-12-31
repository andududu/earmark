import type { Hono } from "hono";
import type { DB } from "./db.js";
import { effectiveGuidance, GuidanceError, initGuidance } from "./guidance.js";
export function mountAgentGuidance(app: Hono, db: DB, authMachine: (c: any) => {
    ok: boolean;
    machine: string | null;
}, devices: () => string[] = () => []): void {
    initGuidance(db);
    app.get("/api/v1/ledger/guidance", (c) => {
        const auth = authMachine(c);
        if (!auth.ok)
            return c.json({ error: "ledger: bearer machine token or basic auth required" }, 401);
        c.header("Cache-Control", "no-store");
        const device = auth.machine && devices().includes(auth.machine) ? auth.machine : null;
        try {
            const guidance = effectiveGuidance(db, c.req.query("handle"), device);
            const handle = (c.req.query("handle") ?? "").toLowerCase();
            const hasColumn = handle && (db.prepare("PRAGMA table_info(ledger_agents)").all() as {
                name: string;
            }[]).some(col => col.name === "description");
            const described = hasColumn ? (db.prepare("SELECT description FROM ledger_agents WHERE handle=? AND description IS NOT NULL").get(handle) as {
                description: string;
            } | undefined) : undefined;
            return c.json(described ? { ...guidance, description: described.description } : guidance);
        }
        catch (e) {
            if (e instanceof GuidanceError)
                return c.json({ error: e.message, ...e.detail }, e.status as 400);
            throw e;
        }
    });
}
