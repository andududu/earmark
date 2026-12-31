import { sameJobHandleSuccessor } from "./job-launch-identity.js";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { ensureLaunchParentSchema, observeLaunchChildren } from "./launch-parents.js";
import { canForceReviveSql } from "./revival.js";
import { recordMessage } from "./team-space.js";
export function ensureHandleRebindSchema(db: DB): void {
    ensureLaunchParentSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS ledger_agent_rebinds (
    id INTEGER PRIMARY KEY, handle TEXT NOT NULL, machine TEXT NOT NULL,
    old_session_uuid TEXT NOT NULL, new_session_uuid TEXT NOT NULL, actor TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
    const columns = new Set((db.prepare("PRAGMA table_info(ledger_agent_rebinds)").all() as {
        name: string;
    }[]).map(c => c.name));
    for (const [name, type] of [["kind", "TEXT"], ["old_last_at", "TEXT"], ["note_message_id", "INTEGER"]])
        if (!columns.has(name))
            db.exec(`ALTER TABLE ledger_agent_rebinds ADD COLUMN ${name} ${type}`);
}
export function carryHandleCursor(db: DB, session: string, sources: string[], floor = 0): void {
    for (const source of sources) {
        db.prepare(`INSERT OR IGNORE INTO ledger_inbox_protocol(consumer,machine,enabled)
      SELECT ?,machine,enabled FROM ledger_inbox_protocol WHERE consumer=?`).run(`session:${session}`, source);
        db.prepare("INSERT OR IGNORE INTO ledger_deliveries(consumer,message_id) SELECT ?,message_id FROM ledger_deliveries WHERE consumer=?")
            .run(`session:${session}`, source);
    }
    db.prepare("UPDATE ledger_cursors SET last_id=? WHERE consumer=? OR substr(consumer,1,?)=?")
        .run(floor, `session:${session}`, `session:${session}:`.length, `session:${session}:`);
    db.prepare("INSERT OR IGNORE INTO ledger_cursors(consumer,last_id) VALUES (?,?)").run(`session:${session}`, floor);
}
export type RebindRefusal = "invalid_request" | "other_device" | "resident" | "predecessor" | "session_taken" | "session_unrecorded" | "old_session_live" | "closure_unconfirmed" | "not_revivable" | "pending_offers" | "protected_agent" | "recently_active" | "successor_not_live";
export class HandleRebindError extends Error {
    constructor(message: string, readonly reason: RebindRefusal = "invalid_request", readonly claimableAt: string | null = null) { super(message); }
}
export const STALE_HANDLE_MS = 24 * 3600000;
export const STALE_REPLAY_WINDOW_MS = 24 * 3600000;
export type RebindKind = "switch" | "parent" | "job" | "stale" | "override";
export type RebindOutcome = {
    kind: RebindKind;
    handle: string;
    machine: string;
    old_session_uuid: string;
    new_session_uuid: string;
    old_last_at: string | null;
    note_message_ids: number[];
    replay_floor_id: number;
    older_unread: number;
};
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hasColumn = (db: DB, table: string, column: string) => tableExists(db, table) &&
    (db.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
    }[]).some(c => c.name === column);
export function protectedHolder(db: DB, old: {
    handle: string;
    machine: string;
    session_uuid: string;
    display_name?: string | null;
}, switching = false): string | null {
    const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
    if (!switching && tableExists(db, "fleet_checkin_standing")) {
        const standing = db.prepare("SELECT reason FROM fleet_checkin_standing WHERE handle=?").get(old.handle) as {
            reason: string;
        } | undefined;
        if (standing)
            return `it is marked standing ("${standing.reason}")`;
    }
    if (hasColumn(db, "device_jobs", "agent_json")) {
        const jobs = db.prepare("SELECT name,machine,agent_json,agent_session_uuid FROM device_jobs WHERE kind='agent'").all() as {
            name: string;
            machine: string;
            agent_json: string | null;
            agent_session_uuid: string | null;
        }[];
        for (const j of jobs) {
            let spec: {
                mode?: string;
                agent_name?: string;
            } | null = null;
            try {
                spec = j.agent_json ? JSON.parse(j.agent_json) : null;
            }
            catch {
                return `device job "${j.name}" cannot be read, so it may resume that session`;
            }
            if (spec?.mode !== "resume")
                continue;
            if ((j.agent_session_uuid && same(j.agent_session_uuid, old.session_uuid)) ||
                (same(j.machine, old.machine) && !!spec.agent_name && [old.display_name ?? "", old.handle].some(n => same(n, spec!.agent_name!))))
                return `device job "${j.name}" resumes that session`;
        }
    }
    if (tableExists(db, "autonomy_assignments") && tableExists(db, "autonomy_assignment_bindings")) {
        const bound = (db.prepare(`SELECT b.binding_json FROM autonomy_assignments a JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id
      AND b.generation=a.current_generation WHERE a.state NOT IN ('accepted','cancelled')`).all() as {
            binding_json: string;
        }[]).some(r => {
            try {
                return same(JSON.parse(r.binding_json)?.sessionUuid, old.session_uuid);
            }
            catch {
                return false;
            }
        });
        if (bound)
            return "an open autonomy assignment is bound to that session";
    }
    return null;
}
export function rebindHandle(db: DB, handle: string, session: unknown, harness: unknown, actor: string, machine?: string, options: {
    override?: boolean;
    now?: number;
    switchId?: number;
    requireJob?: boolean;
} = {}): RebindOutcome {
    const now = options.now ?? Date.now();
    const fail = (message: string, reason: RebindRefusal, claimableAt: string | null = null): never => {
        console.warn(`[handle-rebind] refused @${handle} -> ${typeof session === "string" ? session : "?"} by ${actor}: ${reason}${claimableAt ? ` (claimable from ${claimableAt})` : ""}`);
        throw new HandleRebindError(message, reason, claimableAt);
    };
    if (typeof session !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(session) ||
        !["codex", "claude-code", "openclaw"].includes(String(harness)) && !(options.switchId && harness === "antigravity"))
        fail("Use the new session UUID and harness.", "invalid_request");
    const target = session as string;
    const previous = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Record<string, any> | undefined;
    if (!previous?.session_uuid || !previous.machine || previous.external || (machine && previous.machine !== machine))
        fail("The handle must belong to a session on the same device. A handle never moves between devices: the machine token is the device's identity, and sends and inbox reads are checked against it.", "other_device");
    const old = previous!;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() &&
        db.prepare("SELECT 1 FROM resident_profile WHERE handle=?").get(handle))
        fail("Use the resident binding path for Resident.", "resident");
    if (old.session_uuid === target || db.prepare("SELECT 1 FROM ledger_agent_rebinds WHERE handle=? AND old_session_uuid=?").get(handle, target))
        fail("A predecessor cannot reclaim this handle.", "predecessor");
    if (ignoredSession(db, old.machine, target) || db.prepare("SELECT 1 FROM ledger_agents WHERE machine=? AND session_uuid=? AND handle!=?").get(old.machine, target, handle))
        fail("The new session is excluded or already has a handle.", "session_taken");
    if (!db.prepare(`SELECT 1 FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE m.name=? AND s.session_uuid=? AND s.harness=?`).get(old.machine, target, harness))
        fail("The new session must be recorded on the same device with that harness.", "session_unrecorded");
    observeLaunchChildren(db);
    const parent = db.prepare(`SELECT p.session_uuid FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid=? AND l.machine=? AND l.harness=? AND l.status='launched' ORDER BY l.id DESC LIMIT 1`)
        .get(target, old.machine, harness) as {
        session_uuid: string | null;
    } | undefined;
    if (options.switchId && !db.prepare(`SELECT 1 FROM model_switches s JOIN launches l ON l.id=s.launch_id
    JOIN launch_parents p ON p.launch_id=l.id WHERE s.id=? AND s.status='reviving' AND s.handle=?
    AND s.machine=? AND s.session_uuid=? AND s.target_harness=? AND l.status='launched'
    AND l.machine=s.machine AND l.harness=s.target_harness AND l.resume_uuid IS NULL AND p.child_session_uuid=?`)
        .get(options.switchId, handle, old.machine, old.session_uuid, harness, target))
        fail("Unconfirmed switch child.", "successor_not_live");
    const proof: RebindKind | null = options.switchId ? "switch" : parent?.session_uuid === old.session_uuid ? "parent"
        : sameJobHandleSuccessor(db, old.machine, old.session_uuid, old.harness, target, String(harness)) ? "job" : null;
    if (options.requireJob && proof !== "job")
        fail("The scheduled launch could not confirm this successor.", "successor_not_live");
    const saved = db.prepare(`SELECT s.* FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE m.name=? AND s.session_uuid=? AND s.harness=?`).get(old.machine, old.session_uuid, old.harness) as Record<string, any> | undefined;
    const inventory = db.prepare("SELECT * FROM tmux_inventory WHERE machine=?").get(old.machine) as Record<string, any> | undefined;
    let panes: any;
    try {
        panes = JSON.parse(inventory?.panes_json ?? "null");
    }
    catch { }
    const laterLaunchOwns = (p: any): boolean => {
        if (typeof p.id !== "string" || !Number.isSafeInteger(p.launch_id) || typeof p.session_uuid !== "string"
            || p.session_uuid === old.session_uuid)
            return false;
        const l = db.prepare(`SELECT l.created_at FROM launches l JOIN launch_parents lp ON lp.launch_id=l.id
      WHERE l.id=? AND l.machine=? AND l.status='launched' AND l.tmux_pane_id=? AND lp.child_session_uuid=?`)
            .get(p.launch_id, old.machine, p.id, p.session_uuid) as {
            created_at: string;
        } | undefined;
        const started = Date.parse(l?.created_at ?? ""), lastWrote = Date.parse(saved?.last_at ?? "");
        return Number.isFinite(started) && Number.isFinite(lastWrote) && started > lastWrote;
    };
    const freshLaunchPane = (p: any): boolean => {
        if (typeof p.id !== "string" || !Number.isSafeInteger(p.launch_id) || (p.session_uuid ?? "") !== "")
            return false;
        const l = db.prepare(`SELECT created_at FROM launches WHERE id=? AND machine=? AND tmux_pane_id=?
      AND resume_uuid IS NULL AND resume_session_id IS NULL AND reuse_pane_json IS NULL`).get(p.launch_id, old.machine, p.id) as {
            created_at: string;
        } | undefined;
        const started = Date.parse(l?.created_at ?? ""), lastWrote = Date.parse(saved?.last_at ?? "");
        return Number.isFinite(started) && Number.isFinite(lastWrote) && started > lastWrote;
    };
    const resumedLaunchOwns = (p: any): boolean => {
        if (typeof p.id !== "string" || !Number.isSafeInteger(p.launch_id) || typeof p.session_uuid !== "string"
            || !p.session_uuid || p.session_uuid === old.session_uuid)
            return false;
        const l = db.prepare(`SELECT l.created_at,l.status,l.done_at,l.tmux_target,l.harness,l.reuse_pane_json IS NULL AS new_pane,
        s.last_at AS wrote,s.tmux_target AS recorded_target,s.harness AS recorded_harness
      FROM launches l JOIN machines m ON m.name=l.machine
      JOIN sessions s ON s.machine_id=m.id AND s.session_uuid=l.resume_uuid
      WHERE l.id=? AND l.machine=? AND l.tmux_pane_id=? AND l.resume_uuid=?`)
            .get(p.launch_id, old.machine, p.id, p.session_uuid) as {
            created_at: string;
            status: string;
            done_at: string | null;
            tmux_target: string | null;
            harness: string;
            new_pane: number;
            wrote: string | null;
            recorded_target: string | null;
            recorded_harness: string;
        } | undefined;
        const started = Date.parse(l?.created_at ?? ""), lastWrote = Date.parse(saved?.last_at ?? "");
        if (!l || !(started > lastWrote))
            return false;
        if (l.status === "launched")
            return true;
        if (proof !== "job" || l.status !== "failed" || !l.new_pane || !p.id ||
            p.managed !== true || p.dead !== false || p.harness !== l.harness || l.recorded_harness !== l.harness ||
            p.target !== l.tmux_target || l.recorded_target !== p.target)
            return false;
        const failed = Date.parse(l.done_at ?? ""), wrote = Date.parse(l.wrote ?? "");
        return started <= failed && failed < wrote && wrote <= Date.parse(inventory?.updated_at ?? "");
    };
    const liveOld = (p: any) => (p.session_uuid === old.session_uuid || (!!saved?.tmux_target && p.target === saved.tmux_target && p.session_uuid !== target && !laterLaunchOwns(p) && !resumedLaunchOwns(p) && !freshLaunchPane(p)))
        && p.dead !== true && p.dead !== 1;
    const lastWrote: string | null = saved?.last_at ?? null;
    const fresh = !!inventory && Date.parse(inventory.updated_at) > now - 90000;
    const readable = Array.isArray(panes) && !panes.some((p: any) => !p || typeof p !== "object");
    if (fresh && readable && panes.some(liveOld))
        fail(`@${handle} is bound to session ${old.session_uuid}, which is live in a pane on ${old.machine}. ` +
            "A handle never moves away from a live session; reuse your own identity or choose another handle.", "old_session_live");
    if (!saved || !fresh || !readable || !(inventory!.updated_at >= saved.last_at) || !saved.tmux_target)
        fail(`The old session is live or its terminal closure cannot be confirmed by a fresh device report from ${old.machine}` +
            (!saved ? " (the old session is not recorded)." : !saved.tmux_target ? " (it never reported a tmux target)." : !inventory ? " (no pane report yet)." : ".") +
            " Retry once the device reports again.", "closure_unconfirmed");
    const revival = db.prepare(`SELECT ${canForceReviveSql()} ok FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.id=?`)
        .get(saved!.id) as {
        ok: number;
    };
    if (!revival.ok)
        fail("The old session is not safe to revive.", "not_revivable");
    let kind: RebindKind = proof ?? "stale";
    if (!proof) {
        const why = protectedHolder(db, { handle, machine: old.machine, session_uuid: old.session_uuid, display_name: old.display_name });
        if (why)
            fail(`@${handle} is bound to session ${old.session_uuid} and is protected: ${why}. Its handle never moves on absence; ask Resident to rebind it.`, "protected_agent");
        const last = Date.parse(lastWrote ?? "");
        const claimable = Number.isFinite(last) ? new Date(last + STALE_HANDLE_MS).toISOString() : null;
        if (options.override)
            kind = "override";
        else if (!claimable || Date.parse(claimable) > now)
            fail(`@${handle} is bound to session ${old.session_uuid} on ${old.machine}, which last wrote at ${lastWrote ?? "an unknown time"} and has no live pane now. ` +
                "The new session's launch does not name that session as parent and is not a later run of the same named job, so the handle moves only after 24 h of absence: " +
                `register again from ${claimable ?? "(unknown)"} on ${old.machine}. Resident or Owner can move it sooner (POST /api/v1/ledger/agents/${handle}/rebind with "override_absence": true).`, "recently_active", claimable);
        else if (!panes.some((p: any) => p.session_uuid === target && p.dead !== true && p.dead !== 1))
            fail(`The new session ${target} must be live in a pane in ${old.machine}'s latest report to take over @${handle}.`, "successor_not_live");
    }
    if (db.prepare("SELECT 1 FROM ledger_inbox_offers WHERE consumer IN (?,?) AND acknowledged_at IS NULL").get(`handle:${handle}`, `session:${target}`))
        fail("Acknowledge pending offers for the handle and new session before rebinding them.", "pending_offers");
    const stale = kind === "stale" || kind === "override";
    const floor = stale ? (db.prepare("SELECT COALESCE(MAX(id),0) id FROM ledger_messages WHERE ts < ?")
        .get(new Date(now - STALE_REPLAY_WINDOW_MS).toISOString()) as {
        id: number;
    }).id : 0;
    const olderUnread = stale ? (db.prepare(`SELECT COUNT(*) n FROM ledger_messages m WHERE m.id<=? AND m.to_addr IN (?,?) AND m.from_handle!=?
    AND NOT EXISTS (SELECT 1 FROM ledger_deliveries d WHERE d.message_id=m.id AND d.consumer IN (?,?,?))`)
        .get(floor, handle, `session:${old.session_uuid}`, handle, `session:${old.session_uuid}`, `handle:${handle}`, `session:${target}`) as {
        n: number;
    }).n : 0;
    carryHandleCursor(db, target, [`session:${old.session_uuid}`, `handle:${handle}`], floor);
    if (kind === "switch") {
        const source = "session:" + old.session_uuid;
        db.prepare(`INSERT INTO ledger_cursors(consumer,last_id)
      SELECT ? || substr(consumer,?),last_id FROM ledger_cursors WHERE consumer=? OR (consumer>? AND consumer<?)
      ON CONFLICT(consumer) DO UPDATE SET last_id=excluded.last_id`)
            .run("session:" + target, source.length + 1, source, source + ":", source + ";");
    }
    db.prepare("UPDATE ledger_agents SET session_uuid=?,harness=?,last_seen=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE handle=?")
        .run(target, harness, handle);
    const rebindId = Number(db.prepare("INSERT INTO ledger_agent_rebinds(handle,machine,old_session_uuid,new_session_uuid,actor,kind,old_last_at) VALUES (?,?,?,?,?,?,?)")
        .run(handle, old.machine, old.session_uuid, target, actor, kind, lastWrote).lastInsertRowid);
    const notes = stale ? postTakeoverNotes(db, { handle, machine: old.machine, oldSession: old.session_uuid, newSession: target, lastWrote, actor, kind, olderUnread, floor }) : [];
    if (notes.length)
        db.prepare("UPDATE ledger_agent_rebinds SET note_message_id=? WHERE id=?").run(notes[0], rebindId);
    console.log(`[handle-rebind] @${handle} on ${old.machine}: ${old.session_uuid} -> ${target} (${kind}, by ${actor}` +
        `${stale ? `; old session last wrote ${lastWrote}; replay from message ${floor + 1}; ${olderUnread} older unread to the handle` : ""})`);
    return { kind, handle, machine: old.machine, old_session_uuid: old.session_uuid, new_session_uuid: target, old_last_at: lastWrote,
        note_message_ids: notes, replay_floor_id: floor, older_unread: olderUnread };
}
function postTakeoverNotes(db: DB, t: {
    handle: string;
    machine: string;
    oldSession: string;
    newSession: string;
    lastWrote: string | null;
    actor: string;
    kind: RebindKind;
    olderUnread: number;
    floor: number;
}): number[] {
    db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run();
    const how = t.kind === "override" ? `moved by ${t.actor} before 24 h of absence` : "it had been absent over 24 h with no live pane";
    const body = `Handle @${t.handle} moved from session ${t.oldSession} (absent since ${t.lastWrote ?? "unknown"}) to session ${t.newSession} on ${t.machine}: ${how}. ` +
        "The old binding stays in the rebind history, and the old conversation can still be revived." +
        (t.olderUnread ? ` ${t.olderUnread} older message${t.olderUnread === 1 ? "" : "s"} to @${t.handle} (up to message ${t.floor}) were not replayed into the inbox: GET /api/v1/ledger/messages?to=${t.handle}.` : "");
    const assistant = tableExists(db, "resident_profile")
        ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string | null;
        } | undefined)?.handle ?? null : null;
    const ids: number[] = [];
    for (const to of [t.handle, ...(assistant && assistant !== t.handle ? [assistant] : [])]) {
        const id = Number(db.prepare("INSERT INTO ledger_messages (from_handle, to_addr, kind, body) VALUES ('earmark', ?, 'note', ?)").run(to, body).lastInsertRowid);
        recordMessage(db, id, []);
        ids.push(id);
    }
    return ids;
}
