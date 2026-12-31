import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.js";
import { writeDeviceFile, type Ssh } from "./capability-handoff.js";
import type { AutonomyAction, AutonomyStore } from "./autonomy-store.js";
import { ensureAutonomyCapabilities, mintStandingSupervisorCapability, resolveAutonomyCapability } from "./autonomy-capabilities.js";
import { checkSupervisor, readSupervisor } from "./autonomy-supervisor.js";
export const STANDING_OPERATIONS: readonly AutonomyAction[] = ["archive:read", "goal:read", "hierarchy:read", "task:read", "task:write"];
export const STANDING_TTL_SECONDS = 86400;
export const STANDING_RENEW_BELOW_MS = 12 * 3600000;
export const STANDING_GRANT_MAX_MS = 30 * 86400000;
export type StandingAccess = {
    capabilityId: string;
    path: string;
    machine: string | null;
    expiresAt: number;
    grantEndsAt: number;
    reused: boolean;
};
export type StandingResult = ({
    ok: true;
} & StandingAccess) | {
    ok: false;
    reason: string;
};
export function standingAccessPath(root: string, jobId: string): string {
    return path.join(root, "autonomy", "standing", `${jobId}.json`);
}
export function ensureStandingSchema(db: DB): void {
    ensureAutonomyCapabilities(db);
    db.exec(`CREATE TABLE IF NOT EXISTS autonomy_standing_access (
    job_id TEXT PRIMARY KEY, capability_id TEXT NOT NULL, assignment_id TEXT NOT NULL, generation INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, published_at TEXT NOT NULL)`);
    const cols = new Set((db.prepare("PRAGMA table_info(autonomy_standing_access)").all() as Array<{
        name: string;
    }>).map(c => c.name));
    for (const [name, type] of [["delivered_machine", "TEXT"], ["delivered_at", "INTEGER"], ["previous_json", "TEXT"],
        ["delivery_failed_at", "INTEGER"], ["last_outcome", "TEXT"]] as const)
        if (!cols.has(name))
            db.exec(`ALTER TABLE autonomy_standing_access ADD COLUMN ${name} ${type}`);
}
type Row = {
    job_id: string;
    capability_id: string;
    assignment_id: string;
    generation: number;
    expires_at: number;
    published_at: string;
    delivered_machine: string | null;
    delivered_at: number | null;
    previous_json: string | null;
    delivery_failed_at: number | null;
    last_outcome: string | null;
};
type Previous = {
    capabilityId: string;
    assignmentId: string;
    generation: number;
    expiresAt: number;
    publishedAt: string;
    deliveredMachine: string | null;
    deliveredAt: number | null;
};
const previousOf = (row: Row): Previous | null => { try {
    return row.previous_json ? JSON.parse(row.previous_json) : null;
}
catch {
    return null;
} };
export const remoteStandingPath = (jobId: string) => `$HOME/.earmark/autonomy/standing/${jobId}.json`;
export const STANDING_DELIVERY_RETRY_MS = 60000;
const revoke = (db: DB, capabilityId: string | null | undefined, now: number) => {
    if (capabilityId)
        db.prepare("UPDATE autonomy_capabilities SET revoked_at=COALESCE(revoked_at,?) WHERE id=?").run(now, capabilityId);
};
const capabilityLive = (db: DB, capabilityId: string, now: number) => {
    const cap = db.prepare("SELECT revoked_at,expires_at FROM autonomy_capabilities WHERE id=?").get(capabilityId) as {
        revoked_at: number | null;
        expires_at: number;
    } | undefined;
    return Boolean(cap && cap.revoked_at === null && cap.expires_at > now);
};
const machineName = (db: DB, machineId: number) => (db.prepare("SELECT name FROM machines WHERE id=?").get(machineId) as {
    name: string;
} | undefined)?.name ?? null;
type Prepared = {
    ok: true;
    assignment: NonNullable<ReturnType<typeof checkSupervisor>["assignment"]>;
    enrolledByUser: number;
    operations: AutonomyAction[];
    grantEndsAt: number;
    machine: string | null;
} | {
    ok: false;
    reason: string;
};
function prepare(db: DB, store: AutonomyStore, jobId: string, supervisorAssignmentId: string, now: number): Prepared {
    const check = checkSupervisor(db, store, jobId, "run:write", { assignmentId: supervisorAssignmentId });
    if (!check.ok || !check.assignment || !check.enrollment)
        return { ok: false, reason: check.reason ?? "supervisor_unavailable" };
    const grantEndsAt = Date.parse(check.enrollment.createdAt) + STANDING_GRANT_MAX_MS;
    if (!(grantEndsAt - now >= 60000))
        return { ok: false, reason: "grant_expired" };
    const assignment = check.assignment, scope = store.currentScope(assignment.assignmentId, assignment.generation).scope;
    const operations = STANDING_OPERATIONS.filter(op => scope?.actions.includes(op));
    if (!operations.includes("task:read") || !operations.includes("task:write"))
        return { ok: false, reason: "supervisor_scope_insufficient" };
    return { ok: true, assignment, enrolledByUser: check.enrollment.enrolledByUser, operations, grantEndsAt, machine: machineName(db, assignment.binding.machineId) };
}
const current = (row: Row | undefined, p: Extract<Prepared, {
    ok: true;
}>, now: number): row is Row => Boolean(row && row.assignment_id === p.assignment.assignmentId && row.generation === p.assignment.generation &&
    (row.expires_at - now > STANDING_RENEW_BELOW_MS || p.grantEndsAt - row.expires_at < 60000) && row.expires_at > now);
function readPublished(file: string): {
    id?: string;
    token?: string;
} | null {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch {
        return null;
    }
}
function publish(file: string, body: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(file), 0o700);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "w" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
}
export function ensureStandingAccess(db: DB, store: AutonomyStore, input: {
    jobId: string;
    supervisorAssignmentId: string;
    root: string;
    now: number;
    localMachine?: string;
}): StandingResult {
    ensureStandingSchema(db);
    const p = prepare(db, store, input.jobId, input.supervisorAssignmentId, input.now);
    if (!p.ok)
        return p;
    const { assignment, grantEndsAt, operations } = p;
    const row = db.prepare("SELECT * FROM autonomy_standing_access WHERE job_id=?").get(input.jobId) as Row | undefined;
    if (input.localMachine !== undefined && p.machine !== input.localMachine) {
        if (!p.machine)
            return { ok: false, reason: "supervisor_machine_unknown" };
        if (row && row.assignment_id === assignment.assignmentId && row.generation === assignment.generation &&
            row.delivered_machine === p.machine && row.delivered_at !== null && row.expires_at - input.now >= 60000 && capabilityLive(db, row.capability_id, input.now))
            return { ok: true, capabilityId: row.capability_id, path: remoteStandingPath(input.jobId), machine: p.machine, expiresAt: row.expires_at, grantEndsAt, reused: true };
        const previous = row ? previousOf(row) : null;
        if (previous && previous.assignmentId === assignment.assignmentId && previous.generation === assignment.generation &&
            previous.deliveredMachine === p.machine && previous.expiresAt - input.now >= 60000 && capabilityLive(db, previous.capabilityId, input.now))
            return { ok: true, capabilityId: previous.capabilityId, path: remoteStandingPath(input.jobId), machine: p.machine, expiresAt: previous.expiresAt, grantEndsAt, reused: true };
        return { ok: false, reason: "awaiting_delivery" };
    }
    const file = standingAccessPath(input.root, input.jobId);
    if (current(row, p, input.now) && row.delivered_machine === null) {
        const published = readPublished(file);
        const live = typeof published?.token === "string" ? resolveAutonomyCapability(db, store, published.token, input.now) : null;
        if (published?.id === row.capability_id && live?.capabilityId === row.capability_id)
            return { ok: true, capabilityId: row.capability_id, path: file, machine: input.localMachine ?? null, expiresAt: row.expires_at, grantEndsAt, reused: true };
    }
    let minted: ReturnType<typeof mintStandingSupervisorCapability>;
    try {
        minted = db.transaction(() => {
            const fresh = mintStandingSupervisorCapability(db, store, { jobId: input.jobId, enrolledByUser: p.enrolledByUser,
                assignmentId: assignment.assignmentId, operations,
                ttlSeconds: Math.min(STANDING_TTL_SECONDS, Math.floor((grantEndsAt - input.now) / 1000)) }, input.now);
            db.prepare(`INSERT INTO autonomy_standing_access(job_id,capability_id,assignment_id,generation,expires_at,published_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET capability_id=excluded.capability_id,assignment_id=excluded.assignment_id,
        generation=excluded.generation,expires_at=excluded.expires_at,published_at=excluded.published_at,
        delivered_machine=NULL,delivered_at=NULL,previous_json=NULL,delivery_failed_at=NULL,last_outcome='published'`)
                .run(input.jobId, fresh.id, fresh.assignmentId, fresh.bindingGeneration, fresh.expiresAt, new Date(input.now).toISOString());
            if (row && row.capability_id !== fresh.id)
                revoke(db, row.capability_id, input.now);
            if (row)
                revoke(db, previousOf(row)?.capabilityId, input.now);
            return fresh;
        })();
    }
    catch (error) {
        return { ok: false, reason: `standing_mint_${(error as {
                code?: string;
            }).code ?? "failed"}` };
    }
    try {
        publish(file, standingBody(input.jobId, minted, grantEndsAt));
    }
    catch {
        db.transaction(() => {
            revoke(db, minted.id, input.now);
            db.prepare("DELETE FROM autonomy_standing_access WHERE job_id=? AND capability_id=?").run(input.jobId, minted.id);
        })();
        return { ok: false, reason: "standing_publication_failed" };
    }
    return { ok: true, capabilityId: minted.id, path: file, machine: input.localMachine ?? null, expiresAt: minted.expiresAt, grantEndsAt, reused: false };
}
const standingBody = (jobId: string, minted: ReturnType<typeof mintStandingSupervisorCapability>, grantEndsAt: number) => JSON.stringify({ schemaVersion: 1, kind: "standing_review_access", jobId, id: minted.id, token: minted.token,
    assignmentId: minted.assignmentId, bindingGeneration: minted.bindingGeneration, operations: minted.operations, expiresAt: minted.expiresAt,
    grantEndsAt }) + "\n";
export type StandingDeliveryResult = {
    delivered: string[];
    reused: string[];
    held: Array<{
        jobId: string;
        reason: string;
    }>;
};
export async function deliverStandingAccess(db: DB, store: AutonomyStore, input: {
    now: number;
    localMachine: string;
    ssh?: Ssh;
    jobs: Array<{
        jobId: string;
        supervisorAssignmentId: string;
    }>;
}): Promise<StandingDeliveryResult> {
    ensureStandingSchema(db);
    const result: StandingDeliveryResult = { delivered: [], reused: [], held: [] };
    const outcome = db.prepare("UPDATE autonomy_standing_access SET last_outcome=? WHERE job_id=? AND last_outcome IS NOT 'delivering'");
    for (const job of input.jobs) {
        const held = (reason: string) => { result.held.push({ jobId: job.jobId, reason }); outcome.run(`held:${reason}`, job.jobId); };
        const p = prepare(db, store, job.jobId, job.supervisorAssignmentId, input.now);
        if (!p.ok) {
            held(p.reason);
            continue;
        }
        if (!p.machine) {
            held("supervisor_machine_unknown");
            continue;
        }
        if (p.machine === input.localMachine)
            continue;
        const row = db.prepare("SELECT * FROM autonomy_standing_access WHERE job_id=?").get(job.jobId) as Row | undefined;
        if (current(row, p, input.now) && row.last_outcome !== "delivering" && row.delivered_machine === p.machine && row.delivered_at !== null &&
            capabilityLive(db, row.capability_id, input.now)) {
            result.reused.push(job.jobId);
            continue;
        }
        if (row?.delivery_failed_at && input.now - row.delivery_failed_at < STANDING_DELIVERY_RETRY_MS) {
            held("delivery_retry_wait");
            continue;
        }
        const pending = row?.last_outcome === "delivering";
        const holding: Previous | null = row && !pending
            ? { capabilityId: row.capability_id, assignmentId: row.assignment_id, generation: row.generation, expiresAt: row.expires_at,
                publishedAt: row.published_at, deliveredMachine: row.delivered_machine, deliveredAt: row.delivered_at }
            : row ? previousOf(row) : null;
        let minted: ReturnType<typeof mintStandingSupervisorCapability>;
        try {
            minted = db.transaction(() => {
                const fresh = mintStandingSupervisorCapability(db, store, { jobId: job.jobId, enrolledByUser: p.enrolledByUser,
                    assignmentId: p.assignment.assignmentId, operations: p.operations,
                    ttlSeconds: Math.min(STANDING_TTL_SECONDS, Math.floor((p.grantEndsAt - input.now) / 1000)) }, input.now);
                if (pending)
                    revoke(db, row!.capability_id, input.now);
                db.prepare(`INSERT INTO autonomy_standing_access(job_id,capability_id,assignment_id,generation,expires_at,published_at,previous_json) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(job_id) DO UPDATE SET capability_id=excluded.capability_id,assignment_id=excluded.assignment_id,
          generation=excluded.generation,expires_at=excluded.expires_at,published_at=excluded.published_at,
          delivered_machine=NULL,delivered_at=NULL,previous_json=excluded.previous_json,last_outcome='delivering'`)
                    .run(job.jobId, fresh.id, fresh.assignmentId, fresh.bindingGeneration, fresh.expiresAt, new Date(input.now).toISOString(), holding ? JSON.stringify(holding) : null);
                return fresh;
            })();
        }
        catch (error) {
            held(`standing_mint_${(error as {
                code?: string;
            }).code ?? "failed"}`);
            continue;
        }
        try {
            await writeDeviceFile({ machine: p.machine, localMachine: input.localMachine, dir: "standing", name: `${job.jobId}.json`,
                body: standingBody(job.jobId, minted, p.grantEndsAt), ssh: input.ssh });
        }
        catch {
            db.transaction(() => {
                revoke(db, minted.id, input.now);
                if (holding)
                    db.prepare(`UPDATE autonomy_standing_access SET capability_id=?,assignment_id=?,generation=?,expires_at=?,published_at=?,
          delivered_machine=?,delivered_at=?,previous_json=NULL,delivery_failed_at=?,last_outcome='held:delivery_failed' WHERE job_id=? AND capability_id=?`)
                        .run(holding.capabilityId, holding.assignmentId, holding.generation, holding.expiresAt, holding.publishedAt, holding.deliveredMachine, holding.deliveredAt, input.now, job.jobId, minted.id);
                else
                    db.prepare("UPDATE autonomy_standing_access SET delivery_failed_at=?,last_outcome='held:delivery_failed' WHERE job_id=? AND capability_id=?")
                        .run(input.now, job.jobId, minted.id);
            })();
            held("delivery_failed");
            continue;
        }
        db.transaction(() => {
            if (holding && holding.capabilityId !== minted.id)
                revoke(db, holding.capabilityId, input.now);
            db.prepare(`UPDATE autonomy_standing_access SET delivered_machine=?,delivered_at=?,previous_json=NULL,delivery_failed_at=NULL,last_outcome='delivered'
        WHERE job_id=? AND capability_id=?`).run(p.machine, input.now, job.jobId, minted.id);
        })();
        if (!resolveAutonomyCapability(db, store, minted.token, input.now)) {
            held("revoked_during_issue");
            continue;
        }
        result.delivered.push(job.jobId);
    }
    return result;
}
export function standingAccessStatus(db: DB, jobId: string): {
    grantEndsAt: string | null;
    capabilityExpiresAt: string | null;
    deliveredTo: string | null;
    lastOutcome: string | null;
} {
    const enrollment = readSupervisor(db, jobId);
    const grantEndsAt = enrollment && !enrollment.revokedAt ? new Date(Date.parse(enrollment.createdAt) + STANDING_GRANT_MAX_MS).toISOString() : null;
    const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_standing_access'").get()
        ? db.prepare("SELECT * FROM autonomy_standing_access WHERE job_id=?").get(jobId) as Partial<Row> & {
            expires_at: number;
        } | undefined : undefined;
    return { grantEndsAt, capabilityExpiresAt: row ? new Date(row.expires_at).toISOString() : null,
        deliveredTo: row?.delivered_machine ?? null, lastOutcome: row?.last_outcome ?? null };
}
export function reconcileStandingAccess(db: DB, store: AutonomyStore, input: {
    root?: string;
    now: number;
}): string[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_standing_access'").get())
        return [];
    const withdrawn: string[] = [];
    for (const row of db.prepare("SELECT * FROM autonomy_standing_access").all() as Array<Partial<Row> & Pick<Row, "job_id" | "capability_id" | "assignment_id" | "generation">>) {
        const enrollment = readSupervisor(db, row.job_id), assignment = store.getAssignment(row.assignment_id);
        const scope = assignment ? store.currentScope(assignment.assignmentId, row.generation) : null;
        const ended = !enrollment || enrollment.revokedAt || enrollment.assignmentId !== row.assignment_id || !assignment ||
            assignment.generation !== row.generation || !scope?.allowed;
        if (!ended)
            continue;
        db.transaction(() => {
            revoke(db, row.capability_id, input.now);
            revoke(db, previousOf(row as Row)?.capabilityId, input.now);
            db.prepare("DELETE FROM autonomy_standing_access WHERE job_id=? AND capability_id=?").run(row.job_id, row.capability_id);
        })();
        if (input.root && !row.delivered_machine)
            try {
                fs.rmSync(standingAccessPath(input.root, row.job_id), { force: true });
            }
            catch { }
        withdrawn.push(row.job_id);
    }
    return withdrawn;
}
