import { createHash, randomUUID } from "node:crypto";
import type { DB } from "./db.js";
export const AUTONOMY_ACTIONS = ["archive:read", "goal:read", "hierarchy:read", "task:read", "task:write", "assignment:delegate"] as const;
export type AutonomyAction = typeof AUTONOMY_ACTIONS[number];
export type AutonomyState = "active" | "waiting_on_worker" | "waiting_on_owner" | "blocked" | "paused" | "cancelled" | "accepted";
export type AutonomySession = {
    machineId: number;
    harness: "codex" | "claude-code";
    sessionUuid: string;
};
export type AutonomyScope = {
    actions: AutonomyAction[];
    resources: string[];
    sessions: AutonomySession[];
};
export type AutonomyBinding = AutonomySession & {
    handle: string;
};
export type AutonomyTaskChannel = {
    slug: string;
    rootMessageId: number | null;
};
export type AutonomyOwner = {
    kind: "owner_operator";
    userId: number;
};
export type AutonomyPrincipal = AutonomyOwner | {
    kind: "assignment";
    assignmentId: string;
    generation: number;
};
export type OwnerGoalReference = {
    schemaVersion: 1;
    kind: "owner_operator_import";
    reference: string;
    contentHash: string;
    text: string;
};
export type CreateAutonomyGoal = {
    schemaVersion: 1;
    title: string;
    instruction: OwnerGoalReference;
    scope: AutonomyScope;
};
export type ReviseAutonomyGoal = {
    schemaVersion: 1;
    expectedRevision: number;
    instruction: OwnerGoalReference;
    state?: AutonomyState;
    scope?: AutonomyScope;
};
export type CreateAutonomyAssignment = {
    schemaVersion: 1;
    goalId: string;
    parentAssignmentId: string | null;
    parentGeneration: number | null;
    binding: AutonomyBinding;
    scope: AutonomyScope;
    taskChannel: AutonomyTaskChannel;
};
export type RebindAutonomyAssignment = {
    schemaVersion: 1;
    expectedGeneration: number;
    binding: AutonomyBinding;
    scope: AutonomyScope;
};
export type SetAutonomyAssignmentState = {
    schemaVersion: 1;
    expectedGeneration: number;
    expectedRevision: number;
    state: AutonomyState;
};
export type AutonomyGoalRevision = {
    schemaVersion: 1;
    goalId: string;
    revision: number;
    title: string;
    state: AutonomyState;
    instruction: OwnerGoalReference;
    scope: AutonomyScope;
    ownerUserId: number;
    createdAt: string;
};
export type AutonomyGoal = AutonomyGoalRevision;
export type AutonomyAssignment = {
    schemaVersion: 1;
    assignmentId: string;
    goalId: string;
    goalRevision: number;
    generation: number;
    revision: number;
    parentAssignmentId: string | null;
    parentGeneration: number | null;
    binding: AutonomyBinding;
    scope: AutonomyScope;
    taskChannel: AutonomyTaskChannel;
    state: AutonomyState;
    createdBy: AutonomyPrincipal;
    createdAt: string;
    updatedAt: string;
};
export type AutonomyFence = "goal_missing" | "assignment_missing" | "stale_generation" | "stale_goal_revision" | "goal_paused" | "goal_terminal" | "assignment_paused" | "assignment_terminal" | "ancestor_missing" | "ancestor_paused" | "ancestor_terminal" | "ancestor_stale_generation" | "ancestor_stale_goal_revision" | "hierarchy_invalid";
export type AutonomyCurrentScope = {
    schemaVersion: 1;
    allowed: boolean;
    reason: AutonomyFence | null;
    assignmentId: string;
    generation: number;
    goalId: string | null;
    goalRevision: number | null;
    scope: AutonomyScope | null;
};
export type AutonomyHierarchyNode = Omit<AutonomyAssignment, "createdBy"> & {
    effective: AutonomyCurrentScope;
};
export class AutonomyError extends Error {
    constructor(public code: "invalid_input" | "forbidden" | "not_found" | "conflict" | "fenced" | "scope_violation" | "invalid_transition" | "limit_exceeded", message: string) {
        super(message);
        this.name = "AutonomyError";
    }
    get status(): number { return this.code === "invalid_input" ? 400 : this.code === "forbidden" || this.code === "scope_violation" ? 403 : this.code === "not_found" ? 404 : this.code === "limit_exceeded" ? 422 : 409; }
}
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const STATES: AutonomyState[] = ["active", "waiting_on_worker", "waiting_on_owner", "blocked", "paused", "cancelled", "accepted"];
const TERMINAL = new Set<AutonomyState>(["cancelled", "accepted"]);
const MAX_DEPTH = 16, MAX_NODES = 200;
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
function obj(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value) || required.some(key => !Object.hasOwn(value, key)) ||
        Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)))
        fail("invalid_input", "Unexpected autonomy input fields");
}
function positive(value: unknown, name: string): asserts value is number {
    if (!Number.isSafeInteger(value) || (value as number) < 1)
        fail("invalid_input", `Invalid ${name}`);
}
function text(value: unknown, name: string, max: number, multiline = false): asserts value is string {
    if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > max ||
        (!multiline && /[\x00-\x1f\x7f-\x9f]/u.test(value)))
        fail("invalid_input", `Invalid ${name}`);
}
function id(value: unknown, name: string): asserts value is string {
    if (typeof value !== "string" || !UUID.test(value))
        fail("invalid_input", `Invalid ${name}`);
}
function version(value: Record<string, unknown>): void { if (value.schemaVersion !== 1)
    fail("invalid_input", "Unsupported autonomy schema version"); }
function state(value: unknown): asserts value is AutonomyState { if (!STATES.includes(value as AutonomyState))
    fail("invalid_input", "Invalid autonomy state"); }
function owner(principal: unknown): asserts principal is AutonomyOwner {
    if (!principal || typeof principal !== "object" || (principal as Record<string, unknown>).kind !== "owner_operator")
        fail("forbidden", "Owner operator required");
    obj(principal, ["kind", "userId"]);
    positive(principal.userId, "owner userId");
}
function principal(value: unknown): AutonomyPrincipal {
    if (value && typeof value === "object" && (value as Record<string, unknown>).kind === "owner_operator") {
        owner(value);
        return { kind: "owner_operator", userId: value.userId };
    }
    obj(value, ["kind", "assignmentId", "generation"]);
    if (value.kind !== "assignment")
        fail("forbidden", "Trusted autonomy principal required");
    id(value.assignmentId, "principal assignmentId");
    positive(value.generation, "principal generation");
    return { kind: "assignment", assignmentId: value.assignmentId, generation: value.generation };
}
function session(value: unknown): AutonomySession {
    obj(value, ["machineId", "harness", "sessionUuid"]);
    positive(value.machineId, "machineId");
    id(value.sessionUuid, "sessionUuid");
    if (value.harness !== "codex" && value.harness !== "claude-code")
        fail("invalid_input", "Invalid autonomy harness");
    return { machineId: value.machineId, harness: value.harness as AutonomySession["harness"], sessionUuid: value.sessionUuid };
}
function binding(value: unknown): AutonomyBinding {
    obj(value, ["handle", "machineId", "harness", "sessionUuid"]);
    text(value.handle, "binding handle", 40);
    if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(value.handle))
        fail("invalid_input", "Invalid binding handle");
    const { handle, ...ref } = value;
    return { ...session(ref), handle };
}
function channel(value: unknown): AutonomyTaskChannel {
    obj(value, ["slug", "rootMessageId"]);
    text(value.slug, "task channel", 40);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(value.slug) || value.slug === "general")
        fail("invalid_input", "Invalid task channel");
    if (value.rootMessageId !== null)
        positive(value.rootMessageId, "rootMessageId");
    return { slug: value.slug, rootMessageId: value.rootMessageId as number | null };
}
const sessionKey = (value: AutonomySession) => JSON.stringify([value.machineId, value.harness, value.sessionUuid]);
export function validateAutonomyScope(value: unknown): AutonomyScope {
    obj(value, ["actions", "resources", "sessions"]);
    for (const key of ["actions", "resources", "sessions"])
        if (!Array.isArray(value[key]) || (value[key] as unknown[]).length > 128)
            fail("invalid_input", "Autonomy scope arrays must contain at most 128 entries");
    const actions = Array.from(value.actions as unknown[], action => {
        if (!AUTONOMY_ACTIONS.includes(action as AutonomyAction))
            fail("invalid_input", "Unknown autonomy action");
        return action as AutonomyAction;
    });
    const resources = Array.from(value.resources as unknown[], resource => {
        text(resource, "scope resource", 1024);
        if (/[\*?\[\]]/.test(resource))
            fail("invalid_input", "Wildcard resources are not permitted");
        return resource;
    });
    const sessions = Array.from(value.sessions as unknown[], session);
    if (new Set(actions).size !== actions.length || new Set(resources).size !== resources.length ||
        new Set(sessions.map(sessionKey)).size !== sessions.length)
        fail("invalid_input", "Duplicate autonomy scope entries");
    return { actions: actions.sort(), resources: resources.sort(), sessions: sessions.sort((a, b) => sessionKey(a).localeCompare(sessionKey(b))) };
}
export function autonomyScopeIsSubset(child: AutonomyScope, parent: AutonomyScope): boolean {
    const allowed = new Set(parent.sessions.map(sessionKey));
    return child.actions.every(action => parent.actions.includes(action)) && child.resources.every(resource => parent.resources.includes(resource)) &&
        child.sessions.every(ref => allowed.has(sessionKey(ref)));
}
function subset(child: AutonomyScope, parent: AutonomyScope) { if (!autonomyScopeIsSubset(child, parent))
    fail("scope_violation", "Assignment scope exceeds its explicit parent scope"); }
function instruction(value: unknown): OwnerGoalReference {
    obj(value, ["schemaVersion", "kind", "reference", "contentHash", "text"]);
    version(value);
    if (value.kind !== "owner_operator_import")
        fail("invalid_input", "Explicit operator instruction import required");
    text(value.reference, "instruction reference", 2048);
    text(value.text, "instruction text", 64 * 1024, true);
    if (typeof value.contentHash !== "string" || !HASH.test(value.contentHash) || sha(value.text) !== value.contentHash)
        fail("invalid_input", "Instruction content hash mismatch");
    return { schemaVersion: 1, kind: "owner_operator_import", reference: value.reference, contentHash: value.contentHash as string, text: value.text };
}
export class AutonomyStore {
    constructor(private db: DB) {
        if (!db.readonly)
            db.exec(`CREATE TABLE IF NOT EXISTS autonomy_goals (
      goal_id TEXT PRIMARY KEY, current_revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS autonomy_goal_revisions (
      goal_id TEXT NOT NULL REFERENCES autonomy_goals(goal_id), revision INTEGER NOT NULL,
      title TEXT NOT NULL, state TEXT NOT NULL, instruction_json TEXT NOT NULL, scope_json TEXT NOT NULL,
      owner_user_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(goal_id,revision)
    );
    CREATE TABLE IF NOT EXISTS autonomy_assignments (
      assignment_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES autonomy_goals(goal_id),
      current_generation INTEGER NOT NULL, current_revision INTEGER NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS autonomy_assignment_bindings (
      assignment_id TEXT NOT NULL REFERENCES autonomy_assignments(assignment_id), generation INTEGER NOT NULL,
      goal_id TEXT NOT NULL, goal_revision INTEGER NOT NULL,
      parent_assignment_id TEXT, parent_generation INTEGER, binding_json TEXT NOT NULL, scope_json TEXT NOT NULL,
      task_channel_json TEXT NOT NULL, created_by_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(assignment_id,generation), FOREIGN KEY(goal_id,goal_revision) REFERENCES autonomy_goal_revisions(goal_id,revision)
    );
    CREATE INDEX IF NOT EXISTS autonomy_bindings_parent ON autonomy_assignment_bindings(parent_assignment_id,parent_generation);
    CREATE INDEX IF NOT EXISTS autonomy_assignments_goal ON autonomy_assignments(goal_id,assignment_id);
    CREATE TABLE IF NOT EXISTS autonomy_assignment_events (
      assignment_id TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL,
      actor_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(assignment_id,revision),
      FOREIGN KEY(assignment_id,generation) REFERENCES autonomy_assignment_bindings(assignment_id,generation)
    );`);
        if (!db.readonly)
            for (const table of ["autonomy_goal_revisions", "autonomy_assignment_bindings", "autonomy_assignment_events"]) {
                for (const operation of ["UPDATE", "DELETE"])
                    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation.toLowerCase()}
        BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Autonomy history is append-only'); END`);
            }
    }
    getGoal(goalId: string): AutonomyGoal | null {
        id(goalId, "goalId");
        const row = this.db.prepare(`SELECT r.* FROM autonomy_goals g JOIN autonomy_goal_revisions r
      ON r.goal_id=g.goal_id AND r.revision=g.current_revision WHERE g.goal_id=?`).get(goalId) as Record<string, any> | undefined;
        return row ? this.goalRow(row) : null;
    }
    private goalRow(row: Record<string, any>): AutonomyGoal {
        return { schemaVersion: 1, goalId: row.goal_id, revision: row.revision, title: row.title, state: row.state,
            instruction: JSON.parse(row.instruction_json), scope: JSON.parse(row.scope_json), ownerUserId: row.owner_user_id, createdAt: row.created_at };
    }
    createGoal(trustedOwner: AutonomyOwner, input: CreateAutonomyGoal): AutonomyGoal {
        owner(trustedOwner);
        obj(input, ["schemaVersion", "title", "instruction", "scope"]);
        version(input);
        text(input.title, "goal title", 256);
        const ref = instruction(input.instruction), scope = validateAutonomyScope(input.scope), goalId = randomUUID(), now = new Date().toISOString();
        return this.db.transaction(() => {
            this.db.prepare("INSERT INTO autonomy_goals(goal_id,current_revision) VALUES (?,1)").run(goalId);
            this.db.prepare("INSERT INTO autonomy_goal_revisions VALUES (?,?,?,?,?,?,?,?)")
                .run(goalId, 1, input.title, "active", JSON.stringify(ref), JSON.stringify(scope), trustedOwner.userId, now);
            return this.getGoal(goalId)!;
        })();
    }
    reviseGoal(trustedOwner: AutonomyOwner, goalId: string, input: ReviseAutonomyGoal): AutonomyGoal {
        owner(trustedOwner);
        id(goalId, "goalId");
        obj(input, ["schemaVersion", "expectedRevision", "instruction"], ["state", "scope"]);
        version(input);
        positive(input.expectedRevision, "expectedRevision");
        const ref = instruction(input.instruction), scope = input.scope === undefined ? null : validateAutonomyScope(input.scope);
        if (input.state !== undefined)
            state(input.state);
        return this.db.transaction(() => {
            const goal = this.getGoal(goalId) ?? fail("not_found", "Goal not found");
            if (goal.revision !== input.expectedRevision)
                fail("conflict", "Goal revision changed");
            if (TERMINAL.has(goal.state))
                fail("invalid_transition", "Terminal goals cannot be reopened");
            const revision = goal.revision + 1, now = new Date().toISOString();
            this.db.prepare("INSERT INTO autonomy_goal_revisions VALUES (?,?,?,?,?,?,?,?)")
                .run(goalId, revision, goal.title, input.state ?? goal.state, JSON.stringify(ref), JSON.stringify(scope ?? goal.scope), trustedOwner.userId, now);
            const changed = this.db.prepare("UPDATE autonomy_goals SET current_revision=? WHERE goal_id=? AND current_revision=?").run(revision, goalId, goal.revision);
            if (changed.changes !== 1)
                fail("conflict", "Goal revision changed");
            return this.getGoal(goalId)!;
        })();
    }
    getAssignment(assignmentId: string): AutonomyAssignment | null {
        id(assignmentId, "assignmentId");
        const row = this.db.prepare(`SELECT a.state,a.current_revision,a.updated_at,b.* FROM autonomy_assignments a
      JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id AND b.generation=a.current_generation
      WHERE a.assignment_id=?`).get(assignmentId) as Record<string, any> | undefined;
        return row ? { schemaVersion: 1, assignmentId: row.assignment_id, goalId: row.goal_id, goalRevision: row.goal_revision,
            generation: row.generation, revision: row.current_revision, parentAssignmentId: row.parent_assignment_id, parentGeneration: row.parent_generation,
            binding: JSON.parse(row.binding_json), scope: JSON.parse(row.scope_json), taskChannel: JSON.parse(row.task_channel_json), state: row.state,
            createdBy: JSON.parse(row.created_by_json), createdAt: row.created_at, updatedAt: row.updated_at } : null;
    }
    private requireGoalActive(goalId: string): AutonomyGoal {
        const goal = this.getGoal(goalId) ?? fail("not_found", "Goal not found");
        if (goal.state === "paused" || TERMINAL.has(goal.state))
            fail("fenced", "Goal is paused or terminal");
        return goal;
    }
    currentScope(assignmentId: string, generation: number): AutonomyCurrentScope {
        id(assignmentId, "assignmentId");
        positive(generation, "generation");
        const assignment = this.getAssignment(assignmentId), goal = assignment ? this.getGoal(assignment.goalId) : null;
        const result = (reason: AutonomyFence | null): AutonomyCurrentScope => ({ schemaVersion: 1, allowed: reason === null, reason, assignmentId, generation,
            goalId: assignment?.goalId ?? null, goalRevision: goal?.revision ?? null, scope: reason === null ? assignment!.scope : null });
        if (!assignment)
            return result("assignment_missing");
        if (assignment.generation !== generation)
            return result("stale_generation");
        if (!goal)
            return result("goal_missing");
        if (goal.state === "paused")
            return result("goal_paused");
        if (TERMINAL.has(goal.state))
            return result("goal_terminal");
        if (assignment.goalRevision !== goal.revision)
            return result("stale_goal_revision");
        if (assignment.state === "paused")
            return result("assignment_paused");
        if (TERMINAL.has(assignment.state))
            return result("assignment_terminal");
        if (!autonomyScopeIsSubset(assignment.scope, goal.scope))
            return result("hierarchy_invalid");
        const visited = new Set([assignmentId]);
        let child = assignment;
        for (let depth = 0; child.parentAssignmentId !== null; depth++) {
            if (depth >= MAX_DEPTH || visited.has(child.parentAssignmentId))
                return result("hierarchy_invalid");
            visited.add(child.parentAssignmentId);
            const parent = this.getAssignment(child.parentAssignmentId);
            if (!parent)
                return result("ancestor_missing");
            if (parent.goalId !== goal.goalId || !autonomyScopeIsSubset(child.scope, parent.scope) ||
                JSON.stringify(child.taskChannel) !== JSON.stringify(parent.taskChannel))
                return result("hierarchy_invalid");
            if (parent.generation !== child.parentGeneration)
                return result("ancestor_stale_generation");
            if (parent.goalRevision !== goal.revision)
                return result("ancestor_stale_goal_revision");
            if (parent.state === "paused")
                return result("ancestor_paused");
            if (TERMINAL.has(parent.state))
                return result("ancestor_terminal");
            child = parent;
        }
        return result(null);
    }
    private activeAssignment(assignmentId: string, generation: number): AutonomyAssignment {
        const effective = this.currentScope(assignmentId, generation);
        if (!effective.allowed)
            fail("fenced", `Assignment is fenced: ${effective.reason}`);
        return this.getAssignment(assignmentId)!;
    }
    private parentFor(goalId: string, parentId: string | null, generation: number | null, scope: AutonomyScope, taskChannel: AutonomyTaskChannel): AutonomyAssignment | null {
        if (parentId === null) {
            if (generation !== null)
                fail("invalid_input", "Root assignments have no parent generation");
            return null;
        }
        id(parentId, "parentAssignmentId");
        positive(generation, "parentGeneration");
        const parent = this.activeAssignment(parentId, generation);
        if (parent.goalId !== goalId)
            fail("scope_violation", "Parent belongs to another goal");
        subset(scope, parent.scope);
        if (JSON.stringify(parent.taskChannel) !== JSON.stringify(taskChannel))
            fail("scope_violation", "Child must retain the exact parent task channel");
        let current: AutonomyAssignment | null = parent, depth = 1;
        while (current?.parentAssignmentId) {
            if (++depth >= MAX_DEPTH)
                fail("limit_exceeded", "Assignment hierarchy depth exceeded");
            current = this.getAssignment(current.parentAssignmentId);
        }
        return parent;
    }
    createAssignment(trustedPrincipal: AutonomyPrincipal, input: CreateAutonomyAssignment): AutonomyAssignment {
        const actor = principal(trustedPrincipal);
        obj(input, ["schemaVersion", "goalId", "parentAssignmentId", "parentGeneration", "binding", "scope", "taskChannel"]);
        version(input);
        id(input.goalId, "goalId");
        if (input.parentAssignmentId !== null)
            id(input.parentAssignmentId, "parentAssignmentId");
        if (input.parentGeneration !== null)
            positive(input.parentGeneration, "parentGeneration");
        const target = binding(input.binding), scope = validateAutonomyScope(input.scope), taskChannel = channel(input.taskChannel);
        return this.db.transaction(() => {
            const goal = this.requireGoalActive(input.goalId);
            subset(scope, goal.scope);
            if (actor.kind === "assignment") {
                if (input.parentAssignmentId !== actor.assignmentId || input.parentGeneration !== actor.generation)
                    fail("forbidden", "Delegation requires the exact authenticated parent binding");
                const parent = this.activeAssignment(actor.assignmentId, actor.generation);
                if (!parent.scope.actions.includes("assignment:delegate"))
                    fail("forbidden", "Assignment delegation was not granted");
            }
            this.parentFor(goal.goalId, input.parentAssignmentId, input.parentGeneration, scope, taskChannel);
            const assignmentId = randomUUID(), now = new Date().toISOString();
            this.db.prepare("INSERT INTO autonomy_assignments VALUES (?,?,1,1,'active',?)").run(assignmentId, goal.goalId, now);
            this.insertBinding(assignmentId, 1, goal, input.parentAssignmentId, input.parentGeneration, target, scope, taskChannel, actor, now);
            this.insertEvent(assignmentId, 1, 1, "active", actor, now);
            return this.getAssignment(assignmentId)!;
        })();
    }
    private insertBinding(assignmentId: string, generation: number, goal: AutonomyGoal, parentId: string | null, parentGeneration: number | null, target: AutonomyBinding, scope: AutonomyScope, taskChannel: AutonomyTaskChannel, actor: AutonomyPrincipal, now: string) {
        this.db.prepare("INSERT INTO autonomy_assignment_bindings VALUES (?,?,?,?,?,?,?,?,?,?,?)")
            .run(assignmentId, generation, goal.goalId, goal.revision, parentId, parentGeneration, JSON.stringify(target), JSON.stringify(scope), JSON.stringify(taskChannel), JSON.stringify(actor), now);
    }
    private insertEvent(assignmentId: string, revision: number, generation: number, nextState: AutonomyState, actor: AutonomyPrincipal, now: string) {
        this.db.prepare("INSERT INTO autonomy_assignment_events VALUES (?,?,?,?,?,?)").run(assignmentId, revision, generation, nextState, JSON.stringify(actor), now);
    }
    rebindAssignment(trustedOwner: AutonomyOwner, assignmentId: string, input: RebindAutonomyAssignment): AutonomyAssignment {
        owner(trustedOwner);
        id(assignmentId, "assignmentId");
        obj(input, ["schemaVersion", "expectedGeneration", "binding", "scope"]);
        version(input);
        positive(input.expectedGeneration, "expectedGeneration");
        const target = binding(input.binding), scope = validateAutonomyScope(input.scope);
        return this.db.transaction(() => {
            const previous = this.getAssignment(assignmentId) ?? fail("not_found", "Assignment not found");
            if (previous.generation !== input.expectedGeneration)
                fail("conflict", "Assignment generation changed");
            if (TERMINAL.has(previous.state))
                fail("invalid_transition", "Terminal assignments cannot be rebound");
            const goal = this.requireGoalActive(previous.goalId);
            subset(scope, goal.scope);
            const parent = previous.parentAssignmentId ? this.getAssignment(previous.parentAssignmentId) ?? fail("not_found", "Parent not found") : null;
            this.parentFor(goal.goalId, previous.parentAssignmentId, parent?.generation ?? null, scope, previous.taskChannel);
            const generation = previous.generation + 1, revision = previous.revision + 1, now = new Date().toISOString();
            this.insertBinding(assignmentId, generation, goal, previous.parentAssignmentId, parent?.generation ?? null, target, scope, previous.taskChannel, trustedOwner, now);
            const changed = this.db.prepare("UPDATE autonomy_assignments SET current_generation=?,current_revision=?,state='active',updated_at=? WHERE assignment_id=? AND current_generation=?")
                .run(generation, revision, now, assignmentId, previous.generation);
            if (changed.changes !== 1)
                fail("conflict", "Assignment generation changed");
            this.insertEvent(assignmentId, revision, generation, "active", trustedOwner, now);
            return this.getAssignment(assignmentId)!;
        })();
    }
    setAssignmentState(trustedPrincipal: AutonomyPrincipal, assignmentId: string, input: SetAutonomyAssignmentState): AutonomyAssignment {
        const actor = principal(trustedPrincipal);
        id(assignmentId, "assignmentId");
        obj(input, ["schemaVersion", "expectedGeneration", "expectedRevision", "state"]);
        version(input);
        positive(input.expectedGeneration, "expectedGeneration");
        positive(input.expectedRevision, "expectedRevision");
        state(input.state);
        return this.db.transaction(() => {
            const previous = this.getAssignment(assignmentId) ?? fail("not_found", "Assignment not found");
            if (previous.generation !== input.expectedGeneration || previous.revision !== input.expectedRevision)
                fail("conflict", "Assignment revision changed");
            if (actor.kind === "assignment") {
                if (actor.assignmentId !== assignmentId || actor.generation !== previous.generation || ["paused", "cancelled", "accepted"].includes(input.state))
                    fail("forbidden", "Assignment reports cannot create owner acceptance or control another assignment");
                this.activeAssignment(assignmentId, actor.generation);
            }
            if (previous.state === input.state)
                return previous;
            if (TERMINAL.has(previous.state) || previous.state === "paused" && !["cancelled", "accepted"].includes(input.state))
                fail("invalid_transition", "Paused assignments require a new binding; terminal assignments cannot resume");
            if (!["paused", "cancelled", "accepted"].includes(input.state))
                this.activeAssignment(assignmentId, previous.generation);
            const revision = previous.revision + 1, now = new Date().toISOString();
            const changed = this.db.prepare("UPDATE autonomy_assignments SET current_revision=?,state=?,updated_at=? WHERE assignment_id=? AND current_generation=? AND current_revision=?")
                .run(revision, input.state, now, assignmentId, previous.generation, previous.revision);
            if (changed.changes !== 1)
                fail("conflict", "Assignment revision changed");
            this.insertEvent(assignmentId, revision, previous.generation, input.state, actor, now);
            return this.getAssignment(assignmentId)!;
        })();
    }
    readHierarchy(goalId?: string): {
        schemaVersion: 1;
        nodes: AutonomyHierarchyNode[];
        truncated: boolean;
    } {
        if (goalId !== undefined)
            id(goalId, "goalId");
        const rows = this.db.prepare(`SELECT assignment_id FROM autonomy_assignments ${goalId ? "WHERE goal_id=?" : ""} ORDER BY assignment_id LIMIT ?`)
            .all(...(goalId ? [goalId, MAX_NODES + 1] : [MAX_NODES + 1])) as {
            assignment_id: string;
        }[];
        const nodes = rows.slice(0, MAX_NODES).map(row => {
            const { createdBy: _createdBy, ...assignment } = this.getAssignment(row.assignment_id)!;
            return { ...assignment, effective: this.currentScope(assignment.assignmentId, assignment.generation) };
        });
        return { schemaVersion: 1, nodes, truncated: rows.length > MAX_NODES };
    }
    readGoalHistory(goalId: string, options: {
        limit?: number;
        before?: number;
    } = {}): AutonomyGoalRevision[] {
        id(goalId, "goalId");
        const limit = options.limit ?? 20;
        positive(limit, "history limit");
        if (limit > 100)
            fail("invalid_input", "History limit exceeds 100");
        if (options.before !== undefined)
            positive(options.before, "history before");
        return (this.db.prepare("SELECT * FROM autonomy_goal_revisions WHERE goal_id=? AND revision<? ORDER BY revision DESC LIMIT ?")
            .all(goalId, options.before ?? Number.MAX_SAFE_INTEGER, limit) as Record<string, any>[]).map(row => this.goalRow(row));
    }
}
