import { fork } from "node:child_process";
import type { StatsReport } from "./stats.js";
type Params = {
    days: number;
    hours: number | null;
    tz: number;
    now: number;
};
const MAX_WAIT = 18000;
const unavailable = () => new Error("Stats are busy. Please try again.");
function compute(file: string, params: Params, remaining: number, signal: AbortSignal): Promise<StatsReport> {
    return new Promise((resolve, reject) => {
        const child = fork(new URL("./stats-worker.js", import.meta.url), [], {
            stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
            env: { HOME: process.env.HOME, PATH: process.env.PATH, UV_THREADPOOL_SIZE: "1" },
        });
        let report: StatsReport | undefined;
        let failed = false;
        function fail(reason: "timeout" | "channel" | "worker" | "shutdown") {
            if (failed)
                return;
            failed = true;
            clearTimeout(timeout);
            if (reason !== "shutdown")
                console.warn(`earmark: owner stats unavailable (${reason})`);
            if (child.pid && child.exitCode === null)
                child.kill("SIGKILL");
            reject(unavailable());
        }
        const timeout = setTimeout(() => fail("timeout"), remaining);
        const abort = () => fail("shutdown");
        signal.addEventListener("abort", abort, { once: true });
        child.on("error", () => fail("channel"));
        child.once("message", (value: StatsReport) => { report = value; });
        child.once("close", code => {
            clearTimeout(timeout);
            signal.removeEventListener("abort", abort);
            if (code === 0 && report)
                resolve(report);
            else
                fail("worker");
        });
        child.once("spawn", () => {
            if (!failed)
                child.send({ file, params }, err => { if (err)
                    fail("channel"); });
        });
    });
}
export function ownerStatsReader(file: string, options?: {
    concurrency?: number;
    onIdle?: () => void;
}) {
    const pending = new Map<string, Promise<StatsReport>>();
    const waiting: {
        start: () => void;
        cancel: () => void;
    }[] = [];
    const active = new Set<AbortController>();
    let running = 0;
    let stopped = false;
    const read = (key: string, params: Params) => {
        if (stopped)
            return Promise.reject(unavailable());
        const match = pending.get(key);
        if (match)
            return match;
        if (pending.size >= 8)
            return Promise.reject(unavailable());
        const deadline = performance.now() + MAX_WAIT;
        const controller = new AbortController();
        let started = false;
        const job = new Promise<StatsReport>((resolve, reject) => {
            const start = () => {
                running++;
                started = true;
                active.add(controller);
                const remaining = deadline - performance.now();
                if (remaining <= 0)
                    reject(unavailable());
                else
                    compute(file, params, remaining, controller.signal).then(resolve, reject);
            };
            if (running < (options?.concurrency ?? 2))
                start();
            else
                waiting.push({ start, cancel: () => reject(unavailable()) });
        }).finally(() => {
            pending.delete(key);
            if (started) {
                running--;
                active.delete(controller);
            }
            if (!stopped)
                waiting.shift()?.start();
            if (!stopped && !running)
                options?.onIdle?.();
        });
        pending.set(key, job);
        return job;
    };
    return Object.assign(read, { busy: () => pending.size > 0, stop: () => {
            stopped = true;
            for (const job of waiting.splice(0))
                job.cancel();
            for (const controller of active)
                controller.abort();
        } });
}
