import { fork, type ChildProcess } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";
const READY = 1, NOT_SENT = 2, LOST = 3;
const { control, data, helper: helperPath } = workerData as {
    control: SharedArrayBuffer;
    data: SharedArrayBuffer;
    helper: string;
};
const ctl = new Int32Array(control);
let inFlight: number | null = null, child: ChildProcess | null = null;
function answer(seq: number, state: number, payload?: Uint8Array): void {
    if (payload) {
        if (payload.byteLength > data.byteLength)
            (data as SharedArrayBuffer & {
                grow(length: number): void;
            }).grow(payload.byteLength);
        new Uint8Array(data).set(payload);
    }
    Atomics.store(ctl, 2, payload?.byteLength ?? 0);
    Atomics.store(ctl, 1, seq);
    Atomics.store(ctl, 0, state);
    Atomics.notify(ctl, 0);
}
function down(reason: string): void {
    if (inFlight !== null) {
        answer(inFlight, LOST);
        inFlight = null;
    }
    parentPort?.postMessage({ down: reason });
    child = null;
}
const { NODE_OPTIONS: _preload, ...helperEnv } = process.env;
child = fork(helperPath, [], { serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [], env: helperEnv });
child.on("exit", (code, signal) => down(`helper exited (${signal ?? code})`));
child.on("error", error => down(`helper error: ${error.message}`));
child.on("message", (message: any) => {
    if (message?.ping) {
        parentPort?.postMessage({ ready: true, pid: child?.pid });
        return;
    }
    if (!message || message.seq !== inFlight)
        return;
    inFlight = null;
    const out = message.stdout as Uint8Array | null, err = message.stderr as Uint8Array | null;
    const meta = Buffer.from(JSON.stringify({ pid: message.pid, status: message.status, signal: message.signal, error: message.error,
        output: message.output, stdoutKind: message.stdoutKind, stderrKind: message.stderrKind,
        stdout: out ? out.byteLength : -1, stderr: err ? err.byteLength : -1 }), "utf8");
    const payload = new Uint8Array(4 + meta.byteLength + (out?.byteLength ?? 0) + (err?.byteLength ?? 0));
    new DataView(payload.buffer).setUint32(0, meta.byteLength);
    payload.set(meta, 4);
    if (out)
        payload.set(out, 4 + meta.byteLength);
    if (err)
        payload.set(err, 4 + meta.byteLength + (out?.byteLength ?? 0));
    try {
        answer(message.seq, READY, payload);
    }
    catch (error) {
        answer(message.seq, LOST);
        parentPort?.postMessage({ down: `answer: ${(error as Error).message}` });
    }
});
child.send({ seq: 0, file: "", args: [], options: {} });
parentPort?.on("message", (request: {
    seq: number;
    file: string;
    args: string[];
    options: Record<string, unknown>;
}) => {
    if (!child || !child.connected || inFlight !== null) {
        answer(request.seq, NOT_SENT);
        return;
    }
    inFlight = request.seq;
    const sent = child.send(request, error => { if (error && inFlight === request.seq) {
        inFlight = null;
        answer(request.seq, NOT_SENT);
    } });
    if (!sent && inFlight === request.seq && !child.connected) {
        inFlight = null;
        answer(request.seq, NOT_SENT);
    }
});
