import { performance } from "node:perf_hooks";
import type { DB } from "./db.js";
export const SLOW_READ_MS = 1500;
export const STALL_MS = 1000;
export const RECENT_STALL_MS = 2500;
const TICK_MS = 100;
let lastTick = performance.now();
let stallEnd = -Infinity, stallLength = 0;
let started = false;
let source: (() => number) | null = null;
export function startInboxLagTracker(): void {
    if (started)
        return;
    started = true;
    lastTick = performance.now();
    const timer = setInterval(() => {
        const now = performance.now(), gap = now - lastTick - TICK_MS;
        if (gap >= STALL_MS) {
            stallEnd = now;
            stallLength = gap;
        }
        lastTick = now;
    }, TICK_MS);
    (timer as {
        unref?: () => void;
    }).unref?.();
}
export function inboxReadLagMs(): number {
    if (source)
        return source();
    return started ? Math.max(0, performance.now() - lastTick - TICK_MS) : 0;
}
export function inboxReadSlow(): {
    slow: boolean;
    lag: number;
    stall: number;
} {
    const lag = inboxReadLagMs();
    if (source)
        return { slow: lag >= SLOW_READ_MS, lag, stall: 0 };
    const recent = started && stallPutsReadAtRisk(stallLength, performance.now() - stallEnd);
    return { slow: lag >= SLOW_READ_MS || recent, lag, stall: recent ? Math.round(stallLength) : 0 };
}
export function stallPutsReadAtRisk(length: number, sinceEnd: number): boolean {
    return length >= STALL_MS && sinceEnd >= 0 && sinceEnd <= RECENT_STALL_MS && length + sinceEnd >= SLOW_READ_MS;
}
export function setInboxLagSourceForTests(fn: (() => number) | null): void { source = fn; }
export function ensureSlowReadSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS ledger_slow_reads (
    consumer TEXT NOT NULL, message_id INTEGER NOT NULL, at TEXT NOT NULL,
    PRIMARY KEY(consumer, message_id))`);
    db.prepare("DELETE FROM ledger_slow_reads WHERE at < ?").run(new Date(Date.now() - 7 * 86400000).toISOString());
}
export function offeredBefore(db: DB, consumer: string, ids: number[]): Set<number> {
    if (!ids.length)
        return new Set();
    const rows = db.prepare(`SELECT message_id FROM ledger_slow_reads WHERE consumer=? AND message_id IN (${ids.map(() => "?").join(",")})`)
        .all(consumer, ...ids) as {
        message_id: number;
    }[];
    return new Set(rows.map(r => r.message_id));
}
