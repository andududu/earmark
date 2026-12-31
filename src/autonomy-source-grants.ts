import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { AutonomyError, autonomyScopeIsSubset, validateAutonomyScope, type AutonomyScope } from "./autonomy-store.js";
import { goalEstablishedByGrant, residentBinding, verifiedOwnerRequest, type VerifiedOwnerRequest } from "./autonomy-supervisor.js";
import { validateEnrollmentPolicy, type AutonomyEnrollmentPolicy } from "./autonomy-enrollment.js";
export const SOURCE_KINDS = ["telegram", "earmark"] as const;
export type SourceKind = typeof SOURCE_KINDS[number];
export const PROVABLE_SOURCE_KINDS: readonly SourceKind[] = ["telegram"];
export type SourceGrant = {
    schemaVersion: 1;
    grantId: string;
    residentHandle: string;
    residentMachine: string;
    residentSessionUuid: string;
    residentHarness: string | null;
    residentLaunchId: number | null;
    residentBindNonceHash: string | null;
    sourceKinds: SourceKind[];
    notBefore: string;
    titlePrefix: string;
    scope: unknown;
    enrollment: AutonomyEnrollmentPolicy | null;
    enrolledByUser: number;
    createdAt: string;
    expiresAt: number;
    revokedAt: string | null;
    acknowledgedAt: string | null;
};
export type SourceGrantCheck = {
    ok: true;
    grant: SourceGrant;
} | {
    ok: false;
    reason: string;
};
const SECRET = /^em_source_[a-f0-9]{64}$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();
const fail = (code: AutonomyError["code"], message: string): never => { throw new AutonomyError(code, message); };
export function ensureSourceGrantSchema(db: DB): void {
    if (db.readonly)
        return;
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_source_grants (
    grant_id TEXT PRIMARY KEY, secret_sha256 TEXT NOT NULL UNIQUE,
    resident_handle TEXT NOT NULL, resident_machine TEXT NOT NULL, resident_session_uuid TEXT NOT NULL,
    resident_harness TEXT, resident_launch_id INTEGER, resident_bind_nonce_hash TEXT,
    source_kinds_json TEXT NOT NULL, not_before TEXT NOT NULL, title_prefix TEXT NOT NULL, scope_json TEXT NOT NULL,
    enrollment_json TEXT,
    enrolled_by_user INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL,
    revoked_at TEXT, acknowledged_at TEXT
  );`);
    for (const column of ["resident_harness TEXT", "resident_launch_id INTEGER", "resident_bind_nonce_hash TEXT", "enrollment_json TEXT"])
        try {
            db.exec(`ALTER TABLE autonomy_source_grants ADD COLUMN ${column}`);
        }
        catch { }
}
function row(value: Record<string, any>): SourceGrant {
    return { schemaVersion: 1, grantId: value.grant_id, residentHandle: value.resident_handle,
        residentMachine: value.resident_machine, residentSessionUuid: value.resident_session_uuid,
        residentHarness: value.resident_harness ?? null, residentLaunchId: value.resident_launch_id ?? null,
        residentBindNonceHash: value.resident_bind_nonce_hash ?? null,
        sourceKinds: JSON.parse(value.source_kinds_json), notBefore: value.not_before, titlePrefix: value.title_prefix,
        scope: JSON.parse(value.scope_json), enrollment: value.enrollment_json ? JSON.parse(value.enrollment_json) : null,
        enrolledByUser: value.enrolled_by_user, createdAt: value.created_at,
        expiresAt: value.expires_at, revokedAt: value.revoked_at, acknowledgedAt: value.acknowledged_at };
}
export function listSourceGrants(db: DB): SourceGrant[] {
    ensureSourceGrantSchema(db);
    return (db.prepare("SELECT * FROM autonomy_source_grants ORDER BY created_at DESC LIMIT 50").all() as Record<string, any>[]).map(row);
}
export function revokeSourceGrant(db: DB, grantId: string, now: number): boolean {
    ensureSourceGrantSchema(db);
    return db.prepare("UPDATE autonomy_source_grants SET revoked_at=COALESCE(revoked_at,?) WHERE grant_id=?").run(iso(now), grantId).changes === 1;
}
export function enrolSourceGrant(db: DB, ownerUserId: number, input: {
    sourceKinds: unknown;
    notBefore: unknown;
    titlePrefix: unknown;
    scope: unknown;
    ttlSeconds: unknown;
    enrollment?: unknown;
}, now: number): {
    grant: SourceGrant;
    secret: string;
} {
    ensureSourceGrantSchema(db);
    if (!Number.isSafeInteger(ownerUserId) || ownerUserId < 1)
        fail("forbidden", "Owner operator required.");
    const kinds = Array.isArray(input.sourceKinds) ? [...new Set(input.sourceKinds as SourceKind[])].sort() : [];
    if (!kinds.length || kinds.some(kind => !SOURCE_KINDS.includes(kind)))
        fail("invalid_input", "Choose at least one supported source kind.");
    if (kinds.some(kind => !PROVABLE_SOURCE_KINDS.includes(kind)))
        fail("forbidden", `Only ${PROVABLE_SOURCE_KINDS.join(", ")} carries server-provable ingress; an earmark-labelled request needs an operator import instead.`);
    if (typeof input.notBefore !== "string" || !Number.isFinite(Date.parse(input.notBefore)))
        fail("invalid_input", "Supply an explicit notBefore cutoff.");
    if (typeof input.titlePrefix !== "string" || !input.titlePrefix.trim() || input.titlePrefix.length > 64 || /[\x00-\x1f\x7f]/.test(input.titlePrefix))
        fail("invalid_input", "Invalid title prefix.");
    if (!Number.isSafeInteger(input.ttlSeconds) || (input.ttlSeconds as number) < 300 || (input.ttlSeconds as number) > 90 * 86400)
        fail("invalid_input", "Use ttlSeconds between 300 and 90 days.");
    const resident = residentBinding(db);
    if (!resident?.sessionUuid)
        fail("fenced", "No resident binding is configured to enrol against.");
    const bound = resident!;
    if (!bound.harness || bound.launchId === null)
        fail("fenced", "The resident binding has no harness or launch generation to freeze against.");
    const live = db.prepare("SELECT 1 FROM autonomy_source_grants WHERE revoked_at IS NULL AND expires_at>?").get(now);
    if (live)
        fail("conflict", "A source grant is already enrolled. Revoke it before enrolling another.");
    const scope = validateAutonomyScope(input.scope);
    const enrollment = input.enrollment === undefined || input.enrollment === null
        ? null : validateEnrollmentPolicy(input.enrollment, scope);
    const grantId = randomUUID(), secret = "em_source_" + randomBytes(32).toString("hex");
    db.prepare(`INSERT INTO autonomy_source_grants(grant_id,secret_sha256,resident_handle,resident_machine,resident_session_uuid,
    resident_harness,resident_launch_id,resident_bind_nonce_hash,
    source_kinds_json,not_before,title_prefix,scope_json,enrollment_json,enrolled_by_user,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(grantId, hash(secret), bound.handle, bound.machine, bound.sessionUuid, bound.harness, bound.launchId, bound.bindNonceHash, JSON.stringify(kinds), iso(Date.parse(input.notBefore as string)), input.titlePrefix as string, JSON.stringify(scope), enrollment ? JSON.stringify(enrollment) : null, ownerUserId, iso(now), now + (input.ttlSeconds as number) * 1000);
    const grant = db.prepare("SELECT * FROM autonomy_source_grants WHERE grant_id=?").get(grantId) as Record<string, any>;
    return { grant: row(grant), secret };
}
export function checkSourceGrant(db: DB, secret: unknown, now: number): SourceGrantCheck {
    ensureSourceGrantSchema(db);
    if (typeof secret !== "string" || !SECRET.test(secret))
        return { ok: false, reason: "grant_absent_or_malformed" };
    const found = db.prepare("SELECT * FROM autonomy_source_grants WHERE secret_sha256=?").get(hash(secret)) as Record<string, any> | undefined;
    if (!found)
        return { ok: false, reason: "grant_unknown" };
    const grant = row(found);
    if (grant.revokedAt)
        return { ok: false, reason: "grant_revoked" };
    if (grant.expiresAt <= now)
        return { ok: false, reason: "grant_expired" };
    const resident = residentBinding(db);
    if (!resident?.sessionUuid)
        return { ok: false, reason: "resident_unbound" };
    if (resident.handle !== grant.residentHandle || resident.machine !== grant.residentMachine ||
        resident.sessionUuid !== grant.residentSessionUuid)
        return { ok: false, reason: "resident_binding_changed" };
    if (resident.harness !== grant.residentHarness)
        return { ok: false, reason: "resident_harness_changed" };
    if (resident.launchId !== grant.residentLaunchId)
        return { ok: false, reason: "resident_launch_generation_changed" };
    if (resident.bindNonceHash !== grant.residentBindNonceHash)
        return { ok: false, reason: "resident_bind_nonce_changed" };
    return { ok: true, grant };
}
export function acknowledgeSourceGrant(db: DB, grantId: string, now: number): void {
    db.prepare("UPDATE autonomy_source_grants SET acknowledged_at=COALESCE(acknowledged_at,?) WHERE grant_id=?").run(iso(now), grantId);
}
export type SourceImportRequest = {
    requestId: unknown;
    expectedContentSha256: unknown;
    goalId?: unknown;
    expectedGoalRevision?: unknown;
};
export function resolveSourceImport(db: DB, grant: SourceGrant, input: SourceImportRequest): {
    request: VerifiedOwnerRequest;
} {
    if (typeof input.expectedContentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedContentSha256))
        fail("invalid_input", "Supply the expected content hash of the request being imported.");
    const verified = verifiedOwnerRequest(db, input.requestId);
    if (!verified.ok)
        fail(verified.reason === "request_missing" ? "not_found" : "forbidden", `This is not a verified owner request: ${verified.reason}`);
    const request = verified.ok ? verified.request : fail("forbidden", "unreachable");
    if (!grant.sourceKinds.includes(request.source as SourceKind))
        fail("forbidden", "This source kind is outside the grant.");
    if (!request.ingressProven)
        fail("forbidden", "That request carries no server-provable ingress; import it explicitly as the operator instead.");
    if (Date.parse(request.createdAt) < Date.parse(grant.notBefore))
        fail("forbidden", "This request predates the grant's cutoff.");
    if (request.contentSha256 !== input.expectedContentSha256)
        fail("conflict", "The stored request content does not match the expected hash.");
    return { request };
}
export function assertGrantMayCorrect(db: DB, grant: SourceGrant, goalId: string, goalScope: AutonomyScope): void {
    if (!goalEstablishedByGrant(db, goalId, grant.grantId))
        fail("forbidden", "This grant did not establish that goal, so it cannot correct it.");
    const frozen = grant.scope as AutonomyScope | null;
    if (!frozen || !autonomyScopeIsSubset(goalScope, frozen))
        fail("forbidden", "That goal's current scope is no longer inside this grant's frozen scope.");
}
export function residentSessionBound(db: DB, machineName: string, sessionHeader: unknown, excluded: (machine: string, session: string) => boolean): {
    ok: boolean;
    reason: string;
} {
    const resident = residentBinding(db);
    if (!resident?.sessionUuid)
        return { ok: false, reason: "resident_unbound" };
    if (resident.machine !== machineName)
        return { ok: false, reason: "device_is_not_the_resident_machine" };
    if (typeof sessionHeader !== "string" || sessionHeader !== resident.sessionUuid)
        return { ok: false, reason: "resident_session_mismatch" };
    if (excluded(resident.machine, resident.sessionUuid))
        return { ok: false, reason: "resident_session_excluded" };
    return { ok: true, reason: "bound" };
}
