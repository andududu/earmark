import type { DB } from "./db.js";
import { diagnosticText } from "../scripts/diagnostic-text.mjs";
import { privateReviveTarget, type PrivateTargetRow } from "./runtime-api.js";
import { ignoresPath, incognitoPath } from "./ignore.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
export type ParentKind = "owner" | "agent" | "session" | "machine" | "resident";
export type LaunchParent = {
    kind: ParentKind;
    handle: string | null;
    sessionUuid: string | null;
    machine: string | null;
    harness?: string;
    unproven: string[];
};
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function ensureLaunchParentSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS launch_parents (
    launch_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, handle TEXT, session_uuid TEXT, machine TEXT,
    unproven_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL,
    child_session_uuid TEXT, child_observed_at TEXT)`);
    db.exec("CREATE INDEX IF NOT EXISTS launch_parents_parent ON launch_parents(handle)");
    if (!(db.prepare("PRAGMA table_info(launch_parents)").all() as {
        name: string;
    }[]).some(c => c.name === "harness"))
        db.exec("ALTER TABLE launch_parents ADD COLUMN harness TEXT");
    if (!(db.prepare("PRAGMA table_info(launch_parents)").all() as {
        name: string;
    }[]).some(c => c.name === "objective_id"))
        try {
            db.exec("ALTER TABLE launch_parents ADD COLUMN objective_id INTEGER");
        }
        catch { }
    db.exec("CREATE INDEX IF NOT EXISTS launch_parents_objective ON launch_parents(objective_id) WHERE objective_id IS NOT NULL");
    db.exec("CREATE INDEX IF NOT EXISTS launch_parents_child ON launch_parents(child_session_uuid, launch_id DESC)");
    ensureLaunchParentDetachSchema(db);
    ensureLaunchParentNameSchema(db);
}
export function ensureLaunchParentNameSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS launch_parent_names (
    launch_id INTEGER PRIMARY KEY, prior_kind TEXT NOT NULL, handle TEXT NOT NULL, session_uuid TEXT NOT NULL,
    named_at TEXT NOT NULL, actor TEXT NOT NULL, actor_handle TEXT, actor_session TEXT, reason TEXT)`);
}
export type LaunchParentName = {
    launch_id: number;
    prior_kind: string;
    handle: string;
    session_uuid: string;
    named_at: string;
    actor: "resident" | "owner";
    actor_handle: string | null;
    actor_session: string | null;
    reason: string | null;
};
export type NameParentResult = {
    ok: true;
    changed: boolean;
    name: LaunchParentName;
} | {
    ok: false;
    status: 400 | 404 | 409;
    reason: string;
    error: string;
};
export function nameLaunchParent(db: DB, launchId: number, parentHandle: string, actor: {
    actor: "resident" | "owner";
    handle: string | null;
    session: string | null;
}, reason: string | null, now = Date.now()): NameParentResult {
    ensureLaunchParentSchema(db);
    return db.transaction((): NameParentResult => {
        const row = db.prepare(`SELECT p.kind,p.handle,p.child_session_uuid,l.machine,l.resume_uuid FROM launch_parents p JOIN launches l ON l.id=p.launch_id WHERE p.launch_id=?`)
            .get(launchId) as {
            kind: string;
            handle: string | null;
            child_session_uuid: string | null;
            machine: string;
            resume_uuid: string | null;
        } | undefined;
        const incognito = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get()
            && !!db.prepare("SELECT 1 FROM incognito_chats WHERE launch_id=?").get(launchId);
        if (!row || incognito)
            return { ok: false, status: 404, reason: "no_launch_parent", error: "That launch has no recorded parent." };
        const existing = db.prepare("SELECT * FROM launch_parent_names WHERE launch_id=?").get(launchId) as LaunchParentName | undefined;
        if (!existing && row.kind !== "machine")
            return { ok: false, status: 409, reason: "parent_already_recorded", error: `That launch already names its parent (${row.kind}${row.handle ? ` @${row.handle}` : ""}); only an unnamed one can be named.` };
        const parent = db.prepare("SELECT handle,machine,session_uuid FROM ledger_agents WHERE handle=? AND external=0").get(parentHandle) as {
            handle: string;
            machine: string | null;
            session_uuid: string | null;
        } | undefined;
        if (!parent?.machine || parent.machine.toLowerCase() !== row.machine.toLowerCase() || !parent.session_uuid || !UUID.test(parent.session_uuid))
            return { ok: false, status: 400, reason: "parent_not_on_device", error: `parent must be an agent registered with a session on ${row.machine}, the launch's own device.` };
        const session = parent.session_uuid.toLowerCase();
        if ([row.child_session_uuid, row.resume_uuid].some(child => typeof child === "string" && child.toLowerCase() === session))
            return { ok: false, status: 400, reason: "parent_is_child", error: "An agent cannot be its own parent." };
        if (existing && existing.handle === parent.handle && existing.session_uuid === session)
            return { ok: true, changed: false, name: existing };
        const at = new Date(now).toISOString();
        db.prepare(`INSERT INTO launch_parent_names(launch_id,prior_kind,handle,session_uuid,named_at,actor,actor_handle,actor_session,reason) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(launch_id) DO UPDATE SET handle=excluded.handle,session_uuid=excluded.session_uuid,named_at=excluded.named_at,
        actor=excluded.actor,actor_handle=excluded.actor_handle,actor_session=excluded.actor_session,reason=excluded.reason`)
            .run(launchId, row.kind, parent.handle, session, at, actor.actor, actor.handle, actor.session, reason);
        db.prepare(`UPDATE launch_parents SET kind='agent',handle=?,session_uuid=?,machine=?,unproven_json='["session","handle"]' WHERE launch_id=?`)
            .run(parent.handle, session, row.machine, launchId);
        return { ok: true, changed: true, name: db.prepare("SELECT * FROM launch_parent_names WHERE launch_id=?").get(launchId) as LaunchParentName };
    })();
}
export function unnameLaunchParent(db: DB, launchId: number): LaunchParentName | null {
    ensureLaunchParentSchema(db);
    return db.transaction(() => {
        const existing = db.prepare("SELECT * FROM launch_parent_names WHERE launch_id=?").get(launchId) as LaunchParentName | undefined;
        if (!existing)
            return null;
        db.prepare(`UPDATE launch_parents SET kind=?,handle=NULL,session_uuid=NULL,unproven_json='[]' WHERE launch_id=?`).run(existing.prior_kind, launchId);
        db.prepare("DELETE FROM launch_parent_names WHERE launch_id=?").run(launchId);
        return existing;
    })();
}
export function ensureLaunchParentDetachSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS launch_parent_detaches (
    id INTEGER PRIMARY KEY, machine TEXT NOT NULL, session_uuid TEXT NOT NULL, after_launch_id INTEGER NOT NULL,
    detached_at TEXT NOT NULL, actor TEXT NOT NULL, actor_handle TEXT, actor_session TEXT, reason TEXT)`);
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS launch_parent_detaches_child ON launch_parent_detaches(session_uuid, lower(machine))");
}
export const detachedEdgeSql = (p = "p", l = "l") => `EXISTS (SELECT 1 FROM launch_parent_detaches d WHERE d.session_uuid=lower(${p}.child_session_uuid)
      AND lower(d.machine)=lower(${l}.machine) AND ${p}.launch_id<=d.after_launch_id)`;
export function currentParentFilter(db: DB, p = "p", l = "l"): string {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launch_parent_detaches'").get() ? ` AND NOT ${detachedEdgeSql(p, l)}` : "";
}
export function detachedThrough(db: DB, machine: string, sessionUuid: string): number {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launch_parent_detaches'").get())
        return 0;
    return (db.prepare("SELECT after_launch_id n FROM launch_parent_detaches WHERE session_uuid=? AND lower(machine)=lower(?)")
        .get(sessionUuid.toLowerCase(), machine) as {
        n: number;
    } | undefined)?.n ?? 0;
}
export type LaunchParentDetach = {
    id: number;
    machine: string;
    session_uuid: string;
    after_launch_id: number;
    detached_at: string;
    actor: "resident" | "owner";
    actor_handle: string | null;
    actor_session: string | null;
    reason: string | null;
};
export function launchParentDetach(db: DB, machine: string, sessionUuid: string): LaunchParentDetach | null {
    ensureLaunchParentSchema(db);
    return (db.prepare("SELECT * FROM launch_parent_detaches WHERE session_uuid=? AND lower(machine)=lower(?)")
        .get(sessionUuid.toLowerCase(), machine) as LaunchParentDetach | undefined) ?? null;
}
export function latestLaunchOf(db: DB, machine: string, sessionUuid: string): number | null {
    ensureLaunchParentSchema(db);
    const row = db.prepare(`SELECT MAX(p.launch_id) id FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE lower(l.machine)=lower(?) AND (p.child_session_uuid=? OR lower(l.resume_uuid)=?)`).get(machine, sessionUuid.toLowerCase(), sessionUuid.toLowerCase()) as {
        id: number | null;
    };
    return row.id ?? null;
}
export function detachLaunchParent(db: DB, target: {
    machine: string;
    sessionUuid: string;
}, actor: {
    actor: "resident" | "owner";
    handle: string | null;
    session: string | null;
}, reason: string | null, now = Date.now()): {
    detach: LaunchParentDetach;
    changed: boolean;
} | null {
    ensureLaunchParentSchema(db);
    return db.transaction(() => {
        const latest = latestLaunchOf(db, target.machine, target.sessionUuid);
        if (latest === null)
            return null;
        const existing = launchParentDetach(db, target.machine, target.sessionUuid);
        if (existing && existing.after_launch_id >= latest)
            return { detach: existing, changed: false };
        const at = new Date(now).toISOString(), uuid = target.sessionUuid.toLowerCase();
        if (existing)
            db.prepare("UPDATE launch_parent_detaches SET after_launch_id=?,detached_at=?,actor=?,actor_handle=?,actor_session=?,reason=? WHERE id=?")
                .run(latest, at, actor.actor, actor.handle, actor.session, reason, existing.id);
        else
            db.prepare("INSERT INTO launch_parent_detaches(machine,session_uuid,after_launch_id,detached_at,actor,actor_handle,actor_session,reason) VALUES(?,?,?,?,?,?,?,?)")
                .run(target.machine, uuid, latest, at, actor.actor, actor.handle, actor.session, reason);
        return { detach: launchParentDetach(db, target.machine, uuid)!, changed: true };
    })();
}
export function reattachLaunchParent(db: DB, target: {
    machine: string;
    sessionUuid: string;
}): LaunchParentDetach | null {
    const existing = launchParentDetach(db, target.machine, target.sessionUuid);
    if (existing)
        db.prepare("DELETE FROM launch_parent_detaches WHERE id=?").run(existing.id);
    return existing;
}
export class LaunchParentError extends Error {
}
export function resolveLaunchParent(db: DB, caller: {
    machine: string | null;
}, body: {
    parent_session?: unknown;
    from?: unknown;
}): LaunchParent {
    if (!caller.machine)
        return { kind: "owner", handle: "human", sessionUuid: null, machine: null, unproven: [] };
    const machine = caller.machine;
    if (body.parent_session !== undefined && body.parent_session !== null && (typeof body.parent_session !== "string" || !UUID.test(body.parent_session)))
        throw new LaunchParentError("parent_session must be your session UUID.");
    if (body.from !== undefined && body.from !== null && (typeof body.from !== "string" || !HANDLE.test(body.from.toLowerCase())))
        throw new LaunchParentError("from must be your registered handle.");
    const session = typeof body.parent_session === "string" ? body.parent_session.toLowerCase() : null;
    const from = typeof body.from === "string" ? body.from.toLowerCase() : null;
    if (!session && !from)
        return { kind: "machine", handle: null, sessionUuid: null, machine, unproven: [] };
    const byHandle = from ? db.prepare("SELECT handle,session_uuid,machine FROM ledger_agents WHERE handle=? AND external=0").get(from) as {
        handle: string;
        session_uuid: string | null;
        machine: string | null;
    } | undefined : undefined;
    if (from && (!byHandle || byHandle.machine?.toLowerCase() !== machine.toLowerCase()))
        throw new LaunchParentError("from must be an agent registered on your own device.");
    if (session) {
        if (byHandle && byHandle.session_uuid && byHandle.session_uuid.toLowerCase() !== session)
            throw new LaunchParentError("from and parent_session name different agents.");
        const matches = byHandle ? [byHandle] : db.prepare("SELECT handle FROM ledger_agents WHERE lower(session_uuid)=? AND lower(machine)=lower(?) AND external=0 ORDER BY handle LIMIT 2")
            .all(session, machine) as {
            handle: string;
        }[];
        const agent = matches.length === 1 ? matches[0] : undefined;
        const seen = agent || db.prepare(`SELECT 1 FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE lower(m.name)=lower(?) AND lower(s.session_uuid)=?`).get(machine, session);
        if (!seen)
            throw new LaunchParentError("parent_session is not a session on your device.");
        return { kind: agent ? "agent" : "session", handle: agent?.handle ?? null, sessionUuid: session, machine, unproven: agent ? ["session", "handle"] : ["session"] };
    }
    return { kind: "agent", handle: byHandle!.handle, sessionUuid: byHandle!.session_uuid?.toLowerCase() ?? null, machine, unproven: ["handle"] };
}
export function recordLaunchParent(db: DB, launchId: number, parent: LaunchParent, now = Date.now(), objectiveId: number | null = null): void {
    ensureLaunchParentSchema(db);
    db.prepare(`INSERT OR IGNORE INTO launch_parents(launch_id,kind,handle,session_uuid,machine,unproven_json,created_at,objective_id,harness) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(launchId, parent.kind, parent.handle, parent.sessionUuid, parent.machine, JSON.stringify(parent.unproven), new Date(now).toISOString(), objectiveId, parent.harness ?? null);
}
export const SWARM_MINIMUM = 5;
export function resolveLaunchObjective(db: DB, parent: LaunchParent, value: unknown): {
    id: number;
    title: string;
} | null {
    if (value === undefined || value === null)
        return null;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
        throw new LaunchParentError("objective must be the id of one of your open objectives.");
    if (!parent.handle)
        throw new LaunchParentError("objective needs from: your registered handle, so the launch counts towards your own list.");
    db.exec("CREATE TABLE IF NOT EXISTS lead_objectives (id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dropped')), position INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
    const row = db.prepare("SELECT id,title FROM lead_objectives WHERE id=? AND handle=? AND status='open'").get(value, parent.handle) as {
        id: number;
        title: string;
    } | undefined;
    if (!row)
        throw new LaunchParentError("objective must be the id of one of your open objectives.");
    return row;
}
export function helperCounts(db: DB, objectiveIds: number[]): Map<number, number> {
    const counts = new Map<number, number>();
    if (!objectiveIds.length)
        return counts;
    ensureLaunchParentSchema(db);
    const rows = db.prepare(`SELECT p.objective_id id,COUNT(*) n FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.objective_id IN (${objectiveIds.map(() => "?").join(",")}) AND l.status!='failed' GROUP BY p.objective_id`).all(...objectiveIds) as {
        id: number;
        n: number;
    }[];
    for (const r of rows)
        counts.set(r.id, r.n);
    return counts;
}
export function swarmReport(db: DB, objective: {
    id: number;
    title: string;
}) {
    const helpers = helperCounts(db, [objective.id]).get(objective.id) ?? 0;
    const under = helpers < SWARM_MINIMUM;
    return { objective: objective.id, helpers, minimum: SWARM_MINIMUM, under_minimum: under,
        ...(under ? { warning: `${helpers} of ${SWARM_MINIMUM} helpers for objective ${objective.id}; add distinct angles and one independent red-team or verifier.` } : {}) };
}
export function reportedPanes(db: DB, machine: string): any[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tmux_inventory'").get())
        return [];
    const row = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
        panes_json: string;
    } | undefined;
    let list: any[] = [];
    try {
        list = row ? JSON.parse(row.panes_json) : [];
    }
    catch { }
    return Array.isArray(list) ? list : [];
}
export function launchPaneSession(panes: any[], l: {
    id: number;
    harness: string;
    tmux_pane_id: string | null;
}): string | null {
    if (!l.tmux_pane_id)
        return null;
    const uuids = [...new Set(panes.filter(p => p && p.launch_id === l.id && p.id === l.tmux_pane_id && p.harness === l.harness &&
            typeof p.session_uuid === "string" && UUID.test(p.session_uuid)).map(p => p.session_uuid as string))];
    return uuids.length === 1 ? uuids[0].toLowerCase() : null;
}
function observeLateGoogleChildren(db: DB, now: number): number {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get())
        return 0;
    const rows = db.prepare(`SELECT l.id,l.machine,l.harness,l.tmux_pane_id,l.tmux_target,l.cwd,l.created_at,p.handle,p.session_uuid
    FROM launches l JOIN launch_parents p ON p.launch_id=l.id JOIN tmux_inventory i ON i.machine=l.machine
    WHERE l.status='failed' AND l.harness='antigravity' AND l.created_at>=? AND l.received_at IS NOT NULL
      AND (l.error GLOB 'The harness needs attention before it can accept a prompt. The pane is open; attach to finish startup. Last screen: ❯ (composer holds [1-9]* chars) ⏎ [?] for shortcuts'
        OR l.error='Could not verify the whole prompt in the composer. The pane is open; inspect it before retrying.')
      AND l.resume_uuid IS NULL AND l.resume_session_id IS NULL AND l.copy_source_uuid IS NULL AND l.reuse_pane_json IS NULL
      AND l.no_prompt=0 AND l.tmux_pane_id IS NOT NULL AND l.tmux_target IS NOT NULL
      AND p.kind='agent' AND p.handle IS NOT NULL AND p.session_uuid IS NOT NULL AND p.child_session_uuid IS NULL
      AND EXISTS (SELECT 1 FROM ledger_agents a WHERE a.handle=p.handle AND a.external=0 AND a.session_uuid=p.session_uuid AND a.machine=p.machine AND (p.harness IS NULL OR a.harness=p.harness))
      AND i.updated_at>=l.done_at AND i.updated_at>=?
      AND NOT EXISTS (SELECT 1 FROM incognito_chats ic WHERE ic.launch_id=l.id)
    ORDER BY l.id DESC LIMIT 50`).all(new Date(now - 86400000).toISOString(), new Date(now - 90000).toISOString()) as {
        id: number;
        machine: string;
        harness: string;
        tmux_pane_id: string;
        tmux_target: string;
        cwd: string;
        created_at: string;
        handle: string;
        session_uuid: string;
    }[];
    let count = 0;
    for (const l of rows) {
        const panes = reportedPanes(db, l.machine);
        const matches = panes.filter(p => p && (p.id === l.tmux_pane_id || p.launch_id === l.id));
        const uuid = launchPaneSession(matches, l);
        if (!uuid || matches.length !== 1 || uuid === l.session_uuid.toLowerCase())
            continue;
        const pane = matches[0];
        if (pane.dead !== false || pane.managed !== true || pane.target !== l.tmux_target ||
            panes.some(p => p && p !== pane && typeof p.session_uuid === "string" && p.session_uuid.toLowerCase() === uuid))
            continue;
        const session = db.prepare(`SELECT s.id,s.machine_id,m.name machine,s.cwd,s.session_uuid FROM sessions s
      JOIN machines m ON m.id=s.machine_id JOIN ledger_agents a ON a.machine=m.name AND a.harness=s.harness AND a.session_uuid=s.session_uuid
      WHERE m.name=? AND s.harness=? AND s.session_uuid=? AND s.cwd=? AND s.tmux_target=? AND s.started_at>=?
        AND a.external=0 AND a.handle!=? AND a.registered_at>=?
        AND NOT EXISTS (SELECT 1 FROM launch_parents WHERE child_session_uuid=?)
        AND NOT EXISTS (SELECT 1 FROM launch_parent_detaches WHERE machine=m.name AND session_uuid=?)`)
            .get(l.machine, l.harness, uuid, l.cwd, l.tmux_target, l.created_at, l.handle, l.created_at, uuid, uuid) as PrivateTargetRow | undefined;
        if (!session || privateReviveTarget(db, session))
            continue;
        count += db.prepare("UPDATE launch_parents SET child_session_uuid=?,child_observed_at=? WHERE launch_id=? AND child_session_uuid IS NULL")
            .run(uuid, new Date(now).toISOString(), l.id).changes;
    }
    return count;
}
const CHILD_BATCH = 200;
const childCursor = new WeakMap<DB, number>();
export function observeLaunchChildren(db: DB, now = Date.now()): number {
    ensureLaunchParentSchema(db);
    const cursor = childCursor.get(db) ?? 0;
    const pending = (side: "<" | ">=", bound: number, limit: number) => db.prepare(`SELECT l.id,l.machine,l.harness,l.tmux_pane_id,l.resume_uuid
    FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid IS NULL AND l.status='launched' AND p.launch_id ${side} ?
    ORDER BY p.launch_id DESC LIMIT ?`).all(bound, limit) as {
        id: number;
        machine: string;
        harness: string;
        tmux_pane_id: string | null;
        resume_uuid: string | null;
    }[];
    const older = cursor ? pending("<", cursor, CHILD_BATCH / 2) : [];
    const newest = pending(">=", cursor, CHILD_BATCH - older.length);
    const rows = newest.concat(older);
    if (older.length === CHILD_BATCH / 2 && rows.length < CHILD_BATCH)
        rows.push(...pending("<", older.at(-1)!.id, CHILD_BATCH - rows.length));
    if (rows.length === CHILD_BATCH && (!cursor || older.length === CHILD_BATCH / 2))
        childCursor.set(db, rows.at(-1)!.id);
    else
        childCursor.delete(db);
    const inventory = new Map<string, any[]>();
    const panes = (machine: string) => {
        if (!inventory.has(machine))
            inventory.set(machine, reportedPanes(db, machine));
        return inventory.get(machine)!;
    };
    const write = db.prepare("UPDATE launch_parents SET child_session_uuid=?,child_observed_at=? WHERE launch_id=? AND child_session_uuid IS NULL");
    let found = 0;
    for (const l of rows) {
        const child = l.resume_uuid && UUID.test(l.resume_uuid) ? l.resume_uuid : launchPaneSession(panes(l.machine), l);
        if (child) {
            write.run(child.toLowerCase(), new Date(now).toISOString(), l.id);
            found++;
        }
    }
    return found + observeLateGoogleChildren(db, now);
}
export type HierarchyEdge = {
    launch_id: number;
    created_at: string;
    status: string;
    detached?: {
        at: string;
        actor: string;
        actor_handle: string | null;
    };
    named?: {
        at: string;
        actor: string;
        actor_handle: string | null;
    };
    parent: {
        kind: ParentKind;
        handle: string | null;
        session_uuid: string | null;
        machine: string | null;
        harness?: string;
        unproven: string[];
    };
    child: {
        machine: string;
        harness: string;
        agent_name: string | null;
        session_uuid: string | null;
        handle: string | null;
    };
};
const edge = (r: Record<string, any>): HierarchyEdge => ({ launch_id: r.launch_id, created_at: r.created_at, status: r.status,
    parent: { kind: r.kind, handle: r.handle, session_uuid: r.session_uuid, machine: r.parent_machine, ...(r.parent_harness ? { harness: r.parent_harness } : {}), unproven: JSON.parse(r.unproven_json || "[]") },
    child: { machine: r.machine, harness: r.harness, agent_name: r.agent_name, session_uuid: r.child_session_uuid, handle: r.child_handle ?? null },
    ...(r.detached_at ? { detached: { at: r.detached_at, actor: r.detached_actor, actor_handle: r.detached_actor_handle ?? null } } : {}),
    ...(r.named_at ? { named: { at: r.named_at, actor: r.named_actor, actor_handle: r.named_actor_handle ?? null } } : {}) });
const EDGE_SQL = `SELECT p.launch_id,p.kind,p.handle,p.session_uuid,p.machine parent_machine,p.harness parent_harness,p.unproven_json,p.created_at,p.child_session_uuid,
  l.status,l.machine,l.harness,l.agent_name,d.detached_at,d.actor detached_actor,d.actor_handle detached_actor_handle,
  n.named_at,n.actor named_actor,n.actor_handle named_actor_handle,
  (SELECT a.handle FROM ledger_agents a WHERE a.session_uuid=p.child_session_uuid AND lower(a.machine)=lower(l.machine) AND a.external=0 ORDER BY a.handle LIMIT 1) child_handle
  FROM launch_parents p JOIN launches l ON l.id=p.launch_id
  LEFT JOIN launch_parent_detaches d ON d.session_uuid=lower(p.child_session_uuid) AND lower(d.machine)=lower(l.machine) AND p.launch_id<=d.after_launch_id
  LEFT JOIN launch_parent_names n ON n.launch_id=p.launch_id`;
export function launchHierarchy(db: DB, options: {
    days?: number;
    limit?: number;
} = {}): HierarchyEdge[] {
    ensureLaunchParentSchema(db);
    const since = new Date(Date.now() - (options.days ?? 14) * 86400000).toISOString();
    const incognito = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get()
        ? " AND NOT EXISTS (SELECT 1 FROM incognito_chats i WHERE i.launch_id=p.launch_id)" : "";
    return (db.prepare(`${EDGE_SQL} WHERE p.created_at>=?${incognito} ORDER BY p.launch_id DESC LIMIT ?`)
        .all(since, Math.max(1, Math.min(options.limit ?? 300, 1000))) as Record<string, any>[]).map(edge);
}
export function launchParentEdge(db: DB, launchId: number): HierarchyEdge | null {
    ensureLaunchParentSchema(db);
    const row = db.prepare(`${EDGE_SQL} WHERE p.launch_id=?`).get(launchId) as Record<string, any> | undefined;
    return row ? edge(row) : null;
}
export const LATEST_LAUNCH_PARENT = `SELECT p.launch_id,p.kind,p.handle,p.session_uuid FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid=? AND lower(l.machine)=lower(?) AND NOT ${detachedEdgeSql()} ORDER BY p.launch_id DESC LIMIT 1`;
export type LaunchIndexRow = {
    launch_id: number;
    kind: ParentKind;
    handle: string | null;
    session_uuid: string | null;
    status: string | null;
    model: string | null;
    reasoning_effort: string | null;
    done_at?: string | null;
};
export type LaunchIndex = {
    latest: (sessionUuid: string, machine: string) => LaunchIndexRow | undefined;
    latestLaunched: (sessionUuid: string, machine: string) => LaunchIndexRow | undefined;
    detached: (sessionUuid: string, machine: string) => LaunchParentDetach | undefined;
    givenName: (sessionUuid: string, machine: string) => string | undefined;
};
const sqlLower = (value: string) => value.replace(/[A-Z]+/g, part => part.toLowerCase());
export function launchIndex(db: DB): LaunchIndex {
    ensureLaunchParentSchema(db);
    const incognito = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get()
        ? " AND NOT EXISTS (SELECT 1 FROM incognito_chats i WHERE i.launch_id=l.id)" : "";
    const rows = db.prepare(`SELECT p.child_session_uuid || char(31) || lower(l.machine) key,p.launch_id,p.kind,p.handle,p.session_uuid,
      l.status,l.model,l.reasoning_effort,l.done_at,CASE WHEN l.name_given=1${incognito} THEN l.agent_name END given_name
    FROM launch_parents p JOIN launches l ON l.id=p.launch_id WHERE p.child_session_uuid IS NOT NULL ORDER BY p.launch_id DESC`)
        .all() as Array<LaunchIndexRow & {
        key: string | null;
        given_name: string | null;
    }>;
    const detaches = new Map((db.prepare("SELECT session_uuid || char(31) || lower(machine) key,* FROM launch_parent_detaches").all() as Array<LaunchParentDetach & {
        key: string;
    }>)
        .map(({ key, ...d }) => [key, d as LaunchParentDetach]));
    const latest = new Map<string, LaunchIndexRow>(), launched = new Map<string, LaunchIndexRow>(), given = new Map<string, string>();
    for (const row of rows) {
        if (row.key === null)
            continue;
        if (row.given_name && !given.has(row.key))
            given.set(row.key, row.given_name);
        const cut = detaches.get(row.key);
        if (!latest.has(row.key) && !(cut && row.launch_id <= cut.after_launch_id))
            latest.set(row.key, row);
        if (row.status === "launched" && !launched.has(row.key))
            launched.set(row.key, row);
    }
    const key = (uuid: string, machine: string) => `${uuid.toLowerCase()}\u001f${sqlLower(machine)}`;
    return { latest: (uuid, machine) => latest.get(key(uuid, machine)), latestLaunched: (uuid, machine) => launched.get(key(uuid, machine)),
        detached: (uuid, machine) => detaches.get(key(uuid, machine)), givenName: (uuid, machine) => given.get(key(uuid, machine)) };
}
export function annotateLaunchParents<T extends Record<string, any>>(db: DB, rows: T[], index?: LaunchIndex, inPlace = false): Array<T & {
    parent_handle: string | null;
    parent_kind: ParentKind | null;
    parent_source: "launch" | null;
    parent_launch_id: number | null;
    parent_session_uuid: string | null;
}> {
    ensureLaunchParentSchema(db);
    const find = index ? null : db.prepare(LATEST_LAUNCH_PARENT);
    const cut = index ? null : db.prepare("SELECT * FROM launch_parent_detaches WHERE session_uuid=? AND lower(machine)=lower(?)");
    return rows.map(row => {
        const eligible = typeof row.session_uuid === "string" && typeof row.machine === "string" && !row.incognito;
        const hit = eligible
            ? (index ? index.latest(row.session_uuid, row.machine)
                : find!.get(row.session_uuid.toLowerCase(), row.machine) as {
                    launch_id: number;
                    kind: ParentKind;
                    handle: string | null;
                    session_uuid: string | null;
                } | undefined) : undefined;
        const detach = eligible ? (index ? index.detached(row.session_uuid, row.machine)
            : cut!.get(row.session_uuid.toLowerCase(), row.machine) as LaunchParentDetach | undefined) : undefined;
        const launchName = eligible && index ? index.givenName(row.session_uuid, row.machine) ?? null : null;
        const fields = { parent_handle: hit?.handle ?? null, parent_kind: hit?.kind ?? null, parent_source: hit ? "launch" as const : null,
            parent_launch_id: hit?.launch_id ?? null, parent_session_uuid: hit?.session_uuid ?? null,
            ...(launchName ? { launch_name: launchName } : {}),
            ...(detach ? { parent_detached_at: detach.detached_at, parent_detached_by: detach.actor_handle ?? detach.actor } : {}) };
        return inPlace ? Object.assign(row, fields) : { ...row, ...fields };
    });
}
export function swarmWorkerMachines(raw: {
    workerMachines?: unknown;
} | undefined): string[] {
    const list = Array.isArray(raw?.workerMachines) ? raw!.workerMachines : [];
    return [...new Set(list.filter((m): m is string => typeof m === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(m)))];
}
function launchFailureReason(error: string | null): string {
    const raw = (error ?? "").trim();
    if (/^Command failed:/i.test(raw))
        return "The launch command failed; inspect the launch status for details.";
    const reason = raw.replace(/(?:;\s*the pane shows|\s*Last screen:)[\s\S]*$/i, " (screen contents withheld)");
    const known = /^(?:(?:Claude(?: Code)?|Codex|Antigravity) on \S+ is (?:out of quota|signed out)\b|(?:claude(?:-code)?|codex|agy|antigravity) not found\b|The harness (?:asks (?:for a trust|whether to trust)|needs attention))/i;
    return known.test(reason) ? diagnosticText(reason) : "inspect the launch status for details";
}
export function noteFailedLaunch(db: DB, launchId: number, now = Date.now()): void {
    try {
        const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if (has("incognito_chats") && db.prepare("SELECT 1 FROM incognito_chats WHERE launch_id=?").get(launchId))
            return;
        const l = db.prepare("SELECT machine,harness,agent_name,error,cwd,tmux_pane_id,status FROM launches WHERE id=?").get(launchId) as {
            machine: string;
            harness: string;
            agent_name: string | null;
            error: string | null;
            cwd: string | null;
            tmux_pane_id: string | null;
            status: string;
        } | undefined;
        if (l?.status !== "failed")
            return;
        ensureLaunchParentSchema(db);
        db.exec("CREATE TABLE IF NOT EXISTS launch_failure_notes (launch_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL, created_at TEXT NOT NULL)");
        if (db.prepare("SELECT 1 FROM launch_failure_notes WHERE launch_id=?").get(launchId))
            return;
        const parent = db.prepare("SELECT kind,handle FROM launch_parents WHERE launch_id=?").get(launchId) as {
            kind: string;
            handle: string | null;
        } | undefined;
        const assistant = has("resident_profile") ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string | null;
        } | undefined)?.handle ?? null : null;
        const to = (parent?.kind === "agent" || parent?.kind === "resident") && parent.handle ? parent.handle : assistant;
        if (!to)
            return;
        const excluded = !!l.cwd && (incognitoPath(l.cwd) || ignoresPath(db, l.machine, l.cwd));
        const why = excluded ? "details withheld: its folder is excluded" : launchFailureReason(l.error);
        const body = `Launch ${launchId} failed on ${l.machine} (${l.harness}${l.agent_name ? `, ${l.agent_name}` : ""}): ${why}${l.tmux_pane_id ? ` Its pane ${l.tmux_pane_id} may still be open.` : ""}`;
        const stamp = new Date(now).toISOString();
        db.transaction(() => {
            db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
        ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(stamp);
            const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')").run(to, body).lastInsertRowid);
            recordMessage(db, id, []);
            db.prepare("INSERT INTO launch_failure_notes(launch_id,message_id,created_at) VALUES(?,?,?)").run(launchId, id, stamp);
            queuePlatformWake(db, id, to);
        })();
    }
    catch (error) {
        console.error("[launch] failure note:", error instanceof Error ? error.message.slice(0, 160) : "failed");
    }
}
export const LAUNCH_REGISTER_MS = 5 * 60000;
export const LAUNCH_REGISTER_WINDOW_MS = 6 * 3600000;
export function ensureLaunchRegistrationSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS launch_registration_notes (launch_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL,
    child_session_uuid TEXT NOT NULL, created_at TEXT NOT NULL)`);
}
export function launchRegistrationNote(db: DB, launchId: number): {
    message_id: number;
    created_at: string;
} | null {
    ensureLaunchRegistrationSchema(db);
    return (db.prepare("SELECT message_id,created_at FROM launch_registration_notes WHERE launch_id=?").get(launchId) as {
        message_id: number;
        created_at: string;
    } | undefined) ?? null;
}
export function noteUnregisteredLaunches(db: DB, now = Date.now()): number {
    let sent = 0;
    try {
        ensureLaunchParentSchema(db);
        ensureLaunchRegistrationSchema(db);
        const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
        const excluded = [
            has("device_job_launches") ? "AND NOT EXISTS (SELECT 1 FROM device_job_launches j WHERE j.launch_id=l.id)" : "",
            has("incognito_chats") ? "AND NOT EXISTS (SELECT 1 FROM incognito_chats i WHERE i.launch_id=l.id)" : "",
            has("resident_profile") ? "AND l.id IS NOT (SELECT launch_id FROM resident_profile WHERE id='resident')" : "",
        ].join(" ");
        const rows = db.prepare(`SELECT l.id,l.machine,l.harness,l.agent_name,l.tmux_pane_id,l.done_at,p.kind,p.handle,p.child_session_uuid
      FROM launches l JOIN launch_parents p ON p.launch_id=l.id
      WHERE l.status='launched' AND l.no_prompt=0 AND l.resume_uuid IS NULL AND p.child_session_uuid IS NOT NULL
        AND l.done_at IS NOT NULL AND l.done_at<=? AND l.done_at>=?
        AND NOT EXISTS (SELECT 1 FROM launch_registration_notes n WHERE n.launch_id=l.id)
        AND NOT EXISTS (SELECT 1 FROM ledger_agents a WHERE lower(a.session_uuid)=p.child_session_uuid AND a.external=0)
        ${excluded}
      ORDER BY l.id LIMIT 50`).all(new Date(now - LAUNCH_REGISTER_MS).toISOString(), new Date(now - LAUNCH_REGISTER_WINDOW_MS).toISOString()) as {
            id: number;
            machine: string;
            harness: string;
            agent_name: string | null;
            tmux_pane_id: string | null;
            done_at: string;
            kind: string;
            handle: string | null;
            child_session_uuid: string;
        }[];
        if (!rows.length)
            return 0;
        const assistant = has("resident_profile") ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string | null;
        } | undefined)?.handle ?? null : null;
        const inventory = new Map<string, any[]>();
        for (const l of rows) {
            if (!inventory.has(l.machine))
                inventory.set(l.machine, reportedPanes(db, l.machine));
            if (launchPaneSession(inventory.get(l.machine)!, l) !== l.child_session_uuid)
                continue;
            const to = (l.kind === "agent" || l.kind === "resident") && l.handle ? l.handle : assistant;
            if (!to)
                continue;
            const minutes = Math.max(1, Math.round((now - Date.parse(l.done_at)) / 60000));
            const body = `Launch ${l.id} on ${l.machine} (${l.harness}${l.agent_name ? `, ${l.agent_name}` : ""}) has run ${minutes} min without registering with Earmark, ` +
                `so mail to it cannot wake it. Its pane ${l.tmux_pane_id} is still open. Ask it to register first (its guide's start steps), or stop it if it is not needed.`;
            const stamp = new Date(now).toISOString();
            db.transaction(() => {
                db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
          ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(stamp);
                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')").run(to, body).lastInsertRowid);
                recordMessage(db, id, []);
                db.prepare("INSERT INTO launch_registration_notes(launch_id,message_id,child_session_uuid,created_at) VALUES(?,?,?,?)").run(l.id, id, l.child_session_uuid, stamp);
                queuePlatformWake(db, id, to);
            })();
            console.error(`[launch] unregistered after ${minutes} min: launch ${l.id} on ${l.machine}, noted to ${to}`);
            sent++;
        }
    }
    catch (error) {
        console.error("[launch] registration note:", error instanceof Error ? error.message.slice(0, 160) : "failed");
    }
    return sent;
}
