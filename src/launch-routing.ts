import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { canonicalMachine } from "./machines.js";
import type { SubscriptionAvailability } from "./subscription-usage.js";
import { CLAUDE_LAUNCH_EFFORT, CODEX_LAUNCH_EFFORT, MODEL_SLUG, launchExecutor } from "./launch-defaults.js";
export const ROUTING_SCHEMA = `
CREATE TABLE IF NOT EXISTS launch_routing_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  enabled INTEGER NOT NULL DEFAULT 0,
  caller_machine TEXT NOT NULL,
  /** The authorised pool, in the owner's own order, as a JSON array of names. */
  target_machines_json TEXT NOT NULL,
  target_harness TEXT NOT NULL,
  target_model TEXT NOT NULL,
  cwd TEXT NOT NULL,
  goal TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS launch_routing_requests (
  caller_machine TEXT NOT NULL,
  request_id TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  policy_id INTEGER NOT NULL,
  policy_revision INTEGER NOT NULL,
  launch_id INTEGER,
  state TEXT NOT NULL,
  hold_reason TEXT,
  target_machine TEXT NOT NULL,
  target_harness TEXT NOT NULL,
  target_model TEXT NOT NULL,
  cwd TEXT NOT NULL,
  goal TEXT NOT NULL,
  account_ref TEXT,
  declared_epoch INTEGER,
  /**
   * A hash of the observed account identity at selection time. A declared
   * reference and epoch can both be unchanged while the account actually
   * signed in has moved — a different workspace under the same alias, say —
   * and this is what notices that.
   */
  account_fingerprint TEXT,
  availability_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_at TEXT,
  PRIMARY KEY (caller_machine, request_id)
);
CREATE INDEX IF NOT EXISTS idx_launch_routing_requests_launch
  ON launch_routing_requests(launch_id);
`;
const started = new WeakSet<object>();
export function initLaunchRouting(db: DB): void {
    if (started.has(db as unknown as object))
        return;
    db.exec(ROUTING_SCHEMA);
    started.add(db as unknown as object);
}
export const ROUTABLE_HARNESSES = ["claude-code", "codex"] as const;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const GOAL_MAX = 4000;
const CWD_MAX = 1024;
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
export interface RoutingPolicy {
    id: number;
    name: string;
    enabled: boolean;
    caller_machine: string;
    target_machines: string[];
    target_harness: string;
    target_model: string;
    cwd: string;
    goal: string;
    revision: number;
}
export const ROUTING_REASONS = [
    "routing_not_configured",
    "policy_disabled",
    "policy_changed",
    "scope_mismatch",
    "caller_mismatch",
    "body_mismatch",
    "target_unavailable",
    "binding_changed",
    "binding_unknown",
    "identity_changed",
    "caller_revoked",
    "executor_mismatch",
    "folder_excluded",
    "launch_settled",
] as const;
export type RoutingReason = (typeof ROUTING_REASONS)[number];
export class RoutingError extends Error {
    constructor(message: string, readonly status = 400, readonly reason?: RoutingReason) {
        super(message);
    }
}
const bad = (message: string, status = 400, reason?: RoutingReason): never => {
    throw new RoutingError(message, status, reason);
};
const text = (value: unknown, field: string, max: number): string => {
    if (typeof value !== "string" || value.trim() === "")
        bad(`${field} is required.`);
    const trimmed = (value as string).trim();
    if (trimmed.length > max)
        bad(`${field} is longer than ${max} characters.`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed))
        bad(`${field} contains control characters.`);
    return trimmed;
};
const rowToPolicy = (row: any): RoutingPolicy => ({
    id: row.id, name: row.name, enabled: row.enabled === 1,
    caller_machine: row.caller_machine,
    target_machines: parsePool(row.target_machines_json),
    target_harness: row.target_harness, target_model: row.target_model,
    cwd: row.cwd, goal: row.goal, revision: row.revision,
});
function parsePool(json: string): string[] {
    try {
        const list = JSON.parse(json);
        return Array.isArray(list) ? list.filter((m): m is string => typeof m === "string") : [];
    }
    catch {
        return [];
    }
}
export interface OwnerCredential {
    principal: string;
    recheck: () => string;
}
function stillHeld(credential: OwnerCredential): void {
    if (credential.recheck() !== credential.principal)
        bad("Your session ended before the change was saved. Sign in and try again.", 401);
}
export function declarePolicy(db: DB, input: Record<string, unknown>, credential: OwnerCredential): RoutingPolicy {
    initLaunchRouting(db);
    const name = text(input.name, "name", 60);
    if (!NAME.test(name))
        bad("A policy name is letters, numbers, spaces, dots, dashes or underscores.");
    const caller = canonicalMachine(db, text(input.caller_machine, "caller_machine", 100));
    const work = readWorkRequest(input);
    if (!Array.isArray(input.target_machines) || input.target_machines.length === 0)
        bad("target_machines must be a non-empty array of machine names, in your preferred order.");
    const pool: string[] = [];
    for (const entry of input.target_machines as unknown[]) {
        const machine = canonicalMachine(db, text(entry, "target_machines[]", 100));
        if (pool.includes(machine))
            bad(`target_machines lists ${machine} more than once.`);
        pool.push(machine);
    }
    if (pool.length > 32)
        bad("target_machines is longer than 32 entries.");
    if ("enabled" in input)
        bad("A new policy is always disabled. Enable it as a separate, explicit step.");
    return db.transaction(() => {
        stillHeld(credential);
        for (const machine of [caller, ...pool])
            if (!db.prepare("SELECT 1 FROM machines WHERE name=? COLLATE NOCASE AND token_hash IS NOT NULL").get(machine))
                bad(`Unknown machine "${machine}".`);
        if (db.prepare("SELECT 1 FROM launch_routing_policies WHERE name=? COLLATE NOCASE").get(name))
            bad("A routing policy with that name already exists.", 409);
        const info = db.prepare(`INSERT INTO launch_routing_policies
         (name, enabled, caller_machine, target_machines_json, target_harness, target_model, cwd, goal)
       VALUES (?,0,?,?,?,?,?,?)`).run(name, caller, JSON.stringify(pool), work.target_harness, work.target_model, work.cwd, work.goal);
        return rowToPolicy(db.prepare("SELECT * FROM launch_routing_policies WHERE id=?").get(Number(info.lastInsertRowid)));
    }).immediate();
}
export function setPolicyEnabled(db: DB, id: number, enabled: boolean, expectRevision: unknown, credential: OwnerCredential): RoutingPolicy {
    initLaunchRouting(db);
    if (enabled && !Number.isSafeInteger(expectRevision))
        bad("Enabling a policy needs expect_revision, so you are agreeing to the policy you read.");
    return db.transaction(() => {
        stillHeld(credential);
        const live = db.prepare("SELECT * FROM launch_routing_policies WHERE id=?").get(id) as any;
        if (!live)
            bad("Unknown routing policy.", 404);
        if (enabled && live.revision !== expectRevision)
            bad("This policy changed since you read it. Review it again before enabling.", 409, "policy_changed");
        if ((live.enabled === 1) === enabled)
            return rowToPolicy(live);
        db.prepare(`UPDATE launch_routing_policies SET enabled=?, revision=revision+1,
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(enabled ? 1 : 0, id);
        return rowToPolicy(db.prepare("SELECT * FROM launch_routing_policies WHERE id=?").get(id));
    }).immediate();
}
export const listPolicies = (db: DB): RoutingPolicy[] => {
    initLaunchRouting(db);
    return (db.prepare("SELECT * FROM launch_routing_policies ORDER BY id").all() as any[]).map(rowToPolicy);
};
export interface WorkRequest {
    target_harness: string;
    target_model: string;
    cwd: string;
    goal: string;
}
const REQUEST_FIELDS = new Set(["request_id", "route", "target_harness", "target_model", "cwd", "goal"]);
export function readWorkRequest(input: Record<string, unknown>): WorkRequest {
    const harness = text(input.target_harness, "target_harness", 40);
    if (!(ROUTABLE_HARNESSES as readonly string[]).includes(harness))
        bad(`target_harness must be one of ${ROUTABLE_HARNESSES.join(", ")}.`);
    const model = text(input.target_model, "target_model", 80);
    if (!MODEL_SLUG.test(model))
        bad("target_model is not a valid model slug.");
    const cwd = text(input.cwd, "cwd", CWD_MAX);
    if (!cwd.startsWith("/"))
        bad("cwd must be an absolute path.");
    return { target_harness: harness, target_model: model, cwd, goal: text(input.goal, "goal", GOAL_MAX) };
}
export function rejectUnroutableFields(input: Record<string, unknown>): void {
    const extra = Object.keys(input).filter(key => !REQUEST_FIELDS.has(key));
    if (extra.length)
        bad(`A routed launch does not support ${extra.sort().join(", ")}. Ask for it as an ordinary launch instead.`);
}
export function authorizedPool(db: DB, caller: string, work: WorkRequest): RoutingPolicy | null {
    initLaunchRouting(db);
    const rows = db.prepare(`SELECT * FROM launch_routing_policies
       WHERE caller_machine=? AND enabled=1 AND target_harness=? AND target_model=? AND cwd=? AND goal=?
       ORDER BY id`).all(caller, work.target_harness, work.target_model, work.cwd, work.goal) as any[];
    return rows.length ? rowToPolicy(rows[0]) : null;
}
export const callerHasPolicy = (db: DB, caller: string): {
    any: boolean;
    enabled: boolean;
} => {
    initLaunchRouting(db);
    const row = db.prepare("SELECT COUNT(*) n, SUM(enabled) on_count FROM launch_routing_policies WHERE caller_machine=?").get(caller) as {
        n: number;
        on_count: number | null;
    };
    return { any: row.n > 0, enabled: (row.on_count ?? 0) > 0 };
};
export interface TargetSnapshot {
    machine: string;
    accountRef: string;
    epoch: number;
    accountFingerprint: string;
    availability: Omit<SubscriptionAvailability, "reason"> & {
        reason: string | null;
    };
}
export interface RoutingDeps {
    availability: (target: {
        machine: string;
        harness: string;
    }) => Omit<SubscriptionAvailability, "reason"> & {
        reason: string | null;
    };
    binding: (lane: {
        machine: string;
        harness: string;
    }) => {
        accountRef: string | null;
        epoch: number | null;
        accountFingerprint: string | null;
    };
    name: () => string;
    callerLive?: (caller: string) => boolean;
    excluded?: (machine: string, cwd: string) => boolean;
}
export interface Considered {
    machine: string;
    eligible: boolean;
    reason: RoutingReason | null;
}
export function selectTarget(db: DB, policy: RoutingPolicy, work: WorkRequest, deps: RoutingDeps): {
    chosen: TargetSnapshot | null;
    considered: Considered[];
} {
    const considered: Considered[] = [];
    for (const machine of policy.target_machines) {
        const lane = { machine, harness: work.target_harness };
        const note = (reason: RoutingReason): void => void considered.push({ machine, eligible: false, reason });
        if (deps.excluded?.(machine, work.cwd)) {
            note("folder_excluded");
            continue;
        }
        let availability: ReturnType<RoutingDeps["availability"]>;
        try {
            availability = deps.availability(lane);
        }
        catch {
            note("target_unavailable");
            continue;
        }
        if (!availability.eligible) {
            note("target_unavailable");
            continue;
        }
        let binding: ReturnType<RoutingDeps["binding"]>;
        try {
            binding = deps.binding(lane);
        }
        catch {
            note("binding_unknown");
            continue;
        }
        if (!binding.accountRef || binding.epoch === null || !binding.accountFingerprint) {
            note("binding_unknown");
            continue;
        }
        considered.push({ machine, eligible: true, reason: null });
        return { chosen: { machine, accountRef: binding.accountRef, epoch: binding.epoch, accountFingerprint: binding.accountFingerprint, availability }, considered };
    }
    return { chosen: null, considered };
}
export const bodyHash = (raw: string): string => createHash("sha256").update(raw).digest("hex");
export interface RoutingRequestRow {
    caller_machine: string;
    request_id: string;
    body_hash: string;
    policy_id: number;
    policy_revision: number;
    launch_id: number | null;
    state: "created" | "held";
    hold_reason: RoutingReason | null;
    target_machine: string;
    target_harness: string;
    target_model: string;
    cwd: string;
    goal: string;
    account_ref: string | null;
    declared_epoch: number | null;
    availability: SubscriptionAvailability | null;
    created_at: string;
    decided_at: string | null;
}
const rowToRequest = (row: any): RoutingRequestRow => ({
    caller_machine: row.caller_machine, request_id: row.request_id, body_hash: row.body_hash,
    policy_id: row.policy_id, policy_revision: row.policy_revision, launch_id: row.launch_id,
    state: row.state, hold_reason: row.hold_reason,
    target_machine: row.target_machine, target_harness: row.target_harness, target_model: row.target_model,
    cwd: row.cwd, goal: row.goal,
    account_ref: row.account_ref, declared_epoch: row.declared_epoch,
    availability: row.availability_json ? safeJson(row.availability_json) : null,
    created_at: row.created_at, decided_at: row.decided_at,
});
function safeJson(value: string): SubscriptionAvailability | null {
    try {
        return JSON.parse(value);
    }
    catch {
        return null;
    }
}
export const readRequest = (db: DB, caller: string, requestId: string): RoutingRequestRow | null => {
    initLaunchRouting(db);
    const row = db.prepare("SELECT * FROM launch_routing_requests WHERE caller_machine=? AND request_id=?")
        .get(caller, requestId) as any;
    return row ? rowToRequest(row) : null;
};
export interface RoutedCreate {
    request: RoutingRequestRow;
    replayed: boolean;
    considered: Considered[];
}
export function createRoutedLaunch(db: DB, caller: string, raw: string, input: Record<string, unknown>, deps: RoutingDeps, recheckCaller: () => string | null): RoutedCreate {
    initLaunchRouting(db);
    const requestId = text(input.request_id, "request_id", 128);
    if (!REQUEST_ID.test(requestId))
        bad("request_id must be 8-128 characters of letters, numbers, dot, dash, colon or underscore.");
    rejectUnroutableFields(input);
    const hash = bodyHash(raw);
    const work = readWorkRequest(input);
    return db.transaction(() => {
        if (recheckCaller() !== caller)
            bad("machine token required", 401, "caller_revoked");
        const existing = db.prepare("SELECT * FROM launch_routing_requests WHERE caller_machine=? AND request_id=?")
            .get(caller, requestId) as any;
        if (existing) {
            if (existing.body_hash !== hash)
                bad("This request id was already used with a different body.", 409, "body_mismatch");
            return { request: rowToRequest(existing), replayed: true, considered: [] };
        }
        const policy = authorizedPool(db, caller, work);
        if (!policy) {
            const has = callerHasPolicy(db, caller);
            if (!has.any)
                bad("Routing is not configured.", 403, "routing_not_configured");
            if (!has.enabled)
                bad("No enabled routing policy for this caller.", 403, "policy_disabled");
            bad("No routing policy authorises this harness, model, folder and goal.", 403, "scope_mismatch");
        }
        const { chosen, considered } = selectTarget(db, policy!, work, deps);
        const record = (state: "created" | "held", launchId: number | null, reason: RoutingReason | null, snapshot: TargetSnapshot | null) => {
            db.prepare(`INSERT INTO launch_routing_requests
           (caller_machine, request_id, body_hash, policy_id, policy_revision, launch_id, state, hold_reason,
            target_machine, target_harness, target_model, cwd, goal, account_ref, declared_epoch,
            account_fingerprint, availability_json, decided_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(caller, requestId, hash, policy!.id, policy!.revision, launchId, state, reason, chosen?.machine ?? "", work.target_harness, work.target_model, work.cwd, work.goal, chosen?.accountRef ?? null, chosen?.epoch ?? null, chosen?.accountFingerprint ?? null, JSON.stringify(chosen?.availability ?? null));
            return rowToRequest(db.prepare("SELECT * FROM launch_routing_requests WHERE caller_machine=? AND request_id=?")
                .get(caller, requestId));
        };
        if (!chosen) {
            const reason = considered.find(x => x.reason === "folder_excluded")?.reason
                ?? considered.find(x => x.reason === "binding_unknown")?.reason
                ?? "target_unavailable";
            return { request: record("held", null, reason, null), replayed: false, considered };
        }
        const effort = work.target_harness === "codex" ? CODEX_LAUNCH_EFFORT : CLAUDE_LAUNCH_EFFORT;
        const info = db.prepare(`INSERT INTO launches (machine, harness, cwd, prompt, model, requested_by, agent_name, no_prompt, executor_version, reasoning_effort)
       VALUES (?,?,?,?,?,?,?,0,?,?)`).run(chosen.machine, work.target_harness, work.cwd, work.goal, work.target_model, `routed:${caller}`, deps.name(), launchExecutor(work.target_harness, effort, 4), effort);
        return { request: record("created", Number(info.lastInsertRowid), null, chosen), replayed: false, considered };
    }).immediate();
}
export type ClaimVerdict = {
    claim: true;
} | {
    claim: false;
    reason: RoutingReason;
};
export const isRoutedLaunch = (db: DB, launchId: number): boolean => {
    initLaunchRouting(db);
    return !!db.prepare("SELECT 1 FROM launch_routing_requests WHERE launch_id=?").get(launchId);
};
export function routedClaimVerdict(db: DB, launchId: number, claimant: string, deps: RoutingDeps | null): ClaimVerdict {
    initLaunchRouting(db);
    const request = db.prepare("SELECT * FROM launch_routing_requests WHERE launch_id=?").get(launchId) as any;
    if (!request)
        return { claim: true };
    if (!deps)
        return { claim: false, reason: "routing_not_configured" };
    if (request.state !== "created")
        return { claim: false, reason: request.hold_reason ?? "launch_settled" };
    if (claimant !== request.target_machine)
        return { claim: false, reason: "executor_mismatch" };
    if (deps.callerLive && !deps.callerLive(request.caller_machine))
        return { claim: false, reason: "caller_revoked" };
    const policy = db.prepare("SELECT * FROM launch_routing_policies WHERE id=?").get(request.policy_id) as any;
    if (!policy)
        return { claim: false, reason: "policy_changed" };
    if (policy.enabled !== 1)
        return { claim: false, reason: "policy_disabled" };
    if (policy.revision !== request.policy_revision)
        return { claim: false, reason: "policy_changed" };
    if (policy.caller_machine !== request.caller_machine)
        return { claim: false, reason: "caller_mismatch" };
    for (const field of ["target_harness", "target_model", "cwd", "goal"] as const)
        if (policy[field] !== request[field])
            return { claim: false, reason: "scope_mismatch" };
    if (!parsePool(policy.target_machines_json).includes(request.target_machine))
        return { claim: false, reason: "scope_mismatch" };
    const launch = db.prepare("SELECT machine,harness,cwd,prompt,model,status FROM launches WHERE id=?").get(launchId) as any;
    if (!launch)
        return { claim: false, reason: "launch_settled" };
    if (launch.status !== "pending")
        return { claim: false, reason: "launch_settled" };
    if (launch.machine !== request.target_machine || launch.harness !== request.target_harness
        || launch.cwd !== request.cwd || launch.prompt !== request.goal || launch.model !== request.target_model)
        return { claim: false, reason: "scope_mismatch" };
    if (deps.excluded?.(request.target_machine, request.cwd))
        return { claim: false, reason: "folder_excluded" };
    const lane = { machine: request.target_machine, harness: request.target_harness };
    if (!deps.availability(lane).eligible)
        return { claim: false, reason: "target_unavailable" };
    const binding = deps.binding(lane);
    if (!binding.accountRef || binding.epoch === null || !binding.accountFingerprint)
        return { claim: false, reason: "binding_unknown" };
    if (binding.accountRef !== request.account_ref || binding.epoch !== request.declared_epoch)
        return { claim: false, reason: "binding_changed" };
    if (binding.accountFingerprint !== request.account_fingerprint)
        return { claim: false, reason: "identity_changed" };
    return { claim: true };
}
export function holdRoutedLaunch(db: DB, launchId: number, reason: RoutingReason): void {
    initLaunchRouting(db);
    db.transaction(() => {
        db.prepare(`UPDATE launch_routing_requests SET state='held', hold_reason=?,
         decided_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE launch_id=? AND state='created'`).run(reason, launchId);
        db.prepare("UPDATE launches SET status='failed', error=?, done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'")
            .run(`routing held: ${reason}`, launchId);
    })();
}
export function filterRoutedClaims<T extends {
    id: number;
}>(db: DB, rows: T[], claimant: string, deps: RoutingDeps | null): T[] {
    if (!rows.length)
        return rows;
    initLaunchRouting(db);
    const out: T[] = [];
    for (const row of rows) {
        if (!isRoutedLaunch(db, row.id)) {
            out.push(row);
            continue;
        }
        let verdict: ClaimVerdict;
        try {
            verdict = routedClaimVerdict(db, row.id, claimant, deps);
        }
        catch {
            continue;
        }
        if (verdict.claim)
            out.push(row);
        else
            holdRoutedLaunch(db, row.id, verdict.reason);
    }
    return out;
}
