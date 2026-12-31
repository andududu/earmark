import type { DB } from "./db.js";
import { currentParentFilter, ensureLaunchParentSchema } from "./launch-parents.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
export const DRAFT_BLOCK_MS = 30 * 60000;
export interface DraftBlock {
    machine: string;
    harness: string;
    session_uuid: string;
    handle: string;
    name: string;
    since: string;
    minutes: number;
}
export function ensureDraftBlockSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS draft_blocks (
    machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL, handle TEXT NOT NULL,
    since TEXT NOT NULL, notified_to TEXT, message_id INTEGER, PRIMARY KEY(machine, harness, session_uuid))`);
}
export function draftBlocks(db: DB, now = Date.now()): DraftBlock[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wake_requests'").get())
        return [];
    const rows = db.prepare(`SELECT w.machine, w.harness, w.session_uuid, w.to_handle handle, MIN(w.updated_at) since,
      COALESCE(a.display_name, w.to_handle) name
    FROM wake_requests w LEFT JOIN ledger_agents a ON a.handle=w.to_handle
    WHERE w.status='pending' AND w.reason='draft_held'
    GROUP BY w.machine, w.harness, w.session_uuid HAVING MIN(w.updated_at)<=? ORDER BY since`)
        .all(new Date(now - DRAFT_BLOCK_MS).toISOString()) as Omit<DraftBlock, "minutes">[];
    return rows.map(r => ({ ...r, minutes: Math.floor((now - Date.parse(r.since)) / 60000) }));
}
export function blockedAgentParent(db: DB, block: Pick<DraftBlock, "machine" | "session_uuid" | "handle">): string | null {
    ensureLaunchParentSchema(db);
    const launched = db.prepare(`SELECT p.handle FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid=? AND lower(l.machine)=lower(?) AND p.kind='agent' AND p.handle IS NOT NULL${currentParentFilter(db)}
    ORDER BY p.launch_id DESC LIMIT 1`).get(block.session_uuid.toLowerCase(), block.machine) as {
        handle: string;
    } | undefined;
    if (launched && launched.handle !== block.handle)
        return launched.handle;
    const resident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle?: string;
        } | undefined : undefined;
    return resident?.handle && resident.handle !== block.handle ? resident.handle : null;
}
export function runDraftBlockSweep(db: DB, now = Date.now()): {
    notified: number;
    open: number;
} {
    ensureDraftBlockSchema(db);
    const blocks = draftBlocks(db, now);
    const open = new Set(blocks.map(b => `${b.machine}\u0000${b.harness}\u0000${b.session_uuid}`));
    let notified = 0;
    db.transaction(() => {
        for (const row of db.prepare("SELECT machine,harness,session_uuid FROM draft_blocks").all() as {
            machine: string;
            harness: string;
            session_uuid: string;
        }[])
            if (!open.has(`${row.machine}\u0000${row.harness}\u0000${row.session_uuid}`))
                db.prepare("DELETE FROM draft_blocks WHERE machine=? AND harness=? AND session_uuid=?").run(row.machine, row.harness, row.session_uuid);
        for (const block of blocks) {
            if (db.prepare("SELECT 1 FROM draft_blocks WHERE machine=? AND harness=? AND session_uuid=?").get(block.machine, block.harness, block.session_uuid))
                continue;
            const to = blockedAgentParent(db, block);
            let messageId: number | null = null;
            if (to) {
                messageId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority)
          VALUES('earmark',?,'note','message',?,'attention')`).run(to, `${block.name} (${block.handle}) on ${block.machine} has had an unsent draft in its composer for ${block.minutes} min, ` +
                    `so its wakes and heartbeats are refused and it is not seeing new mail. Earmark did not clear it: it is still changing, ` +
                    `it holds pasted text or an image the screen cannot save, or the agent is not idle. ` +
                    `Look at that pane; save anything worth keeping, then clear it there.`).lastInsertRowid);
                recordMessage(db, messageId, []);
                queuePlatformWake(db, messageId, to);
                notified++;
            }
            db.prepare("INSERT INTO draft_blocks(machine,harness,session_uuid,handle,since,notified_to,message_id) VALUES (?,?,?,?,?,?,?)")
                .run(block.machine, block.harness, block.session_uuid, block.handle, block.since, to, messageId);
        }
    })();
    return { notified, open: blocks.length };
}
export type DraftClearReport = {
    outcome: "cleared" | "interrupted";
    file: string;
    lines: number;
    chars: number;
    minutes: number;
};
export const DRAFT_FILE = /^(?:\/[A-Za-z0-9._-]+)+\/draft-recovery\/[A-Za-z0-9._-]+\.txt$/;
export function noteDraftCleared(db: DB, row: {
    machine: string;
    harness: string;
    session_uuid: string;
    to_handle: string;
}, report: DraftClearReport): number | null {
    ensureDraftBlockSchema(db);
    const agent = db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?").get(row.to_handle) as {
        display_name?: string;
    } | undefined;
    const block: DraftBlock = { machine: row.machine, harness: row.harness, session_uuid: row.session_uuid, handle: row.to_handle,
        name: agent?.display_name || row.to_handle, since: new Date().toISOString(), minutes: report.minutes };
    const to = blockedAgentParent(db, block);
    const size = `${report.lines} line${report.lines === 1 ? "" : "s"}, ${report.chars} characters`;
    const body = report.outcome === "cleared"
        ? `${block.name} (${block.handle}) on ${block.machine} had an unsent draft (${size}) unchanged in its composer for ${report.minutes} min while idle, ` +
            `holding its wakes. Earmark saved it on ${block.machine} to ${report.file} and cleared the composer, so the held wake goes through now. ` +
            `The text is not repeated here; it may have been Owner's, so read the file before deleting it.`
        : `${block.name} (${block.handle}) on ${block.machine} had an unsent draft (${size}) unchanged for ${report.minutes} min while idle. ` +
            `Earmark saved it on ${block.machine} to ${report.file}, but stopped clearing because the composer changed. Look at that pane.`;
    let messageId: number | null = null;
    db.transaction(() => {
        if (to) {
            messageId = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority)
        VALUES('earmark',?,'note','message',?,'normal')`).run(to, body).lastInsertRowid);
            recordMessage(db, messageId, []);
        }
        db.prepare(`INSERT INTO draft_blocks(machine,harness,session_uuid,handle,since,notified_to,message_id) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(machine,harness,session_uuid) DO UPDATE SET notified_to=excluded.notified_to,message_id=excluded.message_id`)
            .run(block.machine, block.harness, block.session_uuid, block.handle, block.since, to, messageId);
    })();
    return messageId;
}
