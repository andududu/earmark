import type { DB } from "./db.js";
export const GUEST_INBOX_WAIT = {
    maxSeconds: 25,
    perToken: 2,
    total: 32,
    recheckMs: 2000,
} as const;
const WAKE_FUNCTION = "earmark_guest_inbox_wake";
const registries = new WeakMap<DB, Map<string, Set<() => void>>>();
const heldByToken = new Map<number, number>();
let heldTotal = 0;
export function guestInboxWaitSeconds(raw: string | undefined): number | null {
    if (raw === undefined)
        return 0;
    if (!/^\d{1,6}$/.test(raw))
        return null;
    return Math.min(Number(raw), GUEST_INBOX_WAIT.maxSeconds);
}
export function guestInboxWaitsHeld(tokenId?: number): number {
    return tokenId === undefined ? heldTotal : heldByToken.get(tokenId) ?? 0;
}
export function acquireGuestInboxWait(tokenId: number): (() => void) | null {
    const mine = heldByToken.get(tokenId) ?? 0;
    if (mine >= GUEST_INBOX_WAIT.perToken || heldTotal >= GUEST_INBOX_WAIT.total)
        return null;
    heldByToken.set(tokenId, mine + 1);
    heldTotal++;
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        heldTotal--;
        const left = (heldByToken.get(tokenId) ?? 1) - 1;
        if (left > 0)
            heldByToken.set(tokenId, left);
        else
            heldByToken.delete(tokenId);
    };
}
function waiters(db: DB): Map<string, Set<() => void>> {
    let map = registries.get(db);
    if (map)
        return map;
    const byHandle = new Map<string, Set<() => void>>();
    db.function(WAKE_FUNCTION, { deterministic: false }, (to: unknown) => {
        const set = typeof to === "string" ? byHandle.get(to) : undefined;
        if (set?.size)
            setImmediate(() => { for (const wake of [...set])
                wake(); });
        return null;
    });
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${WAKE_FUNCTION} AFTER INSERT ON main.ledger_messages BEGIN SELECT ${WAKE_FUNCTION}(NEW.to_addr); END`);
    registries.set(db, byHandle);
    map = byHandle;
    return map;
}
export type GuestWaitOutcome = "mail" | "recheck" | "abort";
export function waitForGuestMail(db: DB, handle: string, ms: number, signal?: AbortSignal): Promise<GuestWaitOutcome> {
    return new Promise(resolve => {
        if (signal?.aborted)
            return resolve("abort");
        const map = waiters(db);
        const set = map.get(handle) ?? new Set<() => void>();
        map.set(handle, set);
        const done = (outcome: GuestWaitOutcome) => {
            clearTimeout(timer);
            set.delete(wake);
            if (!set.size && map.get(handle) === set)
                map.delete(handle);
            signal?.removeEventListener("abort", onAbort);
            resolve(outcome);
        };
        const wake = () => done("mail");
        const onAbort = () => done("abort");
        const timer = setTimeout(() => done("recheck"), Math.max(0, ms));
        set.add(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
