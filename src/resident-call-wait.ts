export const SPEECH_WAIT_MAX_MS = 20000;
export const SPEECH_WAIT_TICK_MS = 60;
export const SPEECH_WAIT_MAX_HOLDS = 4;
export interface SpeechWaitTurn {
    status: string;
    complete: boolean;
    spoken: {
        ledgerId: number;
    }[];
}
export interface SpeechWaitResult<T> {
    turn: T | null;
    waitedMs: number;
    timedOut: boolean;
}
export function speechWaitBounds(afterLedgerId: string | undefined, waitMs: string | undefined): {
    afterLedgerId: number;
    waitMs: number;
} | null {
    const int = (raw: string | undefined, fallback: number) => {
        if (raw === undefined || raw === "")
            return fallback;
        const n = Number(raw);
        return Number.isSafeInteger(n) && n >= 0 ? n : null;
    };
    const after = int(afterLedgerId, 0), wait = int(waitMs, 0);
    if (after === null || wait === null)
        return null;
    return { afterLedgerId: after, waitMs: Math.min(wait, SPEECH_WAIT_MAX_MS) };
}
export function createSpeechWaitGate(limit = SPEECH_WAIT_MAX_HOLDS) {
    const held = new Map<string, number>();
    return {
        held: (key: string) => held.get(key) ?? 0,
        enter(key: string): (() => void) | null {
            const n = held.get(key) ?? 0;
            if (n >= limit)
                return null;
            held.set(key, n + 1);
            let released = false;
            return () => {
                if (released)
                    return;
                released = true;
                const left = (held.get(key) ?? 1) - 1;
                if (left <= 0)
                    held.delete(key);
                else
                    held.set(key, left);
            };
        },
    };
}
export async function awaitSpeechTurn<T extends SpeechWaitTurn>(read: () => T | null, options: {
    afterLedgerId: number;
    waitMs: number;
    signal?: AbortSignal | null;
    now?: () => number;
    tickMs?: number;
    sleep?: (ms: number) => Promise<void>;
}): Promise<SpeechWaitResult<T>> {
    const now = options.now ?? Date.now;
    const tickMs = options.tickMs ?? SPEECH_WAIT_TICK_MS;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const started = now();
    const fresh = (turn: T) => turn.complete || turn.status === "cancelled" ||
        turn.spoken.some(item => item.ledgerId > options.afterLedgerId);
    let turn = read();
    if (!turn)
        return { turn: null, waitedMs: 0, timedOut: false };
    if (options.waitMs <= 0 || fresh(turn))
        return { turn, waitedMs: 0, timedOut: false };
    for (;;) {
        if (options.signal?.aborted)
            return { turn, waitedMs: now() - started, timedOut: false };
        const remaining = options.waitMs - (now() - started);
        if (remaining <= 0)
            return { turn, waitedMs: now() - started, timedOut: true };
        await sleep(Math.min(tickMs, remaining));
        if (options.signal?.aborted)
            return { turn, waitedMs: now() - started, timedOut: false };
        const next = read();
        if (!next)
            return { turn: null, waitedMs: now() - started, timedOut: false };
        turn = next;
        if (fresh(turn))
            return { turn, waitedMs: now() - started, timedOut: false };
    }
}
