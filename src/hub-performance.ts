import { observeRuntimePerformance } from "./hub-performance-runtime.js";
import { observeResidentSyncPhases, type ResidentSyncPhase, type ResidentIdentityStep, type ResidentIdentityCommand, type ResidentTmuxRead } from "./resident-performance.js";
import { observeRequestDetails, type RequestStep, type RequestCount } from "./request-performance.js";
import { AsyncLocalStorage, createHook, executionAsyncId } from "node:async_hooks";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
type Scope = {
    kind: "request" | "task" | "timer";
    name: () => string;
    phase?: ResidentSyncPhase;
    shape?: string;
    counts?: Partial<Record<RequestCount, number>>;
    reader?: string;
};
export interface HubPerformance {
    request<T>(method: string, route: () => string, work: () => T): T;
    task<T>(name: string, work: () => T): T;
    flush(): void;
    stop(): void;
}
export function configuredHubPerformance(config?: {
    enabled?: boolean;
}, start: () => HubPerformance = () => startHubPerformance(), log: (line: string) => void = line => console.error(line)): HubPerformance | undefined {
    if (config?.enabled === false)
        return;
    try {
        return start();
    }
    catch {
        try {
            log("earmark perf: startup failed; continuing without telemetry");
        }
        catch { }
        return;
    }
}
export function startHubPerformance(options: {
    thresholdMs?: number;
    now?: () => number;
    log?: (line: string) => void;
    target?: typeof globalThis;
    reportMs?: number;
} = {}): HubPerformance {
    const threshold = options.thresholdMs ?? 500, now = options.now ?? (() => performance.now());
    const log = options.log ?? (line => console.error(line)), target = options.target ?? globalThis;
    const storage = new AsyncLocalStorage<Scope>();
    type Counter = {
        count: number;
        sync_ms: number;
    };
    type Identity = {
        steps: Partial<Record<ResidentIdentityStep, Counter>>;
        subprocesses: Partial<Record<ResidentIdentityCommand, Counter>>;
        stack: {
            label: ResidentIdentityStep;
            started: number;
        }[];
    };
    type Slice = {
        started: number;
        scope: Scope;
        phase?: ResidentSyncPhase;
        phaseStarted: number;
        phases: Partial<Record<ResidentSyncPhase, number>>;
        identity?: Identity;
        tmuxReads?: Partial<Record<ResidentTmuxRead, Counter>>;
        tmuxSubprocesses?: Partial<Record<ResidentIdentityCommand, Counter>>;
        requestSteps?: Partial<Record<RequestStep, Counter>>;
    };
    const active = new Map<number, Slice>(), prefixes: Slice[] = [];
    const runtimeRows: unknown[] = [];
    let stopRuntime: (() => void) | undefined;
    let stopResident: (() => void) | undefined;
    let stopRequest: (() => void) | undefined;
    const pending: {
        kind: string;
        name: string;
        sync_ms: number;
        phases?: Partial<Record<ResidentSyncPhase, {
            sync_ms: number;
        }>>;
        identity_steps?: Partial<Record<ResidentIdentityStep, Counter>>;
        identity_subprocesses?: Partial<Record<ResidentIdentityCommand, Counter>>;
        tmux_reads?: Partial<Record<ResidentTmuxRead, Counter>>;
        tmux_subprocesses?: Partial<Record<ResidentIdentityCommand, Counter>>;
        shape?: string;
        request_steps?: Partial<Record<RequestStep, Counter>>;
        counts?: Partial<Record<RequestCount, number>>;
    }[] = [];
    let stopped = false;
    const emit = (line: string) => { try {
        log(line);
    }
    catch { } };
    const finishPhase = (slice: Slice, end: number) => {
        if (slice.phase)
            slice.phases[slice.phase] = (slice.phases[slice.phase] ?? 0) + Math.max(0, end - slice.phaseStarted);
        slice.phaseStarted = end;
    };
    const changePhase = (scope: Scope, phase: ResidentSyncPhase) => {
        if (stopped)
            return;
        const prefix = prefixes.at(-1), slice = prefix?.scope === scope ? prefix : active.get(executionAsyncId());
        if (slice?.scope === scope) {
            finishPhase(slice, now());
            slice.phase = phase;
        }
        scope.phase = phase;
    };
    const residentSlice = () => {
        const scope = storage.getStore();
        if (stopped || scope?.kind !== "task" || scope.name() !== "resident_runtime")
            return;
        const prefix = prefixes.at(-1), slice = prefix?.scope === scope ? prefix : active.get(executionAsyncId());
        return slice?.scope === scope ? slice : undefined;
    };
    const requestSlice = () => {
        const scope = storage.getStore();
        if (stopped || scope?.kind !== "request")
            return;
        const prefix = prefixes.at(-1), slice = prefix?.scope === scope ? prefix : active.get(executionAsyncId());
        return slice?.scope === scope ? slice : undefined;
    };
    const rounded = <K extends string>(values: Partial<Record<K, Counter>>) => Object.fromEntries(Object.entries(values).map(([key, value]) => { const v = value as Counter; return [key, { count: v.count, sync_ms: Math.round(v.sync_ms) }]; }));
    const record = (slice: Slice, elapsed: number) => {
        const { scope } = slice;
        if (stopped || elapsed < threshold || pending.length >= 100)
            return;
        let name = "unknown";
        try {
            name = scope.name().slice(0, 200);
        }
        catch { }
        finishPhase(slice, slice.started + elapsed);
        const phases = Object.fromEntries(Object.entries(slice.phases).map(([label, ms]) => [label, { sync_ms: Math.round(ms) }]));
        pending.push({ kind: scope.kind, name, sync_ms: Math.round(elapsed), ...(Object.keys(phases).length ? { phases } : {}),
            ...(slice.identity ? { identity_steps: rounded(slice.identity.steps), identity_subprocesses: rounded(slice.identity.subprocesses) } : {}),
            ...(slice.tmuxReads ? { tmux_reads: rounded(slice.tmuxReads) } : {}),
            ...(slice.tmuxSubprocesses ? { tmux_subprocesses: rounded(slice.tmuxSubprocesses) } : {}),
            ...(scope.shape ? { shape: scope.shape } : {}),
            ...(scope.reader ? { reader: scope.reader } : {}),
            ...(slice.requestSteps ? { request_steps: rounded(slice.requestSteps) } : {}),
            ...(scope.counts ? { counts: { ...scope.counts } } : {}) });
    };
    const hook = createHook({
        before(id) {
            const scope = storage.getStore();
            if (scope) {
                const started = now();
                active.set(id, { scope, started, phase: scope.phase, phaseStarted: started, phases: {} });
            }
        },
        after(id) {
            const slice = active.get(id);
            if (!slice)
                return;
            active.delete(id);
            record(slice, now() - slice.started);
        },
    });
    const run = <T>(scope: Scope, work: () => T): T => {
        if (stopped)
            return work();
        const enclosing = active.get(executionAsyncId()), started = now();
        const slice: Slice = { scope, started, phase: scope.phase, phaseStarted: started, phases: {} };
        prefixes.push(slice);
        try {
            return storage.run(scope, work);
        }
        finally {
            const elapsed = now() - started;
            prefixes.pop();
            record(slice, elapsed);
            if (enclosing && elapsed >= threshold) {
                enclosing.started = now();
                enclosing.phaseStarted = enclosing.started;
                enclosing.phases = {};
                enclosing.identity = undefined;
                enclosing.tmuxReads = undefined;
                enclosing.tmuxSubprocesses = undefined;
                enclosing.requestSteps = undefined;
            }
        }
    };
    const flush = () => {
        const rows = pending.splice(0);
        for (const row of rows)
            emit(`earmark perf: blocked ${JSON.stringify(row)}`);
        for (const phases of runtimeRows.splice(0))
            emit(`earmark perf: runtime ${JSON.stringify({ phases })}`);
    };
    const delay = monitorEventLoopDelay({ resolution: 20 });
    const setIntervalOriginal = target.setInterval, setTimeoutOriginal = target.setTimeout;
    const clearIntervalOriginal = target.clearInterval;
    const timerName = (handler: Function) => {
        const site = (new Error().stack ?? "").split("\n").map(line => /\/([^/()]+\.js):(\d+):\d+/.exec(line))
            .find(hit => hit && hit[1] !== "hub-performance.js");
        const name = /^[A-Za-z_$][\w$]{0,60}$/.test(handler.name) ? handler.name : "callback";
        return site ? `${name}@${site[1]}:${site[2]}` : name;
    };
    const wrapTimer = (handler: (...args: any[]) => unknown) => {
        const name = timerName(handler);
        return function (this: unknown, ...args: any[]) {
            return run({ kind: "timer", name: () => name }, () => handler.apply(this, args));
        };
    };
    const setIntervalWrapped = ((handler: (...args: any[]) => unknown, ms?: number, ...args: any[]) => setIntervalOriginal(typeof handler === "function" ? wrapTimer(handler) : handler, ms, ...args)) as typeof setInterval;
    const setTimeoutWrapped = ((handler: (...args: any[]) => unknown, ms?: number, ...args: any[]) => setTimeoutOriginal(typeof handler === "function" ? wrapTimer(handler) : handler, ms, ...args)) as typeof setTimeout;
    for (const [original, wrapped] of [[setIntervalOriginal, setIntervalWrapped], [setTimeoutOriginal, setTimeoutWrapped]]) {
        for (const key of Object.getOwnPropertySymbols(original))
            Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(original, key)!);
    }
    let reporter: ReturnType<typeof setInterval> | undefined, flusher: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
        if (stopped)
            return;
        stopped = true;
        const safely = (work: () => void) => { try {
            work();
        }
        catch { } };
        safely(() => stopRuntime?.());
        safely(() => stopResident?.());
        safely(() => stopRequest?.());
        safely(() => hook.disable());
        safely(() => storage.disable());
        active.clear();
        safely(() => delay.disable());
        if (reporter)
            safely(() => clearIntervalOriginal(reporter));
        if (flusher)
            safely(() => clearIntervalOriginal(flusher));
        safely(() => { if (target.setInterval === setIntervalWrapped)
            target.setInterval = setIntervalOriginal; });
        safely(() => { if (target.setTimeout === setTimeoutWrapped)
            target.setTimeout = setTimeoutOriginal; });
        flush();
    };
    try {
        hook.enable();
        delay.enable();
        reporter = setIntervalOriginal(() => {
            emit(`earmark perf: event_loop ${JSON.stringify({ max_ms: Math.round(delay.max / 1e6),
                p99_ms: Math.round(delay.percentile(99) / 1e6), mean_ms: Number.isFinite(delay.mean) ? Math.round(delay.mean / 1e6) : 0 })}`);
            delay.reset();
        }, options.reportMs ?? 30000);
        flusher = setIntervalOriginal(flush, 1000);
        reporter.unref?.();
        flusher.unref?.();
        target.setInterval = setIntervalWrapped;
        target.setTimeout = setTimeoutWrapped;
        stopRuntime = observeRuntimePerformance({ now, record: rows => {
                if (!stopped && runtimeRows.length < 100)
                    runtimeRows.push(rows.map(row => ({ ...row,
                        total_ms: Math.round(row.total_ms), subprocesses: Object.fromEntries(Object.entries(row.subprocesses)
                            .map(([label, value]) => [label, { count: value.count, total_ms: Math.round(value.total_ms) }])) })));
            } });
        stopResident = observeResidentSyncPhases({ phase: label => {
                const scope = storage.getStore();
                if (stopped || scope?.kind !== "task" || scope.name() !== "resident_runtime")
                    return;
                const previous = scope.phase ?? "setup";
                changePhase(scope, label);
                return () => changePhase(scope, previous);
            }, identityStep: label => {
                const slice = residentSlice();
                if (!slice || (!(slice.identity?.stack.length) && (label !== "checks" || slice.phase !== "dispatch_identity")))
                    return;
                const stamp = now(), details = slice.identity ??= { steps: {}, subprocesses: {}, stack: [] };
                const parent = details.stack.at(-1);
                if (parent)
                    details.steps[parent.label]!.sync_ms += Math.max(0, stamp - parent.started);
                const counter = details.steps[label] ??= { count: 0, sync_ms: 0 };
                counter.count++;
                const entry = { label, started: stamp };
                details.stack.push(entry);
                return () => {
                    if (stopped || slice.identity !== details || details.stack.at(-1) !== entry)
                        return;
                    const end = now();
                    counter.sync_ms += Math.max(0, end - entry.started);
                    details.stack.pop();
                    const parent = details.stack.at(-1);
                    if (parent)
                        parent.started = end;
                };
            }, identitySubprocess: label => {
                const slice = residentSlice(), details = slice?.identity;
                if (!slice || (!details?.stack.length && slice.phase !== "dispatch_tmux"))
                    return;
                const started = now();
                const identity = details?.stack.length ? details.subprocesses[label] ??= { count: 0, sync_ms: 0 } : undefined;
                if (identity)
                    identity.count++;
                const commands = slice.phase === "dispatch_tmux" ? slice.tmuxSubprocesses ??= {} : undefined;
                const tmux = commands ? commands[label] ??= { count: 0, sync_ms: 0 } : undefined;
                if (tmux)
                    tmux.count++;
                return () => {
                    if (stopped)
                        return;
                    const elapsed = Math.max(0, now() - started);
                    if (identity && slice.identity === details)
                        identity.sync_ms += elapsed;
                    if (tmux && slice.tmuxSubprocesses === commands)
                        tmux.sync_ms += elapsed;
                };
            }, tmuxRead: label => {
                const slice = residentSlice();
                if (!slice || slice.phase !== "dispatch_tmux")
                    return;
                const started = now(), reads = slice.tmuxReads ??= {}, counter = reads[label] ??= { count: 0, sync_ms: 0 };
                counter.count++;
                return () => { if (!stopped && slice.tmuxReads === reads)
                    counter.sync_ms += Math.max(0, now() - started); };
            } });
        stopRequest = observeRequestDetails({ shape: label => {
                const scope = storage.getStore();
                if (!stopped && scope?.kind === "request")
                    scope.shape = label.slice(0, 120);
            }, count: (label, value) => {
                const scope = storage.getStore();
                if (!stopped && scope?.kind === "request")
                    (scope.counts ??= {})[label] = value;
            }, reader: label => {
                const scope = storage.getStore();
                if (!stopped && scope?.kind === "request")
                    scope.reader = label.slice(0, 80);
            }, step: label => {
                const slice = requestSlice();
                if (!slice)
                    return;
                const started = now(), steps = slice.requestSteps ??= {}, counter = steps[label] ??= { count: 0, sync_ms: 0 };
                counter.count++;
                return () => { if (!stopped && slice.requestSteps === steps)
                    counter.sync_ms += Math.max(0, now() - started); };
            } });
    }
    catch (error) {
        stop();
        throw error;
    }
    return {
        request: (method, route, work) => run({ kind: "request", name: () => {
                const verb = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method) ? method : "OTHER";
                return `${verb} ${route()}`;
            } }, work),
        task: (name, work) => run({ kind: "task", name: () => name,
            ...(name === "resident_runtime" ? { phase: "setup" as const } : {}) }, work),
        flush,
        stop,
    };
}
