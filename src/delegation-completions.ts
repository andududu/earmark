import { createHash } from "node:crypto";
import type { DB } from "./db.js";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const DEFAULT_PAGE = 50, MAX_PAGE = 500;
export const BINDING_FIELDS = ["machine", "harness", "sessionUuid", "launchId", "incarnation"] as const;
export type BindingField = (typeof BINDING_FIELDS)[number];
export interface NativeBindingSnapshot {
    machine: string;
    harness: string;
    sessionUuid: string;
    launchId: number | null;
    incarnation: string | null;
    verified?: readonly BindingField[];
    attested?: readonly BindingField[];
}
export function unprovenBindingFields(snapshot: NativeBindingSnapshot): BindingField[] {
    const proved = new Set(snapshot?.verified ?? []);
    return BINDING_FIELDS.filter(field => !proved.has(field));
}
export interface AutonomyRef {
    goalId: string;
    assignmentId: string;
    generation: number;
    goalRevision: number;
}
export interface CanonicalResult {
    messageId: number;
    hash: string;
    fromHandle: string;
    ts: string;
}
export interface DelegationRelation {
    parent: NativeBindingSnapshot;
    child: NativeBindingSnapshot;
    parentRequestId: number;
    parentRequestHash: string;
    result: CanonicalResult;
    autonomy: AutonomyRef | null;
}
export type DelegationResolution = {
    kind: "resolved";
    relation: DelegationRelation;
} | {
    kind: "unqualified";
    reason: string;
};
export interface DelegationAuthority {
    resolveDelegation(ref: {
        parentHandle: string;
        childHandle: string;
        resultMessageId: number;
    }): DelegationResolution;
    currentParent(parentHandle: string): NativeBindingSnapshot | null;
    sameEnrolment?(frozen: AutonomyRef | null, current: AutonomyRef | null): boolean;
}
export type Disposition = "accepted" | "changes_requested" | "blocked";
export const DISPOSITIONS: Disposition[] = ["accepted", "changes_requested", "blocked"];
export interface ObligationKey {
    parentHandle: string;
    childHandle: string;
    parentRequestId: number;
    resultMessageId: number;
    resultHash: string;
}
export interface Obligation extends ObligationKey {
    id: number;
    parent: NativeBindingSnapshot;
    child: NativeBindingSnapshot;
    parentRequestHash: string;
    resultFromHandle: string;
    resultTs: string;
    autonomy: AutonomyRef | null;
    needsReview: boolean;
    disposition: Disposition | null;
    staleReason: string | null;
    unprovenBinding: {
        parent: BindingField[];
        child: BindingField[];
    };
    reviewedAt: string | null;
    revision: number;
    reportedAt: string;
}
export interface Page<T> {
    rows: T[];
    nextAfter: number | null;
}
export interface NudgeTarget extends ObligationKey {
    id: number;
    parent: NativeBindingSnapshot;
}
export class DelegationError extends Error {
    constructor(message: string, readonly code: "unqualified" | "conflict" | "not_found" | "invalid" | "rebound" | "stale_source") {
        super(message);
    }
}
const SCHEMA = `
CREATE TABLE IF NOT EXISTS delegation_obligations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_handle TEXT NOT NULL,
  child_handle TEXT NOT NULL,
  parent_binding_json TEXT NOT NULL,
  child_binding_json TEXT NOT NULL,
  parent_request_id INTEGER NOT NULL,
  parent_request_hash TEXT NOT NULL,
  result_message_id INTEGER NOT NULL,
  result_hash TEXT NOT NULL,
  result_from_handle TEXT NOT NULL,
  result_ts TEXT NOT NULL,
  autonomy_ref_json TEXT,
  needs_review INTEGER NOT NULL DEFAULT 1,
  review_disposition TEXT CHECK (review_disposition IN ('accepted','changes_requested','blocked')),
  reviewed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,


  stale_reason TEXT,
  reported_at TEXT NOT NULL,


  UNIQUE(parent_handle, child_handle, parent_request_id, result_message_id, result_hash)
);
CREATE INDEX IF NOT EXISTS idx_delegation_review ON delegation_obligations(parent_handle, needs_review, id);
`;
export function ensureDelegationSchema(db: DB): void {
    db.exec(SCHEMA);
    try {
        db.exec("ALTER TABLE delegation_obligations ADD COLUMN stale_reason TEXT");
    }
    catch { }
}
function held(guard: () => unknown): void {
    if (guard() !== true)
        throw new DelegationError("the request is no longer authorized, so nothing was written", "invalid");
}
const sameBinding = (a: NativeBindingSnapshot, b: NativeBindingSnapshot) => a.machine === b.machine && a.harness === b.harness && a.sessionUuid === b.sessionUuid &&
    a.launchId === b.launchId && a.incarnation === b.incarnation;
const page = (limit?: number | null): number => {
    if (limit === undefined)
        return DEFAULT_PAGE;
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_PAGE)
        throw new DelegationError(`limit must be a whole number between 1 and ${MAX_PAGE}`, "invalid");
    return limit as number;
};
const cursor = (after?: number | null): number => {
    if (after === undefined)
        return 0;
    if (!Number.isSafeInteger(after) || (after as number) < 0)
        throw new DelegationError("after must be a row id", "invalid");
    return after as number;
};
const HEX64 = /^[a-f0-9]{64}$/;
const isSnapshot = (v: unknown): v is NativeBindingSnapshot => {
    const b = v as NativeBindingSnapshot | null;
    return !!b && typeof b === "object" && typeof b.machine === "string" && typeof b.harness === "string" &&
        typeof b.sessionUuid === "string" && (b.launchId === null || Number.isSafeInteger(b.launchId)) &&
        (b.incarnation === null || typeof b.incarnation === "string");
};
function wellFormed(r: DelegationRelation): DelegationRelation {
    const result = r?.result;
    if (r?.autonomy !== null && r?.autonomy !== undefined) {
        try {
            enrolmentIdentity(r.autonomy);
        }
        catch {
            throw new DelegationError("the authority returned an incomplete autonomy reference, so nothing was recorded", "unqualified");
        }
    }
    if (!r || typeof r !== "object" || !isSnapshot(r.parent) || !isSnapshot(r.child) ||
        !Number.isSafeInteger(r.parentRequestId) || r.parentRequestId < 1 || !HEX64.test(String(r.parentRequestHash)) ||
        !result || !Number.isSafeInteger(result.messageId) || !HEX64.test(String(result.hash)) ||
        typeof result.fromHandle !== "string" || !result.fromHandle || typeof result.ts !== "string" || !result.ts)
        throw new DelegationError("the authority returned an incomplete delegation, so nothing was recorded", "unqualified");
    return r;
}
type Row = {
    id: number;
    parent_handle: string;
    child_handle: string;
    parent_binding_json: string;
    child_binding_json: string;
    parent_request_id: number;
    parent_request_hash: string;
    result_message_id: number;
    result_hash: string;
    result_from_handle: string;
    result_ts: string;
    autonomy_ref_json: string | null;
    needs_review: number;
    review_disposition: Disposition | null;
    reviewed_at: string | null;
    revision: number;
    reported_at: string;
    stale_reason: string | null;
};
function view(row: Row): Obligation {
    return {
        id: row.id, parentHandle: row.parent_handle, childHandle: row.child_handle,
        parent: JSON.parse(row.parent_binding_json), child: JSON.parse(row.child_binding_json),
        parentRequestId: row.parent_request_id, parentRequestHash: row.parent_request_hash,
        resultMessageId: row.result_message_id, resultHash: row.result_hash,
        resultFromHandle: row.result_from_handle, resultTs: row.result_ts,
        autonomy: row.autonomy_ref_json ? JSON.parse(row.autonomy_ref_json) : null,
        needsReview: row.needs_review === 1, disposition: row.review_disposition, staleReason: row.stale_reason,
        unprovenBinding: { parent: unprovenBindingFields(JSON.parse(row.parent_binding_json)),
            child: unprovenBindingFields(JSON.parse(row.child_binding_json)) },
        reviewedAt: row.reviewed_at, revision: row.revision, reportedAt: row.reported_at,
    };
}
const find = (db: DB, key: ObligationKey) => db.prepare(`SELECT * FROM delegation_obligations WHERE parent_handle=? AND child_handle=?
    AND parent_request_id=? AND result_message_id=? AND result_hash=?`)
    .get(key.parentHandle, key.childHandle, key.parentRequestId, key.resultMessageId, key.resultHash) as Row | undefined;
export function obligationFor(db: DB, key: ObligationKey): Obligation | null {
    const row = find(db, key);
    return row ? view(row) : null;
}
export function resultHash(result: {
    messageId: number;
    fromHandle: string;
    ts: string;
    body: string;
}): string {
    return sha(JSON.stringify([result.messageId, result.fromHandle, result.ts, result.body]));
}
function enrolmentHolds(authority: DelegationAuthority, frozenJson: string | null, current: AutonomyRef | null): boolean {
    const frozen: AutonomyRef | null = frozenJson ? JSON.parse(frozenJson) : null;
    if (typeof authority.sameEnrolment === "function") {
        const answer = authority.sameEnrolment(frozen, current);
        if (typeof answer !== "boolean")
            throw new DelegationError("the authority's enrolment comparison must return a boolean", "invalid");
        return answer;
    }
    return sameEnrolment(frozenJson, current);
}
export const ENROLMENT_IDENTITY = ["assignmentId", "generation", "goalId"] as const;
function enrolmentIdentity(ref: AutonomyRef): string {
    if (!ref || typeof ref !== "object" || typeof ref.assignmentId !== "string" || !ref.assignmentId ||
        typeof ref.goalId !== "string" || !ref.goalId || !Number.isSafeInteger(ref.generation))
        throw new DelegationError("an autonomy reference must carry assignmentId, generation and goalId", "invalid");
    return JSON.stringify([ref.assignmentId, ref.generation, ref.goalId]);
}
function sameEnrolment(frozenJson: string | null, current: AutonomyRef | null): boolean {
    const frozen: AutonomyRef | null = frozenJson ? JSON.parse(frozenJson) : null;
    if (!frozen || !current)
        return !frozen && !current;
    return enrolmentIdentity(frozen) === enrolmentIdentity(current);
}
function boundByHandle(parents: (NativeBindingSnapshot & {
    handle: string;
})[]): Map<string, NativeBindingSnapshot & {
    handle: string;
}> {
    if (!Array.isArray(parents))
        throw new DelegationError("boundParents must be an array", "invalid");
    const bound = new Map<string, NativeBindingSnapshot & {
        handle: string;
    }>();
    for (const p of parents) {
        if (!p || typeof p.handle !== "string" || !p.handle || !isSnapshot(p))
            throw new DelegationError("each bound parent needs a handle and a complete native binding", "invalid");
        const seen = bound.get(p.handle);
        if (seen && !sameBinding(seen, p))
            throw new DelegationError(`bound parent ${p.handle} was given two different bindings`, "invalid");
        bound.set(p.handle, p);
    }
    return bound;
}
function frozenFactsMatch(row: Row, r: DelegationRelation): boolean {
    return row.parent_request_hash === r.parentRequestHash &&
        row.result_from_handle === r.result.fromHandle && row.result_ts === r.result.ts &&
        sameBinding(JSON.parse(row.parent_binding_json), r.parent) &&
        sameBinding(JSON.parse(row.child_binding_json), r.child) &&
        sameEnrolment(row.autonomy_ref_json, r.autonomy);
}
export function recordReportedResult(db: DB, authority: DelegationAuthority, input: {
    parentHandle: string;
    childHandle: string;
    resultMessageId: number;
    reportedAt?: string;
}, options: {
    guard: () => unknown;
}): Obligation {
    const at = input.reportedAt ?? new Date().toISOString();
    return db.transaction(() => {
        held(options.guard);
        const resolution = authority.resolveDelegation({ parentHandle: input.parentHandle,
            childHandle: input.childHandle, resultMessageId: input.resultMessageId });
        if (resolution.kind !== "resolved")
            throw new DelegationError(`the delegation could not be proved: ${resolution.reason}`, "unqualified");
        const r = wellFormed(resolution.relation);
        if (r.result.messageId !== input.resultMessageId)
            throw new DelegationError("the authority resolved a different result than the one named", "unqualified");
        const key: ObligationKey = { parentHandle: input.parentHandle, childHandle: input.childHandle,
            parentRequestId: r.parentRequestId, resultMessageId: r.result.messageId, resultHash: r.result.hash };
        const existing = find(db, key);
        if (existing) {
            if (!frozenFactsMatch(existing, r))
                throw new DelegationError("this result is already recorded with different proved facts; read it before re-reporting", "conflict");
            return view(existing);
        }
        const contradiction = db.prepare(`SELECT result_from_handle FROM delegation_obligations
      WHERE parent_handle=? AND child_handle=? AND parent_request_id=? AND result_message_id=?
        AND result_from_handle!=? LIMIT 1`)
            .get(input.parentHandle, input.childHandle, r.parentRequestId, r.result.messageId, r.result.fromHandle) as {
            result_from_handle: string;
        } | undefined;
        if (contradiction)
            throw new DelegationError(`this result is already recorded as reported by ${contradiction.result_from_handle}`, "conflict");
        db.prepare(`INSERT INTO delegation_obligations(parent_handle,child_handle,parent_binding_json,child_binding_json,
      parent_request_id,parent_request_hash,result_message_id,result_hash,result_from_handle,result_ts,autonomy_ref_json,reported_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.parentHandle, input.childHandle, JSON.stringify(r.parent), JSON.stringify(r.child), r.parentRequestId, r.parentRequestHash, r.result.messageId, r.result.hash, r.result.fromHandle, r.result.ts, r.autonomy ? JSON.stringify(r.autonomy) : null, at);
        return view(find(db, key)!);
    })();
}
export function needsReview(db: DB, parentHandle: string, options: {
    limit?: number;
    after?: number;
} = {}): Page<Obligation> {
    const limit = page(options.limit);
    const rows = db.prepare(`SELECT * FROM delegation_obligations WHERE parent_handle=? AND needs_review=1
    AND id>? ORDER BY id LIMIT ?`).all(parentHandle, cursor(options.after), limit + 1) as Row[];
    return { rows: rows.slice(0, limit).map(view), nextAfter: rows.length > limit ? rows[limit - 1].id : null };
}
export function outstanding(db: DB, parentHandle: string, options: {
    limit?: number;
    after?: number;
} = {}): Page<Obligation> {
    const limit = page(options.limit);
    const rows = db.prepare(`SELECT * FROM delegation_obligations WHERE parent_handle=?
    AND (review_disposition IS NULL OR review_disposition IN ('changes_requested','blocked'))
    AND id>? ORDER BY id LIMIT ?`).all(parentHandle, cursor(options.after), limit + 1) as Row[];
    return { rows: rows.slice(0, limit).map(view), nextAfter: rows.length > limit ? rows[limit - 1].id : null };
}
function closeStale(db: DB, row: Row, disposition: Disposition, reason: string, at: string, locate: (db: DB, key: ObligationKey) => Row | undefined): Obligation {
    db.prepare(`UPDATE delegation_obligations SET needs_review=0, review_disposition=?, reviewed_at=?,
    stale_reason=?, revision=revision+1 WHERE id=?`).run(disposition, at, reason, row.id);
    return view(locate(db, { parentHandle: row.parent_handle, childHandle: row.child_handle,
        parentRequestId: row.parent_request_id, resultMessageId: row.result_message_id, resultHash: row.result_hash })!);
}
export function disposeObligation(db: DB, authority: DelegationAuthority, input: {
    key: ObligationKey;
    expectRevision: number;
    disposition: Disposition;
    acknowledgeStaleSource?: boolean;
}, options: {
    guard: () => unknown;
}): Obligation {
    if (!DISPOSITIONS.includes(input.disposition))
        throw new DelegationError("Unknown review disposition.", "invalid");
    if (!Number.isSafeInteger(input.expectRevision) || input.expectRevision < 1)
        throw new DelegationError("Send the revision you read.", "invalid");
    const at = new Date().toISOString();
    return db.transaction(() => {
        held(options.guard);
        const row = find(db, input.key);
        if (!row)
            throw new DelegationError("No such obligation.", "not_found");
        if (row.revision !== input.expectRevision)
            throw new DelegationError("The obligation changed. Read it again before disposing of it.", "conflict");
        const current = authority.currentParent(input.key.parentHandle);
        if (!current || !sameBinding(current, JSON.parse(row.parent_binding_json)))
            throw new DelegationError("The parent's binding changed, so this review cannot be recorded.", "rebound");
        const resolution = authority.resolveDelegation({ parentHandle: row.parent_handle,
            childHandle: row.child_handle, resultMessageId: row.result_message_id });
        if (resolution.kind !== "resolved") {
            const why = `the delegation can no longer be proved: ${resolution?.reason ?? "no resolution"}`;
            if (input.disposition !== "blocked" || input.acknowledgeStaleSource !== true)
                throw new DelegationError(why, "stale_source");
            return closeStale(db, row, input.disposition, why, at, find);
        }
        const r = wellFormed(resolution.relation);
        const moved = [
            r.parentRequestHash !== row.parent_request_hash && "the parent's request changed",
            r.result.hash !== row.result_hash && "the reported result changed",
            r.result.fromHandle !== row.result_from_handle && "the result's author changed",
            r.result.ts !== row.result_ts && "the result's timestamp changed",
            !enrolmentHolds(authority, row.autonomy_ref_json, r.autonomy) && "the child's autonomy enrolment changed",
        ].filter(Boolean) as string[];
        if (moved.length) {
            if (input.disposition !== "blocked" || input.acknowledgeStaleSource !== true)
                throw new DelegationError(`${moved.join("; ")} since it was reported, so this review is stale`, "stale_source");
        }
        const staleReason = moved.length ? moved.join("; ") : null;
        db.prepare(`UPDATE delegation_obligations SET needs_review=0, review_disposition=?, reviewed_at=?,
      stale_reason=?, revision=revision+1 WHERE id=?`).run(input.disposition, at, staleReason, row.id);
        return view(find(db, input.key)!);
    })();
}
export function dueNudges(db: DB, options: {
    now: number;
    boundParents: (NativeBindingSnapshot & {
        handle: string;
    })[];
    minimumAgeMs?: number;
    limit?: number;
    after?: number;
}): Page<NudgeTarget> {
    const limit = page(options.limit), age = options.minimumAgeMs ?? 0;
    const bound = boundByHandle(options.boundParents);
    if (!bound.size)
        return { rows: [], nextAfter: null };
    const handles = [...bound.keys()];
    const rows = db.prepare(`SELECT * FROM delegation_obligations WHERE needs_review=1 AND id>?
    AND parent_handle IN (${handles.map(() => "?").join(",")}) ORDER BY id LIMIT ?`)
        .all(cursor(options.after), ...handles, limit + 1) as Row[];
    const consumed = rows.slice(0, limit);
    const matched = consumed.filter(row => {
        const current = bound.get(row.parent_handle)!;
        if (!sameBinding(current, JSON.parse(row.parent_binding_json)))
            return false;
        const reported = Date.parse(row.reported_at);
        return Number.isFinite(reported) && options.now - reported >= age;
    });
    return {
        rows: matched.map(row => ({ id: row.id, parentHandle: row.parent_handle,
            childHandle: row.child_handle, parentRequestId: row.parent_request_id,
            resultMessageId: row.result_message_id, resultHash: row.result_hash,
            parent: JSON.parse(row.parent_binding_json) })),
        nextAfter: rows.length > limit && consumed.length ? consumed[consumed.length - 1].id : null,
    };
}
