export const PROOF_INTERVAL_MS = 200;
export interface ProofMonitor {
    fresh(): boolean;
    stop(): void;
    checks(): number;
}
export function startProofMonitor(options: {
    proof: (now: number) => boolean;
    onRevoked: () => void;
    intervalMs?: number;
    now?: () => number;
    schedule?: (tick: () => void, intervalMs: number) => {
        stop: () => void;
    };
}): ProofMonitor {
    const now = options.now ?? Date.now;
    const intervalMs = Math.max(1, options.intervalMs ?? PROOF_INTERVAL_MS);
    const schedule = options.schedule ?? ((tick, ms) => {
        const timer = setInterval(tick, ms);
        return { stop: () => clearInterval(timer) };
    });
    let revoked = false, stopped = false, checkedAt = now(), count = 0;
    let timer: {
        stop: () => void;
    } | null = null;
    const evaluate = (): boolean => {
        if (revoked)
            return false;
        count++;
        checkedAt = now();
        let held = false;
        try {
            held = options.proof(checkedAt) === true;
        }
        catch {
            held = false;
        }
        if (!held) {
            revoked = true;
            timer?.stop();
            timer = null;
            try {
                options.onRevoked();
            }
            catch { }
        }
        return held;
    };
    timer = schedule(() => { if (!stopped)
        evaluate(); }, intervalMs);
    return {
        fresh: () => {
            if (revoked)
                return false;
            if (stopped)
                return true;
            return evaluate();
        },
        stop: () => { stopped = true; timer?.stop(); timer = null; },
        checks: () => count,
    };
}
