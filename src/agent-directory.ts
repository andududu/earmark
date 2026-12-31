export const DIRECTORY_MEMO_MS = 2000;
const MEMO_MAX_KEYS = 64;
export const PERF_LINE_MS = 100;
export type DirectoryKey = {
    user: number | null;
    machine: string | null;
    owner: boolean;
    ownerPrivate: boolean;
    view: string | null;
    session: string | null;
    includeSessions: boolean;
    all: boolean;
};
export class DirectoryMemo {
    private entries = new Map<string, {
        at: number;
        body: string;
    }>();
    constructor(private ttlMs = DIRECTORY_MEMO_MS, private now: () => number = Date.now) { }
    get enabled(): boolean { return this.ttlMs > 0; }
    static key(k: DirectoryKey): string { return JSON.stringify(k); }
    get(key: string): string | undefined {
        if (!this.enabled)
            return;
        const hit = this.entries.get(key);
        if (!hit)
            return;
        if (this.now() - hit.at < this.ttlMs)
            return hit.body;
        this.entries.delete(key);
    }
    set(key: string, body: string): void {
        if (!this.enabled)
            return;
        if (this.entries.size >= MEMO_MAX_KEYS)
            this.entries.clear();
        this.entries.set(key, { at: this.now(), body });
    }
    clear(): void { this.entries.clear(); }
}
export const DIRECTORY_STEPS = ["query", "presence", "launch_index", "launch_parents", "obligations", "models", "private", "unregistered", "serialize"] as const;
export type DirectoryStep = typeof DIRECTORY_STEPS[number];
export class DirectoryTimer {
    private started: number;
    readonly steps: Partial<Record<DirectoryStep, number>> = {};
    constructor(private clock: () => number = () => performance.now()) { this.started = clock(); }
    step<T>(label: DirectoryStep, work: () => T): T {
        const at = this.clock();
        try {
            return work();
        }
        finally {
            this.steps[label] = (this.steps[label] ?? 0) + this.clock() - at;
        }
    }
    total(): number { return this.clock() - this.started; }
    line(shape: {
        caller: "owner" | "machine" | "basic";
        view: "map" | "full";
        session: boolean;
        include_sessions: boolean;
        scope?: "recent" | "all";
    }, rows: number): string | null {
        const total = this.total();
        if (total < PERF_LINE_MS)
            return null;
        const round = (n: number) => Math.round(n);
        const steps: Record<string, number> = {};
        for (const label of DIRECTORY_STEPS)
            if (this.steps[label] !== undefined)
                steps[label] = round(this.steps[label]!);
        return `earmark perf: agents ${JSON.stringify({ sync_ms: round(total), shape, steps, rows })}`;
    }
}
