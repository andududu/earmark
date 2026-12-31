import type { Hono } from "hono";
import type { DB } from "./db.js";
import { deviceHarnesses, requirementsView } from "./harness-fleet.js";
import { clientUpdateStatus, revisionAncestor } from "./client-version.js";
import { deviceHealth } from "./device-tasks.js";
import { isOnline } from "./machine-liveness.js";
import { VERSION } from "./version.js";
import { resolveTrustedInternalActor } from "./trusted-internal-actor.js";
import { launchHierarchy } from "./launch-parents.js";
const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
export function initMachineAliases(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS machine_aliases (
    alias TEXT PRIMARY KEY COLLATE NOCASE, machine_id INTEGER NOT NULL REFERENCES machines(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
}
export function canonicalMachine(db: DB, name: string): string {
    const direct = db.prepare("SELECT name FROM machines WHERE name=? COLLATE NOCASE").get(name) as {
        name: string;
    } | undefined;
    if (direct)
        return direct.name;
    const alias = db.prepare("SELECT m.name FROM machine_aliases a JOIN machines m ON m.id=a.machine_id WHERE a.alias=? COLLATE NOCASE")
        .get(name) as {
        name: string;
    } | undefined;
    return alias?.name ?? name.toLowerCase();
}
export function fleetMachines(db: DB, now = Date.now()) {
    return (db.prepare("SELECT id,name,agent_version,last_seen FROM machines WHERE token_hash IS NOT NULL ORDER BY id").all() as {
        id: number;
        name: string;
        agent_version: string | null;
        last_seen: string | null;
    }[]).map(m => ({ ...m,
        online: isOnline(m.last_seen, now) }));
}
export function reportedHomeShare(db: DB, id: number, now = Date.now()) {
    const row = db.prepare("SELECT state,smb_url,server_url,home_marker,account,observed_at FROM machine_home_shares WHERE machine_id=?").get(id) as {
        state: string;
        smb_url: string | null;
        server_url: string | null;
        home_marker: string | null;
        account: string | null;
        observed_at: string;
    } | undefined;
    if (!row)
        return { state: "unverified", smb_url: null };
    if (row.state === "ready")
        return row;
    const age = now - Date.parse(row.observed_at);
    return Number.isFinite(age) && age >= 0 && age < 600000 ? row : { ...row, state: "unverified", smb_url: null };
}
export function renameMachine(db: DB, id: number, expected: string, name: string, aliases: string[]) {
    if (!Number.isSafeInteger(id) || id < 1 || !NAME.test(name) || !NAME.test(expected.toLowerCase()) ||
        aliases.length > 10 || aliases.some(a => typeof a !== "string" || !NAME.test(a.toLowerCase())))
        throw new Error("Use valid machine names and at most ten verified aliases.");
    return db.transaction(() => {
        const machine = db.prepare("SELECT id,name FROM machines WHERE id=?").get(id) as {
            id: number;
            name: string;
        } | undefined;
        if (!machine)
            throw new Error("Machine not found.");
        if (machine.name !== expected && !(machine.name === name && canonicalMachine(db, expected) === name))
            throw new Error("Machine identity changed; inspect it before retrying.");
        const oldNames = [...new Set([machine.name, expected, ...aliases,
                ...(db.prepare("SELECT alias FROM machine_aliases WHERE machine_id=?").all(id) as {
                    alias: string;
                }[]).map(a => a.alias)])];
        for (const candidate of [...oldNames, name]) {
            if (db.prepare("SELECT 1 FROM machines WHERE name=? COLLATE NOCASE AND id!=?").get(candidate, id) ||
                db.prepare("SELECT 1 FROM machine_aliases WHERE alias=? COLLATE NOCASE AND machine_id!=?").get(candidate, id))
                throw new Error("That name or alias belongs to another machine; machines were not merged.");
        }
        const changes: Record<string, number> = {};
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {
            name: string;
        }[];
        for (const { name: table } of tables) {
            if (!/^[a-z_]+$/.test(table))
                continue;
            const fields = (db.prepare(`PRAGMA table_info("${table}")`).all() as {
                name: string;
                type: string;
            }[])
                .filter(c => c.type.toUpperCase() === "TEXT" && ["machine", "source_machine", "target_machine"].includes(c.name));
            for (const column of fields)
                for (const old of oldNames.filter(n => n !== name)) {
                    const n = db.prepare(`UPDATE "${table}" SET "${column.name}"=? WHERE "${column.name}"=? COLLATE NOCASE`).run(name, old).changes;
                    if (n)
                        changes[`${table}.${column.name}`] = (changes[`${table}.${column.name}`] ?? 0) + n;
                }
        }
        for (const old of oldNames.filter(n => n !== name)) {
            db.prepare("UPDATE ledger_messages SET to_addr=? WHERE to_addr=? COLLATE NOCASE").run(`machine:${name}`, `machine:${old}`);
            db.prepare("UPDATE ledger_references SET address=? WHERE address=? COLLATE NOCASE").run(`machine:${name}`, `machine:${old}`);
            db.prepare("INSERT INTO machine_aliases(alias,machine_id) VALUES (?,?) ON CONFLICT(alias) DO NOTHING").run(old, id);
        }
        db.prepare("DELETE FROM machine_aliases WHERE alias=? COLLATE NOCASE AND machine_id=?").run(name, id);
        db.prepare("UPDATE machines SET name=? WHERE id=?").run(name, id);
        return { id, name, aliases: (db.prepare("SELECT alias FROM machine_aliases WHERE machine_id=? ORDER BY alias").all(id) as {
                alias: string;
            }[]).map(a => a.alias), changes };
    })();
}
export function mountMachines(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, hubMachine?: string, observations?: {
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
}): void {
    initMachineAliases(db);
    db.exec(`CREATE TABLE IF NOT EXISTS machine_home_shares (
    machine_id INTEGER PRIMARY KEY REFERENCES machines(id), state TEXT NOT NULL,
    smb_url TEXT, server_url TEXT, home_marker TEXT, account TEXT, observed_at TEXT NOT NULL)`);
    if (!(db.prepare("PRAGMA table_info(machine_home_shares)").all() as {
        name: string;
    }[]).some(c => c.name === "server_url"))
        db.exec("ALTER TABLE machine_home_shares ADD COLUMN server_url TEXT");
    if (!(db.prepare("PRAGMA table_info(machine_home_shares)").all() as {
        name: string;
    }[]).some(c => c.name === "home_marker"))
        db.exec("ALTER TABLE machine_home_shares ADD COLUMN home_marker TEXT");
    const operator = (c: any) => { const who = auth(c); return who.ok && (!who.machine || who.machine === hubMachine); };
    app.get("/api/v1/ledger/fleet", c => {
        const who = auth(c);
        if (!who.ok)
            return c.json({ error: "Authentication required." }, 401);
        const machine = who.machine ? db.prepare("SELECT id FROM machines WHERE name=?").get(who.machine) as {
            id: number;
        } | undefined : null;
        const tableReady = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_tasks'").get();
        const health = new Map((tableReady ? deviceHealth(db, { supported: VERSION, hubMachine: hubMachine ?? null, ancestor: revisionAncestor }) : [])
            .map(h => [h.machine, { drift: { state: h.drift.state, reason: h.drift.reason, update_available: h.drift.update_available,
                    restart_available: h.drift.restart_available, checkout: h.drift.checkout, branch: h.drift.branch, local_changes: h.drift.local_changes },
                check: h.check && { id: h.check.id, status: h.check.status, finished_at: h.check.finished_at, failed: h.check.failed, warned: h.check.warned } }]));
        const harnessesReady = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_harnesses'").get();
        const devices = fleetMachines(db).map(m => ({ ...m, ...clientUpdateStatus(m.agent_version),
            home_share: reportedHomeShare(db, m.id), ...(health.get(m.name) ?? { drift: null, check: null }),
            harnesses: harnessesReady ? deviceHarnesses(db, m.name).map(({ harness, version, install, observed_at }) => ({ harness, version, install, observed_at })) : [] }));
        const own = devices.find(m => m.id === machine?.id);
        return c.json({ machine_id: machine?.id ?? null, devices, hierarchy: launchHierarchy(db), supported_version: VERSION,
            harness_requirements: harnessesReady ? requirementsView(db) : [],
            update_required: !own || own.update_status === "unknown" ? null : own.update_status === "update_required" });
    });
    app.put("/api/v1/ledger/machines/:id/home-share", async (c) => {
        const who = auth(c), id = Number(c.req.param("id"));
        const machine = db.prepare("SELECT name FROM machines WHERE id=?").get(id) as {
            name: string;
        } | undefined;
        if (!who.ok || (who.machine && who.machine !== hubMachine && who.machine !== machine?.name))
            return c.json({ error: "Use this device's credential or hub operator access." }, 403);
        if (!machine)
            return c.json({ error: "Machine not found." }, 404);
        const b = await c.req.json().catch(() => null);
        if (!b || !["ready", "sharing_off", "unverified", "unsupported"].includes(b.state) ||
            (b.account != null && (typeof b.account !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(b.account))))
            return c.json({ error: "Supply a verified home-sharing observation." }, 400);
        let url: URL | null = null;
        if (b.state === "ready") {
            let share = "";
            try {
                url = new URL(b.smb_url);
                share = decodeURIComponent(url.pathname);
            }
            catch {
                url = null;
            }
            if (!url || url.protocol !== "smb:" || !url.hostname || url.username || url.password || url.port || url.search || url.hash ||
                !/^\/[^/]+\/?$/.test(share) || share.includes("~") || /[\x00-\x1f\x7f]/.test(share) ||
                !b.account || b.confirmed_home !== true || typeof b.home_path !== "string" ||
                !b.home_path.startsWith("/") || b.home_path === "/" || b.home_path !== b.share_path || /[\x00-\x1f\x7f]/.test(b.home_path))
                return c.json({ error: "Verify the actual account home, matching exported share and credential-free SMB URL first." }, 400);
        }
        else if (b.smb_url != null)
            return c.json({ error: "An unverified or disabled share cannot advertise a mount URL." }, 400);
        if (b.home_marker != null && (typeof b.home_marker !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(b.home_marker)))
            return c.json({ error: "Invalid home identity marker." }, 400);
        let server: URL | null = null;
        if (b.server_url != null) {
            try {
                server = new URL(b.server_url);
            }
            catch { }
            if (!server || !["ready", "unverified"].includes(b.state) || b.server_confirmed !== true || server.protocol !== "smb:" ||
                !server.hostname || server.username || server.password || server.port || server.search || server.hash ||
                !["", "/"].includes(server.pathname) || (url && url.hostname !== server.hostname))
                return c.json({ error: "A verified reachable SMB server is required, without credentials or a guessed share path." }, 400);
        }
        db.prepare(`INSERT INTO machine_home_shares(machine_id,state,smb_url,server_url,home_marker,account,observed_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(machine_id) DO UPDATE SET state=excluded.state,smb_url=excluded.smb_url,server_url=excluded.server_url,
      home_marker=COALESCE(excluded.home_marker,machine_home_shares.home_marker),account=excluded.account,observed_at=excluded.observed_at`)
            .run(id, b.state, url?.href ?? null, server?.href ?? null, b.home_marker ?? null, b.account ?? null, new Date().toISOString());
        return c.json({ ok: true });
    });
    app.get("/api/v1/ledger/machines", c => {
        const internal = operator(c) ? null : resolveTrustedInternalActor(db, auth(c), observations?.ownDevices() ?? [], { from: c.req.query("from"), session: c.req.query("session") }, observations?.systemSenders() ?? []);
        if (internal && !internal.ok)
            return c.json({ error: "Hub operator or internal agent access required (from and session)." }, 403);
        const actor = internal?.ok ? internal.actor : null;
        const devices = actor ? JSON.stringify(observations!.ownDevices()) : null;
        c.header("Cache-Control", "private, no-store");
        return c.json({ machines: db.prepare(`SELECT id,name,agent_version,last_seen,
      (SELECT COUNT(*) FROM sessions s WHERE s.machine_id=machines.id) sessions FROM machines
      WHERE (? IS NULL OR name COLLATE NOCASE IN (SELECT value FROM json_each(?))) ORDER BY id`).all(devices, devices),
            aliases: db.prepare(`SELECT alias,machine_id FROM machine_aliases WHERE (? IS NULL OR machine_id IN
        (SELECT id FROM machines WHERE name COLLATE NOCASE IN (SELECT value FROM json_each(?)))) ORDER BY alias`).all(devices, devices),
            ...(actor ? { actor } : {}) });
    });
    app.post("/api/v1/ledger/machines/:id/rename", async (c) => {
        if (!operator(c))
            return c.json({ error: "Hub operator access required." }, 403);
        const body = await c.req.json().catch(() => null);
        if (!body || body.confirm !== true || typeof body.expected_name !== "string" || typeof body.name !== "string" ||
            (body.aliases !== undefined && !Array.isArray(body.aliases)))
            return c.json({ error: "Supply confirm, expected_name, name and optional verified aliases." }, 400);
        const target = db.prepare("SELECT name FROM machines WHERE id=?").get(Number(c.req.param("id"))) as {
            name: string;
        } | undefined;
        if (target?.name === hubMachine)
            return c.json({ error: "The hub cannot rename itself while running." }, 409);
        try {
            return c.json(renameMachine(db, Number(c.req.param("id")), body.expected_name, body.name, body.aliases ?? []));
        }
        catch (error) {
            return c.json({ error: error instanceof Error && !error.message.startsWith("UNIQUE") ? error.message : "Conflicting machine references; nothing was changed." }, 409);
        }
    });
}
