import type { DB } from "./db.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { canReviveSql, lastLaunch } from "./revival.js";
import { currentParentFilter } from "./launch-parents.js";
import { recordRevivePlacement } from "./managed-rooms.js";
import { harnessRefusal } from "./harness-fleet.js";
import { ignoresPath } from "./ignore.js";
import { fableSpentFallback } from "./claude-model-policy.js";
import { googleMode } from "./antigravity-launch.js";
import { lastLaunchSystemPrompt, NEEDS_ATTENTION } from "./model-switch.js";
import { privateReviveTarget, type PrivateTargetRow } from "./runtime-api.js";
import { ANTIGRAVITY_LAUNCH_MODEL, antigravityEffort, CLAUDE_LAUNCH_EFFORT, CLAUDE_LAUNCH_MODEL, LAUNCH_PRESETS, launchExecutor, systemPromptExecutor, validEffort } from "./launch-defaults.js";
export const OWNER_REVIVE_PREFIX = "owner-dm-revive:";
const RETIRE_PREFIX = "fleet-checkin:retire:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type OwnerReviveTarget = {
    to_handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
    message_id: number;
};
export type OwnerReviveResult = {
    revived: true;
    launch_id: number;
    reused: boolean;
    note_id: number | null;
    parent: string | null;
} | {
    revived: false;
    reason: string;
} | {
    wait: string;
} | null;
export type DownCause = {
    kind: "retired" | "stopped" | "ended" | "gone";
    kill: number | null;
    killAt?: string | null;
};
export function ensureOwnerReviveSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_dm_revives (
    message_id INTEGER NOT NULL, to_handle TEXT NOT NULL, machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL,
    kill_id INTEGER NOT NULL, launch_id INTEGER NOT NULL, parent_handle TEXT, note_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY(to_handle, message_id))`);
}
const has = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function ownerReviveWoke(db: DB, launchId: number, error: unknown, pane: unknown, target: unknown): boolean {
    if (error !== `${NEEDS_ATTENTION} attach to finish startup. Last screen: (no dialog or composer frame recognised)` ||
        typeof pane !== "string" || !/^%\d+$/.test(pane) || typeof target !== "string" || !target || !has(db, "owner_dm_revives"))
        return false;
    return !!db.prepare(`SELECT 1 FROM launches l
    JOIN owner_dm_revives d ON d.launch_id=l.id AND l.requested_by=? || d.message_id
      AND d.machine=l.machine AND d.harness=l.harness AND d.session_uuid=l.resume_uuid
    JOIN wake_requests r ON r.message_id=d.message_id AND r.to_handle=d.to_handle AND r.from_handle='human'
      AND r.machine=d.machine AND r.harness=d.harness AND r.session_uuid=d.session_uuid
    JOIN runtime_wakes w ON w.machine=r.machine AND w.wake_id=r.wake_id AND w.launch_id=l.id
      AND w.pane_id=r.pane_id AND w.harness=r.harness AND w.session_uuid=r.session_uuid
    JOIN tmux_inventory i ON i.machine=l.machine, json_each(i.panes_json) p
    WHERE l.id=? AND r.pane_id=? AND r.kind IS NULL AND r.status='submitted' AND r.attempted_at>=l.received_at
      AND w.submitted_at IS NOT NULL AND w.status IN ('running','completed')
      AND i.updated_at>=r.attempted_at AND i.updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')
      AND p.value->>'id'=r.pane_id AND p.value->>'target'=? AND p.value->>'launch_id'=l.id
      AND p.value->>'session_uuid'=l.resume_uuid AND p.value->>'harness'=l.harness
      AND p.value->>'managed'=1 AND p.value->>'dead'=0 LIMIT 1`).get(OWNER_REVIVE_PREFIX, launchId, pane, target);
}
export function autoRetireStop(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): {
    id: number;
    done_at: string;
} | null {
    const last = db.prepare(`SELECT id,requested_by,done_at FROM kills WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?)
      AND (harness=? OR harness IS NULL) AND status='done' AND done_at IS NOT NULL ORDER BY done_at DESC, id DESC LIMIT 1`)
        .get(target.machine, target.session_uuid, target.harness) as {
        id: number;
        requested_by: string | null;
        done_at: string;
    } | undefined;
    if (!last || !String(last.requested_by ?? "").startsWith(RETIRE_PREFIX))
        return null;
    if (db.prepare(`SELECT 1 FROM launches WHERE lower(machine)=lower(?) AND harness=? AND lower(resume_uuid)=lower(?)
      AND status='launched' AND created_at>? LIMIT 1`).get(target.machine, target.harness, target.session_uuid, last.done_at))
        return null;
    return { id: last.id, done_at: last.done_at };
}
export function busyWith(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): string | null {
    if (db.prepare(`SELECT 1 FROM kills WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?) AND (harness=? OR harness IS NULL)
      AND status IN ('pending','claimed') LIMIT 1`).get(target.machine, target.session_uuid, target.harness))
        return "a stop for it is still in progress";
    if (has(db, "model_switches") && db.prepare(`SELECT 1 FROM model_switches WHERE lower(machine)=lower(?) AND harness=? AND lower(session_uuid)=lower(?)
      AND status IN ('queued','stopping','reviving','launched') LIMIT 1`).get(target.machine, target.harness, target.session_uuid))
        return "a model switch is restarting it";
    return null;
}
export function downCause(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): DownCause {
    const requestedAt = (id: number) => (db.prepare("SELECT created_at FROM kills WHERE id=?").get(id) as {
        created_at: string | null;
    } | undefined)?.created_at ?? null;
    const retired = autoRetireStop(db, target);
    if (retired)
        return { kind: "retired", kill: retired.id, killAt: requestedAt(retired.id) };
    const last = db.prepare(`SELECT id,done_at FROM kills WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?)
      AND (harness=? OR harness IS NULL) AND status='done' AND done_at IS NOT NULL ORDER BY done_at DESC, id DESC LIMIT 1`)
        .get(target.machine, target.session_uuid, target.harness) as {
        id: number;
        done_at: string;
    } | undefined;
    if (last && !db.prepare(`SELECT 1 FROM launches WHERE lower(machine)=lower(?) AND harness=? AND lower(resume_uuid)=lower(?)
      AND status='launched' AND created_at>? LIMIT 1`).get(target.machine, target.harness, target.session_uuid, last.done_at))
        return { kind: "stopped", kill: last.id, killAt: requestedAt(last.id) };
    if (has(db, "session_normal_endings") && db.prepare("SELECT 1 FROM session_normal_endings WHERE lower(machine)=lower(?) AND harness=? AND lower(session_uuid)=lower(?)")
        .get(target.machine, target.harness, target.session_uuid))
        return { kind: "ended", kill: null };
    return { kind: "gone", kill: null };
}
const AFTER: Record<DownCause["kind"], {
    you: string;
    it: string;
}> = {
    retired: { you: "after the fleet check-in retired you", it: "after the fleet check-in retired it" },
    stopped: { you: "after your session was stopped", it: "after its session was stopped" },
    ended: { you: "after your session ended", it: "after its session ended" },
    gone: { you: "while your session was not running", it: "while it was not running" },
};
function parentOf(db: DB, target: OwnerReviveTarget, killId: number | null, resident: string | null): string | null {
    const retired = killId !== null && has(db, "fleet_checkin_retirements") ? (db.prepare(`SELECT parent_handle FROM fleet_checkin_retirements
    WHERE kill_id=? ORDER BY updated_at DESC LIMIT 1`).get(killId) as {
        parent_handle: string | null;
    } | undefined)?.parent_handle : null;
    const launched = !retired && has(db, "launch_parents") ? (db.prepare(`SELECT p.handle FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE lower(p.child_session_uuid)=lower(?) AND lower(l.machine)=lower(?) AND l.harness=? AND p.kind='agent'${currentParentFilter(db)}
    ORDER BY p.launch_id DESC LIMIT 1`).get(target.session_uuid, target.machine, target.harness) as {
        handle: string | null;
    } | undefined)?.handle : null;
    const parent = retired ?? launched ?? null;
    const registered = parent && parent !== target.to_handle &&
        db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND external=0").get(parent);
    return registered ? parent : resident;
}
function settings(db: DB, machine: string, harness: string, uuid: string) {
    const before = lastLaunch(db, machine, harness, uuid);
    const preset = (model: string | null | undefined) => !!model && LAUNCH_PRESETS.some(p => p.harness === harness && p.model === model);
    let model: string | null, effort: string | null, fallbackFrom: string | null = null;
    if (harness === "antigravity") {
        model = before?.model && antigravityEffort(before.model) !== null ? before.model : ANTIGRAVITY_LAUNCH_MODEL;
        effort = antigravityEffort(model);
    }
    else if (harness === "claude-code") {
        model = preset(before?.model) ? before!.model : CLAUDE_LAUNCH_MODEL;
        effort = before?.reasoning_effort && validEffort(harness, before.reasoning_effort) ? before.reasoning_effort : CLAUDE_LAUNCH_EFFORT;
        const spent = fableSpentFallback(db, machine, model, CLAUDE_LAUNCH_MODEL);
        if (spent) {
            fallbackFrom = model;
            model = spent.model;
        }
    }
    else {
        model = preset(before?.model) ? before!.model : null;
        effort = before?.reasoning_effort && validEffort(harness, before.reasoning_effort) ? before.reasoning_effort : null;
    }
    return { model, effort, fallbackFrom, launchMode: harness === "antigravity" ? googleMode(before?.launch_mode) : null };
}
export function ownerPrompt(messageId: number, cause: DownCause["kind"] = "retired"): string {
    return `Owner messaged you ${AFTER[cause].you} (message #${messageId}). Read it in your inbox, answer them and do what they ask.`;
}
export function reviveForOwner(db: DB, target: OwnerReviveTarget, options: {
    ownDevices: readonly string[];
    resident: string | null;
}): OwnerReviveResult {
    const message = db.prepare("SELECT from_handle,ts FROM ledger_messages WHERE id=?").get(target.message_id) as {
        from_handle: string;
        ts: string;
    } | undefined;
    if (message?.from_handle !== "human")
        return null;
    ensureOwnerReviveSchema(db);
    const log = (outcome: string) => console.error(`earmark owner-dm-revive: @${target.to_handle} ${target.machine} ${target.harness} ${target.session_uuid} message #${target.message_id}: ${outcome}`);
    const busy = busyWith(db, target);
    if (busy) {
        log(`waiting (${busy}); a later report decides`);
        return { wait: busy };
    }
    const stop = downCause(db, target);
    if ((stop.kind === "stopped" || stop.kind === "retired") && stop.killAt && Date.parse(message.ts) <= Date.parse(stop.killAt)) {
        log(`not revived: message predates the ${stop.kind === "retired" ? "retire" : "stop"} (kill #${stop.kill})`);
        return null;
    }
    const refuse = (reason: string): OwnerReviveResult => { log(`not revived (${reason})`); return { revived: false, reason }; };
    const row = db.prepare(`SELECT s.*,m.name machine,COALESCE(la.display_name,la.handle) agent_name,${canReviveSql()} can_revive FROM sessions s
      JOIN machines m ON m.id=s.machine_id
      LEFT JOIN ledger_agents la ON la.session_uuid=s.session_uuid AND la.machine=m.name AND (la.harness=s.harness OR la.harness IS NULL)
    WHERE lower(m.name)=lower(?) AND s.harness=? AND lower(s.session_uuid)=lower(?) ORDER BY s.last_at DESC LIMIT 1`)
        .get(target.machine, target.harness, target.session_uuid) as (PrivateTargetRow & Record<string, any>) | undefined;
    if (!row)
        return refuse("no recorded session");
    if (!["codex", "claude-code", "antigravity"].includes(row.harness))
        return refuse(`${row.harness} cannot be revived`);
    if (!UUID.test(row.session_uuid))
        return refuse("the saved session has no resumable UUID");
    if (has(db, "resident_profile") && db.prepare("SELECT 1 FROM resident_profile WHERE machine=? AND harness=? AND lower(session_uuid)=lower(?)")
        .get(row.machine, row.harness, row.session_uuid))
        return refuse("it is Resident's own session");
    if (!options.ownDevices.some(m => m.toLowerCase() === String(row.machine).toLowerCase()))
        return refuse("its device is not one of Owner's own");
    if (!db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash IS NOT NULL").get(row.machine))
        return refuse("its device needs to reconnect to Earmark");
    if (!row.cwd || ignoresPath(db, row.machine, row.cwd) || privateReviveTarget(db, row))
        return refuse("its folder is missing, excluded or private");
    const pending = db.prepare("SELECT id FROM launches WHERE resume_session_id=? AND status IN ('pending','claimed') ORDER BY id DESC LIMIT 1")
        .get(row.id) as {
        id: number;
    } | undefined;
    const receipt = (launchId: number, parent: string | null, noteId: number | null) => db.prepare(`INSERT OR IGNORE INTO owner_dm_revives
    (message_id,to_handle,machine,harness,session_uuid,kill_id,launch_id,parent_handle,note_id) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(target.message_id, target.to_handle, row.machine, row.harness, row.session_uuid, stop.kill ?? 0, launchId, parent, noteId);
    if (pending) {
        const parent = (db.prepare("SELECT parent_handle FROM owner_dm_revives WHERE launch_id=? LIMIT 1").get(pending.id) as {
            parent_handle: string | null;
        } | undefined)?.parent_handle ?? null;
        receipt(pending.id, parent, null);
        log(`revive #${pending.id} already queued; this message rides on it`);
        return { revived: true, launch_id: pending.id, reused: true, note_id: null, parent };
    }
    if (!row.can_revive)
        return refuse("the hub still sees it active");
    const { model, effort, fallbackFrom, launchMode } = settings(db, row.machine, row.harness, row.session_uuid);
    const tooOld = harnessRefusal(db, row.machine, row.harness, model);
    if (tooOld)
        return refuse(tooOld.error);
    const systemPrompt = row.harness === "antigravity" ? null : lastLaunchSystemPrompt(db, row.machine, row.harness, row.session_uuid, row.started_at ?? null);
    const launchId = Number(db.prepare(`INSERT INTO launches(machine,harness,cwd,prompt,requested_by,resume_session_id,resume_uuid,agent_name,no_prompt,
      executor_version,force_revive,model,reasoning_effort,system_prompt,launch_mode,fallback_from) VALUES (?,?,?,?,?,?,?,?,0,?,0,?,?,?,?,?)`)
        .run(row.machine, row.harness, row.cwd, ownerPrompt(target.message_id, stop.kind), `${OWNER_REVIVE_PREFIX}${target.message_id}`, row.id, row.session_uuid, row.agent_name || row.title || row.harness, Math.max(launchExecutor(row.harness, effort, 2, launchMode, true), systemPromptExecutor(systemPrompt)), model, effort, systemPrompt, launchMode, fallbackFrom).lastInsertRowid);
    recordRevivePlacement(db, launchId, { machine: row.machine, harness: row.harness, sessionUuid: row.session_uuid });
    const parent = parentOf(db, target, stop.kill, options.resident);
    let noteId: number | null = null;
    if (parent) {
        const agent = db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?").get(target.to_handle) as {
            display_name?: string;
        } | undefined;
        const who = `@${target.to_handle}${agent?.display_name ? ` (${agent.display_name})` : ""} on ${row.machine}`;
        const how = [model ? `model ${model}${fallbackFrom ? ` while ${fallbackFrom}'s limit is spent` : ""}` : "its saved model", effort ? `effort ${effort}` : null].filter(Boolean).join(", ");
        noteId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')`)
            .run(parent, `Owner messaged ${who} (#${target.message_id}) ${AFTER[stop.kind].it}, so Earmark revived it to answer them: ` +
            `revive #${launchId} (${how}). Its prompt points at their message, which stays in its inbox.`).lastInsertRowid);
        recordMessage(db, noteId, []);
        queuePlatformWake(db, noteId, parent);
    }
    receipt(launchId, parent, noteId);
    log(`revive #${launchId} queued (${stop.kind}; model ${model ?? "saved"}, effort ${effort ?? "saved"}${fallbackFrom ? `, ${fallbackFrom} limit spent` : ""}); parent ${parent ? `@${parent} noted` : "none"}`);
    return { revived: true, launch_id: launchId, reused: false, note_id: noteId, parent };
}
