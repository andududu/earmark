import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { residentIdentitySubprocess } from "./resident-performance.js";
import { relayedExecFileSync } from "./spawn-relay.js";
type Phase = "setup" | "settings" | "inventory" | "wake_checks" | "report_inventory" | "report" | "outcomes";
type Command = "tmux_list" | "tmux_capture" | "tmux_other" | "ps" | "lsof" | "other";
type Counter = {
    count: number;
    total_ms: number;
};
type Row = Counter & {
    phase: Phase;
    subprocesses: Partial<Record<Command, Counter>>;
};
type Observer = {
    now: () => number;
    record: (rows: Row[]) => void;
};
type Pass = {
    observer: Observer;
    rows: Row[];
    current: Row;
    started: number;
};
const storage = new AsyncLocalStorage<Pass>();
let observer: Observer | undefined;
export function observeRuntimePerformance(value: Observer): () => void {
    observer = value;
    return () => { if (observer === value)
        observer = undefined; };
}
const now = (value: Observer) => { try {
    return value.now();
}
catch {
    return performance.now();
} };
function finishPhase(pass: Pass): void {
    pass.current.total_ms += Math.max(0, now(pass.observer) - pass.started);
}
export function runtimePhase(phase: Phase): void {
    const pass = storage.getStore();
    if (!pass || observer !== pass.observer)
        return;
    finishPhase(pass);
    let row = pass.rows.find(row => row.phase === phase);
    if (!row) {
        row = { phase, count: 0, total_ms: 0, subprocesses: {} };
        pass.rows.push(row);
    }
    row.count++;
    pass.current = row;
    pass.started = now(pass.observer);
}
export async function profileRuntimePass<T>(work: () => Promise<T>): Promise<T> {
    const active = observer;
    if (!active)
        return work();
    const row: Row = { phase: "setup", count: 1, total_ms: 0, subprocesses: {} };
    const pass: Pass = { observer: active, rows: [row], current: row, started: now(active) };
    return storage.run(pass, async () => {
        try {
            return await work();
        }
        finally {
            finishPhase(pass);
            if (observer === active) {
                try {
                    active.record(pass.rows);
                }
                catch { }
            }
        }
    });
}
function command(file: string, args: readonly string[] = []): Command {
    const binary = file.split(/[\\/]/).pop();
    if (binary === "ps" || binary === "lsof")
        return binary;
    if (binary !== "tmux")
        return "other";
    const index = args[0] === "-L" || args[0] === "-S" ? 2 : 0;
    return args[index] === "list-panes" || args[index] === "list-sessions" ? "tmux_list"
        : args[index] === "capture-pane" ? "tmux_capture" : "tmux_other";
}
export const runtimeExecFileSync: typeof execFileSync = ((file: string, ...args: any[]) => residentIdentitySubprocess(() => command(file, Array.isArray(args[0]) ? args[0] : []), () => {
    const pass = storage.getStore();
    if (!pass || observer !== pass.observer)
        return (relayedExecFileSync as any)(file, ...args);
    const label = command(file, Array.isArray(args[0]) ? args[0] : []), row = pass.current;
    const started = now(pass.observer);
    try {
        return (relayedExecFileSync as any)(file, ...args);
    }
    finally {
        const counter = row.subprocesses[label] ??= { count: 0, total_ms: 0 };
        counter.count++;
        counter.total_ms += Math.max(0, now(pass.observer) - started);
    }
})) as typeof execFileSync;
