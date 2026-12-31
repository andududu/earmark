import type { Hono } from "hono";
import type { DB } from "./db.js";
import type { BrowserOriginPolicy } from "./browser-security.js";
import { ownerPreferenceCsrf, ownerPreferenceReader, ownerPreferenceWriter } from "./agent-pins.js";
export const CHAT_READS_API = "/api/v1/ledger/chat-reads";
export const MAX_CHAT_READS = 5000;
export const MAX_CHAT_READS_WRITE = 500;
const ADDRESS = /^[A-Za-z0-9._:@#/-]{1,160}$/;
export function ensureOwnerChatReadsSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_chat_reads (
    user_id INTEGER NOT NULL, address TEXT NOT NULL, last_id INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (user_id, address))`);
}
export function ownerChatReads(db: DB, userId: number): Record<string, number> {
    const rows = db.prepare("SELECT address, last_id FROM owner_chat_reads WHERE user_id=?").all(userId) as {
        address: string;
        last_id: number;
    }[];
    return Object.fromEntries(rows.map(row => [row.address, row.last_id]));
}
export function markOwnerChatReads(db: DB, userId: number, reads: Record<string, number>): number {
    const newest = (db.prepare("SELECT COALESCE(MAX(id),0) n FROM ledger_messages").get() as {
        n: number;
    }).n;
    const upsert = db.prepare(`INSERT INTO owner_chat_reads(user_id,address,last_id) VALUES (?,?,?)
    ON CONFLICT(user_id,address) DO UPDATE SET last_id=excluded.last_id, updated_at=excluded.updated_at
    WHERE excluded.last_id > owner_chat_reads.last_id`);
    return db.transaction(() => {
        let moved = 0;
        for (const [address, id] of Object.entries(reads)) {
            const last = Math.min(id, newest);
            if (last > 0)
                moved += upsert.run(userId, address, last).changes;
        }
        if (moved)
            db.prepare(`DELETE FROM owner_chat_reads WHERE user_id=? AND address IN (
      SELECT address FROM owner_chat_reads WHERE user_id=? ORDER BY updated_at DESC, address LIMIT -1 OFFSET ?)`).run(userId, userId, MAX_CHAT_READS);
        return moved;
    })();
}
export function mountOwnerChatReads(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
}): void {
    ensureOwnerChatReadsSchema(db);
    app.get(CHAT_READS_API, c => {
        const user = ownerPreferenceReader(c, db);
        if (!user)
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "no-store");
        return c.json({ reads: ownerChatReads(db, user.id), csrf_token: ownerPreferenceCsrf(c, db, options.originPolicy()) });
    });
    app.put(CHAT_READS_API, async (c) => {
        const writer = ownerPreferenceWriter(c, db, options.originPolicy());
        if ("refused" in writer)
            return writer.refused;
        c.header("Cache-Control", "no-store");
        const body = await c.req.json().catch(() => null) as {
            reads?: unknown;
        } | null;
        const reads = body && typeof body.reads === "object" && body.reads !== null && !Array.isArray(body.reads) ? body.reads as Record<string, unknown> : null;
        if (!reads)
            return c.json({ error: "Send reads as an object of address to message id." }, 400);
        const entries = Object.entries(reads);
        if (entries.length > MAX_CHAT_READS_WRITE)
            return c.json({ error: `At most ${MAX_CHAT_READS_WRITE} marks in one write.` }, 400);
        if (entries.some(([address, id]) => !ADDRESS.test(address) || !Number.isSafeInteger(id) || (id as number) < 0))
            return c.json({ error: "Each mark is a chat address and a message id." }, 400);
        const moved = markOwnerChatReads(db, writer.user.id, reads as Record<string, number>);
        if (moved)
            console.info(`earmark chat reads: ${moved} of ${entries.length} mark(s) moved forward for user ${writer.user.id}`);
        return c.json({ reads: ownerChatReads(db, writer.user.id), moved, csrf_token: ownerPreferenceCsrf(c, db, options.originPolicy()) });
    });
}
