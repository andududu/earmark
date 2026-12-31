import type { DB } from "./db.js";
export const CORRECTION_REASON_MAX = 300;
export function ensureCorrections(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS message_corrections (
    id INTEGER PRIMARY KEY,
    correction_message_id INTEGER NOT NULL UNIQUE,
    original_message_id INTEGER NOT NULL,
    sender TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    reason TEXT)`);
    db.exec("CREATE INDEX IF NOT EXISTS message_corrections_at ON message_corrections(at)");
    db.exec("CREATE INDEX IF NOT EXISTS message_corrections_original ON message_corrections(original_message_id)");
}
export type CorrectionInput = {
    corrects: number;
    reason: string | null;
};
export function parseCorrection(b: {
    corrects?: unknown;
    correction_reason?: unknown;
}): CorrectionInput | null | string {
    if (b.corrects === undefined || b.corrects === null) {
        return b.correction_reason === undefined || b.correction_reason === null ? null : "correction_reason needs corrects: the ledger message id it corrects.";
    }
    if (!Number.isSafeInteger(b.corrects) || (b.corrects as number) < 1)
        return "corrects must be the ledger message id of the message being corrected.";
    let reason: string | null = null;
    if (b.correction_reason !== undefined && b.correction_reason !== null) {
        if (typeof b.correction_reason !== "string")
            return "correction_reason must be short text.";
        const trimmed = b.correction_reason.trim();
        if (Array.from(trimmed).length > CORRECTION_REASON_MAX || /[\x00-\x1f\x7f]/.test(trimmed))
            return `correction_reason must be one line of at most ${CORRECTION_REASON_MAX} characters.`;
        reason = trimmed || null;
    }
    return { corrects: b.corrects as number, reason };
}
export function correctionRefusal(db: DB, sender: string, original: number): string | null {
    const row = db.prepare("SELECT from_handle,to_addr FROM ledger_messages WHERE id=?").get(original) as {
        from_handle: string;
        to_addr: string;
    } | undefined;
    if (!row)
        return `corrects: message ${original} does not exist.`;
    if (row.from_handle.toLowerCase() !== sender.toLowerCase())
        return `corrects: message ${original} was not sent by ${sender}; only your own messages can be corrected.`;
    const to = row.to_addr.toLowerCase();
    if (to === "human")
        return null;
    const guest = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_agents'").get()
        && db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND COALESCE(external,0)=1").get(to);
    return guest ? null : `corrects: message ${original} did not go to Owner or a guest.`;
}
export function recordCorrection(db: DB, input: {
    correction: number;
    original: number;
    sender: string;
    reason: string | null;
}): void {
    ensureCorrections(db);
    db.prepare("INSERT INTO message_corrections(correction_message_id,original_message_id,sender,reason) VALUES (?,?,?,?)")
        .run(input.correction, input.original, input.sender.toLowerCase(), input.reason);
    console.info(`earmark corrections: message ${input.correction} from ${input.sender} corrects ${input.original}${input.reason ? " (reason given)" : ""}`);
}
export type CorrectionRow = {
    correction_message_id: number;
    original_message_id: number;
    sender: string;
    at: string;
    reason: string | null;
};
export function listCorrections(db: DB, since: string | null, limit = 500): {
    count: number;
    by_sender: Record<string, number>;
    corrections: CorrectionRow[];
} {
    ensureCorrections(db);
    const where = since ? "WHERE at >= ?" : "";
    const args = since ? [since] : [];
    const corrections = db.prepare(`SELECT correction_message_id,original_message_id,sender,at,reason FROM message_corrections ${where} ORDER BY id DESC LIMIT ?`)
        .all(...args, limit) as CorrectionRow[];
    const counts = db.prepare(`SELECT sender, COUNT(*) n FROM message_corrections ${where} GROUP BY sender ORDER BY sender`).all(...args) as {
        sender: string;
        n: number;
    }[];
    const by_sender = Object.fromEntries(counts.map(r => [r.sender, r.n]));
    return { count: counts.reduce((sum, r) => sum + r.n, 0), by_sender, corrections };
}
