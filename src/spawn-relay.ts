import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker } from "node:worker_threads";
const READY = 1, NOT_SENT = 2, LOST = 3;
const MAX_BYTES = 64 * 1024 * 1024, DEFAULT_MAX_BUFFER = 1024 * 1024;
const NO_TIMEOUT_WAIT_MS = 60000, DEADLINE_MARGIN_MS = 2000;
const RESTART_MIN_MS = 60000, RESTART_MAX_MS = 60 * 60000;
const ROUTED_OPTIONS = new Set(["encoding", "timeout", "stdio", "env", "cwd", "input", "maxBuffer", "killSignal"]);
type Relay = {
    worker: Worker;
    ctl: Int32Array;
    data: SharedArrayBuffer;
    ready: boolean;
    seq: number;
};
type Settings = {
    log: (line: string) => void;
    helper: string;
    worker: string;
};
let relay: Relay | null = null, settings: Settings | null = null, restartTimer: NodeJS.Timeout | null = null, backoff = RESTART_MIN_MS;
const stats = { relayed: 0, direct: 0, fallbacks: 0, lost: 0, timeouts: 0, starts: 0 };
const nativeExecFileSync = execFileSync;
const log = (event: string, extra: Record<string, unknown> = {}) => {
    try {
        settings?.log(`earmark perf: spawn_relay ${JSON.stringify({ event, ...extra, ...stats })}`);
    }
    catch { }
};
export function startSpawnRelay(options: {
    log?: (line: string) => void;
    helper?: string;
    worker?: string;
} = {}): void {
    if (!isMainThread)
        return;
    settings = { log: options.log ?? (line => console.error(line)),
        helper: options.helper ?? fileURLToPath(new URL("./spawn-relay-helper.js", import.meta.url)),
        worker: options.worker ?? fileURLToPath(new URL("./spawn-relay-worker.js", import.meta.url)) };
    if (!relay)
        start();
}
export async function stopSpawnRelay(): Promise<void> {
    if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
    }
    const current = relay;
    relay = null;
    settings = null;
    backoff = RESTART_MIN_MS;
    if (current)
        await current.worker.terminate();
}
export function spawnRelayState(): {
    ready: boolean;
} & typeof stats {
    return { ready: !!relay?.ready, ...stats };
}
function start(): void {
    if (!settings)
        return;
    stats.starts++;
    const control = new SharedArrayBuffer(12), data = new (SharedArrayBuffer as unknown as new (length: number, options: {
        maxByteLength: number;
    }) => SharedArrayBuffer)(64 * 1024, { maxByteLength: MAX_BYTES });
    let worker: Worker;
    try {
        worker = new Worker(settings.worker, { workerData: { control, data, helper: settings.helper }, execArgv: [] });
    }
    catch (error) {
        log("start_failed", { reason: (error as Error).message });
        schedule();
        return;
    }
    const current: Relay = { worker, ctl: new Int32Array(control), data, ready: false, seq: 0 };
    relay = current;
    worker.on("message", (message: {
        ready?: boolean;
        down?: string;
        pid?: number;
    }) => {
        if (relay !== current)
            return;
        if (message.ready) {
            current.ready = true;
            backoff = RESTART_MIN_MS;
            log("ready", { helper_pid: message.pid });
        }
        else if (message.down)
            disable(current, "down", message.down);
    });
    worker.on("error", error => { if (relay === current)
        disable(current, "worker_error", error.message); });
    worker.on("exit", code => { if (relay === current)
        disable(current, "worker_exit", String(code)); });
    worker.unref();
}
function disable(current: Relay, event: string, reason: string): void {
    if (relay !== current)
        return;
    relay = null;
    log(event, { reason });
    void current.worker.terminate().catch(() => undefined);
    schedule();
}
function schedule(): void {
    if (!settings || restartTimer)
        return;
    restartTimer = setTimeout(() => { restartTimer = null; if (!relay)
        start(); }, backoff);
    restartTimer.unref();
    backoff = Math.min(backoff * 2, RESTART_MAX_MS);
}
function plainStdio(stdio: unknown): boolean {
    if (stdio === undefined || stdio === "pipe" || stdio === "ignore")
        return true;
    return Array.isArray(stdio) && stdio.length <= 3 && stdio.every(s => s === undefined || s === null || s === "pipe" || s === "ignore");
}
function routable(args: readonly unknown[], options: Record<string, unknown>): boolean {
    if (!args.every(a => typeof a === "string"))
        return false;
    for (const key of Object.keys(options))
        if (options[key] !== undefined && !ROUTED_OPTIONS.has(key))
            return false;
    if (!plainStdio(options.stdio))
        return false;
    const encoding = options.encoding;
    if (encoding !== undefined && encoding !== null && (typeof encoding !== "string" || !Buffer.isEncoding(encoding)) && encoding !== "buffer")
        return false;
    const input = options.input;
    if (input !== undefined && typeof input !== "string" && !ArrayBuffer.isView(input))
        return false;
    const maxBuffer = options.maxBuffer === undefined ? DEFAULT_MAX_BUFFER : options.maxBuffer;
    if (typeof maxBuffer !== "number" || !(maxBuffer > 0) || maxBuffer * 2 + 64 * 1024 > MAX_BYTES)
        return false;
    if (options.env !== undefined && (typeof options.env !== "object" || options.env === null))
        return false;
    return true;
}
class RelayError extends Error {
    constructor(message: string, public code: string) { super(message); }
}
export const relayedExecFileSync: typeof execFileSync = ((file: string, ...rest: any[]) => {
    const current = relay;
    const args: unknown[] = Array.isArray(rest[0]) ? rest[0] : [];
    const options: Record<string, unknown> = (Array.isArray(rest[0]) ? rest[1] : rest[0]) ?? {};
    if (!current?.ready || execFileSync !== nativeExecFileSync || typeof file !== "string" || file === "" || typeof options !== "object" || !routable(args, options)) {
        stats.direct++;
        return (execFileSync as any)(file, ...rest);
    }
    const { encoding, input, ...pass } = options;
    const request = { ...pass, env: options.env ?? { ...process.env },
        ...(input === undefined ? {} : { input: typeof input === "string" ? Buffer.from(input, "utf8") : input }) };
    const seq = ++current.seq;
    Atomics.store(current.ctl, 0, 0);
    try {
        current.worker.postMessage({ seq, file, args, options: request });
    }
    catch {
        stats.fallbacks++;
        return (execFileSync as any)(file, ...rest);
    }
    const timeout = typeof options.timeout === "number" && options.timeout > 0 ? options.timeout : NO_TIMEOUT_WAIT_MS;
    const deadline = Date.now() + timeout + DEADLINE_MARGIN_MS;
    for (;;) {
        const state = Atomics.load(current.ctl, 0);
        if (state !== 0 && Atomics.load(current.ctl, 1) === seq)
            break;
        const left = deadline - Date.now();
        if (left <= 0) {
            stats.timeouts++;
            disable(current, "timeout", `no answer within ${timeout + DEADLINE_MARGIN_MS} ms`);
            throw new RelayError(`spawn relay: no answer for ${file} within ${timeout + DEADLINE_MARGIN_MS} ms`, "ETIMEDOUT");
        }
        Atomics.wait(current.ctl, 0, state, Math.min(left, 1000));
    }
    const state = Atomics.load(current.ctl, 0);
    if (state === NOT_SENT) {
        stats.fallbacks++;
        return (execFileSync as any)(file, ...rest);
    }
    if (state === LOST) {
        stats.lost++;
        disable(current, "lost", "the helper stopped before answering");
        throw new RelayError(`spawn relay: the helper stopped while running ${file}`, "ESPAWNRELAY");
    }
    stats.relayed++;
    const bytes = new Uint8Array(current.data, 0, Atomics.load(current.ctl, 2)).slice();
    const metaLength = new DataView(bytes.buffer).getUint32(0);
    const meta = JSON.parse(Buffer.from(bytes.subarray(4, 4 + metaLength)).toString("utf8")) as {
        pid: number;
        status: number | null;
        signal: NodeJS.Signals | null;
        stdout: number;
        stderr: number;
        output: "null" | "array";
        stdoutKind: "undefined" | "null" | "bytes";
        stderrKind: "undefined" | "null" | "bytes";
        error: {
            message: string;
            code?: string;
            errno?: number;
            syscall?: string;
            path?: string;
            spawnargs?: string[];
        } | null;
    };
    let at = 4 + metaLength;
    const take = (length: number) => { if (length < 0)
        return null; const b = Buffer.from(bytes.subarray(at, at + length)); at += length; return b; };
    const rawOut = take(meta.stdout), rawErr = take(meta.stderr);
    const decode = (b: Buffer | null) => b && typeof encoding === "string" && encoding !== "buffer" ? b.toString(encoding as BufferEncoding) : b;
    const kind = (k: string, b: Buffer | string | null) => k === "undefined" ? undefined : k === "null" ? null : b;
    const stdout = kind(meta.stdoutKind, decode(rawOut)), stderr = kind(meta.stderrKind, decode(rawErr));
    const ret = { status: meta.status, signal: meta.signal, output: meta.output === "null" ? null : [null, stdout ?? null, stderr ?? null],
        pid: meta.pid, stdout, stderr };
    if (!options.stdio && rawErr && rawErr.length)
        process.stderr.write(rawErr);
    if (meta.error) {
        const { message, ...fields } = meta.error;
        const error = Object.assign(new Error(message), fields);
        throw Object.assign(error, { error }, ret);
    }
    if (meta.status !== 0) {
        let message = `Command failed: ${[file, ...args].join(" ")}`;
        if (stderr && stderr.length > 0)
            message += `\n${stderr.toString()}`;
        throw Object.assign(new Error(message), ret);
    }
    return stdout;
}) as typeof execFileSync;
