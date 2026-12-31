import type { Hono } from "hono";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
const ROUTE = "/api/v1/ledger/agents/:handle/owner-wakes";
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const OWNER_WAKES_LIMIT = 20;
export type OwnerWake = {
    message_id: number;
    status: string;
    reason: string;
    created_at: string;
    updated_at: string;
    attempted_at: string | null;
    read: boolean;
};
export function ownerWakes(db: DB, handle: string, now = new Date()): OwnerWake[] {
    const rows = db.prepare(`SELECT w.message_id,
      CASE WHEN w.status IN ('pending','attempting') AND w.expires_at < ? THEN 'unavailable' ELSE w.status END status,
      CASE WHEN w.status IN ('pending','attempting') AND w.expires_at < ? THEN 'expired' ELSE w.reason END reason,
      w.created_at,w.updated_at,w.attempted_at,
      EXISTS(SELECT 1 FROM ledger_deliveries d WHERE d.consumer='session:'||w.session_uuid AND d.message_id=w.message_id) read
    FROM wake_requests w JOIN ledger_messages m ON m.id=w.message_id
    WHERE w.to_handle=? AND m.from_handle='human' ORDER BY w.id DESC LIMIT ?`)
        .all(now.toISOString(), now.toISOString(), handle, OWNER_WAKES_LIMIT) as (Omit<OwnerWake, "read"> & {
        read: number;
    })[];
    return rows.map(row => ({ ...row, read: !!row.read }));
}
export function mountOwnerWakes(app: Hono, db: DB): void {
    app.get(ROUTE, c => {
        if (/^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim()) || !(cookieUser(c, db) || basicUser(c, db)))
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "private, no-store");
        const handle = c.req.param("handle").toLowerCase();
        return c.json({ wakes: HANDLE.test(handle) ? ownerWakes(db, handle) : [] });
    });
}
