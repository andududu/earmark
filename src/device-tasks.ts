import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { isOnline } from "./machine-liveness.js";
import { noteGogSignIns } from "./gog-accounts.js";
import { MAX_QUIET_WAIT_MINUTES } from "./update-quiet.js";
import { classifyDrift, DIRTY_PATH_CHARS, DIRTY_PATHS_MAX, type Ancestor, type CheckoutFacts, type Drift } from "./device-drift.js";
import type { TrustedInternalActor } from "./trusted-internal-actor.js";
export const DEVICE_TASK_KINDS = ["check", "update", "restart", "job", "harness-update"] as const;
export type DeviceTaskKind = typeof DEVICE_TASK_KINDS[number];
export const FINAL_STATES = ["succeeded", "failed", "lost", "expired", "refused", "skipped"] as const;
export type DeviceTaskStatus = "pending" | "claimed" | "running" | typeof FINAL_STATES[number];
export interface DeviceTask {
    id: number;
    machine: string;
    kind: DeviceTaskKind;
    job_id: string | null;
    slot: string | null;
    requested_by: string;
    status: DeviceTaskStatus;
    created_at: string;
    claimed_at: string | null;
    requested_actor: TrustedInternalActor | null;
    deadline_at: string | null;
    finished_at: string | null;
    result: unknown;
    error: string | null;
}
type Row = Omit<DeviceTask, "result" | "requested_actor"> & {
    result_json: string | null;
    claim_token: string | null;
    requested_actor_json: string | null;
};
const DEADLINE_MS: Record<Exclude<DeviceTaskKind, "job">, number> = { check: 10 * 60000, update: 2 * 3600000, restart: 10 * 60000,
    "harness-update": 20 * 60000 };
export const JOB_GRACE_MS = 5 * 60000;
const PENDING_TTL_MS = 24 * 3600000;
export const MAX_RESULT_BYTES = 64 * 1024;
const MAX_ERROR = 2000;
export const JOB_LAUNCH_CANDIDATE = `job_id IS NOT NULL AND result_json IS NOT NULL AND
  CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.agent.launch_id') IS NOT NULL ELSE 1 END`;
export function initDeviceTasks(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS device_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine TEXT NOT NULL, kind TEXT NOT NULL, job_id TEXT, slot TEXT,
    requested_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL, claimed_at TEXT, deadline_at TEXT, finished_at TEXT,
    claim_token TEXT, result_json TEXT, error TEXT);
  CREATE INDEX IF NOT EXISTS device_tasks_machine ON device_tasks(machine, status, id);
  CREATE INDEX IF NOT EXISTS device_tasks_job ON device_tasks(job_id, id);
  CREATE INDEX IF NOT EXISTS device_tasks_job_launch ON device_tasks(id) WHERE ${JOB_LAUNCH_CANDIDATE};

  CREATE INDEX IF NOT EXISTS device_tasks_machine_created ON device_tasks(machine, created_at);

  CREATE INDEX IF NOT EXISTS device_tasks_machine_kind ON device_tasks(machine, kind, id);`);
    db.exec(`CREATE TABLE IF NOT EXISTS device_checkout_facts (
    machine TEXT PRIMARY KEY, facts_json TEXT NOT NULL, observed_at TEXT NOT NULL);`);
    try {
        db.exec("ALTER TABLE device_tasks ADD COLUMN not_before TEXT");
    }
    catch { }
    if (!(db.prepare("PRAGMA table_info(device_tasks)").all() as {
        name: string;
    }[]).some(c => c.name === "requested_actor_json"))
        db.exec("ALTER TABLE device_tasks ADD COLUMN requested_actor_json TEXT");
    if (!(db.prepare("PRAGMA table_info(device_tasks)").all() as {
        name: string;
    }[]).some(c => c.name === "offer_acked_at"))
        db.exec("ALTER TABLE device_tasks ADD COLUMN offer_acked_at TEXT");
}
const iso = (ms: number) => new Date(ms).toISOString();
const view = (row: Row | undefined): DeviceTask | null => {
    if (!row)
        return null;
    const { result_json, requested_actor_json, claim_token: _token, ...rest } = row;
    let result: unknown = null;
    try {
        result = result_json ? JSON.parse(result_json) : null;
    }
    catch {
        result = null;
    }
    return { ...rest, result, requested_actor: requested_actor_json ? JSON.parse(requested_actor_json) as TrustedInternalActor : null };
};
export function deviceTask(db: DB, id: number): DeviceTask | null {
    return view(db.prepare("SELECT * FROM device_tasks WHERE id=?").get(id) as Row | undefined);
}
export function listDeviceTasks(db: DB, filter: {
    machine?: string;
    kind?: string;
    jobId?: string;
    before?: number;
    limit?: number;
} = {}): DeviceTask[] {
    const where: string[] = [], args: unknown[] = [];
    if (filter.machine) {
        where.push("machine=?");
        args.push(filter.machine);
    }
    if (filter.kind) {
        where.push("kind=?");
        args.push(filter.kind);
    }
    if (filter.jobId) {
        where.push("job_id=?");
        args.push(filter.jobId);
    }
    if (filter.before) {
        where.push("id<?");
        args.push(filter.before);
    }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    return (db.prepare(`SELECT * FROM device_tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${limit}`)
        .all(...args) as Row[]).map(row => view(row)!);
}
export function queueDeviceTask(db: DB, input: {
    machine: string;
    kind: DeviceTaskKind;
    requestedBy: string;
    jobId?: string | null;
    requestedActor?: TrustedInternalActor;
    slot?: string | null;
    now?: number;
}): {
    task: DeviceTask;
    created: boolean;
} {
    const now = input.now ?? Date.now();
    return db.transaction(() => {
        const open = input.kind === "job"
            ? db.prepare("SELECT * FROM device_tasks WHERE job_id=? AND status IN ('pending','claimed','running') ORDER BY id LIMIT 1").get(input.jobId)
            : db.prepare("SELECT * FROM device_tasks WHERE machine=? AND kind=? AND slot IS ? AND status IN ('pending','claimed','running') ORDER BY id LIMIT 1")
                .get(input.machine, input.kind, input.slot ?? null);
        if (open)
            return { task: view(open as Row)!, created: false };
        const id = Number(db.prepare("INSERT INTO device_tasks(machine,kind,job_id,slot,requested_by,created_at,requested_actor_json) VALUES (?,?,?,?,?,?,?)")
            .run(input.machine, input.kind, input.jobId ?? null, input.slot ?? null, input.requestedBy, iso(now), input.requestedActor ? JSON.stringify(input.requestedActor) : null).lastInsertRowid);
        return { task: deviceTask(db, id)!, created: true };
    })();
}
export function skipDeviceTask(db: DB, input: {
    machine: string;
    jobId: string;
    requestedBy: string;
    reason: string;
    slot?: string | null;
    now?: number;
}): DeviceTask {
    const at = iso(input.now ?? Date.now());
    const id = Number(db.prepare(`INSERT INTO device_tasks(machine,kind,job_id,slot,requested_by,status,created_at,finished_at,result_json,error)
    VALUES (?,'job',?,?,?,'skipped',?,?,?,?)`).run(input.machine, input.jobId, input.slot ?? null, input.requestedBy, at, at, JSON.stringify({ reason: input.reason }), input.reason).lastInsertRowid);
    return deviceTask(db, id)!;
}
export type ClaimedTask = DeviceTask & {
    claim_token: string;
    job?: unknown;
};
export const JOB_STAGGER_MS = 2 * 60000;
export function claimDeviceTasks(db: DB, machine: string, options: {
    jobs: boolean;
    killed?: boolean;
    now?: number;
    jobTimeoutMs: (jobId: string) => number | null;
    holdJobs?: boolean;
    isPostingReminder?: (id: string, slot: string) => boolean;
    missedRun?: (row: {
        job_id: string;
        slot: string | null;
    }, now: number) => string | null;
    offers?: {
        ack: number[];
    };
}): {
    claimed: ClaimedTask[];
    running: (DeviceTask & {
        claim_token: string;
    })[];
    refused: DeviceTask[];
    reoffered: number[];
} {
    const now = options.now ?? Date.now();
    return db.transaction(() => {
        const claimed: ClaimedTask[] = [], refused: DeviceTask[] = [], reoffered: number[] = [];
        if (options.offers) {
            const ack = db.prepare("UPDATE device_tasks SET offer_acked_at=? WHERE id=? AND machine=? AND kind='job' AND offer_acked_at IS NULL");
            for (const id of options.offers.ack.slice(0, 200))
                if (Number.isSafeInteger(id) && id > 0)
                    ack.run(iso(now), id, machine);
            const dispatched = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_job_dispatches'").get();
            const unconfirmed = () => db.prepare(`SELECT * FROM device_tasks WHERE machine=? AND kind='job' AND status='claimed' AND offer_acked_at IS NULL
          AND claim_token IS NOT NULL AND deadline_at>? ${dispatched ? "AND EXISTS(SELECT 1 FROM device_job_dispatches d WHERE d.task_id=device_tasks.id)" : "AND 0"}
          ORDER BY id LIMIT 20`).all(machine, iso(now)) as Row[];
            if (!options.killed && options.jobs && !options.holdJobs)
                for (const row of unconfirmed()) {
                    claimed.push({ ...view(row)!, claim_token: row.claim_token! });
                    reoffered.push(row.id);
                }
        }
        if (options.jobs && !options.killed && !options.holdJobs) {
            const busy = db.prepare(`SELECT 1 FROM device_tasks WHERE machine=? AND kind='job' AND (status IN ('claimed','running')
        OR status='pending' AND (not_before IS NULL OR not_before<=?)) LIMIT 1`).get(machine, iso(now));
            const held = busy ? undefined : db.prepare("SELECT id,not_before FROM device_tasks WHERE machine=? AND kind='job' AND status='pending' AND not_before>? ORDER BY not_before,id LIMIT 1")
                .get(machine, iso(now)) as {
                id: number;
                not_before: string;
            } | undefined;
            if (held) {
                db.prepare("UPDATE device_tasks SET not_before=? WHERE id=? AND status='pending'").run(iso(now), held.id);
                console.log(`[device-tasks] ${machine}: job run #${held.id} held until ${held.not_before} starts now; no other job run is in progress`);
            }
        }
        let jobsStarted = 0, staggered = 0;
        for (const row of db.prepare("SELECT * FROM device_tasks WHERE machine=? AND status='pending' AND (not_before IS NULL OR not_before<=?) ORDER BY id LIMIT 20").all(machine, iso(now)) as (Row & {
            not_before: string | null;
        })[]) {
            if (row.kind === "job") {
                const timeout = row.job_id ? options.jobTimeoutMs(row.job_id) : null;
                const why = options.killed ? `Device jobs are stopped on ${machine} by its kill switch (deviceJobs.killed in its ~/.earmark/config.json).`
                    : !options.jobs ? `Device jobs are not enabled on ${machine}. Set deviceJobs.enabled in that device's ~/.earmark/config.json.`
                        : timeout === null ? "The job was deleted before its device claimed this run." : null;
                if (why) {
                    db.prepare("UPDATE device_tasks SET status='refused',finished_at=?,error=? WHERE id=? AND status='pending'").run(iso(now), why, row.id);
                    refused.push(deviceTask(db, row.id)!);
                    continue;
                }
                const missed = row.not_before ? null : options.missedRun?.({ job_id: row.job_id!, slot: row.slot }, now) ?? null;
                if (missed) {
                    db.prepare("UPDATE device_tasks SET status='skipped',finished_at=?,error=?,result_json=? WHERE id=? AND status='pending'")
                        .run(iso(now), missed, JSON.stringify({ missed: row.slot }), row.id);
                    refused.push(deviceTask(db, row.id)!);
                    continue;
                }
                if (options.holdJobs) {
                    if (!row.not_before)
                        db.prepare("UPDATE device_tasks SET not_before=? WHERE id=? AND status='pending'").run(iso(now), row.id);
                    continue;
                }
                const reminder = row.requested_by === "schedule" && row.slot && options.isPostingReminder?.(row.job_id!, row.slot);
                if (!reminder && !row.not_before && jobsStarted > 0 && row.slot) {
                    db.prepare("UPDATE device_tasks SET not_before=? WHERE id=? AND status='pending'").run(iso(now + ++staggered * JOB_STAGGER_MS), row.id);
                    continue;
                }
                if (!reminder)
                    jobsStarted++;
            }
            const deadline = row.kind === "job" ? now + options.jobTimeoutMs(row.job_id!)! + JOB_GRACE_MS : now + DEADLINE_MS[row.kind as Exclude<DeviceTaskKind, "job">];
            const token = randomBytes(24).toString("hex");
            if (db.prepare("UPDATE device_tasks SET status='claimed',claimed_at=?,deadline_at=?,claim_token=? WHERE id=? AND status='pending'")
                .run(iso(now), iso(deadline), token, row.id).changes !== 1)
                continue;
            claimed.push({ ...deviceTask(db, row.id)!, claim_token: token });
        }
        const running = (db.prepare("SELECT * FROM device_tasks WHERE machine=? AND kind='update' AND status='running' ORDER BY id").all(machine) as Row[])
            .map(row => ({ ...view(row)!, claim_token: row.claim_token! }));
        return { claimed, running, refused, reoffered };
    })();
}
export function heldDeviceTask(db: DB, machine: string, id: number, token: unknown): DeviceTask | null {
    const row = db.prepare("SELECT * FROM device_tasks WHERE id=?").get(id) as Row | undefined;
    if (!row || row.machine !== machine || typeof token !== "string" || token !== row.claim_token || !["claimed", "running"].includes(row.status))
        return null;
    return view(row);
}
export function reportDeviceTask(db: DB, machine: string, id: number, input: {
    token: unknown;
    status: unknown;
    result?: unknown;
    error?: unknown;
}, now = Date.now()): {
    ok: true;
    task: DeviceTask;
} | {
    ok: false;
    code: number;
    error: string;
} {
    const row = db.prepare("SELECT * FROM device_tasks WHERE id=?").get(id) as Row | undefined;
    if (!row || row.machine !== machine)
        return { ok: false, code: 404, error: "No such task for this device." };
    if (typeof input.token !== "string" || input.token !== row.claim_token)
        return { ok: false, code: 403, error: "This report does not hold the task's claim." };
    const status = input.status;
    const allowed = row.status === "claimed" ? ["succeeded", "failed", ...(row.kind === "update" ? ["running"] : [])]
        : row.status === "running" ? ["succeeded", "failed"] : [];
    if (typeof status !== "string" || !allowed.includes(status))
        return { ok: false, code: 409, error: `A ${row.status} task cannot become ${String(status)}.` };
    const result = input.result === undefined ? null : JSON.stringify(input.result);
    if (result && Buffer.byteLength(result) > MAX_RESULT_BYTES)
        return { ok: false, code: 413, error: "Task result exceeds 64 KiB." };
    const error = typeof input.error === "string" && input.error ? input.error.slice(0, MAX_ERROR) : null;
    const final = status !== "running";
    db.prepare(`UPDATE device_tasks SET status=?,result_json=COALESCE(?,result_json),error=?,finished_at=?
    ${status === "running" ? ",deadline_at=?" : ""} WHERE id=? AND status=?`)
        .run(...[status, result, error, final ? iso(now) : null, ...(status === "running" ? [iso(now + DEADLINE_MS.update + MAX_QUIET_WAIT_MINUTES * 60000)] : []), id, row.status]);
    if (row.kind === "check" && status === "succeeded")
        recordCheckoutFacts(db, machine, (input.result as {
            build?: unknown;
        } | undefined)?.build, now);
    if (row.kind === "check" && status === "succeeded") {
        try {
            noteGogSignIns(db, machine, input.result, now);
        }
        catch (e) {
            console.error(`earmark: gog sign-in note for ${machine} failed: ${(e as Error).message}`);
        }
    }
    return { ok: true, task: deviceTask(db, id)! };
}
export function sweepDeviceTasks(db: DB, now = Date.now()): {
    lost: DeviceTask[];
    expired: number;
} {
    return db.transaction(() => {
        const stale = db.prepare("SELECT id FROM device_tasks WHERE status IN ('claimed','running') AND deadline_at<?").all(iso(now)) as {
            id: number;
        }[];
        for (const { id } of stale)
            db.prepare("UPDATE device_tasks SET status='lost',finished_at=?,error=? WHERE id=? AND status IN ('claimed','running')")
                .run(iso(now), "The device did not report this task before its deadline (restarted, offline, or still running past its timeout).", id);
        const expired = db.prepare("UPDATE device_tasks SET status='expired',finished_at=?,error=? WHERE status='pending' AND created_at<?")
            .run(iso(now), "The device did not collect this task within a day.", iso(now - PENDING_TTL_MS)).changes;
        return { lost: stale.map(({ id }) => deviceTask(db, id)!), expired };
    })();
}
export function taskMachines(db: DB, now = Date.now()): {
    name: string;
    agent_version: string | null;
    last_seen: string | null;
    online: boolean;
}[] {
    return (db.prepare("SELECT name,agent_version,last_seen FROM machines WHERE token_hash IS NOT NULL ORDER BY id").all() as {
        name: string;
        agent_version: string | null;
        last_seen: string | null;
    }[])
        .map(m => ({ ...m, online: isOnline(m.last_seen, now) }));
}
export function scheduleDeviceChecks(db: DB, intervalMs: number, now = Date.now()): number {
    if (!(intervalMs > 0))
        return 0;
    let queued = 0;
    for (const m of taskMachines(db, now)) {
        if (!m.online)
            continue;
        const last = db.prepare("SELECT created_at FROM device_tasks WHERE machine=? AND kind='check' ORDER BY id DESC LIMIT 1").get(m.name) as {
            created_at: string;
        } | undefined;
        if (last && now - Date.parse(last.created_at) < intervalMs)
            continue;
        if (queueDeviceTask(db, { machine: m.name, kind: "check", requestedBy: "schedule", now }).created)
            queued++;
    }
    return queued;
}
export interface CheckSummary {
    id: number;
    status: DeviceTaskStatus;
    finished_at: string | null;
    failed: number | null;
    warned: number | null;
    problems: {
        section: string;
        state: string;
        text: string;
    }[];
    error: string | null;
}
export function recordCheckoutFacts(db: DB, machine: string, value: unknown, now = Date.now()): void {
    const b = value as Partial<CheckoutFacts> | null;
    if (!b || typeof b.running !== "string" || !/^\d+\.\d+\.\d+\+[a-f0-9]{7,40}$/.test(b.running)
        || !(b.head === null || (typeof b.head === "string" && /^[a-f0-9]{40}$/.test(b.head)))
        || !(b.branch === null || (typeof b.branch === "string" && b.branch.length > 0 && b.branch.length <= 255))
        || !(b.dirty === null || (Number.isSafeInteger(b.dirty) && b.dirty! >= 0)))
        return;
    const paths = Array.isArray(b.dirty_paths) ? b.dirty_paths.filter((p): p is string => typeof p === "string" && p.length > 0)
        .slice(0, DIRTY_PATHS_MAX).map(p => p.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, DIRTY_PATH_CHARS)) : [];
    const facts = { running: b.running, head: b.head, branch: b.branch, dirty: b.dirty, ...(paths.length ? { dirty_paths: paths } : {}) };
    db.prepare(`INSERT INTO device_checkout_facts(machine,facts_json,observed_at) VALUES (?,?,?)
    ON CONFLICT(machine) DO UPDATE SET facts_json=excluded.facts_json,observed_at=excluded.observed_at`)
        .run(machine, JSON.stringify(facts), iso(now));
}
export function deviceCheckoutFacts(db: DB, machine: string): CheckoutFacts | null {
    const row = db.prepare("SELECT facts_json FROM device_checkout_facts WHERE machine=?").get(machine) as {
        facts_json: string;
    } | undefined;
    return row ? JSON.parse(row.facts_json) as CheckoutFacts : null;
}
export function latestCheck(db: DB, machine: string): {
    summary: CheckSummary;
    checkout: CheckoutFacts | null;
} | null {
    const task = view(db.prepare("SELECT * FROM device_tasks WHERE machine=? AND kind='check' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1")
        .get(machine) as Row | undefined);
    if (!task)
        return null;
    const result = (task.result ?? {}) as {
        doctor?: {
            failed?: number;
            warned?: number;
            sections?: {
                title: string;
                lines: {
                    state: string;
                    text: string;
                }[];
            }[];
        };
        build?: {
            head?: unknown;
            branch?: unknown;
            dirty?: unknown;
            running?: unknown;
        };
    };
    const problems = (result.doctor?.sections ?? []).flatMap(s => (s.lines ?? []).filter(l => l.state === "fail" || l.state === "warn")
        .map(l => ({ section: s.title, state: l.state, text: l.text })));
    const b = result.build;
    const checkout = b && typeof b.running === "string" && Number.isSafeInteger(b.dirty)
        ? { head: typeof b.head === "string" ? b.head : null, branch: typeof b.branch === "string" ? b.branch : null, dirty: b.dirty as number, running: b.running }
        : null;
    return { checkout, summary: { id: task.id, status: task.status, finished_at: task.finished_at,
            failed: typeof result.doctor?.failed === "number" ? result.doctor.failed : null,
            warned: typeof result.doctor?.warned === "number" ? result.doctor.warned : null, problems: problems.slice(0, 40), error: task.error } };
}
export interface DeviceHealth {
    machine: string;
    online: boolean;
    last_seen: string | null;
    hub: boolean;
    drift: Drift;
    check: CheckSummary | null;
    last_update: DeviceTask | null;
    open: {
        id: number;
        kind: DeviceTaskKind;
        status: DeviceTaskStatus;
        created_at: string;
    }[];
}
export function deviceHealth(db: DB, options: {
    supported: string;
    hubMachine: string | null;
    ancestor: Ancestor;
    now?: number;
}): DeviceHealth[] {
    return taskMachines(db, options.now).map(m => {
        const check = latestCheck(db, m.name), hub = m.name === options.hubMachine;
        return { machine: m.name, online: m.online, last_seen: m.last_seen, hub,
            drift: classifyDrift({ supported: options.supported, running: m.agent_version, checkout: deviceCheckoutFacts(db, m.name) ?? check?.checkout ?? null, hub, ancestor: options.ancestor }),
            check: check?.summary ?? null,
            last_update: view(db.prepare("SELECT * FROM device_tasks WHERE machine=? AND kind IN ('update','restart') ORDER BY id DESC LIMIT 1")
                .get(m.name) as Row | undefined),
            open: db.prepare("SELECT id,kind,status,created_at FROM device_tasks WHERE machine=? AND status IN ('pending','claimed','running') ORDER BY id")
                .all(m.name) as DeviceHealth["open"] };
    });
}
