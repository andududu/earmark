import { revokeMachineCapabilities } from "./autonomy-capabilities.js";
import { canonicalMachine, initMachineAliases } from "./machines.js";
import { revocableResponse } from "./response-lifetime.js";
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const listeners = new WeakMap<DB, Set<(machine: string) => void>>();
function initialize(db: DB): void {
    initMachineAliases(db);
    db.exec("CREATE TABLE IF NOT EXISTS revoked_machine_tokens (token_hash TEXT PRIMARY KEY, revoked_at TEXT NOT NULL)");
}
export function onMachineRevoked(db: DB, listener: (machine: string) => void): () => void {
    let set = listeners.get(db);
    if (!set)
        listeners.set(db, set = new Set());
    set.add(listener);
    return () => { set.delete(listener); };
}
export function listMachineAccess(db: DB): {
    name: string;
    last_seen: string | null;
}[] {
    return db.prepare("SELECT name,last_seen FROM machines WHERE token_hash IS NOT NULL ORDER BY name").all() as {
        name: string;
        last_seen: string | null;
    }[];
}
export class MachineAccessError extends Error {
    constructor(message: string, readonly status: 400 | 404) { super(message); }
}
export function revokeMachineAccess(db: DB, name: string, hub: string): boolean {
    initialize(db);
    const result = db.transaction(() => {
        name = canonicalMachine(db, name);
        if (name.toLowerCase() === canonicalMachine(db, hub).toLowerCase())
            throw new MachineAccessError("The hub's own machine cannot be revoked.", 400);
        if (!db.prepare("SELECT 1 FROM machines WHERE name=? COLLATE NOCASE").get(name))
            throw new MachineAccessError("Unknown machine name. Run earmark token list and use a listed name.", 404);
        const rows = db.prepare("SELECT id,name,token_hash FROM machines WHERE name=? COLLATE NOCASE AND token_hash IS NOT NULL").all(name) as {
            id: number;
            name: string;
            token_hash: string;
        }[];
        if (!rows.length)
            return [];
        for (const row of rows) {
            db.prepare("INSERT OR IGNORE INTO revoked_machine_tokens VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(row.token_hash);
            db.prepare("UPDATE machines SET token_hash=NULL WHERE name=?").run(row.name);
        }
        revokeMachineCapabilities(db, rows.map(row => row.id));
        const row = rows[0];
        for (const table of ["launches", "kills"])
            db.prepare(`UPDATE ${table} SET status='failed',error='Machine access revoked',done_at=datetime('now') WHERE machine=? COLLATE NOCASE AND (status='pending' OR (status='claimed' AND claim_token IS NOT NULL AND received_at IS NULL))`).run(row.name);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_tasks'").get()) {
            db.prepare("UPDATE device_tasks SET status='refused',error='Machine access revoked',finished_at=datetime('now') WHERE machine=? COLLATE NOCASE AND status='pending'").run(row.name);
            db.prepare("UPDATE device_tasks SET status='lost',error='Machine access revoked; prior execution is unconfirmed',finished_at=datetime('now') WHERE machine=? COLLATE NOCASE AND status='claimed' AND kind='job' AND offer_acked_at IS NULL").run(row.name);
        }
        db.prepare("UPDATE wake_requests SET status=CASE WHEN status='attempting' THEN 'unconfirmed' ELSE 'unavailable' END,reason='access_revoked',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE machine=? COLLATE NOCASE AND status IN ('pending','attempting')").run(row.name);
        return rows.map(row => row.name);
    }).immediate();
    if (!result.length)
        return false;
    for (const name of result)
        for (const listener of listeners.get(db) ?? [])
            listener(name);
    return true;
}
export function mountMachineAccess(app: Hono, db: DB, options: {
    machineName: string;
}): void {
    initialize(db);
    app.use("*", async (c, next) => {
        const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
        if (!token)
            return next();
        const hash = digest(token);
        const revoked = () => !!db.prepare("SELECT 1 FROM revoked_machine_tokens WHERE token_hash=?").get(hash);
        if (revoked())
            return c.json({ error: "Machine access revoked." }, 401);
        const machine = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(hash) as {
            name: string;
        } | undefined;
        await next();
        if (!machine)
            return;
        if (revoked()) {
            void c.res.body?.cancel().catch(() => { });
            c.res = c.json({ error: "Machine access revoked." }, 401);
            return;
        }
        if (c.req.method === "HEAD")
            return;
        c.res = revocableResponse(c.res, end => onMachineRevoked(db, name => { if (name === machine.name)
            end(); }));
    });
    app.post("/api/v1/ledger/machine-access/revoke", async (c) => {
        const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
        const authorized = () => token && db.prepare("SELECT 1 FROM machines WHERE name=? COLLATE NOCASE AND token_hash=?").get(options.machineName, digest(token));
        if (!authorized() || c.req.header("origin"))
            return c.json({ error: "Run token revoke on the hub." }, 403);
        const body = await c.req.json().catch(() => null);
        if (!authorized())
            return c.json({ error: "Machine authentication required." }, 401);
        if (typeof body?.name !== "string" || !body.name.trim())
            return c.json({ error: "Supply a machine name." }, 400);
        if (body.name.toLowerCase() === options.machineName.toLowerCase())
            return c.json({ error: "The hub's own machine cannot be revoked." }, 400);
        try {
            return c.json({ revoked: revokeMachineAccess(db, body.name, options.machineName) });
        }
        catch (error) {
            if (error instanceof MachineAccessError)
                return c.json({ error: error.message }, error.status);
            throw error;
        }
    });
}
