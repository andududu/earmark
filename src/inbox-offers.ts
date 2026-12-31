import type { DB } from "./db.js";
export function ensureInboxOffersSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS ledger_inbox_offers (
    token TEXT PRIMARY KEY, consumer TEXT NOT NULL, machine TEXT,
    payload TEXT NOT NULL, acknowledged_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ); CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_pending_offer
    ON ledger_inbox_offers(consumer) WHERE acknowledged_at IS NULL;
    CREATE TABLE IF NOT EXISTS ledger_inbox_protocol (
      consumer TEXT PRIMARY KEY, machine TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );`);
}
