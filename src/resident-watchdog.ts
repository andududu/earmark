import { WORKER_SENDER, UNREAD_WORKER, unreadWorkerResult, ensureResidentReadState, isResidentOwnerRequest } from "./resident-wake-work.js";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
export { unreadWorkerResult } from "./resident-wake-work.js";
import { residentInputState } from "./resident-input-state.js";
import { PAIR_PUBLICATION, pairUuid, pairSha } from "./resident-native-pair-state.js";
import { ensureInboxOffersSchema } from "./inbox-offers.js";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { residentRequestRevision } from "./resident-replies.js";
import { type ResidentProfile, type ResidentRequest } from "./resident-store.js";
import { runResidentRuntimePass, type ResidentRuntimeOptions } from "./resident-runtime.js";
import { responseRecoveryDemand, reserveResponseRecovery, responseRequestPending } from "./resident-response-supervisor.js";
import { workAlreadyDispatched } from "./resident-reliability.js";
export type WatchdogDemand = {
    ownerRequestIds: number[];
    ownerNewest: number | null;
    workerId: number | null;
    oldestAt: number;
    fingerprint: string;
    responseRecovery?: true;
    ownerRevisions?: {
        id: number;
        revision: string;
    }[];
    workerResult?: import("./resident-worker-result.js").WorkerResultRef;
};
const INTERVAL = 5 * 60000;
export const WORKER_INTERVAL = 2 * 60000;
const nextBoundary = (now: number) => (Math.floor(now / WORKER_INTERVAL) + 1) * WORKER_INTERVAL;
const KEY = "resident_watchdog_status";
const WATCHDOG_ERROR = "Resident watchdog: ";
const running = new WeakSet<DB>();
type DispatchOptions = ResidentRuntimeOptions & {
    watchdogDemand: WatchdogDemand;
};
export type ResidentWatchdogOptions = ResidentRuntimeOptions & {
    runDispatch?: (db: DB, options: DispatchOptions) => Promise<void>;
};
export function ensureWatchdogSchema(db: DB): void { ensureResidentReadState(db); }
function profileAt(db: DB): ResidentProfile {
    const row = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile;
    return row;
}
function bound(profile: ResidentProfile): boolean {
    return Boolean(profile.session_uuid && profile.launch_id != null && !profile.launch_bind_nonce_hash);
}
const owner = isResidentOwnerRequest;
export function acknowledgeResidentInbox(db: DB, profile: ResidentProfile, requests: readonly ResidentRequest[], now = Date.now()): void {
    ensureWatchdogSchema(db);
    if (!bound(profile) || !Number.isFinite(now))
        return;
    db.transaction(() => {
        const current = profileAt(db);
        if (!bound(current) || current.session_uuid !== profile.session_uuid || current.launch_id !== profile.launch_id ||
            current.machine !== profile.machine || current.harness !== profile.harness || current.handle !== profile.handle ||
            current.telegram_user_id !== profile.telegram_user_id || current.telegram_chat_id !== profile.telegram_chat_id)
            return;
        const read = db.prepare(`INSERT INTO resident_request_reads(request_id,session_uuid,revision,read_at)
      VALUES (?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET
      session_uuid=excluded.session_uuid,revision=excluded.revision,read_at=excluded.read_at`);
        for (const snapshot of requests) {
            if (!owner(snapshot, current))
                continue;
            const request = db.prepare("SELECT * FROM resident_requests WHERE id=?").get(snapshot.id) as ResidentRequest | undefined;
            if (!request || !owner(request, current) || request.status === "cancelled")
                continue;
            const revision = residentRequestRevision(request);
            if (residentRequestRevision(snapshot) !== revision)
                continue;
            read.run(request.id, current.session_uuid, revision, now);
        }
    })();
}
function timestamp(value: string, now: number): number {
    const parsed = /^\d{13}$/.test(value) ? Number(value) : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : now;
}
function unreadWorkerCandidatesSql(db: DB): string {
    const mentions = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_mentions'").get());
    return `m.id IN (SELECT id FROM ledger_messages WHERE to_addr=? AND id>?
    ${mentions ? "UNION ALL SELECT message_id FROM ledger_mentions WHERE handle=? AND message_id>?" : ""}
    UNION ALL SELECT json_extract(offered.value,'$.id') FROM ledger_inbox_offers o,
      json_each(o.payload,'$.groups') g, json_each(g.value,'$.rows') offered
      WHERE o.consumer=? AND o.acknowledged_at IS NULL)`;
}
function unreadWorkerCandidateParams(db: DB, handle: string, consumer: string): unknown[] {
    const cursor = (kind: string) => `COALESCE((SELECT MAX(c.last_id) FROM ledger_cursors c WHERE c.consumer LIKE ?||':mail-v2:'||'${kind}'||':project:%'),
    (SELECT last_id FROM ledger_cursors WHERE consumer=?),0)`;
    const floor = (db.prepare(`SELECT MIN(${cursor("attention")},${cursor("work")}) floor`).get(consumer, consumer, consumer, consumer) as {
        floor: number;
    }).floor;
    const mentions = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_mentions'").get());
    return [handle, floor, ...(mentions ? [handle, floor] : []), consumer];
}
export function watchdogWorkerRows(db: DB, profile: ResidentProfile, limit: number, narrowed = true): {
    id: number;
    ts: string;
}[] {
    ensureWatchdogSchema(db);
    const consumer = `session:${profile.session_uuid}`;
    return (db.prepare(`SELECT m.id,m.ts FROM ledger_messages m
    JOIN ledger_agents a ON a.handle=m.from_handle AND a.external=0
    WHERE ${narrowed ? `${unreadWorkerCandidatesSql(db)} AND ` : ""}${resultAddressSql(db)} AND ${WORKER_SENDER} AND COALESCE(m.topic,'message')!='status'
      AND ${UNREAD_WORKER}
    ORDER BY m.id LIMIT ?`).all(...(narrowed ? unreadWorkerCandidateParams(db, profile.handle, consumer) : []), ...resultAddressParams(profile.handle), profile.handle, consumer, consumer, consumer, profile.handle, consumer, limit) as {
        id: number;
        ts: string;
    }[])
        .filter(r => !workAlreadyDispatched(db, profile, "worker", r.id));
}
export function watchdogDemand(db: DB, profile: ResidentProfile, now = Date.now()): WatchdogDemand | null {
    ensureWatchdogSchema(db);
    if (!bound(profile))
        return null;
    const owners: {
        id: number;
        revision: string;
        at: number;
    }[] = [];
    const rows = db.prepare(`SELECT r.*,a.revision AS read_revision FROM resident_requests r
    LEFT JOIN resident_request_reads a ON a.request_id=r.id AND a.session_uuid=?
    WHERE r.status='pending' AND r.guest_access_token_id IS NULL AND
      ((r.source='earmark' AND r.sender_id='human') OR
       (r.source='telegram' AND r.sender_id=? AND r.chat_id=? AND r.sender_id!='' AND r.chat_id!=''))
    ORDER BY r.id`).iterate(profile.session_uuid, profile.telegram_user_id, profile.telegram_chat_id);
    for (const row of rows) {
        const { read_revision, ...request } = row as ResidentRequest & {
            read_revision: string | null;
        };
        const revision = residentRequestRevision(request);
        if (revision === read_revision)
            continue;
        if (workAlreadyDispatched(db, profile, "owner", request.id, revision))
            continue;
        owners.push({ id: request.id, revision, at: timestamp(request.created_at, now) });
        if (owners.length === 50)
            break;
    }
    const workers = watchdogWorkerRows(db, profile, 50 - owners.length);
    if (!owners.length && !workers.length)
        return null;
    return {
        ownerRequestIds: owners.map(row => row.id),
        ownerNewest: owners.length ? Math.max(...owners.map(row => row.id)) : null,
        workerId: workers.length ? Math.max(...workers.map(row => row.id)) : null,
        oldestAt: Math.min(...owners.map(row => row.at), ...workers.map(row => timestamp(row.ts, now))),
        fingerprint: createHash("sha256").update(JSON.stringify([
            profile.machine, profile.harness, profile.session_uuid, profile.launch_id, profile.handle,
            owners.map(({ id, revision }) => [id, revision]), workers.map(row => row.id),
        ])).digest("hex"),
    };
}
function meta(db: DB, key: string): any {
    const raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(key) as {
        v: string;
    } | undefined)?.v;
    return raw == null ? null : JSON.parse(raw);
}
type Evidence = {
    session: string | null;
    launch: number | null;
    wakeAt: string | null;
    wakeRequest: number | null;
    steering: string | null;
    wake: string | null;
    pairPending?: boolean;
    pairSelected?: boolean;
    pairPublication?: string | null;
    confirmedAt: string | null;
    confirmedGate: string | null;
};
function evidence(db: DB): Evidence {
    const profile = profileAt(db), dispatch = meta(db, "resident_dispatch_state");
    const intentId = (key: string) => {
        const intent = meta(db, key);
        return intent?.sessionUuid === profile.session_uuid && intent?.launchId === profile.launch_id &&
            typeof intent.id === "string" ? intent.id : null;
    };
    const input = residentInputState(db), publication = meta(db, PAIR_PUBLICATION);
    const pairPublication = publication?.schemaVersion === 1 && publication.state === 'possible' && publication.sessionUuid === profile.session_uuid && publication.launchId === profile.launch_id && pairUuid(publication.id) && pairSha(publication.bindingSha256) && Number.isSafeInteger(publication.createdAt) && publication.createdAt > 0
        ? `${publication.id}:${publication.bindingSha256}` : null;
    const confirmed = dispatch?.session_uuid === profile.session_uuid && dispatch?.launch_id === profile.launch_id &&
        ["wake_confirmed", "steering_confirmed"].includes(dispatch?.gate);
    return { session: profile.session_uuid, launch: profile.launch_id,
        wakeAt: profile.runtime_last_wake_at, wakeRequest: profile.runtime_last_wake_request_id,
        steering: intentId("resident_steering_pending"), wake: intentId("resident_wake_pending"),
        pairPending: input.pairPending, pairSelected: input.pairSelected, pairPublication,
        confirmedAt: confirmed ? dispatch.checked_at : null, confirmedGate: confirmed ? dispatch.gate : null };
}
function attempted(before: Evidence, after: Evidence): boolean {
    if (before.session !== after.session || before.launch !== after.launch)
        return false;
    if (after.pairPublication && after.pairPublication !== before.pairPublication)
        return true;
    if ((after.steering && after.steering !== before.steering) || (after.wake && after.wake !== before.wake))
        return true;
    if (before.steering || before.wake || before.pairPending || after.pairPending || before.pairSelected || after.pairSelected)
        return false;
    return (after.wakeAt != null && after.wakeAt !== before.wakeAt) ||
        (after.wakeRequest != null && after.wakeRequest !== before.wakeRequest) ||
        (after.confirmedAt != null && (after.confirmedAt !== before.confirmedAt || after.confirmedGate !== before.confirmedGate));
}
type Status = {
    gate: string;
    last_checked_at: number;
    next_check_at: number;
    last_attempt_at: number | null;
    attempts: number;
    fingerprint: string | null;
    ownerRequestIds: number[];
    ownerNewest: number | null;
    workerId: number | null;
    oldestAt: number | null;
    attempts_by_fingerprint: Record<string, number>;
    in_flight: {
        at: number;
        before: Evidence;
    } | null;
    blocked_response_request_ids?: number[];
};
function save(db: DB, state: Status): void {
    db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(KEY, JSON.stringify(state));
}
export async function runResidentWatchdogPass(db: DB, options: ResidentWatchdogOptions): Promise<void> {
    if (running.has(db))
        return;
    running.add(db);
    let state: Status | undefined;
    try {
        ensureWatchdogSchema(db);
        const now = (options.now ?? Date.now)();
        if (!Number.isFinite(now))
            return;
        const status: Status = meta(db, KEY) ?? { gate: "waiting_boundary", last_checked_at: now,
            next_check_at: Math.ceil(now / WORKER_INTERVAL) * WORKER_INTERVAL, last_attempt_at: null, attempts: 0,
            fingerprint: null, ownerRequestIds: [], ownerNewest: null, workerId: null, oldestAt: null,
            attempts_by_fingerprint: {}, in_flight: null };
        state = status;
        status.attempts_by_fingerprint ??= {};
        const focus = ({ fingerprint, ownerRequestIds, ownerNewest, workerId, oldestAt }: WatchdogDemand) => {
            if (fingerprint === status.fingerprint)
                return;
            status.attempts = status.attempts_by_fingerprint[fingerprint] ?? 0;
            Object.assign(status, { fingerprint, ownerRequestIds, ownerNewest, workerId, oldestAt });
        };
        const countAttempt = (at: number) => {
            status.attempts++;
            status.last_attempt_at = at;
            if (status.fingerprint)
                status.attempts_by_fingerprint[status.fingerprint] = status.attempts;
        };
        const finish = (gate: string) => {
            status.gate = gate;
            const fingerprints = Object.keys(status.attempts_by_fingerprint);
            for (const key of fingerprints.slice(0, Math.max(0, fingerprints.length - 100)))
                delete status.attempts_by_fingerprint[key];
            save(db, status);
            const profile = profileAt(db);
            if (gate === "budget_exhausted" && (!profile.last_error || profile.last_error.startsWith(WATCHDOG_ERROR)))
                db.prepare("UPDATE resident_profile SET last_error=? WHERE id='resident'").run(WATCHDOG_ERROR + "Pending messages remain unacknowledged after three nudges. Inspect Resident's saved activity and inbox receipts.");
            else if (gate === "no_demand" && profile.last_error?.startsWith(WATCHDOG_ERROR))
                db.prepare("UPDATE resident_profile SET last_error=NULL WHERE id='resident'").run();
            else if ((status.ownerRequestIds.length > 0 || gate.startsWith("response_")) && profile.last_error?.startsWith(WATCHDOG_ERROR))
                db.prepare("UPDATE resident_profile SET last_error=? WHERE id='resident'").run(WATCHDOG_ERROR + "Owner work still awaits confirmation; automatic paced recovery continues.");
        };
        status.last_checked_at = now;
        status.blocked_response_request_ids = [];
        if (status.in_flight) {
            if (attempted(status.in_flight.before, evidence(db))) {
                countAttempt(Math.max(now, status.in_flight.at));
            }
            status.in_flight = null;
        }
        const profile = profileAt(db);
        if (profile.machine === options.machine && residentInputState(db).pairPending && bound(profile)) {
            if (now >= status.next_check_at) {
                status.next_check_at = nextBoundary(now);
                finish("reconciling");
                await (options.runDispatch ?? runResidentRuntimePass)(db, { ...options, watchdogReconcileOnly: true } as DispatchOptions);
            }
            finish("native_pair_pending");
            return;
        }
        if (residentInputState(db).voice) {
            finish("native_voice_input_held");
            return;
        }
        if (residentInputState(db).lifecycle) {
            finish("native_lifecycle_held");
            return;
        }
        if (!profile.enabled) {
            finish("paused");
            return;
        }
        if (profile.machine !== options.machine) {
            finish("wrong_machine");
            return;
        }
        if (!bound(profile)) {
            finish("unbound");
            return;
        }
        const response = responseRecoveryDemand(db, profile, now);
        if (response && reserveResponseRecovery(db, response, now)) {
            focus(response);
            const before = evidence(db);
            status.in_flight = { at: now, before };
            finish("response_recovery");
            let failed = false;
            try {
                await (options.runDispatch ?? runResidentRuntimePass)(db, { ...options, watchdogDemand: response });
            }
            catch {
                failed = true;
            }
            const submitted = attempted(before, evidence(db));
            if (submitted) {
                const end = (options.now ?? Date.now)();
                countAttempt(Number.isFinite(end) ? Math.max(now, end) : now);
            }
            status.in_flight = null;
            status.next_check_at = nextBoundary(now);
            finish(submitted ? "response_submitted" : failed ? "response_dispatch_error" : "response_blocked");
            return;
        }
        const demand = watchdogDemand(db, profile, now);
        if (!demand) {
            const pending = meta(db, "resident_wake_pending") || meta(db, "resident_steering_pending");
            if (pending && now >= status.next_check_at) {
                status.next_check_at = nextBoundary(now);
                finish("reconciling");
                await (options.runDispatch ?? runResidentRuntimePass)(db, { ...options, watchdogReconcileOnly: true } as DispatchOptions);
            }
            let responseWaiting = false;
            const waiting = db.prepare("SELECT request_id,revision FROM resident_response_supervision WHERE state='waiting' ORDER BY request_id").iterate();
            for (const ref of waiting) {
                const r = ref as {
                    request_id: number;
                    revision: string;
                };
                try {
                    if (responseRequestPending(db, profile, r.request_id, r.revision, now, "outstanding")) {
                        responseWaiting = true;
                        break;
                    }
                }
                catch {
                    status.blocked_response_request_ids.push(r.request_id);
                }
            }
            finish(responseWaiting ? "response_waiting" : status.blocked_response_request_ids.length ? "response_state_unknown" : "no_demand");
            return;
        }
        focus(demand);
        const capped = () => status.attempts >= 3 && demand.ownerRequestIds.length === 0;
        if (capped()) {
            finish("budget_exhausted");
            return;
        }
        if (now < status.next_check_at) {
            finish("waiting_boundary");
            return;
        }
        status.next_check_at = nextBoundary(now);
        const workerOnly = demand.ownerRequestIds.length === 0 && !demand.responseRecovery;
        if (now - demand.oldestAt < (workerOnly ? WORKER_INTERVAL : INTERVAL)) {
            finish("waiting_age");
            return;
        }
        const spacing = workerOnly && status.attempts === 0 ? WORKER_INTERVAL : INTERVAL;
        const workerWakeAt = demand.ownerRequestIds.length === 0 ? Date.parse(profile.runtime_last_wake_at ?? "") : NaN;
        if ((status.last_attempt_at != null && now - status.last_attempt_at < spacing) ||
            (Number.isFinite(workerWakeAt) && now - workerWakeAt < spacing)) {
            finish("cooldown");
            return;
        }
        const before = evidence(db);
        status.in_flight = { at: now, before };
        finish("dispatching");
        let failed = false;
        try {
            const dispatchOptions: DispatchOptions = { ...options, watchdogDemand: demand };
            await (options.runDispatch ?? runResidentRuntimePass)(db, dispatchOptions);
        }
        catch {
            failed = true;
        }
        const submitted = attempted(before, evidence(db));
        if (submitted) {
            const finishedAt = (options.now ?? Date.now)();
            countAttempt(Number.isFinite(finishedAt) ? Math.max(now, finishedAt) : now);
        }
        status.in_flight = null;
        finish(capped() ? "budget_exhausted" : submitted ? "submitted" : failed ? "dispatch_error" : "native_blocked");
    }
    catch {
        if (state) {
            state.gate = "inspection_error";
            save(db, state);
        }
    }
    finally {
        running.delete(db);
    }
}
