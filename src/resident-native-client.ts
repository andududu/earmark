import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import WebSocket from "ws";
import { acceptanceSubjectKey, inspectNativeExecutable, inspectNativeExecutableArchitecture, type NativeAcceptanceSubject, type NativeExecutable } from "./native-runtime-acceptance.js";
import { nativeQueueTextDigest } from "./native-queue-observation.js";
import type { ResidentNativeQueueClient } from "./resident-native-queue.js";
import { NativeQueueNotWrittenError } from "./resident-native-queue.js";
import { validateNativeWake, type PendingWake } from "./resident-wake.js";
import { readCodexActiveTurn, steeringCheckpoint, type SteeringCheckpoint } from "./resident-steering.js";
import { ACTIVE_STEER_CONTRACT, ActiveSteerRejected, activeSteerBindingKey, type ActiveSteerTransport, type ActiveSteerBinding, type ActiveSteerParams, type ActiveSteerIntent } from "./resident-active-steering.js";
export const NATIVE_QUEUE_ADAPTER_CONTRACT = Object.freeze({ contract: "resident-native-queue", version: "2" });
export const NATIVE_QUEUE_SETTINGS = Object.freeze({
    allowedDraftClasses: Object.freeze(["empty", "plain", "unicode"] as const),
    pause: "no-new-handoffs", alreadyAcceptedMayContinue: true,
    knownPendingDelete: "best-effort-row-only", listAtomic: false,
    ownerMode: "tui", retries: 0, reconnect: false,
    rpcTimeoutMs: 8000, maxPayloadBytes: 1024 * 1024, maxPendingRequests: 32,
    maxAttempts: 10000, listLimit: 1000, transcriptMaxBytes: 8 * 1024 * 1024,
});
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (): never => { throw new Error("Native queue identity or scope unverified"); };
const unknown = () => new Error("Native queue result unknown; never replay");
function freeze<T>(v: T): T {
    if (v && typeof v === "object") {
        Object.values(v).forEach(freeze);
        Object.freeze(v);
    }
    return v;
}
type Run = (file: string, args: string[]) => string;
interface Wire {
    on(event: string, listener: (...args: any[]) => void): any;
    send(data: string, callback?: (error?: Error) => void): void;
    terminate(): void;
}
interface TestDependencies {
    run?: Run;
    connect?: (socket: string, maxPayload: number) => Wire;
    platform?: NodeJS.Platform;
    uid?: number;
    pid?: number;
    executable?: string;
    socketFile?: string;
    socketStat?: (file: string) => fs.BigIntStats;
    timeoutMs?: number;
}
export interface ResidentNativeQueueClientOptions {
    machine: string;
    threadId: string;
    ownerPid: number;
    transcriptFile: string;
    expectedSubject?: NativeAcceptanceSubject;
    beforeWrite?: (clientId: string, prompt: string) => boolean;
    beforeDelete?: (intent: PendingWake) => boolean;
    _testDependencies?: TestDependencies;
}
interface FilePin {
    dev: string;
    ino: string;
    size: string;
    mtime: string;
    ctime: string;
    mode: string;
    uid: string;
}
function filePin(s: fs.BigIntStats): FilePin {
    return { dev: String(s.dev), ino: String(s.ino), size: String(s.size), mtime: String(s.mtimeNs),
        ctime: String(s.ctimeNs), mode: String(s.mode), uid: String(s.uid) };
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
interface LsofFile {
    pid: number;
    f?: string;
    t?: string;
    D?: string;
    i?: string;
    n?: string;
}
function lsofFiles(output: string): LsofFile[] {
    const files: LsofFile[] = [];
    let pid = 0, current: LsofFile | undefined;
    for (const raw of output.split("\0")) {
        const field = raw.replace(/^\n+/, ""), kind = field[0], value = field.slice(1);
        if (kind === "p") {
            pid = Number(value);
            current = undefined;
        }
        else if (kind === "f") {
            current = { pid, f: value };
            files.push(current);
        }
        else if (current && ["t", "D", "i", "n"].includes(kind))
            (current as any)[kind] = value;
    }
    return files;
}
function matchesFile(row: LsofFile, real: string, stat: fs.BigIntStats): boolean {
    try {
        return row.t === "REG" && row.n === real && BigInt(row.i!) === stat.ino && BigInt(row.D!) === stat.dev;
    }
    catch {
        return false;
    }
}
interface ProcessPin {
    pid: number;
    start: string;
    file: FilePin;
    executable: NativeExecutable;
    mode: string;
}
interface Inspection {
    subject: NativeAcceptanceSubject;
    owner: ProcessPin;
    client: ProcessPin;
    server: ProcessPin;
    socket: {
        requested: string;
        real: string;
        file: FilePin;
        parent: FilePin;
        requestedParent: FilePin;
        parentPath: string;
        holder: number;
    };
    transcript: {
        file: string;
        dev: number;
        ino: number;
    };
}
function inspector(options: ResidentNativeQueueClientOptions, activeSteering = false): (() => Inspection) & {
    forgetHashes(): void;
} {
    const deps = options._testDependencies ?? {}, platform = deps.platform ?? process.platform;
    const uid = deps.uid ?? process.getuid?.(), clientPid = deps.pid ?? process.pid;
    const clientExecutable = deps.executable ?? process.execPath;
    const socketFile = deps.socketFile ?? path.join(os.homedir(), ".codex/app-server-control/app-server-control.sock");
    const run: Run = deps.run ?? ((file, args) => execFileSync(file, args, {
        encoding: "utf8", timeout: 3000, maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    }));
    const lsof = platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
    const stat = (file: string) => fs.statSync(file, { bigint: true });
    const hashes = new Map<string, NativeExecutable>();
    const ps = (pid: number, field: string) => run("/bin/ps", ["-p", String(pid), "-o", `${field}=`]).trim();
    const files = (args: string[]) => lsofFiles(run(lsof, ["-nP", ...args, "-F0pftDin"]));
    type Role = "owner" | "client" | "server";
    function txtRows(pids: number[]): LsofFile[] {
        const wanted = [...new Set(pids)], rows = files(["-a", "-p", wanted.join(","), "-d", "txt"]);
        if (rows.some(r => !wanted.includes(r.pid)) || wanted.some(pid => !rows.some(r => r.pid === pid)))
            fail();
        return rows;
    }
    function beginProcess(pid: number, role: Role) {
        if (!Number.isSafeInteger(pid) || pid <= 1 || Number(ps(pid, "uid")) !== uid)
            fail();
        const start = ps(pid, "lstart"), started = Date.parse(`${start} UTC`);
        if (!Number.isFinite(started) || started > Date.now())
            fail();
        return { pid, role, start, started };
    }
    function pinProcess({ pid, role, start, started }: ReturnType<typeof beginProcess>, rows: LsofFile[]) {
        const wanted = role === "client" ? fs.realpathSync(clientExecutable) : undefined;
        const candidates = rows.filter(r => r.pid === pid && r.f === "txt" && r.n &&
            (wanted ? r.n === wanted : path.basename(r.n) === "codex"));
        if (candidates.length !== 1)
            fail();
        const row = candidates[0], real = fs.realpathSync(row.n!), before = stat(real);
        if (!before.isFile() || !matchesFile(row, real, before) || before.mtimeNs > BigInt(started) * 1000000n ||
            before.ctimeNs > BigInt(started) * 1000000n)
            fail();
        const pin = filePin(before), key = JSON.stringify([real, pin]);
        let executable = hashes.get(key);
        if (!executable) {
            executable = inspectNativeExecutable(real);
            hashes.set(key, executable);
        }
        let mode: string = role;
        if (role === "owner") {
            const tty = ps(pid, "tty"), command = ps(pid, "command");
            if (!tty || /^[?\-]+$/.test(tty) || !/(?:^|\/)codex(?:\s|$)/.test(command) ||
                /(?:^|\s)(?:app-server|exec|e|mcp|mcp-server|review|login|logout|debug|serve|completion|sandbox|apply|cloud)(?:\s|$)/.test(command))
                fail();
            mode = "owner";
        }
        return { pid, start, row, real, before, pin, executable, mode };
    }
    function inspectProcesses(roles: [
        number,
        Role
    ][]): ProcessPin[] {
        const begun = roles.map(([pid, role]) => beginProcess(pid, role));
        const before = txtRows(begun.map(p => p.pid));
        const pinned = begun.map(p => pinProcess(p, before));
        for (const p of pinned)
            if (ps(p.pid, "lstart") !== p.start || Number(ps(p.pid, "uid")) !== uid ||
                fs.realpathSync(p.row.n!) !== p.real || !equal(p.pin, filePin(stat(p.real))))
                fail();
        const after = txtRows(pinned.map(p => p.pid));
        for (const p of pinned)
            if (!after.some(r => r.pid === p.pid && r.f === "txt" && matchesFile(r, p.real, p.before)))
                fail();
        return pinned.map(p => ({ pid: p.pid, start: p.start, file: p.pin, executable: p.executable, mode: p.mode }));
    }
    return Object.assign(() => {
        try {
            if ((platform !== "darwin" && platform !== "linux") || uid === undefined)
                return fail();
            const real = fs.realpathSync(socketFile), parentPath = path.dirname(real);
            const requestedParent = stat(path.dirname(socketFile)), parent = stat(parentPath);
            const socket = (deps.socketStat ?? stat)(real);
            for (const directory of [requestedParent, parent])
                if (!directory.isDirectory() || directory.uid !== BigInt(uid!) || (directory.mode & 63n) !== 0n)
                    fail();
            if (!socket.isSocket() || socket.uid !== BigInt(uid!) || (socket.mode & 63n) !== 0n)
                fail();
            const holders = [...new Set(files(["-U"]).filter(r => r.t === "unix" && r.n === real).map(r => r.pid))];
            if (holders.length !== 1 || holders[0] === options.ownerPid)
                fail();
            const [owner, client, server] = inspectProcesses([[options.ownerPid, "owner"], [clientPid, "client"], [holders[0], "server"]]);
            const arch = inspectNativeExecutableArchitecture(owner.executable.realpath);
            if (!equal(owner.file, filePin(stat(owner.executable.realpath))))
                fail();
            const transcriptFile = fs.realpathSync(options.transcriptFile), transcript = stat(transcriptFile);
            if (!transcript.isFile() || !files(["-a", "-p", String(options.ownerPid)]).some(r => r.pid === options.ownerPid && /^\d/.test(r.f ?? "") && matchesFile(r, transcriptFile, transcript)))
                fail();
            let fd: number | undefined;
            try {
                fd = fs.openSync(transcriptFile, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (activeSteering ? fs.constants.O_NOFOLLOW : 0));
                const opened = fs.fstatSync(fd, { bigint: true });
                if (opened.dev !== transcript.dev || opened.ino !== transcript.ino)
                    fail();
                const buffer = Buffer.alloc(64 * 1024), length = fs.readSync(fd, buffer, 0, buffer.length, 0);
                const newline = buffer.subarray(0, length).indexOf(10);
                if (newline < 0)
                    fail();
                const first = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, newline)));
                if (first.type !== "session_meta" || first.payload?.id !== options.threadId)
                    fail();
            }
            finally {
                if (fd !== undefined)
                    fs.closeSync(fd);
            }
            const endTranscript = stat(transcriptFile);
            const endHolders = [...new Set(files(["-U"]).filter(r => r.t === "unix" && r.n === real).map(r => r.pid))];
            if (!equal(holders, endHolders) || fs.realpathSync(options.transcriptFile) !== transcriptFile ||
                endTranscript.dev !== transcript.dev || endTranscript.ino !== transcript.ino ||
                !files(["-a", "-p", String(options.ownerPid)]).some(r => r.pid === options.ownerPid && /^\d/.test(r.f ?? "") && matchesFile(r, transcriptFile, transcript)) ||
                fs.realpathSync(socketFile) !== real || !equal(filePin(socket), filePin((deps.socketStat ?? stat)(real))) ||
                !equal(filePin(parent), filePin(stat(parentPath))) || ps(options.ownerPid, "lstart") !== owner.start ||
                !equal(filePin(requestedParent), filePin(stat(path.dirname(socketFile)))) ||
                ps(client.pid, "lstart") !== client.start || ps(server.pid, "lstart") !== server.start)
                fail();
            const observed = (p: ProcessPin) => ({ kind: "observed-process" as const, executable: p.executable });
            const subject: NativeAcceptanceSubject = { machine: options.machine, platform, arch, harness: "codex", operation: activeSteering ? "active-steer" : "idle-queue",
                adapter: activeSteering ? { ...ACTIVE_STEER_CONTRACT } : { ...NATIVE_QUEUE_ADAPTER_CONTRACT, settingsSha256: nativeQueueTextDigest(JSON.stringify(NATIVE_QUEUE_SETTINGS)) },
                ownerExecutionMode: "tui", owner: observed(owner), client: observed(client), server: observed(server) };
            acceptanceSubjectKey(subject);
            return { subject, owner, client, server,
                socket: { requested: socketFile, real, file: filePin(socket), parent: filePin(parent), requestedParent: filePin(requestedParent), parentPath, holder: server.pid },
                transcript: { file: transcriptFile, dev: Number(transcript.dev), ino: Number(transcript.ino) } };
        }
        catch (error) {
            if (error instanceof Error && error.message === "Native queue identity or scope unverified")
                throw error;
            return fail();
        }
    }, { forgetHashes: () => hashes.clear() });
}
function queued(v: unknown): v is {
    id: string;
    clientUserMessageId: string;
    input: {
        type: "text";
        text: string;
    }[];
} {
    if (!object(v) || Object.keys(v).length !== 3 || !UUID.test(v.id) || !UUID.test(v.clientUserMessageId) ||
        !Array.isArray(v.input) || v.input.length !== 1)
        return false;
    const p = v.input[0];
    return object(p) && p.type === "text" && typeof p.text === "string" &&
        Object.keys(p).every(k => ["type", "text", "text_elements"].includes(k)) &&
        (p.text_elements === undefined || (Array.isArray(p.text_elements) && p.text_elements.length === 0));
}
export interface TranscriptResume {
    offset: number;
    pin: string | null;
}
export interface TranscriptWindow {
    records: unknown[];
    complete: boolean;
    reason?: string;
    next?: TranscriptResume;
}
export interface ResidentNativeQueueConnection {
    subject: NativeAcceptanceSubject;
    client: ResidentNativeQueueClient;
    verify(): boolean;
    readTranscript(checkpoint: SteeringCheckpoint, resume?: TranscriptResume): TranscriptWindow;
    deleteKnownPending(intent: PendingWake): Promise<{
        status: "removed" | "absent" | "unknown" | "conflict";
        deleted?: boolean;
    }>;
    close(): void;
}
export interface ResidentNativeQueueReader {
    subject: NativeAcceptanceSubject;
    client: ResidentNativeQueueClient;
    verify(): boolean;
    readTranscript(checkpoint: SteeringCheckpoint, resume?: TranscriptResume): TranscriptWindow;
    startPass(): void;
    close(): void;
}
export async function createResidentNativeQueueClient(options: ResidentNativeQueueClientOptions): Promise<ResidentNativeQueueConnection> {
    return nativeClientConnection(options, "queue");
}
export async function createResidentNativeQueueReader(options: Omit<ResidentNativeQueueClientOptions, "beforeWrite" | "beforeDelete">): Promise<ResidentNativeQueueReader> {
    const o = options as ResidentNativeQueueClientOptions;
    if (o.beforeWrite !== undefined || o.beforeDelete !== undefined)
        fail();
    const connection = await nativeClientConnection(options, "read");
    return connection.reader!;
}
export async function createResidentActiveSteerClient(options: ResidentNativeQueueClientOptions & {
    enabled?: boolean;
    launchId: number;
}): Promise<{
    subject: NativeAcceptanceSubject;
    transport: ActiveSteerTransport;
    verify(): boolean;
    close(): void;
}> {
    if (options.enabled !== true || !Number.isSafeInteger(options.launchId) || options.launchId < 1 || options.expectedSubject?.operation !== "active-steer" ||
        !equal(options.expectedSubject.adapter, ACTIVE_STEER_CONTRACT))
        throw Error("Active steering connector is disabled or unqualified");
    const connection = await nativeClientConnection(options, "active-steer");
    return Object.freeze({ subject: connection.subject, transport: connection.active!, verify: connection.verify, close: connection.close });
}
async function nativeClientConnection(options: ResidentNativeQueueClientOptions, mode: "queue" | "read" | "active-steer"): Promise<ResidentNativeQueueConnection & {
    active?: ActiveSteerTransport;
    reader?: ResidentNativeQueueReader;
}> {
    const activeSteering = mode === "active-steer", readOnly = mode === "read";
    options = { ...options, _testDependencies: options._testDependencies && { ...options._testDependencies },
        expectedSubject: options.expectedSubject && structuredClone(options.expectedSubject) };
    if (readOnly) {
        delete options.beforeWrite;
        delete options.beforeDelete;
    }
    if (!UUID.test(options.threadId) || !path.isAbsolute(options.transcriptFile))
        fail();
    const inspect = inspector(options, activeSteering), initial = inspect();
    if (options.expectedSubject && acceptanceSubjectKey(options.expectedSubject) !== acceptanceSubjectKey(initial.subject))
        fail();
    const subject = freeze(structuredClone(initial.subject));
    let closed = false, sequence = 0, wire: Wire | undefined;
    const pending = new Map<number, {
        resolve(v: unknown): void;
        reject(e: Error): void;
        timer: NodeJS.Timeout;
    }>();
    const attempts = new Set<string>();
    const timeout = options._testDependencies?.timeoutMs ?? NATIVE_QUEUE_SETTINGS.rpcTimeoutMs;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > NATIVE_QUEUE_SETTINGS.rpcTimeoutMs)
        fail();
    function close() {
        if (closed)
            return;
        closed = true;
        for (const p of pending.values()) {
            clearTimeout(p.timer);
            p.reject(unknown());
        }
        pending.clear();
        try {
            wire?.terminate();
        }
        catch { }
    }
    function verify(): boolean {
        if (closed)
            return false;
        let proved = false;
        try {
            proved = equal(initial, inspect());
        }
        catch { }
        if (!proved && readOnly)
            close();
        return proved;
    }
    const methods = activeSteering ? ["initialize", "turn/steer"] : readOnly ? ["initialize", "thread/queue/list"]
        : ["initialize", "thread/queue/add", "thread/queue/list", "thread/queue/delete"];
    function scope(thread: string) { if (thread !== options.threadId || !verify())
        fail(); }
    function rpc(method: "initialize" | "thread/queue/add" | "thread/queue/list" | "thread/queue/delete" | "turn/steer", params: unknown): Promise<unknown> {
        if (!methods.includes(method) || closed || pending.size >= NATIVE_QUEUE_SETTINGS.maxPendingRequests)
            return Promise.reject(unknown());
        const id = ++sequence, encoded = JSON.stringify({ id, method, params });
        if (Buffer.byteLength(encoded) > NATIVE_QUEUE_SETTINGS.maxPayloadBytes)
            return Promise.reject(unknown());
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { pending.delete(id); reject(unknown()); }, timeout);
            pending.set(id, { resolve, reject, timer });
            try {
                wire!.send(encoded, error => { if (error)
                    close(); });
            }
            catch {
                close();
            }
        });
    }
    try {
        wire = options._testDependencies?.connect
            ? options._testDependencies.connect(initial.socket.real, NATIVE_QUEUE_SETTINGS.maxPayloadBytes)
            : new WebSocket(`ws+unix://${initial.socket.real}:/`, { maxPayload: NATIVE_QUEUE_SETTINGS.maxPayloadBytes,
                handshakeTimeout: timeout, perMessageDeflate: false, followRedirects: false });
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { close(); reject(unknown()); }, timeout);
            wire!.on("open", () => { clearTimeout(timer); if (closed)
                reject(unknown());
            else
                resolve(); });
            wire!.on("error", () => { clearTimeout(timer); close(); reject(unknown()); });
            wire!.on("close", () => { clearTimeout(timer); close(); reject(unknown()); });
            wire!.on("message", (bytes: Buffer | string) => {
                try {
                    if (Buffer.byteLength(bytes) > NATIVE_QUEUE_SETTINGS.maxPayloadBytes)
                        throw unknown();
                    const m = JSON.parse(bytes.toString());
                    if (!object(m))
                        throw unknown();
                    if (m.id === undefined && typeof m.method === "string")
                        return;
                    if (!Number.isSafeInteger(m.id) || m.method !== undefined ||
                        Object.hasOwn(m, "result") === Object.hasOwn(m, "error"))
                        throw unknown();
                    const request = pending.get(m.id);
                    if (!request)
                        return;
                    pending.delete(m.id);
                    clearTimeout(request.timer);
                    if (Object.hasOwn(m, "error"))
                        request.reject(unknown());
                    else
                        request.resolve(m.result);
                }
                catch {
                    close();
                }
            });
        });
        if (!verify())
            fail();
        const initialized = await rpc("initialize", { clientInfo: { name: activeSteering ? "earmark_resident_active_steer" : "earmark_resident_native_queue", version: activeSteering ? "1" : "2" }, capabilities: { experimentalApi: true } });
        if (!object(initialized) || !verify())
            fail();
        wire.send(JSON.stringify({ method: "initialized", params: {} }), error => { if (error)
            close(); });
        if (closed)
            throw unknown();
    }
    catch {
        close();
        throw new Error("Native queue preflight or initialization failed");
    }
    const client: ResidentNativeQueueClient = Object.freeze({
        async add(thread: string, clientId: string, prompt: string) {
            scope(thread);
            if (!UUID.test(clientId) || typeof prompt !== "string" || Buffer.byteLength(prompt) > NATIVE_QUEUE_SETTINGS.maxPayloadBytes / 2 ||
                attempts.has(clientId) || attempts.size >= NATIVE_QUEUE_SETTINGS.maxAttempts)
                fail();
            try {
                if (options.beforeWrite?.(clientId, prompt) !== true)
                    throw new NativeQueueNotWrittenError();
            }
            catch {
                if (attempts.has(clientId))
                    throw unknown();
                throw new NativeQueueNotWrittenError();
            }
            if (closed || attempts.has(clientId))
                fail();
            attempts.add(clientId);
            const result = await rpc("thread/queue/add", { threadId: options.threadId, clientUserMessageId: clientId, input: [{ type: "text", text: prompt }] });
            if (!object(result) || Object.keys(result).length !== 1 || !queued(result.queuedSubmission) ||
                result.queuedSubmission.clientUserMessageId !== clientId || result.queuedSubmission.input[0].text !== prompt)
                throw unknown();
            return result.queuedSubmission;
        },
        async list(thread: string) {
            scope(thread);
            const result = await rpc("thread/queue/list", { threadId: options.threadId, limit: NATIVE_QUEUE_SETTINGS.listLimit });
            if (!object(result) || !Array.isArray(result.data) || result.data.length > NATIVE_QUEUE_SETTINGS.listLimit ||
                Object.keys(result).some(k => !["data", "nextCursor"].includes(k)) ||
                (result.nextCursor !== null && result.nextCursor !== undefined && typeof result.nextCursor !== "string"))
                throw unknown();
            return { items: result.data, complete: result.nextCursor === null || result.nextCursor === undefined };
        },
    });
    const RESUME_PIN_BYTES = 4096;
    function readTranscript(checkpoint: SteeringCheckpoint, resume?: TranscriptResume): TranscriptWindow {
        const held = (reason: string) => ({ records: [], complete: false, reason });
        let fd: number | undefined;
        try {
            if (!verify())
                return held("identity-changed");
            const cp = { ...checkpoint }, pin = initial.transcript;
            if (cp.file !== options.transcriptFile || fs.realpathSync(cp.file) !== pin.file || cp.dev !== pin.dev || cp.ino !== pin.ino ||
                !Number.isSafeInteger(cp.offset) || cp.offset < 0 || cp.skipping !== false)
                return held("checkpoint-mismatch");
            fd = fs.openSync(pin.file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
            const before = fs.fstatSync(fd);
            if (!before.isFile() || before.dev !== pin.dev || before.ino !== pin.ino || before.size < cp.offset)
                return held("transcript-rotated");
            if (cp.offset > 0) {
                const previous = Buffer.alloc(1);
                if (fs.readSync(fd, previous, 0, 1, cp.offset - 1) !== 1 || previous[0] !== 10)
                    return held("checkpoint-partial");
            }
            if (resume)
                return resumedRead(fd, cp.offset, before, resume);
            if (before.size - cp.offset > NATIVE_QUEUE_SETTINGS.transcriptMaxBytes)
                return held("transcript-oversized");
            const buffer = Buffer.alloc(before.size - cp.offset);
            let bytes = 0;
            while (bytes < buffer.length) {
                const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, cp.offset + bytes);
                if (!count)
                    return held("transcript-changed");
                bytes += count;
            }
            if (buffer.length && buffer[buffer.length - 1] !== 10)
                return held("transcript-partial");
            const lines = new TextDecoder("utf-8", { fatal: true }).decode(buffer).split("\n");
            lines.pop();
            if (lines.length > 100000)
                return held("transcript-oversized");
            const records: unknown[] = [];
            for (const line of lines) {
                const record = JSON.parse(line);
                if (!object(record))
                    return held("transcript-malformed");
                records.push(record);
            }
            const after = fs.fstatSync(fd), current = fs.statSync(pin.file);
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
                current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size ||
                fs.realpathSync(cp.file) !== pin.file || !verify())
                return held("transcript-changed");
            return { records, complete: true };
        }
        catch {
            return held("transcript-malformed-or-unavailable");
        }
        finally {
            if (fd !== undefined)
                fs.closeSync(fd);
        }
    }
    function resumedRead(fd: number, origin: number, before: fs.Stats, resume: TranscriptResume): TranscriptWindow {
        const held = (reason: string) => ({ records: [], complete: false, reason }), pin = initial.transcript;
        const hashBefore = (end: number) => {
            const from = Math.max(origin, end - RESUME_PIN_BYTES), bytes = Buffer.alloc(end - from);
            if (fs.readSync(fd, bytes, 0, bytes.length, from) !== bytes.length)
                return null;
            return { last: bytes.length ? bytes[bytes.length - 1] : 10, sha256: createHash("sha256").update(bytes).digest("hex") };
        };
        const start = resume.offset;
        if (!Number.isSafeInteger(start) || start < origin || start > before.size)
            return held("resume-mismatch");
        if (start === origin ? resume.pin !== null : (() => { const h = hashBefore(start); return !h || h.last !== 10 || h.sha256 !== resume.pin; })())
            return held("resume-mismatch");
        const buffer = Buffer.alloc(Math.min(before.size - start, NATIVE_QUEUE_SETTINGS.transcriptMaxBytes));
        let bytes = 0;
        while (bytes < buffer.length) {
            const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, start + bytes);
            if (!count)
                return held("transcript-changed");
            bytes += count;
        }
        const used = buffer.lastIndexOf(10) + 1;
        if (buffer.length === NATIVE_QUEUE_SETTINGS.transcriptMaxBytes && !used)
            return held("transcript-record-oversized");
        const lines = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)).split("\n");
        lines.pop();
        if (lines.length > 100000)
            return held("transcript-oversized");
        const records: unknown[] = [];
        for (const line of lines) {
            const record = JSON.parse(line);
            if (!object(record))
                return held("transcript-malformed");
            records.push(record);
        }
        const next = start + used, h = hashBefore(next);
        const after = fs.fstatSync(fd), current = fs.statSync(pin.file);
        if (!h || current.dev !== before.dev || current.ino !== before.ino || after.size < before.size || current.size < after.size ||
            (after.size === before.size && (after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)) ||
            fs.realpathSync(options.transcriptFile) !== pin.file || !verify())
            return held("transcript-changed");
        const complete = next === before.size && after.size === before.size && current.size === before.size;
        return { records, complete, next: { offset: next, pin: next === origin ? null : h.sha256 },
            ...(complete ? {} : { reason: next < before.size ? "transcript-continues" : "transcript-grew" }) };
    }
    async function deleteKnownPending(input: PendingWake): ReturnType<ResidentNativeQueueConnection["deleteKnownPending"]> {
        try {
            const intent = structuredClone(input);
            validateNativeWake(intent);
            const q = intent.queue;
            if (intent.transport !== "native-queue" || intent.sessionUuid !== options.threadId || intent.nativePid !== options.ownerPid ||
                intent.checkpoint.file !== options.transcriptFile || intent.checkpoint.dev !== initial.transcript.dev || intent.checkpoint.ino !== initial.transcript.ino ||
                !q || q.machine !== options.machine || q.acceptanceKey !== acceptanceSubjectKey(subject) || !q.nativeQueueId ||
                !["accepted", "held"].includes(q.state) || q.promptSha256 !== nativeQueueTextDigest(intent.prompt))
                return { status: "conflict" };
            const snapshot = await client.list(options.threadId);
            if (!snapshot.complete || !Array.isArray(snapshot.items))
                return { status: "unknown" };
            if (!snapshot.items.every(queued))
                return { status: "conflict" };
            const matches = snapshot.items.filter(row => row.id === q.nativeQueueId || row.clientUserMessageId === q.clientId);
            if (matches.length === 0)
                return { status: "absent" };
            if (matches.length !== 1 || matches[0].id !== q.nativeQueueId || matches[0].clientUserMessageId !== q.clientId ||
                nativeQueueTextDigest(matches[0].input[0].text) !== q.promptSha256)
                return { status: "conflict" };
            if (!verify() || options.beforeDelete?.(freeze(structuredClone(intent))) !== true || closed)
                return { status: "unknown" };
            const result = await rpc("thread/queue/delete", { threadId: options.threadId, queuedSubmissionId: q.nativeQueueId });
            if (!object(result) || Object.keys(result).length !== 1 || typeof result.deleted !== "boolean")
                return { status: "unknown" };
            return { status: result.deleted ? "removed" : "absent", deleted: result.deleted };
        }
        catch {
            return { status: "unknown" };
        }
    }
    let active: ActiveSteerTransport | undefined;
    if (activeSteering) {
        const binding: ActiveSteerBinding = Object.freeze({ machine: options.machine, sessionUuid: options.threadId, launchId: 0, nativePid: options.ownerPid,
            nativeStartedAt: Date.parse(initial.owner.start + " UTC"), peerPid: initial.server.pid, peerStartedAt: Date.parse(initial.server.start + " UTC"),
            socketDev: initial.socket.file.dev, socketIno: initial.socket.file.ino, subjectKey: acceptanceSubjectKey(subject),
            transcriptFile: options.transcriptFile, transcriptDev: initial.transcript.dev, transcriptIno: initial.transcript.ino });
        const launch = (options as ResidentNativeQueueClientOptions & {
            launchId?: number;
        }).launchId;
        if (!Number.isSafeInteger(launch) || launch! <= 0) {
            close();
            throw Error("Active steering launch binding unavailable");
        }
        const bound = Object.freeze({ ...binding, launchId: launch! });
        const snapshot = () => {
            let turn: ReturnType<typeof readCodexActiveTurn> = null;
            try {
                if (verify())
                    turn = readCodexActiveTurn(options.transcriptFile, { dev: bound.transcriptDev, ino: bound.transcriptIno });
            }
            catch { }
            return { peerVerified: verify(), binding: { ...bound }, threadId: options.threadId,
                activeTurnId: turn?.completed === false ? turn.id : null, turnState: turn ? turn.completed ? "complete" as const : "active" as const : "unknown" as const, observedAt: Date.now() };
        };
        active = Object.freeze({ snapshot,
            checkpoint() {
                if (!verify())
                    fail();
                const cp = steeringCheckpoint(options.transcriptFile);
                if (cp.dev !== bound.transcriptDev || cp.ino !== bound.transcriptIno || !verify())
                    fail();
                return cp;
            },
            async steer(params: Readonly<ActiveSteerParams>, beforeWrite: () => boolean) {
                scope(params.threadId);
                if (!object(params) || Object.keys(params).sort().join(',') !== "clientUserMessageId,expectedTurnId,input,threadId" || !UUID.test(params.clientUserMessageId) ||
                    typeof params.expectedTurnId !== "string" || !params.expectedTurnId || params.expectedTurnId.length > 200 || !Array.isArray(params.input) || params.input.length !== 1 ||
                    params.input[0]?.type !== "text" || typeof params.input[0]?.text !== "string" || Object.keys(params.input[0]).sort().join(',') !== "text,type" ||
                    !params.input[0].text.endsWith(`[earmark-native-queue:${params.clientUserMessageId}]`) || attempts.has(params.clientUserMessageId) || attempts.size >= NATIVE_QUEUE_SETTINGS.maxAttempts)
                    throw unknown();
                const current = snapshot();
                if (!current.peerVerified)
                    throw new ActiveSteerRejected('local_not_written');
                if (current.activeTurnId !== params.expectedTurnId)
                    throw new ActiveSteerRejected(current.activeTurnId ? 'turn_mismatch' : 'no_active_turn');
                attempts.add(params.clientUserMessageId);
                if (beforeWrite() !== true || closed)
                    throw new ActiveSteerRejected('local_not_written');
                const response = await rpc("turn/steer", { threadId: options.threadId, expectedTurnId: params.expectedTurnId,
                    clientUserMessageId: params.clientUserMessageId, input: [{ type: "text", text: params.input[0].text }] });
                if (!object(response) || Object.keys(response).length !== 1 || response.turnId !== params.expectedTurnId)
                    throw unknown();
                return response;
            },
            async readback(intent: Readonly<ActiveSteerIntent>) {
                if (activeSteerBindingKey(bound) !== intent.bindingKey || !verify())
                    return null;
                const window = readTranscript(intent.checkpoint);
                if (!window.complete)
                    return null;
                let turn = intent.expectedTurnId, open = true, boundaryUnknown = false, found: {
                    at: number;
                } | null = null;
                for (const record of window.records) {
                    if (!object(record))
                        return null;
                    const p = record.payload;
                    if (record.metadata?.retained_source || p?.metadata?.retained_source)
                        continue;
                    if (record.type === "event_msg" && typeof p?.type === 'string' && /^(task_|turn_)/.test(p.type)) {
                        if (found)
                            continue;
                        if (p.type === 'turn_aborted' || !['task_started', 'task_complete'].includes(p.type) || typeof p.turn_id !== 'string' || !p.turn_id || p.turn_id.length > 200) {
                            boundaryUnknown = true;
                            open = false;
                            continue;
                        }
                        if (p.type === 'task_started') {
                            turn = p.turn_id;
                            open = true;
                        }
                        else {
                            if (p.turn_id !== turn)
                                boundaryUnknown = true;
                            open = false;
                        }
                    }
                    if (record.type !== "response_item" || p?.type !== "message" || p.role !== "user" || !Array.isArray(p.content))
                        continue;
                    const marker = `[earmark-native-queue:${intent.clientUserMessageId}]`;
                    if (!p.content.some((part: any) => part?.type === 'input_text' && typeof part.text === 'string' && part.text.endsWith(marker)))
                        continue;
                    if (p.content.length !== 1 || p.content[0]?.type !== 'input_text' || typeof p.content[0].text !== 'string')
                        return null;
                    const text = p.content[0].text;
                    if (nativeQueueTextDigest(text) !== intent.textSha256)
                        return null;
                    const at = Date.parse(record.timestamp);
                    if (found || boundaryUnknown || !open || turn !== intent.expectedTurnId || !Number.isFinite(at) || at < intent.createdAt || at > Date.now() + 5000)
                        return null;
                    found = { at };
                }
                return found && verify() ? { kind: "canonical-user" as const, bindingKey: intent.bindingKey, threadId: options.threadId, turnId: intent.expectedTurnId,
                    clientUserMessageId: intent.clientUserMessageId, textSha256: intent.textSha256, at: found.at } : null;
            } });
    }
    let reader: ResidentNativeQueueReader | undefined;
    if (readOnly)
        reader = Object.freeze({ subject, verify, readTranscript, close,
            startPass: () => inspect.forgetHashes(),
            client: Object.freeze({
                async add(): Promise<never> { throw new NativeQueueNotWrittenError(); },
                async list(thread: string) {
                    try {
                        return await client.list(thread);
                    }
                    catch (error) {
                        close();
                        throw error;
                    }
                },
            }) });
    return Object.freeze({ subject, client, verify, readTranscript, deleteKnownPending, close, ...(active ? { active } : {}), ...(reader ? { reader } : {}) });
}
