import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
export const KILL_CLAIM_PROTOCOL = 5;
export const KILL_RECEIPT_DEADLINE_SECONDS = 300;
export const KILL_MAX_OFFERS = 3;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const DEADLINE = `strftime('%Y-%m-%dT%H:%M:%fZ','now','-${KILL_RECEIPT_DEADLINE_SECONDS} seconds')`;
export function expireKillOffers(db: DB, machine: string): void {
    const rows = db.prepare(`SELECT id,claim_offers FROM kills WHERE machine=LOWER(?) AND status='claimed'
    AND claim_token IS NOT NULL AND received_at IS NULL AND claimed_at<=${DEADLINE}`)
        .all(machine) as Array<{
        id: number;
        claim_offers: number;
    }>;
    for (const row of rows) {
        if (row.claim_offers >= KILL_MAX_OFFERS) {
            db.prepare(`UPDATE kills SET status='failed',claim_token=NULL,claim_outcome='offer_expired',done_at=${NOW},error=? WHERE id=?`)
                .run(`Offered to its device ${row.claim_offers} times and never acknowledged; no stop was executed.`, row.id);
        }
        else {
            db.prepare("UPDATE kills SET status='pending',claim_token=NULL,claimed_at=NULL WHERE id=?").run(row.id);
        }
    }
}
export function claimKill(db: DB, id: number, executor: number): string | null {
    const token = executor === KILL_CLAIM_PROTOCOL ? randomBytes(16).toString("hex") : null;
    db.prepare(`UPDATE kills SET status='claimed',claimed_at=${NOW},claim_token=?,received_at=NULL,
    claim_offers=claim_offers+? WHERE id=? AND status='pending'`).run(token, token ? 1 : 0, id);
    return token;
}
export function recordKillReceipt(db: DB, id: number, token: unknown): boolean {
    if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token))
        return false;
    return db.prepare(`UPDATE kills SET received_at=COALESCE(received_at,${NOW}) WHERE id=? AND status='claimed'
    AND claim_token=? AND (received_at IS NOT NULL OR claimed_at>${DEADLINE})`).run(id, token).changes === 1;
}
type KillClaim = {
    claim_offers: number;
    status: string;
    claim_token: string | null;
    received_at: string | null;
    claim_outcome: string | null;
    cleanup_request_id: string | null;
};
export function checkKillResult(row: KillClaim, body: Record<string, unknown>): "legacy" | "apply" | "recorded" | "refused" {
    const sent = body.claim_token ?? null;
    if (row.claim_offers === 0 && row.claim_token === null && sent === null)
        return "legacy";
    if (typeof sent !== "string" || sent !== row.claim_token || row.received_at === null)
        return "refused";
    if (row.claim_outcome === "reported" || row.claim_outcome === "interrupted")
        return "recorded";
    if (row.status !== "claimed" && !(row.status === "failed" && row.cleanup_request_id))
        return "refused";
    if (body.recovery !== undefined && !(body.recovery === "interrupted" && body.ok === false))
        return "refused";
    return "apply";
}
