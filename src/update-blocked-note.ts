import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import type { CheckoutFacts, Drift } from "./device-drift.js";
export const UPDATE_BLOCKED_NOTE_MS = 15 * 60000;
export function ensureUpdateBlockedSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS update_blocked_notes(machine TEXT PRIMARY KEY, block_key TEXT NOT NULL,
    first_seen_ms INTEGER NOT NULL, told_key TEXT)`);
}
export function noteBlockedUpdate(db: DB, machine: string, drift: Drift, checkout: CheckoutFacts | null, hub: boolean, now = Date.now()): number | null {
    ensureUpdateBlockedSchema(db);
    const blocked = !hub && drift.state === "behind" && (drift.local_changes ?? 0) > 0;
    if (!blocked) {
        if (db.prepare("SELECT 1 FROM update_blocked_notes WHERE machine=?").get(machine))
            db.prepare("DELETE FROM update_blocked_notes WHERE machine=?").run(machine);
        return null;
    }
    const paths = checkout?.dirty_paths ?? [];
    const key = createHash("sha256").update([drift.supported, drift.running ?? "", ...paths].join("\n")).digest("hex");
    const row = db.prepare("SELECT block_key,first_seen_ms,told_key FROM update_blocked_notes WHERE machine=?").get(machine) as {
        block_key: string;
        first_seen_ms: number;
        told_key: string | null;
    } | undefined;
    if (!row || row.block_key !== key) {
        db.prepare(`INSERT INTO update_blocked_notes(machine,block_key,first_seen_ms,told_key) VALUES (?,?,?,NULL)
      ON CONFLICT(machine) DO UPDATE SET block_key=excluded.block_key,first_seen_ms=CASE WHEN update_blocked_notes.told_key IS NULL
      THEN update_blocked_notes.first_seen_ms ELSE excluded.first_seen_ms END,told_key=NULL`).run(machine, key, now);
        if (!row)
            return null;
    }
    const current = db.prepare("SELECT first_seen_ms,told_key FROM update_blocked_notes WHERE machine=?").get(machine) as {
        first_seen_ms: number;
        told_key: string | null;
    };
    if (current.told_key === key || now - current.first_seen_ms < UPDATE_BLOCKED_NOTE_MS)
        return null;
    const assistant = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string | null;
        } | undefined)?.handle ?? null : null;
    if (!assistant)
        return null;
    const minutes = Math.floor((now - current.first_seen_ms) / 60000);
    const count = drift.local_changes ?? paths.length;
    const listed = paths.length ? ` ${paths.map(p => JSON.stringify(p)).join(", ")}${count > paths.length ? ` and ${count - paths.length} more` : ""}.` : " (the device did not report their names).";
    const body = `${machine} can't update to ${drift.supported}: its Earmark checkout has ${count} local file${count === 1 ? "" : "s"} or edit${count === 1 ? "" : "s"}, `
        + `so the updater refuses it and it stays on ${drift.running ?? "an older build"} (${minutes} min so far).${listed} `
        + `Move or commit them on ${machine} (e.g. into ~/.earmark-private), then the next pass updates it. This notice moved nothing.`;
    return db.transaction(() => {
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,'normal')")
            .run(assistant, body).lastInsertRowid);
        db.prepare("UPDATE update_blocked_notes SET told_key=? WHERE machine=?").run(key, machine);
        console.log(`earmark update-blocked: note ${id} to Resident: ${machine} behind ${drift.supported} with ${count} local change(s)`);
        return id;
    })();
}
