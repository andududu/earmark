import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
import { recordMessage } from "./team-space.js";
import { CLEANUP_TTL_MS } from "./inactive-kills.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor } from "./trusted-internal-actor.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { currentParentFilter } from "./launch-parents.js";
import { lastRealWork } from "./real-work.js";
export type AutoRetireConfig = {
    enabled: boolean;
    dryRun: boolean | null;
    maxPerCycle: number;
};
export const AUTO_RETIRE_DEFAULTS = { maxPerCycle: 3 } as const;
export function autoRetireConfig(raw: unknown): AutoRetireConfig {
    if (raw === false)
        return { enabled: false, dryRun: null, maxPerCycle: AUTO_RETIRE_DEFAULTS.maxPerCycle };
    if (raw === "dry-run")
        return { enabled: true, dryRun: true, maxPerCycle: AUTO_RETIRE_DEFAULTS.maxPerCycle };
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const max = typeof r.maxPerCycle === "number" && Number.isInteger(r.maxPerCycle) && r.maxPerCycle >= 1 && r.maxPerCycle <= 20 ? r.maxPerCycle : AUTO_RETIRE_DEFAULTS.maxPerCycle;
    return { enabled: r.enabled !== false, dryRun: typeof r.dryRun === "boolean" ? r.dryRun : null, maxPerCycle: max };
}
export type IdleRetireConfig = {
    enabled: boolean;
    dryRun: boolean | null;
    maxPerCycle: number;
    days: number;
};
export const IDLE_RETIRE_DEFAULTS = { maxPerCycle: 3, days: 7 } as const;
export function idleRetireConfig(raw: unknown): IdleRetireConfig {
    const base = autoRetireConfig(raw === true ? {} : raw);
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const days = typeof r.days === "number" && Number.isInteger(r.days) && r.days >= 2 && r.days <= 60 ? r.days : IDLE_RETIRE_DEFAULTS.days;
    const dryRun = raw === true ? false : typeof r.dryRun === "boolean" ? r.dryRun : true;
    return { ...base, dryRun, days };
}
export const SETTLE_MS = 20 * 60000;
const REPLY_GRACE_MS = 10 * 60000;
const INVENTORY_FRESH_MS = 15 * 60000;
const MAX_ATTEMPTS = 3;
export const SITE_OWNER_RECENT_MS = 24 * 3600000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function ensureRetireSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS fleet_checkin_standing (
      handle TEXT PRIMARY KEY, reason TEXT NOT NULL, source TEXT NOT NULL, set_by TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS fleet_checkin_standing_edits (
      id INTEGER PRIMARY KEY, handle TEXT NOT NULL, standing INTEGER NOT NULL, reason TEXT, source TEXT,
      set_by TEXT NOT NULL, actor_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS fleet_checkin_retirements (
      id INTEGER PRIMARY KEY, cycle_id INTEGER NOT NULL, handle TEXT NOT NULL, machine TEXT NOT NULL, harness TEXT NOT NULL,
      session_uuid TEXT NOT NULL, evidence_message_id INTEGER NOT NULL, parent_handle TEXT, delivered TEXT,
      state TEXT NOT NULL CHECK (state IN ('dry_run','requested','retired','failed')), reason TEXT,
      kill_id INTEGER, note_message_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reported_cycle_id INTEGER);
    CREATE INDEX IF NOT EXISTS fleet_checkin_retirements_session ON fleet_checkin_retirements(session_uuid, evidence_message_id);
    CREATE INDEX IF NOT EXISTS fleet_checkin_retirements_folded ON fleet_checkin_retirements(lower(session_uuid),evidence_message_id);`);
    const columns = (db.prepare("PRAGMA table_info(fleet_checkin_retirements)").all() as {
        name: string;
    }[]).map(c => c.name);
    if (!columns.includes("kind"))
        db.exec("ALTER TABLE fleet_checkin_retirements ADD COLUMN kind TEXT NOT NULL DEFAULT 'finished'");
    if (!columns.includes("idle_since"))
        db.exec("ALTER TABLE fleet_checkin_retirements ADD COLUMN idle_since INTEGER");
    db.exec("CREATE TABLE IF NOT EXISTS owner_agent_views (handle TEXT PRIMARY KEY, viewed_at INTEGER NOT NULL)");
}
export function recordOwnerAgentView(db: DB, handle: string, now = Date.now()): void {
    ensureRetireSchema(db);
    db.prepare(`INSERT INTO owner_agent_views(handle,viewed_at) VALUES(?,?)
    ON CONFLICT(handle) DO UPDATE SET viewed_at=max(viewed_at,excluded.viewed_at)`).run(handle, now);
}
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const resident = (db: DB): {
    handle: string;
    session_uuid: string | null;
} | null => tableExists(db, "resident_profile")
    ? (db.prepare("SELECT handle,session_uuid FROM resident_profile WHERE id='resident'").get() as {
        handle: string;
        session_uuid: string | null;
    } | undefined) ?? null : null;
export type Standing = {
    handle: string;
    reason: string;
    source: "assistant" | "manager" | "answer";
    set_by: string;
    updated_at: number;
};
export function standingOf(db: DB, handle: string): Standing | null {
    ensureRetireSchema(db);
    return (db.prepare("SELECT * FROM fleet_checkin_standing WHERE handle=?").get(handle) as Standing | undefined) ?? null;
}
export function setStanding(db: DB, handle: string, reason: string, source: Standing["source"], setBy: string, now = Date.now()): void {
    ensureRetireSchema(db);
    db.prepare(`INSERT INTO fleet_checkin_standing(handle,reason,source,set_by,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(handle) DO UPDATE SET reason=excluded.reason,source=excluded.source,set_by=excluded.set_by,updated_at=excluded.updated_at
    WHERE excluded.source!='answer' OR fleet_checkin_standing.source='answer'`)
        .run(handle, reason.slice(0, 280), source, setBy, now);
}
export function clearStanding(db: DB, handle: string, onlyOwn = false): boolean {
    ensureRetireSchema(db);
    return db.prepare(`DELETE FROM fleet_checkin_standing WHERE handle=?${onlyOwn ? " AND source='answer'" : ""}`).run(handle).changes > 0;
}
export type RetireSkip = {
    handle: string;
    reason: string;
};
export type RetireCandidate = {
    handle: string;
    name: string;
    machine: string;
    harness: string;
    session_uuid: string;
    pane_id: string;
    launch_id: number;
    evidence_message_id: number;
    question_message_id: number;
    delivered: string | null;
    parent: string | null;
};
type Pane = {
    id?: unknown;
    dead?: unknown;
    session_uuid?: unknown;
    harness?: unknown;
    managed?: unknown;
    launch_id?: unknown;
};
function retireKit(db: DB, now: number) {
    const assistant = resident(db);
    const inventories = new Map<string, Pane[] | null>();
    const panes = (machine: string): Pane[] | null => {
        const key = machine.toLowerCase();
        if (!inventories.has(key)) {
            const row = tableExists(db, "tmux_inventory") ? db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
                panes_json: string;
                updated_at: string;
            } | undefined : undefined;
            let list: unknown = null;
            if (row && now - Date.parse(row.updated_at) <= INVENTORY_FRESH_MS)
                try {
                    list = JSON.parse(row.panes_json);
                }
                catch {
                    list = null;
                }
            inventories.set(key, Array.isArray(list) ? list : null);
        }
        return inventories.get(key)!;
    };
    const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
    const resumeJobs = tableExists(db, "device_jobs") ? db.prepare(`SELECT machine,agent_json,agent_session_uuid FROM device_jobs WHERE kind='agent'`).all() as Array<{
        machine: string;
        agent_json: string | null;
        agent_session_uuid: string | null;
    }> : [];
    const jobs = resumeJobs.map(j => {
        try {
            const spec = j.agent_json ? JSON.parse(j.agent_json) : null;
            return { ...j, spec };
        }
        catch {
            return null;
        }
    });
    const resumed = (a: {
        machine: string;
        session_uuid: string;
        display_name: string | null;
        handle: string;
    }) => jobs.some(j => {
        if (!j)
            return true;
        const spec = j.spec;
        if (spec?.mode !== "resume")
            return false;
        if (j.agent_session_uuid && same(j.agent_session_uuid, a.session_uuid))
            return true;
        return same(j.machine, a.machine) && !!spec.agent_name && [a.display_name ?? "", a.handle].some(n => same(n, spec!.agent_name!));
    });
    const lastActivity = db.prepare(`SELECT MAX(s.last_at) last_at FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE lower(m.name)=lower(?) AND lower(s.session_uuid)=lower(?)`);
    const openStop = tableExists(db, "kills") ? db.prepare(`SELECT 1 FROM kills WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?) AND status IN ('pending','claimed') LIMIT 1`) : null;
    const attempts = db.prepare(`SELECT state FROM fleet_checkin_retirements WHERE lower(session_uuid)=lower(?) AND evidence_message_id=? AND state!='dry_run'`);
    const forYou = !tableExists(db, "for_you_questions") ? null : tableExists(db, "for_you_askers")
        ? ((stmt) => ({ get: (handle: string) => stmt.get(handle, handle) }))(db.prepare(`SELECT 1 FROM for_you_questions q WHERE q.state IN ('open','answered')
      AND (q.asker=? OR (q.state='open' AND EXISTS (SELECT 1 FROM for_you_askers f WHERE f.question_id=q.id AND f.asker=?))) LIMIT 1`))
        : db.prepare("SELECT 1 FROM for_you_questions WHERE asker=? AND state IN ('open','answered') LIMIT 1");
    const children = tableExists(db, "launch_parents") ? db.prepare(`SELECT l.status,l.machine,l.harness,p.child_session_uuid FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE (p.handle=? OR lower(p.session_uuid)=lower(?)) AND l.status IN ('pending','claimed','launched')${currentParentFilter(db)}`) : null;
    const mentions = tableExists(db, "ledger_mentions");
    const work = db.prepare(`SELECT 1 FROM ledger_messages m WHERE m.id>? AND m.from_handle NOT IN (?,?)
    AND (m.kind IN ('question','instruction') OR (m.from_handle='human' AND m.kind!='answer') OR m.priority='attention')
    AND (m.to_addr=? OR lower(m.to_addr)=lower(?)${mentions ? " OR EXISTS (SELECT 1 FROM ledger_mentions x WHERE x.message_id=m.id AND x.handle=?)" : ""})
    AND NOT EXISTS (SELECT 1 FROM ledger_messages r WHERE r.reply_to=m.id AND r.from_handle=?) LIMIT 1`);
    const siteownerRecent = db.prepare(`SELECT 1 FROM ledger_messages m WHERE m.from_handle='human' AND m.ts>?
    AND (m.to_addr=? OR lower(m.to_addr)=lower(?)${mentions ? " OR EXISTS (SELECT 1 FROM ledger_mentions x WHERE x.message_id=m.id AND x.handle=?)" : ""}) LIMIT 1`);
    const siteownerViewed = db.prepare("SELECT 1 FROM owner_agent_views WHERE handle=? AND viewed_at>?");
    const wakes = tableExists(db, "wake_requests") ? db.prepare(`SELECT 1 FROM wake_requests w JOIN ledger_messages m ON m.id=w.message_id
    WHERE w.to_handle=? AND w.status IN ('pending','attempting','claimed') AND m.from_handle!=? LIMIT 1`) : null;
    const parentOf = tableExists(db, "launch_parents") ? db.prepare(`SELECT p.kind,p.handle FROM launch_parents p LEFT JOIN launches l ON l.id=p.launch_id
    WHERE lower(p.child_session_uuid)=lower(?)${currentParentFilter(db)} ORDER BY p.launch_id DESC LIMIT 1`) : null;
    const registered = db.prepare("SELECT handle FROM ledger_agents WHERE handle=? AND external=0");
    const bindings = tableExists(db, "autonomy_assignments") && tableExists(db, "autonomy_assignment_bindings")
        ? (db.prepare(`SELECT b.binding_json FROM autonomy_assignments a JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id
      AND b.generation=a.current_generation WHERE a.state NOT IN ('accepted','cancelled')`).all() as {
            binding_json: string;
        }[]).flatMap(r => {
            try {
                const b = JSON.parse(r.binding_json);
                return typeof b?.sessionUuid === "string" ? [{ machineId: b.machineId, sessionUuid: b.sessionUuid.toLowerCase() }] : [];
            }
            catch {
                return [];
            }
        })
        : [];
    const machineId = db.prepare("SELECT id FROM machines WHERE name=? COLLATE NOCASE");
    const autonomyLaunch = tableExists(db, "autonomy_run_launches") ? db.prepare("SELECT 1 FROM autonomy_run_launches WHERE launch_id=?") : null;
    const childBusy = (handle: string, uuid: string): string | null => {
        const kids = (children?.all(handle, uuid) ?? []) as Array<{
            status: string;
            machine: string;
            harness: string;
            child_session_uuid: string | null;
        }>;
        for (const c of kids) {
            if (c.status !== "launched")
                return "child_queued";
            if (!c.child_session_uuid)
                continue;
            const childPanes = panes(c.machine);
            if (!childPanes)
                return "no_fresh_inventory";
            if (childPanes.some(p => p && p.dead !== true && same(p.session_uuid, c.child_session_uuid!)))
                return "child_live";
        }
        return null;
    };
    const parentFor = (handle: string, uuid: string): string | null => {
        const p = parentOf?.get(uuid) as {
            kind: string;
            handle: string | null;
        } | undefined;
        return p?.handle && p.handle !== handle && (p.kind === "agent") && registered.get(p.handle) ? p.handle : assistant?.handle ?? null;
    };
    const autonomyBound = (machine: string, uuid: string): boolean => {
        const mid = (machineId.get(machine) as {
            id: number;
        } | undefined)?.id;
        return bindings.some(b => b.sessionUuid === uuid.toLowerCase() && (b.machineId === undefined || b.machineId === mid));
    };
    return { assistant, panes, same, resumed, lastActivity, openStop, attempts, forYou, mentions, work, siteownerRecent, siteownerViewed, wakes, autonomyLaunch, childBusy, parentFor, autonomyBound };
}
export function retireCandidates(db: DB, options: {
    sender: string | null;
    now: number;
}): {
    ready: RetireCandidate[];
    skipped: RetireSkip[];
} {
    ensureRetireSchema(db);
    const now = options.now, ready: RetireCandidate[] = [], skipped: RetireSkip[] = [];
    if (!tableExists(db, "fleet_checkin_asks"))
        return { ready, skipped };
    const latest = db.prepare(`SELECT k.handle,k.machine,k.harness,k.session_uuid,k.message_id,k.reply_message_id,k.replied_at,k.done
    FROM (SELECT handle,MAX(cycle_id) cycle_id FROM fleet_checkin_asks GROUP BY handle) last
    CROSS JOIN fleet_checkin_asks k ON k.handle=last.handle AND k.cycle_id=last.cycle_id
    WHERE k.verdict='verified' AND k.reply_message_id IS NOT NULL ORDER BY k.handle`).all() as Array<{
        handle: string;
        machine: string;
        harness: string;
        session_uuid: string;
        message_id: number;
        reply_message_id: number;
        replied_at: number;
        done: string | null;
    }>;
    if (!latest.length)
        return { ready, skipped };
    const pinned = pinnedHandles(db);
    const { assistant, panes, same, resumed, lastActivity, openStop, attempts, forYou, mentions, work, siteownerRecent, siteownerViewed, wakes, autonomyLaunch, childBusy, parentFor, autonomyBound } = retireKit(db, now);
    const standing = db.prepare("SELECT 1 FROM fleet_checkin_standing WHERE handle=?");
    const registeredAgent = db.prepare("SELECT handle,display_name,machine,harness,session_uuid,external FROM ledger_agents WHERE handle=?");
    for (const k of latest) {
        const skip = (reason: string) => { skipped.push({ handle: k.handle, reason }); };
        const agent = registeredAgent.get(k.handle) as {
            handle: string;
            display_name: string | null;
            machine: string;
            harness: string;
            session_uuid: string | null;
            external: number;
        } | undefined;
        if (!agent || agent.external || !agent.session_uuid || !UUID.test(agent.session_uuid)) {
            skip("unknown_agent");
            continue;
        }
        if (!same(agent.session_uuid, k.session_uuid) || !same(agent.machine, k.machine)) {
            skip("session_changed");
            continue;
        }
        if (agent.handle === assistant?.handle || (assistant?.session_uuid && same(assistant.session_uuid, agent.session_uuid)) || agent.handle === options.sender) {
            skip("resident");
            continue;
        }
        if (standing.get(agent.handle)) {
            skip("standing");
            continue;
        }
        if (pinned.has(agent.handle)) {
            skip("pinned");
            continue;
        }
        if (resumed({ ...agent, session_uuid: agent.session_uuid })) {
            skip("device_job");
            continue;
        }
        if (autonomyBound(agent.machine, agent.session_uuid)) {
            skip("autonomy");
            continue;
        }
        if (privateAgent(db, agent.handle) || ignoredSession(db, agent.machine, agent.session_uuid)) {
            skip("excluded");
            continue;
        }
        const states = (attempts.all(agent.session_uuid, k.reply_message_id) as {
            state: string;
        }[]).map(r => r.state);
        if (states.includes("requested") || states.includes("retired")) {
            skip("already_requested");
            continue;
        }
        if (states.filter(s => s === "failed").length >= MAX_ATTEMPTS) {
            skip("gave_up");
            continue;
        }
        if (openStop?.get(agent.machine, agent.session_uuid)) {
            skip("stop_pending");
            continue;
        }
        const list = panes(agent.machine);
        if (!list) {
            skip("no_fresh_inventory");
            continue;
        }
        const live = list.filter(p => p && p.dead !== true && same(p.session_uuid, agent.session_uuid!) && (!p.harness || p.harness === agent.harness));
        if (!live.length) {
            skip("not_running");
            continue;
        }
        const pane = live[0];
        if (live.length !== 1 || pane.managed === false || typeof pane.id !== "string" || !/^%\d+$/.test(pane.id) ||
            typeof pane.launch_id !== "number" || !Number.isSafeInteger(pane.launch_id) || pane.launch_id < 1) {
            skip("unmanaged_pane");
            continue;
        }
        if (autonomyLaunch?.get(pane.launch_id)) {
            skip("autonomy");
            continue;
        }
        const last = (lastActivity.get(agent.machine, agent.session_uuid) as {
            last_at: string | null;
        } | undefined)?.last_at;
        const lastMs = last ? Date.parse(last) : NaN;
        if (!Number.isFinite(lastMs)) {
            skip("no_activity_record");
            continue;
        }
        if (lastMs > k.replied_at + REPLY_GRACE_MS) {
            skip("moved_since");
            continue;
        }
        if (now - lastMs < SETTLE_MS) {
            skip("not_settled");
            continue;
        }
        if (forYou?.get(agent.handle)) {
            skip("for_you_open");
            continue;
        }
        const childLive = childBusy(agent.handle, agent.session_uuid);
        if (childLive) {
            skip(childLive);
            continue;
        }
        if (work.get(k.message_id, agent.handle, options.sender ?? "", agent.handle, `session:${agent.session_uuid}`, ...(mentions ? [agent.handle] : []), agent.handle)) {
            skip("pending_work");
            continue;
        }
        if (wakes?.get(agent.handle, options.sender ?? "")) {
            skip("pending_wake");
            continue;
        }
        if (siteownerRecent.get(new Date(now - SITE_OWNER_RECENT_MS).toISOString(), agent.handle, `session:${agent.session_uuid}`, ...(mentions ? [agent.handle] : []))) {
            skip("siteowner_recent");
            continue;
        }
        if (siteownerViewed.get(agent.handle, now - SITE_OWNER_RECENT_MS)) {
            skip("siteowner_viewed");
            continue;
        }
        const parent = parentFor(agent.handle, agent.session_uuid);
        ready.push({ handle: agent.handle, name: agent.display_name?.trim() || agent.handle, machine: agent.machine, harness: agent.harness,
            session_uuid: agent.session_uuid.toLowerCase(), pane_id: pane.id, launch_id: pane.launch_id, evidence_message_id: k.reply_message_id,
            question_message_id: k.message_id, delivered: k.done, parent });
    }
    return { ready, skipped };
}
export type IdleCandidate = {
    handle: string;
    name: string;
    machine: string;
    harness: string;
    session_uuid: string;
    pane_id: string;
    launch_id: number;
    idle_since: number;
    parent: string | null;
};
const pinnedHandles = (db: DB): Set<string> => new Set(tableExists(db, "owner_agent_pins")
    ? (db.prepare("SELECT DISTINCT handle FROM owner_agent_pins").all() as {
        handle: string;
    }[]).map(r => r.handle) : []);
export function idleCandidates(db: DB, options: {
    sender: string | null;
    now: number;
    idleMs: number;
}): {
    ready: IdleCandidate[];
    skipped: RetireSkip[];
} {
    ensureRetireSchema(db);
    const now = options.now, ready: IdleCandidate[] = [], skipped: RetireSkip[] = [];
    if (!tableExists(db, "tmux_inventory"))
        return { ready, skipped };
    const kit = retireKit(db, now);
    const pinned = pinnedHandles(db);
    const machines = (db.prepare("SELECT machine FROM tmux_inventory").all() as {
        machine: string;
    }[]).map(r => r.machine);
    const agentOf = db.prepare(`SELECT handle,display_name,machine,harness,session_uuid,external FROM ledger_agents
    WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?) ORDER BY last_seen DESC LIMIT 1`);
    const attempts = db.prepare(`SELECT state FROM fleet_checkin_retirements WHERE kind='idle' AND lower(session_uuid)=lower(?) AND idle_since=? AND state!='dry_run'`);
    const workSince = db.prepare(`SELECT 1 FROM ledger_messages m WHERE julianday(m.ts)>julianday(?) AND m.from_handle NOT IN (?,?)
    AND (m.kind IN ('question','instruction') OR (m.from_handle='human' AND m.kind!='answer') OR m.priority='attention')
    AND m.id IN (SELECT id FROM ledger_messages WHERE to_addr=? UNION ALL SELECT id FROM ledger_messages WHERE lower(to_addr)=lower(?)
      ${kit.mentions ? " UNION ALL SELECT message_id FROM ledger_mentions WHERE handle=?" : ""})
    AND NOT EXISTS (SELECT 1 FROM ledger_messages r WHERE r.reply_to=m.id AND r.from_handle=?) LIMIT 1`);
    const seen = new Set<string>();
    for (const machine of machines) {
        const list = kit.panes(machine);
        if (!list)
            continue;
        for (const pane of list) {
            if (!pane || pane.dead === true || typeof pane.session_uuid !== "string" || !UUID.test(pane.session_uuid))
                continue;
            const uuid = pane.session_uuid.toLowerCase();
            if (seen.has(`${machine.toLowerCase()}:${uuid}`))
                continue;
            seen.add(`${machine.toLowerCase()}:${uuid}`);
            const agent = agentOf.get(machine, uuid) as {
                handle: string;
                display_name: string | null;
                machine: string;
                harness: string;
                session_uuid: string;
                external: number;
            } | undefined;
            if (!agent || agent.external)
                continue;
            const since = lastRealWork(db, { machine: agent.machine, harness: agent.harness, session_uuid: uuid });
            if (since === null || now - since < options.idleMs)
                continue;
            const skip = (reason: string) => { skipped.push({ handle: agent.handle, reason }); };
            if (agent.handle === kit.assistant?.handle || (kit.assistant?.session_uuid && kit.same(kit.assistant.session_uuid, uuid)) || agent.handle === options.sender) {
                skip("resident");
                continue;
            }
            if (pinned.has(agent.handle)) {
                skip("pinned");
                continue;
            }
            if (!["codex", "claude-code"].includes(agent.harness)) {
                skip("harness");
                continue;
            }
            if (kit.resumed({ ...agent, session_uuid: uuid })) {
                skip("device_job");
                continue;
            }
            if (kit.autonomyBound(agent.machine, uuid)) {
                skip("autonomy");
                continue;
            }
            if (privateAgent(db, agent.handle) || ignoredSession(db, agent.machine, uuid)) {
                skip("excluded");
                continue;
            }
            const states = (attempts.all(uuid, since) as {
                state: string;
            }[]).map(r => r.state);
            if (states.includes("requested") || states.includes("retired")) {
                skip("already_requested");
                continue;
            }
            if (states.filter(st => st === "failed").length >= MAX_ATTEMPTS) {
                skip("gave_up");
                continue;
            }
            if (kit.openStop?.get(agent.machine, uuid)) {
                skip("stop_pending");
                continue;
            }
            const live = list.filter(p => p && p.dead !== true && kit.same(p.session_uuid, uuid) && (!p.harness || p.harness === agent.harness));
            const only = live[0];
            if (live.length !== 1 || only.managed === false || typeof only.id !== "string" || !/^%\d+$/.test(only.id) ||
                typeof only.launch_id !== "number" || !Number.isSafeInteger(only.launch_id) || only.launch_id < 1) {
                skip("unmanaged_pane");
                continue;
            }
            if (kit.autonomyLaunch?.get(only.launch_id)) {
                skip("autonomy");
                continue;
            }
            const last = (kit.lastActivity.get(agent.machine, uuid) as {
                last_at: string | null;
            } | undefined)?.last_at;
            const lastMs = last ? Date.parse(last) : NaN;
            if (!Number.isFinite(lastMs) || now - lastMs < SETTLE_MS) {
                skip("not_settled");
                continue;
            }
            if (kit.forYou?.get(agent.handle)) {
                skip("for_you_open");
                continue;
            }
            const child = kit.childBusy(agent.handle, uuid);
            if (child) {
                skip(child);
                continue;
            }
            if (workSince.get(new Date(since).toISOString(), agent.handle, options.sender ?? "", agent.handle, `session:${uuid}`, ...(kit.mentions ? [agent.handle] : []), agent.handle)) {
                skip("pending_work");
                continue;
            }
            if (kit.wakes?.get(agent.handle, options.sender ?? "")) {
                skip("pending_wake");
                continue;
            }
            if (kit.siteownerRecent.get(new Date(now - SITE_OWNER_RECENT_MS).toISOString(), agent.handle, `session:${uuid}`, ...(kit.mentions ? [agent.handle] : []))) {
                skip("siteowner_recent");
                continue;
            }
            if (kit.siteownerViewed.get(agent.handle, now - SITE_OWNER_RECENT_MS)) {
                skip("siteowner_viewed");
                continue;
            }
            ready.push({ handle: agent.handle, name: agent.display_name?.trim() || agent.handle, machine: agent.machine, harness: agent.harness, session_uuid: uuid,
                pane_id: only.id, launch_id: only.launch_id, idle_since: since, parent: kit.parentFor(agent.handle, uuid) });
        }
    }
    ready.sort((a, b) => a.idle_since - b.idle_since);
    return { ready, skipped };
}
export type RetiredLine = {
    name: string;
    delivered: string | null;
};
export type RetireStepResult = {
    requested: string[];
    dryRun: string[];
    skipped: RetireSkip[];
    confirmed: string[];
    failed: string[];
};
const requestId = (key: string) => {
    const h = createHash("sha256").update("fleet-retire:" + key).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
function settle(db: DB, now: number, sender: string, result: RetireStepResult): void {
    if (!tableExists(db, "kills"))
        return;
    const rows = db.prepare(`SELECT r.id,r.handle,r.session_uuid,r.evidence_message_id,r.idle_since,r.parent_handle,r.kill_id,k.status,k.error,k.cleanup_result_json
    FROM fleet_checkin_retirements r LEFT JOIN kills k ON k.id=r.kill_id WHERE r.state='requested'`).all() as Array<{
        id: number;
        handle: string;
        session_uuid: string;
        evidence_message_id: number;
        idle_since: number | null;
        parent_handle: string | null;
        kill_id: number | null;
        status: string | null;
        error: string | null;
        cleanup_result_json: string | null;
    }>;
    const write = db.prepare("UPDATE fleet_checkin_retirements SET state=?,reason=?,updated_at=? WHERE id=?");
    for (const r of rows) {
        if (r.status === "pending" || r.status === "claimed")
            continue;
        let closed = 0, why: string | null = r.error;
        try {
            const out = r.cleanup_result_json ? JSON.parse(r.cleanup_result_json) : null;
            closed = Number(out?.summary?.closed) || 0;
            why ??= out?.cleanup_outcomes?.find((o: {
                status: string;
            }) => o.status !== "closed")?.reason ?? null;
        }
        catch {
            closed = 0;
        }
        if (r.status === "done" && closed >= 1) {
            write.run("retired", null, now, r.id);
            result.confirmed.push(r.handle);
        }
        else {
            write.run("failed", (why ?? (r.status ? `stop ${r.status}` : "stop missing")).slice(0, 200), now, r.id);
            result.failed.push(r.handle);
            const failures = (db.prepare(`SELECT count(*) n FROM fleet_checkin_retirements WHERE lower(session_uuid)=lower(?) AND evidence_message_id=?
        AND COALESCE(idle_since,0)=? AND state='failed'`).get(r.session_uuid, r.evidence_message_id, r.idle_since ?? 0) as {
                n: number;
            }).n;
            if (failures >= MAX_ATTEMPTS && r.parent_handle && noted(db, r.session_uuid, r.evidence_message_id, r.idle_since)) {
                const name = (db.prepare("SELECT COALESCE(NULLIF(TRIM(display_name),''), handle) n FROM ledger_agents WHERE handle=?").get(r.handle) as {
                    n: string;
                } | undefined)?.n ?? r.handle;
                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'note','message',?,'normal')")
                    .run(sender, r.parent_handle, `Stop update: ${name} (@${r.handle}) has no confirmed stop (${why ?? (r.status ? `stop ${r.status}` : "stop result missing")}). Its current state is unknown; check its device before replacing it. ` +
                    (r.idle_since ? "The check-in will not try again until it works and goes idle again." : "The check-in will not try again for this finish.")).lastInsertRowid);
                recordMessage(db, id, []);
            }
        }
    }
}
const noted = (db: DB, session: string, evidence: number, idleSince: number | null = null) => !!db.prepare(`SELECT 1 FROM fleet_checkin_retirements WHERE lower(session_uuid)=lower(?)
  AND evidence_message_id=? AND COALESCE(idle_since,0)=? AND note_message_id IS NOT NULL LIMIT 1`).get(session, evidence, idleSince ?? 0);
function noteBody(c: RetireCandidate, plainText: (s: string | null, max?: number) => string | null): string {
    const delivered = plainText(c.delivered, 300);
    return `${c.name} (@${c.handle}) finished, and the fleet check-in verified it${delivered ? `: ${delivered}` : "."}${delivered && !/[.!?]$/.test(delivered) ? "." : ""} ` +
        "It is idle with nothing left addressed to it, so a guarded stop is queued. Retirement is not confirmed until its device reports the pane closed. " +
        "The saved conversation stays; ask Resident to revive it if it is needed again.";
}
export function runRetireStep(db: DB, options: {
    config: AutoRetireConfig;
    cycleId: number;
    sender: string;
    now: number;
    plain: (s: string | null, max?: number) => string | null;
}): RetireStepResult {
    ensureRetireSchema(db);
    const result: RetireStepResult = { requested: [], dryRun: [], skipped: [], confirmed: [], failed: [] };
    settle(db, options.now, options.sender, result);
    if (!options.config.enabled)
        return result;
    const { ready, skipped } = retireCandidates(db, { sender: options.sender, now: options.now });
    result.skipped = skipped;
    const dry = options.config.dryRun ?? !db.prepare("SELECT 1 FROM fleet_checkin_retirements WHERE state='dry_run' AND kind='finished' AND cycle_id<? LIMIT 1").get(options.cycleId);
    const now = options.now, at = new Date(now).toISOString();
    for (const c of ready.slice(0, options.config.maxPerCycle)) {
        if (dry) {
            db.prepare(`INSERT INTO fleet_checkin_retirements(cycle_id,handle,machine,harness,session_uuid,evidence_message_id,parent_handle,delivered,state,reason,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'dry_run','dry_run',?,?)`).run(options.cycleId, c.handle, c.machine, c.harness, c.session_uuid, c.evidence_message_id, c.parent, c.delivered, now, now);
            result.dryRun.push(c.handle);
            continue;
        }
        db.transaction(() => {
            let note: number | null = null;
            if (c.parent && !noted(db, c.session_uuid, c.evidence_message_id)) {
                note = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'note','message',?,'normal')")
                    .run(options.sender, c.parent, noteBody(c, options.plain)).lastInsertRowid);
                recordMessage(db, note, []);
            }
            const attempt = (db.prepare("SELECT count(*) n FROM fleet_checkin_retirements WHERE lower(session_uuid)=lower(?) AND evidence_message_id=? AND state!='dry_run'")
                .get(c.session_uuid, c.evidence_message_id) as {
                n: number;
            }).n + 1;
            const target = JSON.stringify({ pane_id: c.pane_id, launch_id: c.launch_id, session_uuid: c.session_uuid, harness: c.harness });
            const kill = Number(db.prepare(`INSERT INTO kills (machine, session_uuid, harness, requested_by, tmux_pane_id, created_at,
          cleanup_request_id, cleanup_hours, cleanup_cutoff, cleanup_expires_at, cleanup_target_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
                .run(c.machine.toLowerCase(), c.session_uuid, c.harness, `fleet-checkin:retire:${c.handle}`, c.pane_id, at, requestId(`${c.session_uuid}:${c.evidence_message_id}:${attempt}`), 1, new Date(now - SETTLE_MS).toISOString(), new Date(now + CLEANUP_TTL_MS).toISOString(), target).lastInsertRowid);
            db.prepare(`INSERT INTO fleet_checkin_retirements(cycle_id,handle,machine,harness,session_uuid,evidence_message_id,parent_handle,delivered,state,kill_id,note_message_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'requested',?,?,?,?)`).run(options.cycleId, c.handle, c.machine, c.harness, c.session_uuid, c.evidence_message_id, c.parent, c.delivered, kill, note, now, now);
        })();
        result.requested.push(c.handle);
    }
    return result;
}
const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const idleDelivered = (c: IdleCandidate) => `No work of its own since ${day(c.idle_since)} (check-in answers aside), not pinned.`;
function idleNote(c: IdleCandidate): string {
    return `${c.name} (@${c.handle}) has done no work of its own since ${day(c.idle_since)} (check-in answers and restart greetings aside) and is not pinned, ` +
        "so a guarded stop is queued. It is not confirmed stopped until its device reports the pane closed. The saved conversation stays: " +
        "a message from Owner revives it, or ask Resident.";
}
export function runIdleRetireStep(db: DB, options: {
    config: IdleRetireConfig;
    cycleId: number;
    sender: string;
    now: number;
}): RetireStepResult {
    ensureRetireSchema(db);
    const result: RetireStepResult = { requested: [], dryRun: [], skipped: [], confirmed: [], failed: [] };
    if (!options.config.enabled)
        return result;
    const { ready, skipped } = idleCandidates(db, { sender: options.sender, now: options.now, idleMs: options.config.days * 86400000 });
    result.skipped = skipped;
    const dry = options.config.dryRun ?? !db.prepare("SELECT 1 FROM fleet_checkin_retirements WHERE state='dry_run' AND kind='idle' AND cycle_id<? LIMIT 1").get(options.cycleId);
    const now = options.now, at = new Date(now).toISOString();
    for (const c of ready.slice(0, options.config.maxPerCycle)) {
        const delivered = idleDelivered(c);
        if (dry) {
            db.prepare(`INSERT INTO fleet_checkin_retirements(cycle_id,handle,machine,harness,session_uuid,evidence_message_id,parent_handle,delivered,state,reason,kind,idle_since,created_at,updated_at)
        VALUES(?,?,?,?,?,0,?,?,'dry_run','dry_run','idle',?,?,?)`).run(options.cycleId, c.handle, c.machine, c.harness, c.session_uuid, c.parent, delivered, c.idle_since, now, now);
            result.dryRun.push(c.handle);
            continue;
        }
        db.transaction(() => {
            let note: number | null = null;
            if (c.parent && !noted(db, c.session_uuid, 0, c.idle_since)) {
                note = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'note','message',?,'normal')")
                    .run(options.sender, c.parent, idleNote(c)).lastInsertRowid);
                recordMessage(db, note, []);
            }
            const attempt = (db.prepare(`SELECT count(*) n FROM fleet_checkin_retirements WHERE kind='idle' AND lower(session_uuid)=lower(?) AND idle_since=? AND state!='dry_run'`)
                .get(c.session_uuid, c.idle_since) as {
                n: number;
            }).n + 1;
            const target = JSON.stringify({ pane_id: c.pane_id, launch_id: c.launch_id, session_uuid: c.session_uuid, harness: c.harness });
            const kill = Number(db.prepare(`INSERT INTO kills (machine, session_uuid, harness, requested_by, tmux_pane_id, created_at,
          cleanup_request_id, cleanup_hours, cleanup_cutoff, cleanup_expires_at, cleanup_target_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
                .run(c.machine.toLowerCase(), c.session_uuid, c.harness, `fleet-checkin:retire:${c.handle}`, c.pane_id, at, requestId(`idle:${c.session_uuid}:${c.idle_since}:${attempt}`), 1, new Date(now - SETTLE_MS).toISOString(), new Date(now + CLEANUP_TTL_MS).toISOString(), target).lastInsertRowid);
            db.prepare(`INSERT INTO fleet_checkin_retirements(cycle_id,handle,machine,harness,session_uuid,evidence_message_id,parent_handle,delivered,state,kind,idle_since,kill_id,note_message_id,created_at,updated_at)
        VALUES(?,?,?,?,?,0,?,?,'requested','idle',?,?,?,?,?)`).run(options.cycleId, c.handle, c.machine, c.harness, c.session_uuid, c.parent, delivered, c.idle_since, kill, note, now, now);
        })();
        result.requested.push(c.handle);
        console.info(`[fleet-checkin] idle retire: @${c.handle} on ${c.machine}, no real work since ${new Date(c.idle_since).toISOString()}; stop requested`);
    }
    if (dry && result.dryRun.length)
        console.info(`[fleet-checkin] idle retire dry run: would stop ${result.dryRun.map(h => "@" + h).join(", ")}`);
    if (skipped.length)
        console.info(`[fleet-checkin] idle retire kept: ${skipped.map(k => `@${k.handle} (${k.reason})`).join(", ")}`);
    return result;
}
export function retiredForDigest(db: DB, cycleId: number, plainText: (s: string | null, max?: number) => string | null): {
    retired: RetiredLine[];
    wouldRetire: RetiredLine[];
} {
    ensureRetireSchema(db);
    const name = `COALESCE((SELECT NULLIF(TRIM(a.display_name),'') FROM ledger_agents a WHERE a.handle=r.handle), r.handle)`;
    const retired = db.prepare(`SELECT r.id, ${name} name, r.delivered FROM fleet_checkin_retirements r WHERE r.state='retired' AND r.reported_cycle_id IS NULL ORDER BY name`).all() as Array<{
        id: number;
        name: string;
        delivered: string | null;
    }>;
    const mark = db.prepare("UPDATE fleet_checkin_retirements SET reported_cycle_id=? WHERE id=?");
    for (const r of retired)
        mark.run(cycleId, r.id);
    const wouldRetire = db.prepare(`SELECT ${name} name, r.delivered FROM fleet_checkin_retirements r WHERE r.state='dry_run' AND r.cycle_id=? ORDER BY name`).all(cycleId) as Array<{
        name: string;
        delivered: string | null;
    }>;
    return { retired: retired.map(r => ({ name: r.name, delivered: plainText(r.delivered, 400) })), wouldRetire: wouldRetire.map(r => ({ name: r.name, delivered: plainText(r.delivered, 400) })) };
}
export function retirementsView(db: DB, limit = 50) {
    ensureRetireSchema(db);
    return (db.prepare("SELECT * FROM fleet_checkin_retirements ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(limit, 200))) as Array<Record<string, any>>)
        .map(r => ({ id: r.id, cycleId: r.cycle_id, handle: r.handle, machine: r.machine, state: r.state, reason: r.reason, parent: r.parent_handle,
        killId: r.kill_id, noteId: r.note_message_id, at: new Date(r.created_at).toISOString(), reportedInCycle: r.reported_cycle_id }));
}
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function mountRetire(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, policy: {
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
} = { ownDevices: () => [], systemSenders: () => [] }): void {
    ensureRetireSchema(db);
    app.get("/api/v1/ledger/checkins/standing", c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        return c.json({ standing: db.prepare("SELECT * FROM fleet_checkin_standing ORDER BY handle").all() });
    });
    app.get("/api/v1/ledger/checkins/retirements", c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        const limit = Number(c.req.query("limit") ?? 50);
        return c.json({ retirements: retirementsView(db, Number.isSafeInteger(limit) ? limit : 50) });
    });
    app.put("/api/v1/ledger/checkins/standing", async (c) => {
        let b: any = null;
        try {
            b = await c.req.json();
        }
        catch {
            b = null;
        }
        const assistantNow = () => {
            const who = auth(c), session = c.req.header("x-earmark-resident-session"), binding = residentBinding(db);
            return who.ok && who.machine && binding && (b?.from == null || b.from === binding.handle)
                && (b?.session == null || b.session === binding.sessionUuid) && residentSessionBound(db, who.machine, session, (machine, uuid) => ignoredSession(db, machine, uuid)).ok
                ? { kind: "resident" as const, machine: who.machine, handle: binding.handle, session: binding.sessionUuid, harness: binding.harness } : null;
        };
        const assistant = assistantNow();
        const resolved = assistant ? null : resolveTrustedInternalActor(db, auth(c), policy.ownDevices(), { from: b?.from, session: b?.session }, policy.systemSenders());
        const actor = assistant ?? (resolved?.ok ? resolved.actor : null);
        if (!actor)
            return c.json({ error: "Standing duty requires a bound resident or trusted internal actor.", reason: resolved && !resolved.ok ? resolved.reason : "unauthorized" }, 403);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(k => !["handle", "standing", "reason", "from", "session"].includes(k)))
            return c.json({ error: "Supply only handle, standing, reason, from and session." }, 400);
        const handle = typeof b.handle === "string" ? b.handle.toLowerCase() : "";
        if (!HANDLE.test(handle) || typeof b.standing !== "boolean")
            return c.json({ error: "Supply handle and standing (true or false), with a reason when true." }, 400);
        const reason = typeof b.reason === "string" ? b.reason.trim() : "";
        if (reason.length > 280 || (b.standing && !reason))
            return c.json({ error: "Give a reason of up to 280 characters." }, 400);
        return db.transaction(() => {
            const current = actor.kind === "internal"
                ? recheckTrustedInternalActor(db, () => auth(c), policy.ownDevices, actor, policy.systemSenders)
                : { ok: JSON.stringify(assistantNow()) === JSON.stringify(actor) };
            if (!current.ok)
                return c.json({ error: "Standing editor authorization changed." }, 403);
            if (!db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND external=0").get(handle))
                return c.json({ error: "unknown agent" }, 404);
            const setBy = actor.kind === "internal" ? `agent:${actor.handle}:${actor.session}` : `resident:${actor.session}`;
            const source = actor.kind === "internal" ? "manager" : "assistant", now = Date.now();
            const cleared = b.standing ? false : clearStanding(db, handle);
            if (b.standing)
                setStanding(db, handle, reason, source, setBy, now);
            db.prepare(`INSERT INTO fleet_checkin_standing_edits(handle,standing,reason,source,set_by,actor_json,updated_at) VALUES(?,?,?,?,?,?,?)`)
                .run(handle, b.standing ? 1 : 0, reason || null, source, setBy, JSON.stringify(actor), now);
            return c.json(b.standing ? { ok: true, handle, standing: true, reason } : { ok: true, handle, standing: false, cleared });
        })();
    });
}
