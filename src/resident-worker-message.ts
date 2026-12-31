import { residentWorkerHighWater, WORKER_SENDER, UNREAD_WORKER } from "./resident-wake-work.js";
import type { DB } from "./db.js";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
export function latestResidentWorkerMessage(db: DB, handle: string, oldest: string | null, session?: string | null): number {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('ledger_mentions','ledger_deliveries','ledger_cursors','ledger_inbox_offers')`).all() as {
        name: string;
    }[];
    const mentions = tables.some(t => t.name === "ledger_mentions");
    const consumer = session && tables.length === 4 ? `session:${session}` : null;
    const after = consumer ? residentWorkerHighWater(db) : 0;
    const eligible = `${resultAddressSql(db)} AND a.external=0
    AND ${WORKER_SENDER} AND COALESCE(m.topic,'message')!='status' AND m.ts>=?
    ${consumer ? "AND " + UNREAD_WORKER : ""}`;
    const candidates = `SELECT id FROM ledger_messages WHERE to_addr=?${consumer ? " AND id>?" : ""}
    ${mentions ? "UNION SELECT message_id id FROM ledger_mentions WHERE handle=?" + (consumer ? " AND message_id>?" : "") : ""}
    ORDER BY id DESC LIMIT -1`;
    const sql = `SELECT candidate.id newest FROM (${candidates}) candidate
    CROSS JOIN ledger_messages m CROSS JOIN ledger_agents a
    WHERE m.id=candidate.id AND a.handle=m.from_handle AND ${eligible}
    ORDER BY candidate.id DESC LIMIT 1`;
    const range = consumer ? [handle, after] : [handle];
    return (db.prepare(sql).get(...range, ...(mentions ? range : []), ...resultAddressParams(handle), handle, oldest, ...(consumer ? [consumer, consumer, consumer, handle, consumer] : [])) as {
        newest: number;
    } | undefined)?.newest ?? 0;
}
