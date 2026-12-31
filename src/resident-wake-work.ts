import type { DB } from "./db.js";
import { ensureInboxOffersSchema } from "./inbox-offers.js";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
import { ResidentStore, type ResidentProfile, type ResidentRequest } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { guestReplyRecipient } from "./resident-guest.js";
import { pairFingerprint, pairSnapshot } from "./resident-native-pair-state.js";
export const WORKER_SENDER = "m.from_handle NOT IN ('human',?) AND (m.from_handle!='earmark' OR m.topic='claude-login-refusal')";
export const GUEST_WAKE_WATERMARK = "resident_last_guest_wake_request_id";
export function residentWorkerHighWater(db: DB): number { const n = Number((db.prepare("SELECT v FROM meta WHERE k='resident_last_worker_message'").get() as {
    v: string;
} | undefined)?.v ?? 0); return Number.isSafeInteger(n) && n >= 0 ? n : 0; }
export function residentGuestHighWater(db: DB): number { const n = Number((db.prepare('SELECT v FROM meta WHERE k=?').get(GUEST_WAKE_WATERMARK) as {
    v: string;
} | undefined)?.v ?? 0); return Number.isSafeInteger(n) && n >= 0 ? n : 0; }
export function readPendingResidentWork(db: DB, store: ResidentStore) {
    const row = db.prepare("SELECT MAX(id) newest,MIN(created_at) oldest,MAX(CASE WHEN guest_access_token_id IS NULL THEN id END) owner_newest FROM resident_requests WHERE status='pending'").get() as {
        newest: number | null;
        oldest: string | null;
        owner_newest: number | null;
    };
    const guestNewest = store.pendingRequests().reduce((latest, r) => r.guest_access_token_id == null ? latest : Math.max(latest, r.id), 0);
    return { ...row, guest_newest: guestNewest };
}
export function visibleResidentRequests(db: DB, store: ResidentStore, profile: ResidentProfile): ResidentRequest[] {
    const pending = store.pendingRequests(1000), seen = (r: ResidentRequest) => Boolean(db.prepare('SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?').get(r.id, profile.session_uuid, residentRequestRevision(r)));
    const unread = pending.filter(r => r.guest_access_token_id == null && !seen(r)), known = pending.filter(r => r.guest_access_token_id == null && seen(r));
    return [...unread, ...known, ...pending.filter(r => r.guest_access_token_id != null)].slice(0, 50);
}
export function isResidentOwnerRequest(r: ResidentRequest, p: ResidentProfile): boolean { return r.guest_access_token_id === null && ((r.source === 'earmark' && r.sender_id === 'human') || (r.source === 'telegram' && Boolean(p.telegram_user_id && p.telegram_chat_id) && r.sender_id === p.telegram_user_id && r.chat_id === p.telegram_chat_id)); }
export function unreadResidentOwnerRequests(db: DB, p: ResidentProfile, limit = 50): ReadonlyArray<{
    id: number;
    revision: string;
}> {
    const found: {
        id: number;
        revision: string;
    }[] = [];
    const rows = db.prepare(`SELECT r.*,a.revision AS read_revision FROM resident_requests r
  LEFT JOIN resident_request_reads a ON a.request_id=r.id AND a.session_uuid=?
  WHERE r.status='pending' AND r.guest_access_token_id IS NULL AND
   ((r.source='earmark' AND r.sender_id='human') OR
    (r.source='telegram' AND r.sender_id=? AND r.chat_id=? AND r.sender_id!='' AND r.chat_id!='')) ORDER BY r.id`).iterate(p.session_uuid, p.telegram_user_id, p.telegram_chat_id);
    for (const value of rows) {
        const { read_revision, ...request } = value as ResidentRequest & {
            read_revision: string | null;
        };
        const revision = residentRequestRevision(request);
        if (revision === read_revision)
            continue;
        found.push({ id: request.id, revision });
        if (found.length >= limit)
            break;
    }
    return found;
}
export function forYouRelaySettled(db: DB, r: ResidentRequest): boolean {
    if (r.ledger_message_id == null || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_questions'").get())
        return false;
    const card = db.prepare("SELECT state FROM for_you_questions WHERE answer_message_id=? OR assistant_message_id=? LIMIT 1").get(r.ledger_message_id, r.ledger_message_id) as {
        state: string;
    } | undefined;
    if (card)
        return card.state === "applied" || card.state === "resolved";
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_turns'").get())
        return false;
    const turn = db.prepare(`SELECT t.applied_at,q.state FROM for_you_turns t JOIN for_you_questions q ON q.id=t.question_id
  WHERE t.answer_message_id=? OR t.assistant_message_id=? LIMIT 1`).get(r.ledger_message_id, r.ledger_message_id) as {
        applied_at: number | null;
        state: string;
    } | undefined;
    return Boolean(turn && (turn.applied_at != null || turn.state === "applied" || turn.state === "resolved"));
}
export const SETTLED_MS = 2 * 60 * 60000;
export function settledOwnerRequest(db: DB, p: ResidentProfile, r: ResidentRequest, now = Date.now()): boolean {
    if (forYouRelaySettled(db, r))
        return true;
    if (!p.session_uuid || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_progress'").get())
        return false;
    const read = db.prepare('SELECT revision,read_at FROM resident_request_reads WHERE request_id=? AND session_uuid=?').get(r.id, p.session_uuid) as {
        revision: string;
        read_at: number;
    } | undefined;
    if (!read || read.revision !== residentRequestRevision(r))
        return false;
    const progress = db.prepare(`SELECT MAX(m.ts) ts FROM resident_progress g JOIN ledger_messages m ON m.id=g.ledger_message_id WHERE g.request_id=?`).get(r.id) as {
        ts: string | null;
    };
    const at = progress.ts ? Date.parse(progress.ts) : NaN;
    return Number.isFinite(at) && at >= read.read_at && now - at < SETTLED_MS;
}
export const GUEST_SETTLED_MS = 24 * 60 * 60000;
export function settledGuestRequest(db: DB, r: ResidentRequest, now = Date.now(), residentHandle?: string | null): boolean {
    if (r.guest_access_token_id == null)
        return false;
    if (guestAnsweredByMessage(db, r, residentHandle))
        return true;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_progress'").get())
        return false;
    const hasRevision = (db.prepare("PRAGMA table_info(resident_progress)").all() as {
        name: string;
    }[]).some(c => c.name === "revision");
    const latest = db.prepare(`SELECT m.ts,${hasRevision ? "g.revision" : "NULL AS revision"} FROM resident_progress g JOIN ledger_messages m ON m.id=g.ledger_message_id
  WHERE g.request_id=? ORDER BY m.id DESC LIMIT 1`).get(r.id) as {
        ts: string;
        revision: string | null;
    } | undefined;
    const at = latest ? Date.parse(latest.ts) : NaN;
    if (!latest || !Number.isFinite(at) || now - at >= GUEST_SETTLED_MS)
        return false;
    return latest.revision != null ? latest.revision === residentRequestRevision(r) : at >= Date.parse(r.created_at);
}
export function guestAnsweredByMessage(db: DB, r: ResidentRequest, residentHandle?: string | null): boolean {
    if (r.guest_access_token_id == null || r.ledger_message_id == null)
        return false;
    const assistant = residentHandle ?? (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string | null;
        } | undefined)?.handle : null);
    const original = db.prepare("SELECT from_handle FROM ledger_messages WHERE id=?").get(r.ledger_message_id) as {
        from_handle: string;
    } | undefined;
    if (!assistant || !original || original.from_handle === assistant)
        return false;
    return Boolean(db.prepare(`SELECT 1 FROM ledger_messages WHERE from_handle=? AND to_addr=? AND id>? AND COALESCE(topic,'message')!='status' LIMIT 1`)
        .get(assistant, original.from_handle, r.ledger_message_id));
}
const settledRequest = (db: DB, p: ResidentProfile, r: ResidentRequest, now: number) => isResidentOwnerRequest(r, p) ? settledOwnerRequest(db, p, r, now) : settledGuestRequest(db, r, now, p.handle);
export function unsettledResidentWork(db: DB, store: ResidentStore, p: ResidentProfile, now = Date.now()): boolean {
    return store.pendingRequests(1000).some(r => !settledRequest(db, p, r, now));
}
export function unsettledResidentSummary(db: DB, store: ResidentStore, p: ResidentProfile, now = Date.now()): {
    count: number;
    oldest_id: number | null;
} {
    let count = 0, oldest: number | null = null;
    for (const r of store.pendingRequests(1000))
        if (!settledRequest(db, p, r, now)) {
            count++;
            if (oldest === null || r.id < oldest)
                oldest = r.id;
        }
    return { count, oldest_id: oldest };
}
export const pendingGuestRequests = (store: ResidentStore): boolean => store.pendingRequests(1000).some(r => r.guest_access_token_id != null);
export function ensureResidentReadState(db: DB): void {
    ensureInboxOffersSchema(db);
    db.exec('CREATE TABLE IF NOT EXISTS resident_request_reads(request_id INTEGER PRIMARY KEY,session_uuid TEXT NOT NULL,revision TEXT NOT NULL,read_at INTEGER NOT NULL)');
}
export function pairProfileFingerprint(p: ResidentProfile): string { return pairFingerprint([p.machine, p.harness, p.cwd, p.handle, p.session_uuid, p.launch_id, p.launch_bind_nonce_hash, p.model, p.reasoning_effort, p.telegram_enabled, p.telegram_user_id, p.telegram_chat_id]); }
export interface PairWakeWork {
    kind: "resident" | "synthetic-fixture";
    fingerprint: string;
    profileFingerprint: string;
    eligible: boolean;
    newOwnerRequest: boolean;
    requestId: number | null;
    oldestAt: number | null;
    watermarks: {
        worker: number;
        guest: number;
    };
    previousWatermarks: {
        worker: number;
        guest: number;
    };
    previousTiming: {
        at: string | null;
        requestId: number | null;
    };
}
export const UNREAD_WORKER = `NOT EXISTS(SELECT 1 FROM ledger_deliveries d WHERE d.consumer=? AND d.message_id=m.id)
  AND (EXISTS(SELECT 1 FROM ledger_inbox_offers o,
    json_each(o.payload,'$.groups') g, json_each(g.value,'$.rows') offered
    WHERE o.consumer=? AND o.acknowledged_at IS NULL AND json_extract(offered.value,'$.id')=m.id)
  OR m.id>COALESCE((SELECT MAX(c.last_id) FROM (SELECT ?||':mail-v2:'||
    CASE WHEN m.priority='attention' OR m.kind IN ('question','instruction') OR m.topic IN ('ownership','overlap') OR
      EXISTS(SELECT 1 FROM ledger_mentions mention WHERE mention.message_id=m.id AND mention.handle=?)
      THEN 'attention' ELSE 'work' END ||':project:' AS pre) lane
    JOIN ledger_cursors c ON c.consumer>=lane.pre AND c.consumer<lane.pre||char(1114111)),
    (SELECT last_id FROM ledger_cursors WHERE consumer=?),0))`;
export function unreadWorkerResult(db: DB, profile: ResidentProfile, id: number): boolean {
    ensureInboxOffersSchema(db);
    const consumer = `session:${profile.session_uuid}`;
    return Boolean(db.prepare(`SELECT 1 FROM ledger_messages m JOIN ledger_agents a ON a.handle=m.from_handle
    WHERE m.id=? AND ${resultAddressSql(db)} AND a.external=0 AND ${WORKER_SENDER}
    AND COALESCE(m.topic,'message')!='status' AND ${UNREAD_WORKER}`)
        .get(id, ...resultAddressParams(profile.handle), profile.handle, consumer, consumer, consumer, profile.handle, consumer));
}
export function capturePairWakeWork(db: DB, store: ResidentStore, watchdog?: {
    ownerRequestIds: number[];
    workerId: number | null;
}): Readonly<PairWakeWork> {
    const p = store.getProfile(), visible: any[] = [];
    for (const r of visibleResidentRequests(db, store, p)) {
        let origin: 'owner' | 'guest' | 'schedule';
        if (isResidentOwnerRequest(r, p))
            origin = 'owner';
        else if (r.guest_access_token_id !== null) {
            try {
                if (!guestReplyRecipient(db, r))
                    continue;
                origin = 'guest';
            }
            catch {
                continue;
            }
        }
        else if (r.source === 'schedule')
            origin = 'schedule';
        else
            continue;
        const revision = residentRequestRevision(r), read = Boolean(db.prepare('SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?').get(r.id, p.session_uuid, revision));
        visible.push({ id: r.id, revision, origin, read, createdAt: r.created_at });
        if (visible.length === 50)
            break;
    }
    const ownerIds = watchdog?.ownerRequestIds ?? [];
    const requested = ownerIds.map(id => { const r = store.request(id); if (!r || r.status !== 'pending' || !isResidentOwnerRequest(r, p))
        return null; const revision = residentRequestRevision(r); return { id, revision, read: Boolean(db.prepare('SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?').get(id, p.session_uuid, revision)) }; });
    const previousWatermarks = { worker: residentWorkerHighWater(db), guest: residentGuestHighWater(db) }, consumer = `session:${p.session_uuid}`;
    const workerRows = db.prepare(`SELECT m.* FROM ledger_messages m JOIN ledger_agents a ON a.handle=m.from_handle WHERE ${resultAddressSql(db)} AND a.external=0 AND ${WORKER_SENDER} AND COALESCE(m.topic,'message')!='status' AND ${UNREAD_WORKER} ORDER BY m.id LIMIT 50`).all(...resultAddressParams(p.handle), p.handle, consumer, consumer, consumer, p.handle, consumer) as Record<string, any>[];
    const workers = workerRows.map(row => ({ id: row.id as number, ts: row.ts as string, revision: pairFingerprint(row) }));
    const worker = watchdog?.workerId && unreadWorkerResult(db, p, watchdog.workerId) ? watchdog.workerId : Math.max(0, ...workers.map(r => r.id));
    const guest = Math.max(0, ...visible.filter(r => r.origin === 'guest').map(r => r.id));
    const unreadOwners = visible.filter(r => r.origin === 'owner' && !r.read), newOwnerRequest = unreadOwners.some(r => r.id > (p.runtime_last_wake_request_id ?? 0));
    const ownerNewest = Math.max(0, ...visible.filter(r => r.origin !== 'guest').map(r => r.id));
    const requestId = ownerNewest === 0 && p.runtime_last_wake_request_id === null ? null : Math.max(ownerNewest, p.runtime_last_wake_request_id ?? 0);
    const eligible = watchdog ? requested.some(r => r && !r.read) || Boolean(watchdog.workerId && unreadWorkerResult(db, p, watchdog.workerId)) :
        newOwnerRequest || guest > previousWatermarks.guest || worker > previousWatermarks.worker || visible.some(r => r.origin === 'schedule' && r.id > (p.runtime_last_wake_request_id ?? 0));
    const times = [...visible.map(r => Date.parse(r.createdAt)), ...workers.map(r => Date.parse(r.ts))].filter(Number.isFinite), profileFingerprint = pairProfileFingerprint(p);
    return pairSnapshot({ kind: 'resident' as const, fingerprint: pairFingerprint([profileFingerprint, visible, requested, workers, previousWatermarks, watchdog ?? null]), profileFingerprint, eligible, newOwnerRequest, requestId, oldestAt: times.length ? Math.min(...times) : null, watermarks: { worker, guest }, previousWatermarks, previousTiming: { at: p.runtime_last_wake_at, requestId: p.runtime_last_wake_request_id } });
}
