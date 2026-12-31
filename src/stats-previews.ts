import type { StatsReport } from "./stats.js";
export type StatsSelection = {
    days: number;
    hours: number | null;
    tz: number;
};
type Params = StatsSelection & {
    now: number;
};
export type StatsPreview = StatsReport & {
    refreshing: boolean;
    refresh_error?: boolean;
};
type Saved = {
    report: StatsReport;
};
type Job = {
    key: string;
    params: StatsSelection;
    interactive: boolean;
    promise: Promise<StatsReport>;
    resolve: (report: StatsReport) => void;
    reject: (error: Error) => void;
};
const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const RANGES = [{ days: 1, hours: 24 }, { days: 7, hours: null }, { days: 30, hours: null }, { days: 90, hours: null }] as const;
const keyOf = (p: StatsSelection) => `${p.hours ? `${p.hours}h` : p.days}|${p.tz}`;
const localDay = (at: number, tz: number) => Math.floor((at + tz * MINUTE) / DAY);
class Changed extends Error {
}
const unavailable = () => new Error("Stats are unavailable. Please try again.");
export class OwnerStatsPreviews {
    private saved = new Map<string, Saved>();
    private offsets = new Map<number, number>();
    private jobs = new Map<string, Job>();
    private waiting: Job[] = [];
    private running = false;
    private stopped = false;
    private revision = "";
    private failures = new Map<string, number>();
    private lastSweep: number | undefined;
    private lastDashboard: number | undefined;
    private warmed = new Map<number, number>();
    private lastViewed: StatsSelection | undefined;
    constructor(private read: (params: Params) => Promise<StatsReport>, private options: {
        revision: () => string;
        generation?: () => string;
        now?: () => number;
        canPrewarm?: () => boolean;
        maxOffsets?: number;
    }) { }
    private now() { return (this.options.now ?? Date.now)(); }
    private sync() {
        const revision = this.options.revision();
        if (revision !== this.revision) {
            this.saved.clear();
            this.failures.clear();
            this.revision = revision;
        }
        const now = this.now();
        for (const [tz, used] of this.offsets)
            if (now - used >= DAY)
                this.dropOffset(tz);
        for (const [key, saved] of this.saved) {
            const at = Date.parse(saved.report.generated_at);
            if (now < at || localDay(now, saved.report.tz) !== localDay(at, saved.report.tz)) {
                this.saved.delete(key);
                this.failures.delete(key);
            }
        }
    }
    private dropOffset(tz: number) {
        this.offsets.delete(tz);
        this.warmed.delete(tz);
        if (this.lastViewed?.tz === tz)
            this.lastViewed = undefined;
        for (const [key, saved] of this.saved)
            if (saved.report.tz === tz)
                this.saved.delete(key);
        for (const key of this.failures.keys())
            if (key.endsWith(`|${tz}`))
                this.failures.delete(key);
        this.waiting = this.waiting.filter(job => {
            if (job.params.tz !== tz)
                return true;
            this.jobs.delete(job.key);
            job.reject(unavailable());
            return false;
        });
    }
    private touch(tz: number) {
        if (!this.offsets.has(tz) && this.offsets.size >= (this.options.maxOffsets ?? 8))
            this.dropOffset([...this.offsets].sort((a, b) => a[1] - b[1])[0][0]);
        this.offsets.set(tz, this.now());
    }
    private enqueue(params: StatsSelection, interactive: boolean): Promise<StatsReport> {
        if (this.stopped)
            return Promise.reject(unavailable());
        const key = keyOf(params), old = this.jobs.get(key);
        if (old) {
            if (interactive)
                old.interactive = true;
            this.resume();
            return old.promise;
        }
        let resolve!: Job["resolve"], reject!: Job["reject"];
        const promise = new Promise<StatsReport>((yes, no) => { resolve = yes; reject = no; });
        void promise.catch(() => { });
        const job = { key, params, interactive, promise, resolve, reject };
        this.jobs.set(key, job);
        this.waiting.push(job);
        this.resume();
        return promise;
    }
    resume() {
        if (this.stopped || this.running)
            return;
        let generation: string | undefined;
        try {
            this.sync();
            generation = this.options.generation?.();
        }
        catch {
            return;
        }
        const clicked = this.waiting.findIndex(job => job.interactive);
        const viewed = this.lastViewed ? this.waiting.findIndex(job => job.key === keyOf(this.lastViewed!)) : -1;
        const index = viewed >= 0 && (clicked < 0 || this.waiting[viewed].interactive) ? viewed : Math.max(0, clicked);
        if (!this.waiting.length || (!this.waiting[index].interactive && this.options.canPrewarm?.() === false))
            return;
        const job = this.waiting.splice(index, 1)[0];
        this.running = true;
        const revision = this.revision, now = this.now();
        void (async () => {
            try {
                const report = await this.read({ ...job.params, now });
                this.sync();
                if (report.days !== job.params.days || (report.hours ?? null) !== job.params.hours || report.tz !== job.params.tz
                    || Date.parse(report.generated_at) !== now)
                    throw unavailable();
                if (this.stopped || revision !== this.revision || generation !== this.options.generation?.()
                    || localDay(this.now(), job.params.tz) !== localDay(now, job.params.tz))
                    throw new Changed();
                if (this.offsets.has(job.params.tz)) {
                    this.saved.set(job.key, { report });
                    this.failures.delete(job.key);
                }
                job.resolve(report);
            }
            catch (error) {
                if (!(error instanceof Changed) && this.offsets.has(job.params.tz))
                    this.failures.set(job.key, this.now());
                job.reject(error instanceof Changed ? error : unavailable());
            }
            finally {
                this.jobs.delete(job.key);
                this.running = false;
                this.resume();
            }
        })();
    }
    peek(params: StatsSelection, opening = false): StatsPreview | undefined {
        if (this.stopped)
            throw unavailable();
        if (opening)
            this.dashboardOpened();
        this.sync();
        this.touch(params.tz);
        this.lastViewed = params;
        const key = keyOf(params);
        const saved = this.saved.get(key);
        if (saved) {
            const failedAt = this.failures.get(key);
            if ((opening || this.now() - Date.parse(saved.report.generated_at) >= MINUTE) && (failedAt === undefined || this.now() - failedAt >= 30000))
                void this.enqueue(params, true).catch(() => { });
            return { ...saved.report, refreshing: this.jobs.has(key), ...(failedAt === undefined ? {} : { refresh_error: true }) };
        }
        const failedAt = this.failures.get(key);
        if (failedAt !== undefined && this.now() - failedAt < 30000)
            throw unavailable();
        void this.enqueue(params, true).catch(() => { });
        return undefined;
    }
    async complete(params: StatsSelection): Promise<StatsPreview> {
        let timeout!: ReturnType<typeof setTimeout>;
        const deadline = performance.now() + 18000;
        const budget = new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(unavailable()), 18000);
        });
        try {
            while (!this.stopped && performance.now() < deadline) {
                try {
                    const report = await Promise.race([this.enqueue(params, true), budget]);
                    this.sync();
                    if (this.stopped || this.saved.get(keyOf(params))?.report !== report)
                        throw unavailable();
                    return { ...report, refreshing: this.jobs.has(keyOf(params)) };
                }
                catch (error) {
                    if (!(error instanceof Changed))
                        throw error;
                }
            }
            throw unavailable();
        }
        finally {
            clearTimeout(timeout);
        }
    }
    dashboardOpened() {
        const now = this.now();
        if (this.lastDashboard === undefined || now - this.lastDashboard >= 12 * 60 * MINUTE) {
            this.warmed.clear();
        }
        this.lastDashboard = now;
    }
    warm(startup = false) {
        const now = this.now();
        if (this.stopped || (!startup && (this.lastDashboard === undefined || now - this.lastDashboard >= 12 * 60 * MINUTE))
            || (this.lastSweep !== undefined && now - this.lastSweep < 15 * MINUTE))
            return;
        this.sync();
        const offsets = [...this.offsets].sort((a, b) => (this.warmed.get(a[0]) ?? -Infinity) - (this.warmed.get(b[0]) ?? -Infinity)
            || Number(b[0] === this.lastViewed?.tz) - Number(a[0] === this.lastViewed?.tz) || b[1] - a[1]);
        if (!offsets.length)
            return;
        const tz = offsets[0][0];
        this.lastSweep = now;
        this.warmed.set(tz, now);
        const choices = RANGES.map(range => ({ ...range, tz }));
        const viewed = this.lastViewed && choices.findIndex(p => keyOf(p) === keyOf(this.lastViewed!));
        if (viewed !== undefined && viewed > 0)
            choices.unshift(choices.splice(viewed, 1)[0]);
        for (const params of choices) {
            const saved = this.saved.get(keyOf(params));
            if (!saved || this.now() - Date.parse(saved.report.generated_at) >= MINUTE)
                void this.enqueue(params, false).catch(() => { });
        }
    }
    startupWarm() {
        if (this.stopped)
            return;
        if (!this.offsets.size) {
            this.touch(0);
            this.lastViewed = { days: 30, hours: null, tz: 0 };
        }
        this.warm(true);
    }
    maintain() {
        if (this.stopped)
            return;
        const now = this.now();
        for (const [tz, used] of this.offsets)
            if (now - used >= DAY)
                this.dropOffset(tz);
        if (!this.offsets.size || this.lastDashboard === undefined || now - this.lastDashboard >= 12 * 60 * MINUTE)
            return;
        if (this.waiting.length) {
            this.sync();
            this.resume();
        }
        if (this.lastSweep === undefined || now - this.lastSweep >= 15 * MINUTE)
            this.warm();
    }
    stop() {
        this.stopped = true;
        this.saved.clear();
        this.offsets.clear();
        this.failures.clear();
        this.warmed.clear();
        this.lastDashboard = undefined;
        this.lastViewed = undefined;
        for (const job of this.waiting) {
            this.jobs.delete(job.key);
            job.reject(unavailable());
        }
        this.waiting = [];
    }
}
