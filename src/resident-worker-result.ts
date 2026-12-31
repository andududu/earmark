import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
import { ensureResidentReadState, residentWorkerHighWater, UNREAD_WORKER, unreadResidentOwnerRequests } from "./resident-wake-work.js";
export const WORKER_RESULT_SETTLE_MS = 2000;
export const WORKER_RESULT_SPACING_MS = 10000;
export type WorkerResultRef = {
    id: number;
    parentId: number;
    revision: string;
    previousWorker: number;
};
type Row = {
    id: number;
    reply_to: number;
    ts: string;
    [key: string]: unknown;
};
function results(db: DB, p: ResidentProfile, after: number, id?: number): Row[] {
    const consumer = `session:${p.session_uuid}`;
    return db.prepare(`SELECT m.*,q.from_handle parent_from,q.to_addr parent_to,
      q.kind parent_kind,q.ts parent_ts,q.body parent_body
    FROM ledger_messages m JOIN ledger_agents a ON a.handle=m.from_handle AND a.external=0
    JOIN ledger_messages q ON q.id=m.reply_to
    WHERE ${resultAddressSql(db)} AND m.from_handle NOT IN ('human','earmark',?)
      AND m.kind='answer' AND COALESCE(m.topic,'message')='message'
      AND q.from_handle=? AND q.to_addr=m.from_handle AND q.kind IN ('question','instruction')
      AND q.id<m.id AND m.id>? ${id === undefined ? "" : "AND m.id=?"}
      AND NOT EXISTS(SELECT 1 FROM ledger_messages closed
        WHERE closed.from_handle=? AND closed.to_addr=m.from_handle AND closed.kind='answer'
          AND closed.id>q.id AND
          (closed.reply_to=q.id OR EXISTS(SELECT 1 FROM ledger_messages earlier
            WHERE earlier.id=closed.reply_to AND earlier.reply_to=q.id
              AND earlier.from_handle=m.from_handle AND earlier.to_addr=?)))
      AND ${UNREAD_WORKER}
    ORDER BY m.id LIMIT 50`).all(...resultAddressParams(p.handle), p.handle, p.handle, after, ...(id === undefined ? [] : [id]), p.handle, p.handle, consumer, consumer, consumer, p.handle, consumer) as Row[];
}
const revision = (row: Row) => createHash("sha256").update(JSON.stringify(row)).digest("hex");
export function freshWorkerResult(db: DB, p: ResidentProfile, now: number): {
    ref: WorkerResultRef;
    oldestAt: number;
} | null {
    if (!db.prepare(`SELECT 1 FROM ledger_messages m WHERE ${resultAddressSql(db)} AND m.id>? AND m.kind='answer' AND m.reply_to IS NOT NULL LIMIT 1`)
        .get(...resultAddressParams(p.handle), residentWorkerHighWater(db)))
        return null;
    ensureResidentReadState(db);
    if (unreadResidentOwnerRequests(db, p, 1).length)
        return null;
    const previousWorker = residentWorkerHighWater(db);
    const rows = results(db, p, previousWorker).filter(r => Number.isFinite(Date.parse(r.ts)) && Date.parse(r.ts) <= now);
    if (!rows.length)
        return null;
    const row = rows.at(-1)!;
    return { ref: { id: row.id, parentId: row.reply_to, revision: revision(row), previousWorker },
        oldestAt: Math.min(...rows.map(r => Date.parse(r.ts))) };
}
export function workerResultCurrent(db: DB, p: ResidentProfile, ref: WorkerResultRef): boolean {
    if (!Number.isSafeInteger(ref.id) || ref.id < 1 || !Number.isSafeInteger(ref.parentId) || ref.parentId < 1 ||
        !Number.isSafeInteger(ref.previousWorker) || ref.previousWorker < 0 || ref.id <= ref.previousWorker ||
        !/^[a-f0-9]{64}$/.test(ref.revision) || unreadResidentOwnerRequests(db, p, 1).length)
        return false;
    const row = results(db, p, 0, ref.id)[0];
    return Boolean(row && row.reply_to === ref.parentId && revision(row) === ref.revision);
}
