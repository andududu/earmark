import { createHash, randomUUID } from "node:crypto";
import fsDefault from "node:fs";
import path from "node:path";
import type { DB } from "./db.js";
import type { Statement } from "better-sqlite3";
import { ignoredFolders, ignoredSession, reservedIncognitoPath, withinExcludedFolder as withinFolder } from "./ignore.js";
export const PATH_EVIDENCE_SCHEMA_VERSION = 1;
export const POLICY_FRESHNESS_MS = 10 * 60000;
export const OBSERVATION_SKEW_MS = 5 * 60000;
export const MAX_SESSION_OBSERVATIONS = 256;
const MAX_PATH_BYTES = 4096;
export type CanonicalPathStatus = "resolved" | "resolved_partial" | "unavailable";
export interface CanonicalPathObservation {
    canonicalPath: string;
    status: CanonicalPathStatus;
    identity: string | null;
}
export interface PathResolver {
    realpathSync(target: string): string;
    statSync(target: string, options: {
        bigint: true;
    }): {
        dev: bigint;
        ino: bigint;
        birthtimeNs: bigint;
        isDirectory(): boolean;
    };
}
export interface PolicyRevision {
    id: string;
    epoch: number;
    digest: string;
}
const sameRevision = (a: PolicyRevision, b: PolicyRevision) => a.id === b.id && a.epoch === b.epoch && a.digest === b.digest;
export interface SessionPathEvidence {
    schemaVersion: 1;
    originalPath: string;
    canonicalPath: string;
    status: CanonicalPathStatus;
    identity: string | null;
    capture: CaptureScope | null;
    observedAt: string;
    policy: PolicyRevision;
}
export type PolicyPathObservation = {
    path: string;
    canonicalPath: string;
    status: CanonicalPathStatus;
};
export type PolicyPathPage = {
    revision: PolicyRevision | null;
    sequence: number;
    paths: PolicyPathObservation[];
};
const UNPINNED: PolicyRevision = { id: "", epoch: 0, digest: "" };
export const MAX_POLICY_PATHS = 64;
export function validPolicyPathPage(value: unknown): PolicyPathPage {
    return parsePolicyPathPage(value);
}
function parsePolicyPathPage(value: unknown, keepRefusals = false): PolicyPathPage {
    if (value && typeof value === "object" && !Array.isArray(value) && "paths" in value) {
        const candidate = value as {
            revision?: unknown;
            sequence?: unknown;
            paths?: unknown;
        };
        const sequence = Number.isSafeInteger(candidate.sequence) && (candidate.sequence as number) >= 0 ? candidate.sequence as number : 0;
        const revision = validPolicyRevision(candidate.revision);
        return { revision: sequence > 0 ? revision : null, sequence, paths: parsePolicyPaths(candidate.paths, keepRefusals) };
    }
    return { revision: null, sequence: 0, paths: parsePolicyPaths(value, keepRefusals) };
}
export function nextPolicyObservationSequence(db: DB, machine: string, revision: PolicyRevision): number {
    ensureSessionPathEvidenceSchema(db);
    const legacyKey = `collection_policy_observation:${machine}`;
    const legacy = db.prepare("SELECT v FROM meta WHERE k=?").get(legacyKey) as {
        v: string;
    } | undefined;
    if (legacy) {
        try {
            const previous = JSON.parse(legacy.v) as {
                lineage?: unknown;
                sequence?: unknown;
            };
            if (typeof previous.lineage === "string" && Number.isSafeInteger(previous.sequence))
                db.prepare("INSERT OR IGNORE INTO collection_policy_observation_counter(machine,lineage,sequence) VALUES (?,?,?)")
                    .run(machine, previous.lineage, previous.sequence as number);
        }
        catch { }
        db.prepare("DELETE FROM meta WHERE k=?").run(legacyKey);
    }
    const allocated = db.prepare(`INSERT INTO collection_policy_observation_counter(machine,lineage,sequence)
    VALUES (?,?,1)
    ON CONFLICT(machine) DO UPDATE SET
      sequence = collection_policy_observation_counter.sequence + 1,
      lineage = excluded.lineage
    RETURNING sequence`).get(machine, revision.id) as {
        sequence: number;
    };
    return allocated.sequence;
}
export function policyRotationCursor(db: DB, machine: string): number {
    if (!hasTable(db, "collection_policy_observation_counter"))
        return 0;
    const row = db.prepare("SELECT cursor FROM collection_policy_observation_counter WHERE machine=?")
        .get(machine) as {
        cursor: number;
    } | undefined;
    return Number.isSafeInteger(row?.cursor) ? row!.cursor : 0;
}
export function setPolicyRotationCursor(db: DB, machine: string, cursor: number): void {
    if (!hasTable(db, "collection_policy_observation_counter"))
        return;
    db.prepare("UPDATE collection_policy_observation_counter SET cursor=? WHERE machine=?").run(cursor, machine);
}
const STATUS_RANK: Record<CanonicalPathStatus, number> = { resolved: 0, resolved_partial: 1, unavailable: 2 };
export function validPolicyPaths(value: unknown): PolicyPathObservation[] {
    return parsePolicyPaths(value);
}
function parsePolicyPaths(value: unknown, keepRefusals = false): PolicyPathObservation[] {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value) || value.length > MAX_POLICY_PATHS)
        return [];
    const observations: PolicyPathObservation[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
            return [];
        const folder = normalizeObservedPath((entry as Record<string, unknown>).path);
        const canonical = normalizeObservedPath((entry as Record<string, unknown>).canonicalPath);
        const status = (entry as Record<string, unknown>).status;
        if (folder === null || canonical === null)
            return [];
        if (status !== "resolved" && status !== "resolved_partial" && status !== "unavailable")
            return [];
        if (folder === "/" || canonical === "/") {
            if (keepRefusals && folder !== "/")
                observations.push({ path: folder, canonicalPath: "", status: "unavailable" });
            continue;
        }
        observations.push({ path: folder, canonicalPath: canonical, status });
    }
    return observations;
}
export interface SessionPathObservation {
    originalPath: string;
    canonicalPath: string;
    status: CanonicalPathStatus;
    identity: string | null;
    capture: CaptureScope | null;
    policy: PolicyRevision;
    observedAt: string;
}
export interface ArchiveSourceScope {
    sourceId: string;
    generation: string;
    start: number;
    end: number;
}
export interface CaptureScope extends ArchiveSourceScope {
}
const coversRow = (scope: CaptureScope, row: ArchiveSourceScope) => scope.sourceId === row.sourceId && scope.generation === row.generation &&
    row.start >= scope.start && row.end <= scope.end;
export type ArchiveWithholdReason = "session_unknown" | "session_excluded" | "path_excluded" | "incognito" | "path_evidence_legacy" | "path_evidence_stale" | "path_evidence_unavailable" | "path_evidence_partial" | "path_history_truncated" | "policy_evidence_incomplete" | "policy_evidence_unbounded";
export type ArchiveTextAccess = {
    allowed: true;
    evidence: {
        policy: PolicyRevision;
        observedAt: string;
    };
    covers(row: {
        provenance: ArchiveSourceScope;
    }): boolean;
    coveredSources: string[];
} | {
    allowed: false;
    reason: ArchiveWithholdReason;
    refreshable: boolean;
    detail: string;
};
const WITHHELD: Record<ArchiveWithholdReason, {
    refreshable: boolean;
    detail: string;
}> = {
    session_unknown: { refreshable: false, detail: "No archived session has that identity on this device." },
    session_excluded: { refreshable: false, detail: "This session was excluded from collection." },
    path_excluded: { refreshable: false, detail: "The session's working folder is excluded on its device." },
    incognito: { refreshable: false, detail: "Incognito sessions are never archived." },
    path_evidence_legacy: { refreshable: true, detail: "Archived before the source device reported a canonical working folder; text stays withheld until it re-observes." },
    path_evidence_stale: { refreshable: true, detail: "The source device last observed its working folder under an older exclusion policy; text stays withheld until it re-observes." },
    path_evidence_unavailable: { refreshable: true, detail: "The source device could not establish a canonical working folder; text stays withheld until it can." },
    path_evidence_partial: { refreshable: true, detail: "The source device's working folder no longer exists, so only its parent directories could be resolved; text stays withheld while that is all the evidence there is." },
    path_history_truncated: { refreshable: false, detail: "This session's working folder changed more times than its history can hold, so which text came from where can no longer be established." },
    policy_evidence_incomplete: { refreshable: true, detail: "The device has not reported, in one look, what every one of its excluded folders really is, so text stays withheld until it does." },
    policy_evidence_unbounded: { refreshable: false, detail: "This device has more excluded folders than one observation can establish, so its archived text stays withheld. Removing exclusions restores it." },
};
const archiveWithheld = (reason: ArchiveWithholdReason): ArchiveTextAccess => ({ allowed: false, reason, ...WITHHELD[reason] });
export function normalizeObservedPath(value: unknown): string | null {
    if (typeof value !== "string" || !value.startsWith("/") || value.includes("\0") ||
        Buffer.byteLength(value, "utf8") > MAX_PATH_BYTES || /[\x00-\x1f]/.test(value))
        return null;
    const normalized = path.posix.normalize(value).replace(/(?!^)\/$/, "");
    return normalized.startsWith("/") ? normalized : null;
}
export function observeCanonicalPath(cwd: string, io: PathResolver = fsDefault): CanonicalPathObservation {
    const normalized = normalizeObservedPath(cwd);
    const unavailable = (canonicalPath: string): CanonicalPathObservation => ({ canonicalPath, status: "unavailable", identity: null });
    if (normalized === null)
        return unavailable(typeof cwd === "string" ? cwd.slice(0, MAX_PATH_BYTES) : "");
    const parts = normalized.split("/").slice(1).filter(part => part.length > 0);
    for (let depth = parts.length; depth >= 0; depth--) {
        const prefix = depth === 0 ? "/" : `/${parts.slice(0, depth).join("/")}`;
        let real: string;
        try {
            real = io === fsDefault ? fsDefault.realpathSync.native(prefix) : io.realpathSync(prefix);
        }
        catch (error) {
            if ((error as {
                code?: string;
            } | null)?.code === "ENOENT")
                continue;
            return unavailable(normalized);
        }
        const rest = parts.slice(depth);
        const base = normalizeObservedPath(real);
        if (base === null)
            return unavailable(normalized);
        const canonical = normalizeObservedPath(rest.length ? `${base === "/" ? "" : base}/${rest.join("/")}` : base);
        if (canonical === null)
            return unavailable(normalized);
        if (rest.length)
            return { canonicalPath: canonical, status: "resolved_partial", identity: null };
        let identity: string | null = null;
        try {
            const stat = io.statSync(canonical, { bigint: true });
            if (stat.isDirectory())
                identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
        }
        catch { }
        return identity === null
            ? { canonicalPath: canonical, status: "resolved_partial", identity: null }
            : { canonicalPath: canonical, status: "resolved", identity };
    }
    return unavailable(normalized);
}
export function policyDigest(db: DB, machine: string): string {
    const paths = ignoredFolders(db, machine).map(row => row.path).sort();
    return createHash("sha256").update(JSON.stringify([PATH_EVIDENCE_SCHEMA_VERSION, machine, paths])).digest("hex");
}
function ensurePolicyRevisionSchema(db: DB): void {
    if (revisionSchema.has(db))
        return;
    db.exec(`CREATE TABLE IF NOT EXISTS collection_policy_mutations (machine TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS collection_policy_lineage (machine TEXT PRIMARY KEY, lineage TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS ignored_folders_revision_insert AFTER INSERT ON ignored_folders BEGIN
    INSERT INTO collection_policy_mutations(machine,count) VALUES (NEW.machine,1)
      ON CONFLICT(machine) DO UPDATE SET count=count+1;
  END;
  CREATE TRIGGER IF NOT EXISTS ignored_folders_revision_delete AFTER DELETE ON ignored_folders BEGIN
    INSERT INTO collection_policy_mutations(machine,count) VALUES (OLD.machine,1)
      ON CONFLICT(machine) DO UPDATE SET count=count+1;
  END;
  CREATE TRIGGER IF NOT EXISTS ignored_folders_revision_update AFTER UPDATE ON ignored_folders BEGIN
    INSERT INTO collection_policy_mutations(machine,count) VALUES (NEW.machine,1)
      ON CONFLICT(machine) DO UPDATE SET count=count+1;
    INSERT INTO collection_policy_mutations(machine,count) VALUES (OLD.machine,1)
      ON CONFLICT(machine) DO UPDATE SET count=count+1;
  END;`);
    revisionSchema.add(db);
}
const revisionSchema = new WeakSet<object>();
export function policyRevision(db: DB, machine: string): PolicyRevision {
    ensurePolicyRevisionSchema(db);
    const digest = policyDigest(db, machine);
    const counted = db.prepare("SELECT count FROM collection_policy_mutations WHERE machine=?").get(machine) as {
        count: number;
    } | undefined;
    const epoch = Number.isSafeInteger(counted?.count) ? counted!.count : 0;
    const stored = db.prepare("SELECT lineage FROM collection_policy_lineage WHERE machine=?").get(machine) as {
        lineage: string;
    } | undefined;
    if (stored && LINEAGE.test(stored.lineage))
        return { id: stored.lineage, epoch, digest };
    const lineage = randomUUID();
    db.prepare("INSERT INTO collection_policy_lineage(machine,lineage) VALUES (?,?) ON CONFLICT(machine) DO UPDATE SET lineage=excluded.lineage")
        .run(machine, lineage);
    return { id: lineage, epoch, digest };
}
export const publishPolicyRevision = policyRevision;
const LINEAGE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function policyRevisionWire(db: DB, machine: string): PolicyRevision & {
    schemaVersion: 1;
} {
    return { schemaVersion: PATH_EVIDENCE_SCHEMA_VERSION, ...policyRevision(db, machine) };
}
export function validPolicyRevision(value: unknown, digest?: string): PolicyRevision | null {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const candidate = value as Record<string, unknown>;
    if (candidate.schemaVersion !== undefined && candidate.schemaVersion !== PATH_EVIDENCE_SCHEMA_VERSION)
        return null;
    if (typeof candidate.id !== "string" || !LINEAGE.test(candidate.id))
        return null;
    if (!Number.isSafeInteger(candidate.epoch) || (candidate.epoch as number) < 0)
        return null;
    if (typeof candidate.digest !== "string" || !/^[a-f0-9]{64}$/.test(candidate.digest))
        return null;
    if (digest !== undefined && candidate.digest !== digest)
        return null;
    return { id: candidate.id, epoch: candidate.epoch as number, digest: candidate.digest };
}
export function ensureSessionPathEvidenceSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS session_path_evidence (
    machine_id INTEGER NOT NULL, session_key TEXT NOT NULL,
    original_path TEXT NOT NULL, canonical_path TEXT NOT NULL, status TEXT NOT NULL,
    identity TEXT, source_id TEXT NOT NULL DEFAULT '', generation TEXT NOT NULL DEFAULT '',
    range_start INTEGER NOT NULL DEFAULT 0, range_end INTEGER NOT NULL DEFAULT 0,
    policy_id TEXT NOT NULL, policy_epoch INTEGER NOT NULL, policy_digest TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (machine_id, session_key, original_path, canonical_path, source_id, generation)
  );
  CREATE INDEX IF NOT EXISTS session_path_evidence_session ON session_path_evidence(machine_id,session_key);
  CREATE TABLE IF NOT EXISTS collection_policy_observation_counter (
    machine TEXT PRIMARY KEY, lineage TEXT NOT NULL, sequence INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS session_path_latch (
    machine_id INTEGER NOT NULL, session_key TEXT NOT NULL, reason TEXT NOT NULL,
    latched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (machine_id, session_key)
  );
  CREATE TABLE IF NOT EXISTS policy_path_evidence (
    machine TEXT NOT NULL, folder_path TEXT NOT NULL, canonical_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'resolved', sequence INTEGER NOT NULL DEFAULT 0,
    source_sequence INTEGER NOT NULL DEFAULT 0,
    policy_id TEXT NOT NULL, policy_epoch INTEGER NOT NULL, policy_digest TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (machine, folder_path, canonical_path)
  );
  CREATE TABLE IF NOT EXISTS conversation_refresh (
    machine TEXT NOT NULL, session_key TEXT NOT NULL, reason TEXT NOT NULL,
    requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    applied_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (machine, session_key)
  );`);
    try {
        db.exec("ALTER TABLE policy_path_evidence ADD COLUMN status TEXT NOT NULL DEFAULT 'resolved'");
    }
    catch { }
    try {
        db.exec("ALTER TABLE policy_path_evidence ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
    try {
        db.exec("ALTER TABLE policy_path_evidence ADD COLUMN source_sequence INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
    try {
        db.exec("ALTER TABLE collection_policy_observation_counter ADD COLUMN cursor INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
}
export const MAX_REFRESH_REQUESTS = 256;
export const MAX_REFRESH_ATTEMPTS = 3;
export function requestConversationRefresh(db: DB, machine: string, sessionKey: string, reason: ArchiveWithholdReason): void {
    ensureSessionPathEvidenceSchema(db);
    if ((db.prepare("SELECT count(*) AS n FROM conversation_refresh WHERE machine=?").get(machine) as {
        n: number;
    }).n >= MAX_REFRESH_REQUESTS &&
        !db.prepare("SELECT 1 FROM conversation_refresh WHERE machine=? AND session_key=?").get(machine, sessionKey))
        return;
    db.prepare(`INSERT INTO conversation_refresh(machine,session_key,reason) VALUES (?,?,?)
    ON CONFLICT(machine,session_key) DO UPDATE SET reason=excluded.reason`).run(machine, sessionKey, reason);
}
export function clearConversationRefresh(db: DB, machine: string, sessionKey: string): void {
    if (!hasTable(db, "conversation_refresh"))
        return;
    db.prepare("DELETE FROM conversation_refresh WHERE machine=? AND session_key=?").run(machine, sessionKey);
}
export function pendingConversationRefresh(db: DB, machine: string): string[] {
    if (!hasTable(db, "conversation_refresh"))
        return [];
    return (db.prepare("SELECT session_key FROM conversation_refresh WHERE machine=? ORDER BY requested_at,session_key LIMIT ?")
        .all(machine, MAX_REFRESH_REQUESTS) as {
        session_key: string;
    }[]).map(row => row.session_key);
}
export function mirrorConversationRefresh(db: DB, machine: string, keys: unknown): void {
    if (!Array.isArray(keys) || keys.some(key => typeof key !== "string" || key.length > 1024))
        return;
    const wanted = keys.slice(0, MAX_REFRESH_REQUESTS) as string[];
    ensureSessionPathEvidenceSchema(db);
    db.transaction(() => {
        const keep = new Set(wanted);
        for (const row of db.prepare("SELECT session_key FROM conversation_refresh WHERE machine=?").all(machine) as {
            session_key: string;
        }[])
            if (!keep.has(row.session_key))
                db.prepare("DELETE FROM conversation_refresh WHERE machine=? AND session_key=?").run(machine, row.session_key);
        for (const key of wanted)
            db.prepare("INSERT OR IGNORE INTO conversation_refresh(machine,session_key,reason) VALUES (?,?,'hub_requested')").run(machine, key);
    })();
}
export function claimConversationRefresh(db: DB, machine: string, limit: number): string[] {
    if (!hasTable(db, "conversation_refresh"))
        return [];
    const rows = db.prepare(`SELECT session_key FROM conversation_refresh
    WHERE machine=? AND attempts<? ORDER BY applied_at IS NOT NULL,requested_at,session_key LIMIT ?`)
        .all(machine, MAX_REFRESH_ATTEMPTS, limit) as {
        session_key: string;
    }[];
    const mark = db.prepare(`UPDATE conversation_refresh SET applied_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    attempts=attempts+1 WHERE machine=? AND session_key=?`);
    for (const row of rows)
        mark.run(machine, row.session_key);
    return rows.map(row => row.session_key);
}
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hasEvidenceTable = (db: DB) => hasTable(db, "session_path_evidence");
export function validSessionPathEvidence(value: unknown, now = Date.now()): SessionPathEvidence | null {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const candidate = value as Record<string, unknown>;
    if (candidate.schemaVersion !== PATH_EVIDENCE_SCHEMA_VERSION)
        return null;
    const originalPath = normalizeObservedPath(candidate.originalPath);
    const canonicalPath = normalizeObservedPath(candidate.canonicalPath);
    if (originalPath === null || canonicalPath === null)
        return null;
    if (candidate.status !== "resolved" && candidate.status !== "resolved_partial" && candidate.status !== "unavailable")
        return null;
    const identity = candidate.identity;
    if (identity !== null && (typeof identity !== "string" || !/^[0-9]+:[0-9]+:[0-9]+$/.test(identity)))
        return null;
    if (candidate.status === "resolved" && identity === null)
        return null;
    let capture: CaptureScope | null = null;
    if (candidate.capture !== null && candidate.capture !== undefined) {
        const scope = candidate.capture as Record<string, unknown>;
        if (typeof scope !== "object" || Array.isArray(scope) ||
            typeof scope.sourceId !== "string" || !/^[a-f0-9]{64}$/.test(scope.sourceId) ||
            typeof scope.generation !== "string" || !/^[a-f0-9]{64}$/.test(scope.generation) ||
            !Number.isSafeInteger(scope.start) || (scope.start as number) < 0 ||
            !Number.isSafeInteger(scope.end) || (scope.end as number) < (scope.start as number))
            return null;
        capture = { sourceId: scope.sourceId, generation: scope.generation, start: scope.start as number, end: scope.end as number };
    }
    const observedAt = candidate.observedAt;
    if (typeof observedAt !== "string" || observedAt.length > 40)
        return null;
    const parsed = Date.parse(observedAt);
    if (!Number.isFinite(parsed) || parsed > now + OBSERVATION_SKEW_MS)
        return null;
    const policy = validPolicyRevision(candidate.policy);
    if (!policy)
        return null;
    return { schemaVersion: 1, originalPath, canonicalPath, status: candidate.status,
        identity: identity as string | null, capture, observedAt: new Date(parsed).toISOString(), policy };
}
export function recordSessionPathEvidence(db: DB, machineId: number, machine: string, sessionKey: string, evidence: SessionPathEvidence): void {
    ensureSessionPathEvidenceSchema(db);
    const current = policyRevision(db, machine);
    const sourceId = evidence.capture?.sourceId ?? "", generation = evidence.capture?.generation ?? "";
    const start = evidence.capture?.start ?? 0, end = evidence.capture?.end ?? 0;
    const key = [machineId, sessionKey, evidence.originalPath, evidence.canonicalPath, sourceId, generation];
    const where = `WHERE machine_id=? AND session_key=? AND original_path=? AND canonical_path=? AND source_id=? AND generation=?`;
    const existing = db.prepare(`SELECT status,identity,range_start,range_end,policy_id,policy_epoch,policy_digest
    FROM session_path_evidence ${where}`).get(...key) as {
        status: string;
        identity: string | null;
        range_start: number;
        range_end: number;
        policy_id: string;
        policy_epoch: number;
        policy_digest: string;
    } | undefined;
    if (!existing) {
        if (latchOverflowingPathHistory(db, machineId, sessionKey))
            return;
        db.prepare(`INSERT INTO session_path_evidence
        (machine_id,session_key,original_path,canonical_path,status,identity,source_id,generation,range_start,range_end,
         policy_id,policy_epoch,policy_digest,observed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(machineId, sessionKey, evidence.originalPath, evidence.canonicalPath, evidence.status, evidence.identity, sourceId, generation, start, end, evidence.policy.id, evidence.policy.epoch, evidence.policy.digest, evidence.observedAt);
        return;
    }
    const stored = { id: existing.policy_id, epoch: existing.policy_epoch, digest: existing.policy_digest };
    if (!sameRevision(evidence.policy, current) && sameRevision(stored, current))
        return;
    const contiguous = sameRevision(stored, evidence.policy) && existing.status === evidence.status &&
        existing.identity === evidence.identity && start <= existing.range_end && end >= existing.range_start;
    db.prepare(`UPDATE session_path_evidence SET status=?,identity=?,range_start=?,range_end=?,
    policy_id=?,policy_epoch=?,policy_digest=?,observed_at=?,recorded_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') ${where}`)
        .run(evidence.status, evidence.identity, contiguous ? Math.min(existing.range_start, start) : start, contiguous ? Math.max(existing.range_end, end) : end, evidence.policy.id, evidence.policy.epoch, evidence.policy.digest, evidence.observedAt, ...key);
}
export function sessionPathObservations(db: DB, machineId: number, sessionKey: string): SessionPathObservation[] {
    if (!hasEvidenceTable(db))
        return [];
    return (db.prepare(`SELECT original_path,canonical_path,status,identity,source_id,generation,range_start,range_end,
      policy_id,policy_epoch,policy_digest,observed_at
    FROM session_path_evidence WHERE machine_id=? AND session_key=? ORDER BY rowid DESC`)
        .all(machineId, sessionKey) as any[]).map(row => ({
        originalPath: row.original_path, canonicalPath: row.canonical_path, status: row.status, identity: row.identity,
        capture: row.source_id ? { sourceId: row.source_id, generation: row.generation, start: row.range_start, end: row.range_end } : null,
        policy: { id: row.policy_id, epoch: row.policy_epoch, digest: row.policy_digest }, observedAt: row.observed_at
    }));
}
export function latchOverflowingPathHistory(db: DB, machineId: number, sessionKey: string): boolean {
    if (!hasEvidenceTable(db))
        return false;
    if (pathHistoryLatched(db, machineId, sessionKey))
        return true;
    const { n } = db.prepare("SELECT count(*) AS n FROM session_path_evidence WHERE machine_id=? AND session_key=?")
        .get(machineId, sessionKey) as {
        n: number;
    };
    if (n < MAX_SESSION_OBSERVATIONS)
        return false;
    db.prepare("INSERT OR IGNORE INTO session_path_latch(machine_id,session_key,reason) VALUES (?,?,'path_history_truncated')")
        .run(machineId, sessionKey);
    return true;
}
export function pathHistoryLatched(db: DB, machineId: number, sessionKey: string): boolean {
    if (!hasTable(db, "session_path_latch"))
        return false;
    return !!db.prepare("SELECT 1 FROM session_path_latch WHERE machine_id=? AND session_key=?").get(machineId, sessionKey);
}
export function deleteSessionPathEvidence(db: DB, machineId: number, sessionKey: string): void {
    if (!hasEvidenceTable(db))
        return;
    db.prepare("DELETE FROM session_path_evidence WHERE machine_id=? AND session_key=?").run(machineId, sessionKey);
    if (hasTable(db, "session_path_latch"))
        db.prepare("DELETE FROM session_path_latch WHERE machine_id=? AND session_key=?").run(machineId, sessionKey);
}
export function recordPolicyPathEvidence(db: DB, machine: string, reported: unknown): boolean {
    const page = parsePolicyPathPage(reported, true);
    if (!page.paths.length)
        return false;
    ensureSessionPathEvidenceSchema(db);
    const revision = page.revision ?? UNPINNED, observedAt = new Date().toISOString();
    const insert = db.prepare(`INSERT INTO policy_path_evidence
      (machine,folder_path,canonical_path,status,sequence,source_sequence,policy_id,policy_epoch,policy_digest,observed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const update = db.prepare(`UPDATE policy_path_evidence SET status=?,sequence=?,source_sequence=?,
      policy_id=?,policy_epoch=?,policy_digest=?,observed_at=?,recorded_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE machine=? AND folder_path=? AND canonical_path=?`);
    let learned = false;
    for (const entry of page.paths) {
        if (!entry.canonicalPath)
            console.warn("[earmark] Skipping ignored folder: device reported the filesystem root.");
        const existing = db.prepare(`SELECT status,source_sequence FROM policy_path_evidence
      WHERE machine=? AND folder_path=? AND canonical_path=?`)
            .get(machine, entry.path, entry.canonicalPath) as {
            status: CanonicalPathStatus;
            source_sequence: number;
        } | undefined;
        const arrival = Number((db.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM policy_path_evidence").get() as {
            next: number;
        }).next);
        if (!existing) {
            insert.run(machine, entry.path, entry.canonicalPath, entry.status, arrival, page.sequence, revision.id, revision.epoch, revision.digest, observedAt);
            if (entry.path !== entry.canonicalPath)
                learned = true;
            continue;
        }
        if (page.sequence < existing.source_sequence)
            continue;
        if (page.sequence === existing.source_sequence &&
            STATUS_RANK[entry.status] <= STATUS_RANK[existing.status])
            continue;
        update.run(entry.status, arrival, page.sequence, revision.id, revision.epoch, revision.digest, observedAt, machine, entry.path, entry.canonicalPath);
    }
    return learned;
}
export function policyPathsCovered(db: DB, machine: string, under?: PolicyRevision): {
    covered: boolean;
    missing: string[];
    unbounded: boolean;
} {
    const roots = activeExclusionFolders(db, machine);
    if (!roots.length)
        return { covered: true, missing: [], unbounded: false };
    if (roots.length > MAX_POLICY_PATHS)
        return { covered: false, missing: roots, unbounded: true };
    const usable = new Set<string>(), denied = new Set<string>();
    if (hasTable(db, "policy_path_evidence")) {
        const latest = db.prepare("SELECT MAX(source_sequence) AS seq FROM policy_path_evidence WHERE machine=?")
            .get(machine) as {
            seq: number | null;
        };
        for (const row of db.prepare(`SELECT folder_path,status,policy_id,policy_epoch,policy_digest
      FROM policy_path_evidence WHERE machine=? AND source_sequence=?
      ORDER BY CASE status WHEN 'unavailable' THEN 0 ELSE 1 END, sequence DESC`)
            .all(machine, latest.seq ?? -1) as {
            folder_path: string;
            status: string;
            policy_id: string;
            policy_epoch: number;
            policy_digest: string;
        }[]) {
            if (usable.has(row.folder_path) || denied.has(row.folder_path))
                continue;
            if (row.status === "unavailable") {
                denied.add(row.folder_path);
                continue;
            }
            if (under && !sameRevision({ id: row.policy_id, epoch: row.policy_epoch, digest: row.policy_digest }, under)) {
                denied.add(row.folder_path);
                continue;
            }
            usable.add(row.folder_path);
        }
    }
    const missing = roots.filter(root => !usable.has(root));
    return { covered: missing.length === 0, missing, unbounded: false };
}
export function activeExclusionFolders(db: DB, machine: string, local = false): string[] {
    const rejected = new Set<string>();
    if (hasTable(db, "policy_path_evidence")) {
        for (const row of db.prepare(`SELECT p.folder_path,p.canonical_path FROM policy_path_evidence p
      WHERE p.machine=? AND p.source_sequence=(SELECT MAX(q.source_sequence)
        FROM policy_path_evidence q WHERE q.machine=p.machine AND q.folder_path=p.folder_path)`)
            .all(machine) as {
            folder_path: string;
            canonical_path: string;
        }[])
            if (normalizeObservedPath(row.canonical_path) === null || normalizeObservedPath(row.canonical_path) === "/")
                rejected.add(row.folder_path);
    }
    return ignoredFolders(db, machine).map(row => row.path).filter(folder => {
        const normalized = normalizeObservedPath(folder);
        const root = normalized === null || normalized === "/" || rejected.has(folder) ||
            (local && normalizeObservedPath(observeCanonicalPath(folder).canonicalPath) === "/");
        if (root)
            console.warn("[earmark] Skipping invalid ignored folder; no records will be removed on its account.");
        return !root;
    });
}
export function exclusionPaths(db: DB, machine: string, local = false): string[] {
    const folders = activeExclusionFolders(db, machine, local);
    if (!folders.length)
        return [];
    const paths = new Set(folders);
    if (hasTable(db, "policy_path_evidence"))
        for (const row of db.prepare("SELECT folder_path,canonical_path FROM policy_path_evidence WHERE machine=?")
            .all(machine) as {
            folder_path: string;
            canonical_path: string;
        }[])
            if (folders.includes(row.folder_path) && normalizeObservedPath(row.canonical_path) !== null &&
                normalizeObservedPath(row.canonical_path) !== "/")
                paths.add(row.canonical_path);
    return [...paths];
}
function sessionPathCandidates(observations: {
    original_path: string;
    canonical_path: string;
}[], cwd?: string | null, incoming?: SessionPathEvidence | null): string[] {
    const candidates = new Set<string>();
    const add = (value: string | null | undefined) => { const p = normalizeObservedPath(value); if (p !== null)
        candidates.add(p); };
    add(cwd);
    add(incoming?.originalPath);
    add(incoming?.canonicalPath);
    for (const observation of observations) {
        add(observation.original_path);
        add(observation.canonical_path);
    }
    return [...candidates];
}
export function sessionPathExcluded(db: DB, machineId: number, machine: string, sessionKey: string, cwd?: string | null, incoming?: SessionPathEvidence | null): boolean {
    return sessionPathExclusion(db, machineId, machine)(sessionKey, cwd, incoming);
}
export function sessionPathExclusion(db: DB, machineId: number, machine: string, folders = exclusionPaths(db, machine)): (sessionKey: string, cwd?: string | null, incoming?: SessionPathEvidence | null) => boolean {
    let observations: Statement<[
        number,
        string
    ], {
        original_path: string;
        canonical_path: string;
    }> | undefined;
    return (sessionKey, cwd, incoming) => {
        if (!observations && hasEvidenceTable(db))
            observations = db.prepare(`SELECT original_path,canonical_path
      FROM session_path_evidence WHERE machine_id=? AND session_key=?`);
        const paths = observations?.all(machineId, sessionKey) as {
            original_path: string;
            canonical_path: string;
        }[] | undefined;
        const candidates = sessionPathCandidates(paths ?? [], cwd, incoming);
        if (candidates.some(candidate => reservedIncognitoPath(db, machine, candidate)))
            return true;
        return candidates.some(candidate => folders.some(folder => withinFolder(candidate, folder)));
    };
}
export function sessionTextEvidence(db: DB, machineId: number, machine: string, sessionKey: string, incoming?: SessionPathEvidence | null): ArchiveTextAccess {
    if (pathHistoryLatched(db, machineId, sessionKey))
        return archiveWithheld("path_history_truncated");
    const current = policyRevision(db, machine);
    const coverage = policyPathsCovered(db, machine, current);
    if (coverage.unbounded)
        return archiveWithheld("policy_evidence_unbounded");
    if (!coverage.covered)
        return archiveWithheld("policy_evidence_incomplete");
    const observations = sessionPathObservations(db, machineId, sessionKey);
    const candidates = [...(incoming ? [incoming] : []), ...observations];
    if (!candidates.length)
        return archiveWithheld("path_evidence_legacy");
    const currentRevision = candidates.filter(candidate => sameRevision(candidate.policy, current));
    if (!currentRevision.length)
        return archiveWithheld("path_evidence_stale");
    const proved = currentRevision.filter(candidate => candidate.status === "resolved" && candidate.identity !== null);
    if (!proved.length)
        return archiveWithheld(currentRevision.some(candidate => candidate.status === "resolved_partial")
            ? "path_evidence_partial" : "path_evidence_unavailable");
    const scopes = proved.map(candidate => ({ scope: candidate.capture!, identity: candidate.identity! }))
        .filter(entry => entry.scope !== null);
    const claims = candidates.filter(candidate => candidate.capture && candidate.identity)
        .map(candidate => ({ scope: candidate.capture!, identity: candidate.identity! }));
    const contested = (row: ArchiveSourceScope, identity: string) => claims.some(claim => claim.identity !== identity && claim.scope.sourceId === row.sourceId && claim.scope.generation === row.generation &&
        row.start < claim.scope.end && row.end > claim.scope.start);
    return { allowed: true, evidence: { policy: proved[0].policy, observedAt: proved[0].observedAt },
        coveredSources: scopes.map(entry => `${entry.scope.sourceId}:${entry.scope.generation}:${entry.scope.start}-${entry.scope.end}`),
        covers: row => scopes.some(entry => coversRow(entry.scope, row.provenance) && !contested(row.provenance, entry.identity)) };
}
export function archiveTextAccess(db: DB, query: {
    machineId: number;
    machine: string;
    harness: string;
    sessionUuid: string;
}): ArchiveTextAccess {
    const { machineId, machine, harness, sessionUuid } = query;
    const session = db.prepare("SELECT cwd FROM sessions WHERE machine_id=? AND harness=? AND session_uuid=?")
        .get(machineId, harness, sessionUuid) as {
        cwd: string | null;
    } | undefined;
    if (!session)
        return archiveWithheld("session_unknown");
    const sessionKey = `${harness}:${sessionUuid}`;
    if (ignoredSession(db, machine, sessionUuid))
        return archiveWithheld("session_excluded");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get() &&
        db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? AND session_uuid=?").get(machine, sessionUuid))
        return archiveWithheld("incognito");
    if (sessionPathExcluded(db, machineId, machine, sessionKey, session.cwd))
        return archiveWithheld("path_excluded");
    if (pathHistoryLatched(db, machineId, sessionKey))
        return archiveWithheld("path_history_truncated");
    if (normalizeObservedPath(session.cwd) === null)
        return archiveWithheld("path_evidence_unavailable");
    return sessionTextEvidence(db, machineId, machine, sessionKey);
}
