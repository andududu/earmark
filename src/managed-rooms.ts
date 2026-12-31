import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { AUTONOMY_ACTIONS, AutonomyError, AutonomyStore, type AutonomyAction, type AutonomyAssignment } from "./autonomy-store.js";
import { ignoredFolders } from "./ignore.js";
import { CLEANUP_TTL_MS } from "./inactive-kills.js";
import { canonicalMachine } from "./machines.js";
export const ROOM_HQ = "earmark-hq";
export const ROOM_SUBAGENTS = "earmark-subagents";
export const ROOM_NAME = /^earmark-[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ROOM_KEY = /^(?:hq|subagents|parent:[a-z0-9]+(?:-[a-z0-9]+)*@[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
export const MANAGED_ROOMS_EXECUTOR = 10;
export const GRACE_MINUTES_MIN = 30, GRACE_MINUTES_MAX = 7 * 24 * 60;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TERMINAL = new Set(["accepted", "cancelled"]);
const MAX_DEPTH = 16;
export type PlacementRequest = {
    parentAssignmentId: string;
    parentGeneration: number;
    parentSessionUuid?: string;
    childActions?: AutonomyAction[];
    enroll?: "parent";
} | {
    policy: "hq";
};
export type Placement = {
    policy: "hq" | "parent" | "shared-subagents";
    room: string;
    roomKey: string;
    parentAssignmentId: string | null;
    parentGeneration: number | null;
    parentHandle: string | null;
    fallback: "handle_unregistered" | "handle_rebound" | "handle_not_room_safe" | "handle_reserved" | null;
    unproven: string[];
};
export type PlacementCaller = {
    machine: string | null;
};
export class PlacementError extends Error {
    constructor(readonly code: string, readonly status: 400 | 403 | 409, message: string) { super(message); }
}
export function roomHandle(handle: string): string | null {
    if (handle.length > 40 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(handle))
        return null;
    return handle;
}
export function reservedRoomHandle(handle: string): boolean {
    return ["hq", "subagents", "resident", "assistant", "web"].includes(handle) || handle.startsWith("web-") || /^\d/.test(handle);
}
export function parsePlacement(value: unknown): PlacementRequest {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new PlacementError("invalid_placement", 400, "placement must be an object.");
    const keys = Object.keys(value).sort().join(",");
    const v = value as Record<string, unknown>;
    if (keys === "policy" && v.policy === "hq")
        return { policy: "hq" };
    const parentKeys = Object.keys(value).every(k => ["parentAssignmentId", "parentGeneration", "parentSessionUuid", "childActions", "enroll"].includes(k));
    if (v.enroll !== undefined && (v.enroll !== "parent" || v.childActions !== undefined))
        throw new PlacementError("invalid_placement", 400, 'enroll is "parent" (the parent enrolls the child through the autonomy API) and excludes childActions.');
    const validActions = v.childActions === undefined || Array.isArray(v.childActions) && v.childActions.length <= AUTONOMY_ACTIONS.length &&
        v.childActions.every(a => AUTONOMY_ACTIONS.includes(a as AutonomyAction)) && new Set(v.childActions).size === v.childActions.length;
    if (parentKeys && typeof v.parentAssignmentId === "string" && UUID.test(v.parentAssignmentId) &&
        Number.isSafeInteger(v.parentGeneration) && (v.parentGeneration as number) >= 1 && validActions &&
        (v.parentSessionUuid === undefined || typeof v.parentSessionUuid === "string" && UUID.test(v.parentSessionUuid)))
        return { parentAssignmentId: v.parentAssignmentId, parentGeneration: v.parentGeneration as number,
            ...(v.parentSessionUuid === undefined ? {} : { parentSessionUuid: v.parentSessionUuid as string }),
            ...(v.childActions === undefined ? {} : { childActions: [...(v.childActions as AutonomyAction[])].sort() }),
            ...(v.enroll === undefined ? {} : { enroll: "parent" as const }) };
    throw new PlacementError("invalid_placement", 400, 'placement is {"parentAssignmentId":"<uuid>","parentGeneration":<n>,"parentSessionUuid":"<your session uuid>"} for a worker, or {"policy":"hq"} from the owner dashboard.');
}
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function resolvePlacement(db: DB, request: PlacementRequest, caller: PlacementCaller): Placement {
    if ("policy" in request) {
        if (caller.machine !== null)
            throw new PlacementError("hq_requires_owner", 403, "Only the owner dashboard can place a new top-level agent in earmark-hq.");
        return { policy: "hq", room: ROOM_HQ, roomKey: "hq", parentAssignmentId: null, parentGeneration: null, parentHandle: null, fallback: null, unproven: [] };
    }
    if (!hasTable(db, "autonomy_assignments"))
        throw new PlacementError("hierarchy_unavailable", 409, "The assignment hierarchy is unavailable; no parent placement was made.");
    const store = new AutonomyStore(db);
    const parent = store.getAssignment(request.parentAssignmentId);
    if (!parent)
        throw new PlacementError("parent_not_found", 409, "The parent assignment does not exist.");
    if (parent.generation !== request.parentGeneration)
        throw new PlacementError("stale_parent_generation", 409, "The parent assignment was rebound since this launch was prepared; use its current generation.");
    const effective = store.currentScope(parent.assignmentId, parent.generation);
    if (!effective.allowed)
        throw new PlacementError("parent_fenced", 409, `The parent assignment is fenced (${effective.reason}).`);
    if (caller.machine !== null) {
        const machine = db.prepare("SELECT id FROM machines WHERE name=? COLLATE NOCASE").get(caller.machine) as {
            id: number;
        } | undefined;
        if (!machine || machine.id !== parent.binding.machineId)
            throw new PlacementError("parent_machine_mismatch", 403, "Queue a worker from the device its parent assignment is bound to.");
        if (request.parentSessionUuid !== parent.binding.sessionUuid)
            throw new PlacementError("parent_session_mismatch", 403, "A worker is queued by its parent: send placement.parentSessionUuid with the parent's own session UUID.");
    }
    return parentRoom(db, parent, caller.machine === null ? [] : ["caller_is_parent_session"]);
}
function parentRoom(db: DB, parent: AutonomyAssignment, unproven: string[]): Placement {
    const handle = parent.binding.handle;
    const base = { parentAssignmentId: parent.assignmentId, parentGeneration: parent.generation, parentHandle: handle, unproven };
    const shared = (fallback: NonNullable<Placement["fallback"]>): Placement => ({ policy: "shared-subagents", room: ROOM_SUBAGENTS, roomKey: "subagents", ...base, fallback });
    const registered = hasTable(db, "ledger_agents")
        ? db.prepare("SELECT session_uuid FROM ledger_agents WHERE handle=?").get(handle) as {
            session_uuid: string | null;
        } | undefined : undefined;
    if (!registered)
        return shared("handle_unregistered");
    if (registered.session_uuid !== parent.binding.sessionUuid)
        return shared("handle_rebound");
    if (!roomHandle(handle))
        return shared("handle_not_room_safe");
    if (reservedRoomHandle(handle))
        return shared("handle_reserved");
    return { policy: "parent", room: `earmark-${handle}`, roomKey: `parent:${handle}@${parent.assignmentId}`, ...base, fallback: null };
}
export function ensureManagedRoomsSchema(db: DB): void {
    for (const column of ["placement_json TEXT", "room TEXT", "room_key TEXT", "request_id TEXT", "request_hash TEXT", "placement_status TEXT"])
        try {
            db.exec(`ALTER TABLE launches ADD COLUMN ${column}`);
        }
        catch { }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_launches_request_id ON launches(request_id) WHERE request_id IS NOT NULL");
    for (const column of ["cleanup_mode TEXT", "cleanup_grace_minutes INTEGER"])
        try {
            db.exec(`ALTER TABLE kills ADD COLUMN ${column}`);
        }
        catch { }
    db.exec(`CREATE TABLE IF NOT EXISTS managed_cleanup_holds (
    id INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL,
    reason TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, released_by TEXT, released_at TEXT
  ); CREATE INDEX IF NOT EXISTS idx_managed_cleanup_holds ON managed_cleanup_holds(machine,session_uuid,released_at)`);
    db.exec(`CREATE TABLE IF NOT EXISTS managed_room_children (
    launch_id INTEGER PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('pending','bound','failed','unknown')), reason TEXT NOT NULL,
    parent_assignment_id TEXT NOT NULL, assignment_id TEXT, session_uuid TEXT, handle TEXT, updated_at TEXT NOT NULL
  )`);
    try {
        db.exec("ALTER TABLE managed_room_children ADD COLUMN unproven_json TEXT NOT NULL DEFAULT '[]'");
    }
    catch { }
}
export function launchRequestHash(fields: {
    caller: string | null;
    machine: string;
    harness: string;
    cwd: string | null;
    prompt: string;
    noPrompt: boolean;
    model: unknown;
    effort: unknown;
    name: string;
    placement: PlacementRequest;
    mode?: unknown;
}): string {
    return createHash("sha256").update(JSON.stringify([fields.caller, fields.machine, fields.harness, fields.cwd, fields.prompt, fields.noPrompt,
        fields.model ?? null, fields.effort ?? null, fields.name, fields.placement, ...(fields.mode != null ? [fields.mode] : [])])).digest("hex");
}
export type PlacedLaunch = {
    requestId: string;
    requestHash: string;
    request: PlacementRequest;
    caller: string | null;
    placement: Placement;
    replay: {
        id: number;
        agent_name: string;
        status: string;
    } | null;
};
export function preparePlacedLaunch(b: Record<string, any>, caller: PlacementCaller, db: DB, fields: {
    machine: string;
    harness: string;
    cwd: string | null;
    prompt: string;
    noPrompt: boolean;
}): PlacedLaunch {
    const request = parsePlacement(b.placement);
    if (typeof b.request_id !== "string" || !UUID.test(b.request_id.toLowerCase()))
        throw new PlacementError("request_id_required", 400, "A placed launch needs a unique request_id UUID so a retry cannot start a second agent.");
    if (b.reuse_pane !== undefined && b.reuse_pane !== null)
        throw new PlacementError("invalid_placement", 400, "A reused pane keeps its own room; omit placement.");
    if (b.incognito === true || b.resume_uuid !== undefined)
        throw new PlacementError("invalid_placement", 400, "Placement applies to fresh launches only.");
    if ("parentAssignmentId" in request && request.childActions && caller.machine !== null)
        throw new PlacementError("child_scope_requires_proof", 403, "Only the owner or a hub producer can request a wider child scope; a device caller gets the default.");
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 60) : "";
    const requestHash = launchRequestHash({ ...fields, caller: caller.machine, model: b.model, effort: b.reasoning_effort, name, placement: request, mode: b.mode });
    const partial = { requestId: b.request_id.toLowerCase(), request, caller: caller.machine, requestHash };
    const replay = replayPlacedLaunch(db, partial);
    if (replay)
        return { ...partial, replay, placement: null as unknown as Placement };
    return { ...partial, replay: null, placement: resolvePlacement(db, request, caller) };
}
export function replayPlacedLaunch(db: DB, placed: Pick<PlacedLaunch, "requestId" | "requestHash">): {
    id: number;
    agent_name: string;
    status: string;
} | null {
    const old = db.prepare("SELECT id,agent_name,status,request_hash FROM launches WHERE request_id=?").get(placed.requestId) as {
        id: number;
        agent_name: string;
        status: string;
        request_hash: string;
    } | undefined;
    if (!old)
        return null;
    if (old.request_hash !== placed.requestHash)
        throw new PlacementError("request_id_conflict", 409, "That request_id was already used for a different launch.");
    return { id: old.id, agent_name: old.agent_name, status: old.status };
}
export function recordPlacedLaunch(db: DB, id: number, placed: PlacedLaunch): void {
    db.prepare(`UPDATE launches SET placement_json=?,room=?,room_key=?,request_id=?,request_hash=?,executor_version=MAX(executor_version,?) WHERE id=?`)
        .run(JSON.stringify({ request: placed.request, caller: placed.caller }), placed.placement.room, placed.placement.roomKey, placed.requestId, placed.requestHash, MANAGED_ROOMS_EXECUTOR, id);
}
export function placeHubLaunch(db: DB, launchId: number, parent: {
    assignmentId: string;
    generation: number;
    childActions?: AutonomyAction[];
}): Placement {
    const request = parsePlacement({ parentAssignmentId: parent.assignmentId, parentGeneration: parent.generation,
        ...(parent.childActions ? { childActions: parent.childActions } : {}) }) as {
        parentAssignmentId: string;
        parentGeneration: number;
    };
    const placement = resolvePlacement(db, request, { machine: null });
    const changed = db.prepare(`UPDATE launches SET placement_json=?,room=?,room_key=?,placement_status='placed',executor_version=MAX(executor_version,?)
    WHERE id=? AND status='pending' AND placement_json IS NULL`).run(JSON.stringify({ request, caller: null }), placement.room, placement.roomKey, MANAGED_ROOMS_EXECUTOR, launchId);
    if (changed.changes !== 1)
        throw new PlacementError("launch_not_placeable", 409, "Only a pending, unplaced launch can be placed.");
    return placement;
}
export function revalidatePlacedClaims<T extends Record<string, any>>(db: DB, rows: T[]): T[] {
    return rows.filter(row => {
        if (!row.placement_json)
            return true;
        let placement: Placement;
        try {
            const stored = JSON.parse(row.placement_json);
            if (stored?.revive) {
                const r = stored.revive, current = resolveRevivePlacement(db, { machine: r.machine, harness: r.harness, sessionUuid: r.sessionUuid });
                const same = current.placement && current.placement.assignmentId === r.assignmentId && current.placement.generation === r.generation;
                if (!same) {
                    db.prepare("UPDATE launches SET room=NULL,room_key=NULL,placement_status=? WHERE id=?").run(`room_dropped: ${current.reason ?? "assignment_changed"}`, row.id);
                    Object.assign(row, { room: null, room_key: null });
                    return true;
                }
                placement = current.placement!.placement;
            }
            else {
                if (!stored || typeof stored !== "object" || !("caller" in stored) || (stored.caller !== null && typeof stored.caller !== "string"))
                    throw new Error("bad record");
                placement = resolvePlacement(db, parsePlacement(stored.request), { machine: stored.caller });
            }
        }
        catch (error) {
            const reason = error instanceof PlacementError ? error.message : "Placement could not be verified.";
            db.prepare("UPDATE launches SET status='failed',error=?,done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'")
                .run(`Not started: ${reason}`.slice(0, 500), row.id);
            return false;
        }
        if (placement.room !== row.room || placement.roomKey !== row.room_key) {
            db.prepare("UPDATE launches SET room=?,room_key=? WHERE id=?").run(placement.room, placement.roomKey, row.id);
            Object.assign(row, { room: placement.room, room_key: placement.roomKey });
        }
        return true;
    });
}
export type RevivePlacement = {
    assignmentId: string;
    generation: number;
    placement: Placement;
};
export function resolveRevivePlacement(db: DB, ref: {
    machine: string;
    harness: string;
    sessionUuid: string;
}): {
    placement: RevivePlacement | null;
    reason: string | null;
} {
    const none = (reason: string) => ({ placement: null, reason });
    if (!hasTable(db, "autonomy_assignments"))
        return none("hierarchy_unavailable");
    const m = db.prepare("SELECT id FROM machines WHERE name=? COLLATE NOCASE").get(ref.machine) as {
        id: number;
    } | undefined;
    if (!m || !UUID.test(ref.sessionUuid))
        return none("unassigned");
    const open = (db.prepare(`SELECT a.assignment_id,b.binding_json FROM autonomy_assignments a
    JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id AND b.generation=a.current_generation
    WHERE a.state NOT IN ('accepted','cancelled')`).all() as {
        assignment_id: string;
        binding_json: string;
    }[]).filter(row => {
        try {
            const b = JSON.parse(row.binding_json);
            return b.machineId === m.id && b.harness === ref.harness && b.sessionUuid === ref.sessionUuid;
        }
        catch {
            return false;
        }
    });
    if (!open.length)
        return none("unassigned");
    if (open.length > 1)
        return none("ambiguous_assignment");
    const store = new AutonomyStore(db), assignment = store.getAssignment(open[0].assignment_id)!;
    const effective = store.currentScope(assignment.assignmentId, assignment.generation);
    if (!effective.allowed)
        return none(`assignment_fenced: ${effective.reason}`);
    const placement: Placement = assignment.parentAssignmentId === null
        ? { policy: "hq", room: ROOM_HQ, roomKey: "hq", parentAssignmentId: null, parentGeneration: null, parentHandle: null, fallback: null, unproven: [] }
        : parentRoom(db, store.getAssignment(assignment.parentAssignmentId)!, []);
    return { placement: { assignmentId: assignment.assignmentId, generation: assignment.generation, placement }, reason: null };
}
export function recordRevivePlacement(db: DB, launchId: number, ref: {
    machine: string;
    harness: string;
    sessionUuid: string;
}): string | null {
    const { placement, reason } = resolveRevivePlacement(db, ref);
    if (!placement) {
        db.prepare("UPDATE launches SET placement_status=? WHERE id=?").run(`legacy: ${reason}`, launchId);
        return null;
    }
    db.prepare("UPDATE launches SET placement_json=?,room=?,room_key=?,placement_status='placed' WHERE id=?")
        .run(JSON.stringify({ revive: { assignmentId: placement.assignmentId, generation: placement.generation, ...ref }, caller: null }), placement.placement.room, placement.placement.roomKey, launchId);
    return placement.placement.room;
}
export const CHILD_RECONCILE_WINDOW_MS = 24 * 3600000;
export const CHILD_ACTIONS: AutonomyAction[] = ["goal:read", "hierarchy:read", "task:read", "task:write"];
export type ChildOutcome = {
    launch_id: number;
    state: "pending" | "bound" | "failed" | "unknown";
    reason: string;
    assignment_id: string | null;
    session_uuid: string | null;
    handle: string | null;
    unproven: string[];
};
export function reconcilePlacedChildren(db: DB, now = Date.now()): ChildOutcome[] {
    if (!hasTable(db, "autonomy_assignments"))
        return [];
    const rows = db.prepare(`SELECT l.id,l.machine,l.harness,l.status,l.tmux_pane_id,l.done_at,l.placement_json FROM launches l
    WHERE l.placement_json IS NOT NULL AND json_extract(l.placement_json,'$.request.parentAssignmentId') IS NOT NULL
      AND l.status IN ('launched','failed')
      AND NOT EXISTS (SELECT 1 FROM managed_room_children c WHERE c.launch_id=l.id AND c.state<>'pending')
    ORDER BY l.id LIMIT 50`).all() as {
        id: number;
        machine: string;
        harness: string;
        status: string;
        tmux_pane_id: string | null;
        done_at: string | null;
        placement_json: string;
    }[];
    const store = new AutonomyStore(db), out: ChildOutcome[] = [];
    const write = db.prepare(`INSERT INTO managed_room_children(launch_id,state,reason,parent_assignment_id,assignment_id,session_uuid,handle,updated_at,unproven_json)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(launch_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,assignment_id=excluded.assignment_id,
    session_uuid=excluded.session_uuid,handle=excluded.handle,updated_at=excluded.updated_at,unproven_json=excluded.unproven_json WHERE managed_room_children.state='pending'`);
    for (const l of rows) {
        try {
            const stored = JSON.parse(l.placement_json) as {
                request: {
                    parentAssignmentId: string;
                    parentGeneration: number;
                    childActions?: AutonomyAction[];
                    enroll?: "parent";
                };
                caller: string | null;
            };
            const request = stored.request;
            const unproven = stored.caller === null ? [] : ["caller_is_parent_session"];
            const record = (state: ChildOutcome["state"], reason: string, assignmentId: string | null = null, sessionUuid: string | null = null, handle: string | null = null) => {
                write.run(l.id, state, reason, request.parentAssignmentId, assignmentId, sessionUuid, handle, new Date(now).toISOString(), JSON.stringify(unproven));
                out.push({ launch_id: l.id, state, reason, assignment_id: assignmentId, session_uuid: sessionUuid, handle, unproven });
            };
            if (l.status === "failed") {
                record("failed", "launch_failed");
                continue;
            }
            const expired = !Number.isFinite(Date.parse(l.done_at ?? "")) || Date.parse(l.done_at!) < now - CHILD_RECONCILE_WINDOW_MS;
            const wait = (reason: string, sessionUuid: string | null = null) => record(expired ? "unknown" : "pending", reason, null, sessionUuid);
            const machine = db.prepare("SELECT id FROM machines WHERE name=? COLLATE NOCASE").get(l.machine) as {
                id: number;
            } | undefined;
            const inventory = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(l.machine) as {
                panes_json: string;
            } | undefined;
            let panes: any[] = [];
            try {
                panes = inventory ? JSON.parse(inventory.panes_json) : [];
            }
            catch { }
            const uuids = [...new Set(panes.filter(p => p && p.launch_id === l.id && p.id === l.tmux_pane_id && p.harness === l.harness && p.managed !== false &&
                    typeof p.session_uuid === "string" && UUID.test(p.session_uuid)).map(p => p.session_uuid as string))];
            if (!machine || !l.tmux_pane_id) {
                record("unknown", "launch_target_unknown");
                continue;
            }
            if (uuids.length > 1) {
                record("unknown", "ambiguous_native_session");
                continue;
            }
            if (!uuids.length) {
                wait("native_session_unobserved");
                continue;
            }
            const sessionUuid = uuids[0];
            const registered = db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? AND (machine IS NULL OR machine=? COLLATE NOCASE)").all(sessionUuid, l.machine) as {
                handle: string;
            }[];
            if (registered.length > 1) {
                record("unknown", "ambiguous_registration", null, sessionUuid);
                continue;
            }
            if (!registered.length) {
                wait("awaiting_registration", sessionUuid);
                continue;
            }
            const handle = registered[0].handle;
            const existing = (db.prepare(`SELECT a.assignment_id,b.parent_assignment_id,b.binding_json FROM autonomy_assignments a
      JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id AND b.generation=a.current_generation`).all() as {
                assignment_id: string;
                parent_assignment_id: string | null;
                binding_json: string;
            }[]).filter(row => {
                try {
                    const b = JSON.parse(row.binding_json);
                    return b.machineId === machine.id && b.harness === l.harness && b.sessionUuid === sessionUuid;
                }
                catch {
                    return false;
                }
            });
            if (existing.length) {
                const mine = existing.filter(row => row.parent_assignment_id === request.parentAssignmentId);
                if (mine.length === 1 && existing.length === 1)
                    record("bound", "already_bound", mine[0].assignment_id, sessionUuid, handle);
                else
                    record("unknown", "session_bound_elsewhere", null, sessionUuid, handle);
                continue;
            }
            if (request.enroll === "parent") {
                wait("awaiting_parent_enrollment", sessionUuid);
                continue;
            }
            const parent = store.getAssignment(request.parentAssignmentId);
            if (!parent) {
                record("failed", "parent_not_found", null, sessionUuid, handle);
                continue;
            }
            if (parent.generation !== request.parentGeneration) {
                record("failed", "stale_parent_generation", null, sessionUuid, handle);
                continue;
            }
            if (request.childActions && stored.caller !== null) {
                record("failed", "child_scope_requires_proof", null, sessionUuid, handle);
                continue;
            }
            const actions = request.childActions ?? parent.scope.actions.filter(a => CHILD_ACTIONS.includes(a));
            if (request.childActions && !request.childActions.every(a => parent.scope.actions.includes(a))) {
                record("failed", "requested_scope_exceeds_parent", null, sessionUuid, handle);
                continue;
            }
            try {
                db.transaction(() => {
                    const child = store.createAssignment({ kind: "assignment", assignmentId: parent.assignmentId, generation: parent.generation }, {
                        schemaVersion: 1, goalId: parent.goalId, parentAssignmentId: parent.assignmentId, parentGeneration: parent.generation,
                        binding: { handle, machineId: machine.id, harness: l.harness as "codex" | "claude-code", sessionUuid },
                        scope: { actions, resources: [], sessions: [] }, taskChannel: parent.taskChannel
                    });
                    if (db.prepare("SELECT 1 FROM ledger_channels WHERE slug=?").get(parent.taskChannel.slug))
                        db.prepare("INSERT OR IGNORE INTO ledger_channel_members(channel,handle) VALUES(?,?)").run(parent.taskChannel.slug, handle);
                    record("bound", "bound", child.assignmentId, sessionUuid, handle);
                })();
            }
            catch (error) {
                if (!(error instanceof AutonomyError))
                    throw error;
                const reason = error.code === "forbidden" ? "delegation_not_granted" : error.code === "fenced" ? "parent_fenced" : `assignment_${error.code}`;
                record("failed", reason, null, sessionUuid, handle);
            }
        }
        catch (error) {
            console.error(`[rooms] reconcile launch #${l.id}:`, error instanceof Error ? error.message.slice(0, 160) : "failed");
        }
    }
    return out;
}
export type CompletedSession = {
    session_uuid: string;
    harness: string;
    assignment_id: string;
    generation: number;
    state: string;
    terminal_at: string;
};
export type HeldSession = {
    session_uuid: string;
    harness: string;
    assignment_id: string;
    reason: string;
};
export function completedSessions(db: DB, machine: string, graceMinutes: number, now = Date.now()): {
    eligible: CompletedSession[];
    held: HeldSession[];
} {
    const eligible: CompletedSession[] = [], held: HeldSession[] = [];
    const m = db.prepare("SELECT id FROM machines WHERE name=? COLLATE NOCASE").get(machine) as {
        id: number;
    } | undefined;
    if (!m || !hasTable(db, "autonomy_assignments") || !hasTable(db, "autonomy_assignment_events"))
        return { eligible, held };
    type Row = {
        assignment_id: string;
        goal_id: string;
        state: string;
        generation: number;
        revision: number;
        parent_assignment_id: string | null;
        binding_json: string;
    };
    const rows = db.prepare(`SELECT a.assignment_id,a.goal_id,a.state,a.current_generation generation,a.current_revision revision,
      b.parent_assignment_id,b.binding_json FROM autonomy_assignments a
    JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id AND b.generation=a.current_generation`).all() as Row[];
    const byId = new Map(rows.map(row => [row.assignment_id, row]));
    const bindingOf = (row: Row) => { try {
        return JSON.parse(row.binding_json) as {
            machineId: number;
            harness: string;
            sessionUuid: string;
        };
    }
    catch {
        return null;
    } };
    const sessionKey = (b: {
        machineId: number;
        harness: string;
        sessionUuid: string;
    }) => `${b.machineId}|${b.harness}|${b.sessionUuid}`;
    const openBySession = new Set<string>(), openChildren = new Set<string>();
    for (const row of rows) {
        if (TERMINAL.has(row.state))
            continue;
        const b = bindingOf(row);
        if (b)
            openBySession.add(sessionKey(b));
        if (row.parent_assignment_id)
            openChildren.add(row.parent_assignment_id);
    }
    const goals = new Map((db.prepare(`SELECT g.goal_id,r.state FROM autonomy_goals g JOIN autonomy_goal_revisions r
    ON r.goal_id=g.goal_id AND r.revision=g.current_revision`).all() as {
        goal_id: string;
        state: string;
    }[]).map(r => [r.goal_id, r.state]));
    const local = (rows: {
        harness: string;
        session_uuid: string;
    }[]) => new Set(rows.map(r => `${r.harness}|${r.session_uuid}`));
    const holds = local(db.prepare(`SELECT harness,session_uuid FROM managed_cleanup_holds WHERE machine=? COLLATE NOCASE AND released_at IS NULL`).all(machine) as any[]);
    const resumes = local(db.prepare(`SELECT harness,resume_uuid session_uuid FROM launches
    WHERE machine=? COLLATE NOCASE AND resume_uuid IS NOT NULL AND status IN ('pending','claimed')`).all(machine) as any[]);
    const wakeCutoff = new Date(now - graceMinutes * 60000).toISOString();
    const wakes = hasTable(db, "wake_requests") ? local(db.prepare(`SELECT harness,session_uuid FROM wake_requests
    WHERE machine=? COLLATE NOCASE AND (status IN ('pending','attempting','checking') OR (status='unconfirmed' AND updated_at>?))`).all(machine, wakeCutoff) as any[]) : new Set<string>();
    const reviews = new Set<string>();
    let reviewsUnknown = false;
    if (hasTable(db, "delegation_obligations"))
        for (const r of db.prepare("SELECT parent_binding_json FROM delegation_obligations WHERE needs_review=1").all() as {
            parent_binding_json: string;
        }[]) {
            try {
                const p = JSON.parse(r.parent_binding_json);
                reviews.add(`${p.harness}|${p.sessionUuid}`);
            }
            catch {
                reviewsUnknown = true;
            }
        }
    const resident = hasTable(db, "resident_profile")
        ? (db.prepare("SELECT session_uuid FROM resident_profile WHERE machine=? COLLATE NOCASE").all(machine) as {
            session_uuid: string | null;
        }[]).map(r => r.session_uuid) : [];
    const key = (b: {
        harness: string;
        sessionUuid: string;
    }) => `${b.harness}|${b.sessionUuid}`;
    const eventStmt = db.prepare("SELECT state,created_at FROM autonomy_assignment_events WHERE assignment_id=? AND revision=?");
    const seen = new Map<string, number>();
    for (const row of rows) {
        if (!TERMINAL.has(row.state))
            continue;
        const b = bindingOf(row);
        if (!b || b.machineId !== m.id || !UUID.test(b.sessionUuid) || !["codex", "claude-code"].includes(b.harness))
            continue;
        seen.set(sessionKey(b), (seen.get(sessionKey(b)) ?? 0) + 1);
        const out = { session_uuid: b.sessionUuid, harness: b.harness, assignment_id: row.assignment_id };
        const event = eventStmt.get(row.assignment_id, row.revision) as {
            state: string;
            created_at: string;
        } | undefined;
        const terminalAt = event && event.state === row.state ? Date.parse(event.created_at) : NaN;
        let reason: string | null = null;
        if (!Number.isFinite(terminalAt))
            reason = "completion_evidence_unknown";
        else if (terminalAt > now - graceMinutes * 60000)
            reason = "within_grace";
        else if (resident.includes(b.sessionUuid))
            reason = "protected_resident";
        else if (openBySession.has(sessionKey(b)))
            reason = "other_open_assignment";
        else if (openChildren.has(row.assignment_id))
            reason = "open_children";
        else if (goals.get(row.goal_id) === "paused")
            reason = "goal_paused";
        else if (holds.has(key(b)))
            reason = "explicit_hold";
        else if (reviewsUnknown || reviews.has(key(b)))
            reason = "pending_review";
        else if (resumes.has(key(b)))
            reason = "queued_resume";
        else if (wakes.has(key(b)))
            reason = "pending_wake";
        else {
            let parentId = row.parent_assignment_id, depth = 0;
            while (parentId && !reason) {
                const parent = byId.get(parentId);
                if (!parent || ++depth > MAX_DEPTH)
                    reason = "hierarchy_invalid";
                else if (parent.state === "paused")
                    reason = "ancestor_paused";
                else
                    parentId = parent.parent_assignment_id;
            }
        }
        if (reason)
            held.push({ ...out, reason });
        else
            eligible.push({ ...out, generation: row.generation, state: row.state, terminal_at: event!.created_at });
    }
    const unique = eligible.filter(e => {
        const machineKey = `${m.id}|${e.harness}|${e.session_uuid}`;
        if (seen.get(machineKey) === 1)
            return true;
        held.push({ session_uuid: e.session_uuid, harness: e.harness, assignment_id: e.assignment_id, reason: "ambiguous_completion" });
        return false;
    });
    return { eligible: unique, held };
}
type AuthMachine = (c: any) => {
    ok: boolean;
    machine: string | null;
};
const json = async (c: any) => { try {
    const b = await c.req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? b : null;
}
catch {
    return null;
} };
const exactKeys = (b: Record<string, unknown>, required: string[], optional: string[] = []) => required.every(k => Object.hasOwn(b, k)) && Object.keys(b).every(k => required.includes(k) || optional.includes(k));
export function mountManagedRooms(app: Hono, db: DB, authMachine: AuthMachine): void {
    ensureManagedRoomsSchema(db);
    const base = "/api/v1/ledger";
    const validGrace = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= GRACE_MINUTES_MIN && (n as number) <= GRACE_MINUTES_MAX;
    app.post(base + "/kills/completed", async (c) => {
        const caller = authMachine(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "Use this device's machine token." }, 401);
        const b = await json(c);
        if (!b || !exactKeys(b, ["request_id", "grace_minutes"]) || typeof b.request_id !== "string" || !UUID.test(b.request_id.toLowerCase()) || !validGrace(b.grace_minutes))
            return c.json({ error: `Supply a unique request_id UUID and grace_minutes (${GRACE_MINUTES_MIN}–${GRACE_MINUTES_MAX}).` }, 400);
        const requestId = b.request_id.toLowerCase(), machine = caller.machine.toLowerCase();
        db.prepare(`UPDATE kills SET status='failed',error='Cleanup expired before completion.',done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE cleanup_request_id IS NOT NULL AND status IN ('pending','claimed') AND cleanup_expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run();
        const result = db.transaction(() => {
            const old = db.prepare("SELECT id,cleanup_mode,cleanup_grace_minutes FROM kills WHERE machine=? AND cleanup_request_id=?").get(machine, requestId) as {
                id: number;
                cleanup_mode: string | null;
                cleanup_grace_minutes: number | null;
            } | undefined;
            if (old)
                return { id: old.id, conflict: old.cleanup_mode !== "completed" || old.cleanup_grace_minutes !== b.grace_minutes };
            const now = Date.now();
            const row = db.prepare(`INSERT INTO kills(machine,session_uuid,requested_by,created_at,cleanup_request_id,cleanup_hours,cleanup_cutoff,cleanup_expires_at,cleanup_mode,cleanup_grace_minutes)
        VALUES (?,'',?,?,?,NULL,?,?,'completed',?)`).run(machine, machine, new Date(now).toISOString(), requestId, new Date(now - b.grace_minutes * 60000).toISOString(), new Date(now + CLEANUP_TTL_MS).toISOString(), b.grace_minutes);
            return { id: Number(row.lastInsertRowid), conflict: false };
        })();
        return result.conflict ? c.json({ error: "That request_id was already used for a different cleanup." }, 409) : c.json({ ok: true, id: result.id });
    });
    app.get(base + "/kills/:id/completed-policy", c => {
        const caller = authMachine(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const job = db.prepare("SELECT machine,status,cleanup_mode,cleanup_grace_minutes,cleanup_expires_at FROM kills WHERE id=?").get(Number(c.req.param("id"))) as {
            machine: string;
            status: string;
            cleanup_mode: string | null;
            cleanup_grace_minutes: number | null;
            cleanup_expires_at: string;
        } | undefined;
        if (!job || job.cleanup_mode !== "completed")
            return c.json({ error: "unknown cleanup" }, 404);
        if (job.machine !== caller.machine.toLowerCase())
            return c.json({ error: "not yours" }, 403);
        if (job.status !== "claimed" || Date.parse(job.cleanup_expires_at) <= Date.now() || !validGrace(job.cleanup_grace_minutes))
            return c.json({ error: "This cleanup is not running." }, 409);
        const resident = hasTable(db, "resident_profile")
            ? db.prepare("SELECT session_uuid,launch_id FROM resident_profile WHERE machine=?").get(caller.machine) as {
                session_uuid: string | null;
                launch_id: number | null;
            } | undefined : undefined;
        const { eligible } = completedSessions(db, caller.machine, job.cleanup_grace_minutes);
        return c.json({ machine: caller.machine, kill_executor_version: 3, ignored_folders: ignoredFolders(db, caller.machine).map(r => r.path),
            ignored_session_uuids: (db.prepare("SELECT DISTINCT session_uuid FROM ignored_sessions WHERE machine=? AND session_uuid IS NOT NULL").all(caller.machine) as {
                session_uuid: string;
            }[]).map(r => r.session_uuid),
            resident_session_uuid: resident?.session_uuid ?? null, resident_launch_id: resident?.launch_id ?? null, completed_sessions: eligible });
    });
    app.get(base + "/managed-cleanup/preview", c => {
        const caller = authMachine(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        const machine = caller.machine ?? String(c.req.query("machine") ?? "");
        const grace = Number(c.req.query("grace_minutes"));
        if (!machine || !validGrace(grace))
            return c.json({ error: `Supply grace_minutes (${GRACE_MINUTES_MIN}–${GRACE_MINUTES_MAX}); the owner also names a machine.` }, 400);
        if (caller.machine && c.req.query("machine") && c.req.query("machine")!.toLowerCase() !== caller.machine.toLowerCase())
            return c.json({ error: "A device previews only itself." }, 403);
        return c.json({ machine, grace_minutes: grace, ...completedSessions(db, machine, grace) });
    });
    app.get(base + "/managed-rooms/children/:launch", c => {
        if (!authMachine(c).ok)
            return c.json({ error: "auth required" }, 401);
        const row = db.prepare("SELECT * FROM managed_room_children WHERE launch_id=?").get(Number(c.req.param("launch"))) as Record<string, any> | undefined;
        if (!row)
            return c.json({ launch_id: Number(c.req.param("launch")), state: "not_tracked" });
        const { unproven_json, ...rest } = row;
        return c.json({ ...rest, unproven: JSON.parse(unproven_json ?? "[]") });
    });
    app.put(base + "/managed-cleanup/holds", async (c) => {
        const caller = authMachine(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        const b = await json(c);
        if (!b || !exactKeys(b, ["harness", "session_uuid", "hold"], ["reason", "machine"]) || !["codex", "claude-code"].includes(b.harness as string) ||
            typeof b.session_uuid !== "string" || !UUID.test(b.session_uuid) || typeof b.hold !== "boolean" ||
            (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 200 || /[\x00-\x1f\x7f]/.test(b.reason))))
            return c.json({ error: "Supply harness, session_uuid, hold (true/false) and an optional short reason." }, 400);
        if (caller.machine && b.machine !== undefined && String(b.machine).toLowerCase() !== caller.machine.toLowerCase())
            return c.json({ error: "A device holds only its own sessions." }, 403);
        const named = caller.machine ?? (typeof b.machine === "string" ? b.machine : "");
        if (!named)
            return c.json({ error: "The owner names a machine." }, 400);
        const machine = canonicalMachine(db, named).toLowerCase();
        if (!db.prepare("SELECT 1 FROM machines WHERE name=? COLLATE NOCASE AND token_hash IS NOT NULL").get(machine))
            return c.json({ error: `unknown machine "${named}"` }, 400);
        const by = caller.machine ?? "dashboard", now = new Date().toISOString();
        const outcome = db.transaction(() => {
            const open = db.prepare("SELECT id,created_by FROM managed_cleanup_holds WHERE machine=? AND harness=? AND session_uuid=? AND released_at IS NULL")
                .get(machine, b.harness, b.session_uuid) as {
                id: number;
                created_by: string;
            } | undefined;
            if (b.hold && !open)
                db.prepare("INSERT INTO managed_cleanup_holds(machine,harness,session_uuid,reason,created_by,created_at) VALUES (?,?,?,?,?,?)")
                    .run(machine, b.harness, b.session_uuid, b.reason ?? "held", by, now);
            if (!b.hold && open) {
                if (caller.machine !== null && open.created_by !== caller.machine)
                    return "forbidden";
                db.prepare("UPDATE managed_cleanup_holds SET released_by=?,released_at=? WHERE id=?").run(by, now, open.id);
            }
            return "ok";
        })();
        if (outcome === "forbidden")
            return c.json({ error: "This hold was placed by the owner or another device; only they can release it." }, 403);
        return c.json({ ok: true, machine, harness: b.harness, session_uuid: b.session_uuid, held: b.hold });
    });
}
