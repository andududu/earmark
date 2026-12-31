import type { Hono } from "hono";
import type { DB } from "./db.js";
import { currentParentFilter, ensureLaunchParentSchema } from "./launch-parents.js";
import { privateReviveTarget, type PrivateTargetRow } from "./runtime-api.js";
import { ignoresPath, incognitoPath } from "./ignore.js";
import { agentPresence } from "./agent-presence.js";
import { ownerCredentialShaped, residentHandles } from "./owner-conversation.js";
import { resolveTrustedInternalActor, type InternalActorAuth } from "./trusted-internal-actor.js";
import { UUID } from "./tmux-runtime.js";
type Identity = {
    handle: string;
    machine: string;
    session: string;
    harness: string;
};
type Edge = {
    launch_id: number;
    handle: string;
    machine: string;
    session_uuid: string;
};
type Change = {
    revision: number;
    member: string;
    lead: string;
    actor: string;
    changed_at: string;
};
type Context = {
    devices: readonly string[];
    system: readonly string[];
};
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const key = (a: Identity) => JSON.stringify([a.handle, a.machine, a.session, a.harness]);
const unproven = ["handle", "session", "harness"];
function initReporting(db: DB): void {
    ensureLaunchParentSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS team_reporting_changes (
    revision INTEGER PRIMARY KEY, launch_id INTEGER NOT NULL REFERENCES launches(id) ON DELETE CASCADE,
    member TEXT NOT NULL, lead TEXT NOT NULL, actor TEXT NOT NULL, changed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_reporting_lead ON team_reporting_changes(lead,launch_id);
  CREATE INDEX IF NOT EXISTS team_reporting_member ON team_reporting_changes(launch_id,member,revision DESC)`);
}
function identity(db: DB, cfg: Context, handle: unknown, readResident = false): Identity | null {
    if (typeof handle !== "string" || !HANDLE.test(handle) || cfg.system.includes(handle) ||
        ["human", "siteowner", "earmark", "all", "call-voice", "fleet-checkin", "resident-health-guard"].includes(handle))
        return null;
    const a = db.prepare(`SELECT a.handle,a.machine,a.session_uuid,a.harness,s.id,s.machine_id,s.cwd
    FROM ledger_agents a JOIN machines m ON m.name=a.machine JOIN sessions s ON s.machine_id=m.id
    AND s.session_uuid=a.session_uuid AND s.harness=a.harness
    WHERE a.handle=? AND a.external=0 AND m.token_hash IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM incognito_chats i WHERE i.handle=a.handle)
    AND NOT EXISTS (SELECT 1 FROM sessions other WHERE other.machine_id=m.id AND other.session_uuid=a.session_uuid AND other.id!=s.id)
    AND NOT EXISTS (SELECT 1 FROM ledger_agents b WHERE b.machine=a.machine AND b.handle!=a.handle
      AND lower(b.session_uuid)=lower(a.session_uuid))`).get(handle) as {
        handle: string;
        machine: string;
        session_uuid: string;
        harness: string;
        id: string;
        machine_id: number;
        cwd: string | null;
    } | undefined;
    if (!a || !cfg.devices.includes(a.machine) || !UUID.test(a.session_uuid) || privateReviveTarget(db, a))
        return null;
    if (residentHandles(db).includes(a.handle) && (!readResident ||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() ||
        !db.prepare("SELECT 1 FROM resident_profile WHERE id='resident' AND enabled=1 AND handle=? AND session_uuid=? AND machine=? AND harness=?")
            .get(a.handle, a.session_uuid, a.machine, a.harness)))
        return null;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_tokens'").get() &&
        db.prepare("SELECT 1 FROM access_tokens WHERE agent_handle=?").get(handle))
        return null;
    return { handle, machine: a.machine, session: a.session_uuid.toLowerCase(), harness: a.harness };
}
function liveKey(db: DB, cfg: Context, stored: string): Identity | null {
    const a = identity(db, cfg, JSON.parse(stored)[0]);
    return a && key(a) === stored ? a : null;
}
function reporting(db: DB, cfg: Context, member: Identity) {
    const edges = db.prepare(`SELECT p.launch_id,p.handle,p.machine,p.session_uuid,p.kind,l.placement_json,l.cwd
    FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid=? AND l.machine=? AND l.harness=? AND l.status='launched'
    AND l.resume_uuid IS NULL AND l.resume_session_id IS NULL
    ${currentParentFilter(db)} ORDER BY p.launch_id DESC LIMIT 2`).all(member.session, member.machine, member.harness) as (Edge & {
        kind: string;
        placement_json: string | null;
        cwd: string | null;
    })[];
    if (edges.length !== 1)
        return null;
    const [edge] = edges;
    if (!edge || edge.kind !== "agent" || edge.placement_json !== null || !edge.session_uuid)
        return null;
    if (edge.cwd && (incognitoPath(edge.cwd) || ignoresPath(db, member.machine, edge.cwd)))
        return null;
    const parent = identity(db, cfg, edge.handle, true);
    const launcher = parent && parent.machine === edge.machine && parent.session === edge.session_uuid.toLowerCase() ? parent : null;
    const row = db.prepare("SELECT * FROM team_reporting_changes WHERE launch_id=? AND member=? ORDER BY revision DESC LIMIT 1")
        .get(edge.launch_id, key(member)) as Change | undefined;
    return { launch_id: edge.launch_id, launcher, lead: row ? liveKey(db, cfg, row.lead) : launcher, revision: row?.revision ?? 0 };
}
const PAGE = 25;
type TeamRow = {
    launch_id: number;
    member: string | null;
    machine: string;
    harness: string;
    child_session_uuid: string | null;
    parent_handle: string;
    parent_session: string | null;
    status: string;
    done_at: string | null;
    cwd: string | null;
    role: string | null;
    message_ids: string | null;
    objective_id: number | null;
};
function originals(db: DB, raw: string | null): number[] {
    if (!raw)
        return [];
    const check = db.prepare(`SELECT body FROM ledger_messages m WHERE m.id=? AND m.from_handle='human'
    AND NOT EXISTS (SELECT 1 FROM ledger_agents a WHERE a.handle=m.to_addr AND a.external=1)`);
    return (JSON.parse(raw) as number[]).filter(id => {
        const row = check.get(id) as {
            body: string;
        } | undefined;
        return row && !ownerCredentialShaped(row.body);
    });
}
function summary(db: DB, cfg: Context, lead: Identity, before: number) {
    const rows = db.prepare(`WITH candidate(id) AS (
      SELECT launch_id FROM launch_parents WHERE handle=? AND machine=? AND launch_id<?
      UNION SELECT launch_id FROM team_reporting_changes WHERE lead=? AND launch_id<?)
    SELECT p.launch_id,p.handle parent_handle,p.session_uuid parent_session,a.handle AS member,l.machine,l.harness,p.child_session_uuid,l.status,l.done_at,l.cwd,
      b.role,b.message_ids,p.objective_id
    FROM candidate JOIN launch_parents p ON p.launch_id=candidate.id JOIN launches l ON l.id=p.launch_id
    LEFT JOIN team_launch_briefs b ON b.launch_id=p.launch_id
    LEFT JOIN ledger_agents a ON a.session_uuid=p.child_session_uuid AND a.machine=l.machine AND a.harness=l.harness
    WHERE p.kind='agent' AND l.status!='failed' AND l.placement_json IS NULL AND l.no_prompt=0
      AND l.resume_uuid IS NULL AND l.resume_session_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM incognito_chats i WHERE i.launch_id=l.id)
      ${currentParentFilter(db)} ORDER BY p.launch_id DESC LIMIT ?`)
        .all(lead.handle, lead.machine, before, key(lead), before, PAGE + 1) as TeamRow[];
    const open = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lead_objectives'").get()
        ? db.prepare("SELECT id,title FROM lead_objectives WHERE handle=? AND status='open' ORDER BY position,id LIMIT 100") : null;
    const objectives = (h: string) => open?.all(h) ?? [];
    const last = db.prepare("SELECT last_at FROM sessions WHERE machine_id=(SELECT id FROM machines WHERE name=?) AND session_uuid=? AND harness=?");
    const stopped = db.prepare("SELECT max(done_at) at FROM kills WHERE machine=? AND session_uuid=? AND harness=? AND status='done'");
    const linked: {
        row: TeamRow;
        member: Identity;
        last_at: string | null;
        revision: number;
    }[] = [];
    const unobserved: number[] = [], unresolved: number[] = [];
    const earlier: number[] = [], unnamed: number[] = [];
    const observed = db.prepare(`SELECT s.id,s.machine_id,m.name AS machine,s.cwd,s.session_uuid FROM sessions s
    JOIN machines m ON m.id=s.machine_id WHERE m.name=? AND s.harness=? AND s.session_uuid=?`);
    for (const row of rows.slice(0, PAGE)) {
        if (!cfg.devices.includes(row.machine) || (row.cwd && (incognitoPath(row.cwd) || ignoresPath(db, row.machine, row.cwd))))
            continue;
        const prior = row.parent_handle === lead.handle && row.parent_session !== lead.session;
        if (!row.child_session_uuid) {
            (prior ? earlier : unobserved).push(row.launch_id);
            continue;
        }
        if (!row.member) {
            const target = observed.get(row.machine, row.harness, row.child_session_uuid) as PrivateTargetRow | undefined;
            if (target && !privateReviveTarget(db, target))
                (prior ? earlier : unnamed).push(row.launch_id);
            continue;
        }
        const member = identity(db, cfg, row.member);
        if (!member || member.session !== row.child_session_uuid || member.handle === lead.handle)
            continue;
        const link = reporting(db, cfg, member);
        if (!link || link.launch_id !== row.launch_id)
            continue;
        if (prior && link.lead?.handle !== lead.handle) {
            earlier.push(row.launch_id);
            continue;
        }
        if (!link.lead && link.launcher?.handle === lead.handle)
            unresolved.push(link.launch_id);
        if (link.lead?.handle !== lead.handle)
            continue;
        const seen = last.get(member.machine, member.session, member.harness) as {
            last_at: string | null;
        };
        linked.push({ row, member, last_at: seen.last_at, revision: link.revision });
    }
    const current = agentPresence(db, linked.map(({ member, last_at }) => ({ ...member, session_uuid: member.session, last_at })));
    const members = linked.map(({ row, member, last_at, revision }, i) => {
        const end = (stopped.get(member.machine, member.session, member.harness) as {
            at: string | null;
        }).at;
        const stopConfirmed = end && last_at && Date.parse(end) >= Date.parse(last_at) &&
            (!row.done_at || Date.parse(end) >= Date.parse(row.done_at));
        return { ...member, launch_id: row.launch_id, revision, role: row.role,
            state: current[i].running ? "current" : stopConfirmed ? "stopped" : "uncertain",
            last_activity: last_at, launch_objective: row.objective_id, open_objectives: objectives(member.handle),
            owner_message_ids: originals(db, row.message_ids) };
    });
    const source = db.prepare(`SELECT b.message_ids FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    LEFT JOIN team_launch_briefs b ON b.launch_id=p.launch_id WHERE p.child_session_uuid=? AND l.machine=? AND l.harness=?
    AND l.status='launched' AND l.resume_uuid IS NULL AND l.resume_session_id IS NULL ${currentParentFilter(db)} ORDER BY p.launch_id DESC LIMIT 1`).get(lead.session, lead.machine, lead.harness) as {
        message_ids: string | null;
    } | undefined;
    return { lead, open_objectives: objectives(lead.handle), owner_message_ids: originals(db, source?.message_ids ?? null),
        members, unobserved_launches: unobserved, unnamed_launches: unnamed, earlier_session_launches: earlier,
        unresolved_reviews: unresolved, next_before: rows.length > PAGE ? rows[PAGE - 1].launch_id : null,
        unproven, review_queue: "The parent can check /api/v1/ledger/delegation/outstanding with its own session." };
}
export function mountTeamReporting(app: Hono, db: DB, auth: (c: any) => InternalActorAuth, devices: () => readonly string[], system: () => readonly string[]): void {
    initReporting(db);
    const route = "/api/v1/ledger/teams/reporting";
    app.get("/api/v1/ledger/teams/summary", c => {
        const a = auth(c), cfg = { devices: devices(), system: system() };
        if (!a.ok || (a.machine !== null && !cfg.devices.includes(a.machine)))
            return c.json({ error: "Internal access required" }, 403);
        const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(before) || before < 1)
            return c.json({ error: "Invalid before cursor" }, 400);
        c.header("Cache-Control", "no-store");
        return db.transaction(() => {
            const lead = identity(db, cfg, c.req.query("lead"), true);
            if (!lead)
                return c.json({ error: "No current lead binding" }, 404);
            return c.json(summary(db, cfg, lead, before));
        })();
    });
    app.get(route, c => {
        const a = auth(c), cfg = { devices: devices(), system: system() };
        if (!a.ok || (a.machine !== null && !cfg.devices.includes(a.machine)))
            return c.json({ error: "Internal access required" }, 403);
        const member = identity(db, cfg, c.req.query("member"));
        const link = member && reporting(db, cfg, member);
        if (!member || !link)
            return c.json({ error: "No current reporting record" }, 404);
        const history = (db.prepare("SELECT * FROM team_reporting_changes WHERE launch_id=? AND member=? ORDER BY revision DESC LIMIT 20")
            .all(link.launch_id, key(member)) as Change[]).map(row => ({
            revision: row.revision, changed_at: row.changed_at, actor: liveKey(db, cfg, row.actor)?.handle ?? null,
            lead: liveKey(db, cfg, row.lead)?.handle ?? null,
        }));
        return c.json({ member, ...link, history, unproven });
    });
    app.post(route, async (c) => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required" }, 401);
        const b = await c.req.json().catch(() => null);
        if (!b || !Number.isSafeInteger(b.launch_id) || !Number.isSafeInteger(b.revision) || typeof b.lead_session !== "string")
            return c.json({ error: "Supply the current launch_id, revision and lead_session." }, 400);
        return db.transaction(() => {
            const cfg = { devices: devices(), system: system() };
            const caller = resolveTrustedInternalActor(db, auth(c), cfg.devices, { from: b.from, session: b.session }, cfg.system);
            if (!caller.ok)
                return c.json({ error: caller.reason }, 403);
            const actor = identity(db, cfg, caller.actor.handle);
            const member = identity(db, cfg, b.member);
            const lead = identity(db, cfg, b.lead);
            if (!actor || !member || !lead || lead.session !== b.lead_session || member.session !== b.member_session)
                return c.json({ error: "A team binding is unavailable or changed." }, 409);
            const link = reporting(db, cfg, member);
            if (!link || link.launch_id !== b.launch_id || link.revision !== b.revision)
                return c.json({ error: "Refresh the reporting record." }, 409);
            if (actor.handle === member.handle || (link.launcher?.handle !== actor.handle && link.lead?.handle !== actor.handle))
                return c.json({ error: "Only the current or launching lead may change this link." }, 403);
            if (lead.handle !== actor.handle && reporting(db, cfg, lead)?.lead?.handle !== actor.handle)
                return c.json({ error: "Choose yourself or a direct member of your team." }, 403);
            const seen = new Set([member.handle]);
            let cursor: Identity | null = lead;
            while (cursor) {
                if (seen.has(cursor.handle) || seen.size > 64)
                    return c.json({ error: "Reporting cycle or excessive depth." }, 409);
                seen.add(cursor.handle);
                cursor = reporting(db, cfg, cursor)?.lead ?? null;
            }
            if (link.lead?.handle === lead.handle)
                return c.json({ member, ...link, unchanged: true, unproven });
            const row = db.prepare("INSERT INTO team_reporting_changes(launch_id,member,lead,actor,changed_at) VALUES(?,?,?,?,?)")
                .run(link.launch_id, key(member), key(lead), key(actor), new Date().toISOString());
            return c.json({ member, ...link, lead, revision: Number(row.lastInsertRowid), unproven });
        }).immediate();
    });
}
