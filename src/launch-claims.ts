import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
export const LAUNCH_CLAIM_PROTOCOL = 11;
export const RECEIPT_DEADLINE_SECONDS = 300;
export const MAX_OFFERS = 3;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
export type ClaimOutcome = "unconfirmed" | "interrupted" | "offer_expired";
export type ClaimState = "queued" | "offered" | "received" | "reported" | "legacy_unknown" | "claimed_legacy_device";
export const newClaimToken = () => randomBytes(16).toString("hex");
export function expireUnreceivedOffers(db: DB, machine: string): {
    requeued: number[];
    failed: number[];
} {
    const stale = db.prepare(`SELECT id,claim_offers FROM launches WHERE machine=LOWER(?) AND status='claimed' AND claim_token IS NOT NULL
    AND received_at IS NULL AND claimed_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now','-${RECEIPT_DEADLINE_SECONDS} seconds')`).all(machine) as Array<{
        id: number;
        claim_offers: number;
    }>;
    const requeued: number[] = [], failed: number[] = [];
    for (const row of stale) {
        if (row.claim_offers >= MAX_OFFERS) {
            db.prepare(`UPDATE launches SET status='failed',claim_token=NULL,claim_outcome='offer_expired',done_at=${NOW},
        error=? WHERE id=? AND status='claimed' AND received_at IS NULL`)
                .run(`Offered to its device ${row.claim_offers} times and never acknowledged; no agent was started.`, row.id);
            failed.push(row.id);
        }
        else {
            db.prepare("UPDATE launches SET status='pending',claim_token=NULL,claimed_at=NULL WHERE id=? AND status='claimed' AND received_at IS NULL").run(row.id);
            requeued.push(row.id);
        }
    }
    return { requeued, failed };
}
export function claimLaunch(db: DB, id: number, executor: number): {
    claimToken: string | null;
} | null {
    const token = executor >= LAUNCH_CLAIM_PROTOCOL ? newClaimToken() : null;
    const info = token
        ? db.prepare(`UPDATE launches SET status='claimed',claimed_at=${NOW},claim_token=?,received_at=NULL,claim_offers=claim_offers+1 WHERE id=? AND status='pending'`).run(token, id)
        : db.prepare(`UPDATE launches SET status='claimed',claimed_at=${NOW} WHERE id=? AND status='pending'`).run(id);
    return info.changes ? { claimToken: token } : null;
}
export function recordReceipt(db: DB, id: number, token: unknown): boolean {
    if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token))
        return false;
    return db.prepare(`UPDATE launches SET received_at=COALESCE(received_at,${NOW}) WHERE id=? AND status='claimed' AND claim_token=?`).run(id, token).changes === 1;
}
export type ResultCheck = {
    kind: "legacy";
} | {
    kind: "apply";
    outcome: ClaimOutcome | null;
} | {
    kind: "recorded";
} | {
    kind: "refused";
    status: 400 | 409;
    error: string;
};
export function checkResult(row: {
    status: string;
    claim_token: string | null;
    received_at: string | null;
}, body: Record<string, unknown>): ResultCheck {
    const sent = body.claim_token ?? null;
    if (row.claim_token === null && sent === null)
        return { kind: "legacy" };
    if (typeof sent !== "string" || sent !== row.claim_token)
        return { kind: "refused", status: 409, error: "This claim was superseded or never issued." };
    if (row.status === "launched" || row.status === "failed")
        return { kind: "recorded" };
    if (row.status !== "claimed" || row.received_at === null)
        return { kind: "refused", status: 409, error: "A result needs an acknowledged claim." };
    const recovery = body.recovery ?? null;
    if (recovery === null)
        return { kind: "apply", outcome: null };
    if (recovery === "unconfirmed" && body.ok === true)
        return { kind: "apply", outcome: "unconfirmed" };
    if (recovery === "interrupted" && body.ok !== true)
        return { kind: "apply", outcome: "interrupted" };
    return { kind: "refused", status: 400, error: "recovery must be 'unconfirmed' with ok, or 'interrupted' without." };
}
export function claimState(row: {
    status: string;
    claimed_at?: string | null;
    claim_token?: string | null;
    received_at?: string | null;
}): ClaimState {
    if (row.status === "pending")
        return "queued";
    if (row.status !== "claimed")
        return "reported";
    if (row.claim_token)
        return row.received_at ? "received" : "offered";
    return row.claimed_at ? "claimed_legacy_device" : "legacy_unknown";
}
