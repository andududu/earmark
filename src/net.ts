import { secureHubOrigin } from "./hub-transport.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import { SPOOL_DIR } from "./config.js";
import { CONVERSATION_MAX_BATCH } from "./conversation-types.js";
import type { IngestBatch } from "./types.js";
import type { Sink } from "./collector.js";
export const INGEST_MAX_BYTES = 32 * 1024 * 1024;
export const INGEST_ACK_MAX_BYTES = 64 * 1024;
export interface HttpSink extends Sink {
    flush(): Promise<void>;
}
type Options = {
    spoolDir?: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
    flushMaxFiles?: number;
    flushMaxBytes?: number;
};
type Serialized = {
    body: string;
    conversationCount?: number;
    events: number;
};
type Directory = {
    fd: number;
    stat: fs.Stats;
};
type SpoolEntry = {
    name: string;
    stat: fs.Stats;
};
class DeliveryError extends Error {
}
const REPLAY_RETRY_MS = 10000, REPLAY_RETRY_MAX_MS = 5 * 60000;
const REPLAY_CANDIDATES = 64;
const spoolOrder = (a: SpoolEntry, b: SpoolEntry) => a.stat.mtimeMs - b.stat.mtimeMs || a.name.localeCompare(b.name);
const bounded = (n: number | undefined, fallback: number, min: number, max: number) => {
    const value = n ?? fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new RangeError("Invalid HTTP sink limit");
    return value;
};
const same = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
const unchanged = (a: fs.Stats, b: fs.Stats) => same(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
function batchShape(value: unknown): asserts value is IngestBatch {
    const b = value as IngestBatch | null;
    if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.machineName !== "string" ||
        !Array.isArray(b.sessions) || !Array.isArray(b.events) || b.conversation !== undefined && !Array.isArray(b.conversation) ||
        b.harnessState !== undefined && !Array.isArray(b.harnessState))
        throw new DeliveryError("Invalid local ingest batch");
}
function* serialize(batch: IngestBatch): Generator<Serialized> {
    batchShape(batch);
    const { sessions, events, conversation, harnessState, ...metadata } = batch;
    const base = JSON.stringify(metadata).slice(0, -1);
    const keys = ["sessions", "events", ...(harnessState === undefined ? [] : ["harnessState"]), ...(conversation === undefined ? [] : ["conversation"])];
    const empty = base + keys.map(k => `,"${k}":[]`).join("") + "}";
    const overhead = Buffer.byteLength(empty);
    if (overhead > INGEST_MAX_BYTES)
        throw new DeliveryError("Ingest metadata exceeds 32 MiB");
    let values: Record<string, string[]> = {}, present = new Set<string>(), bytes = overhead, items = 0;
    const reset = () => { values = Object.fromEntries(keys.map(k => [k, []])); present = new Set(); bytes = overhead; items = 0; };
    reset();
    const sessionMap = new Map(sessions.filter(s => s && typeof s.sessionKey === "string").map(s => [s.sessionKey, s]));
    const encoded = (value: unknown) => {
        const json = JSON.stringify(value);
        if (json === undefined || Buffer.byteLength(json) > INGEST_MAX_BYTES)
            throw new DeliveryError("Ingest item exceeds 32 MiB");
        return json;
    };
    const render = (): Serialized => ({ body: base + keys.map(k => `,"${k}":[${values[k].join(",")}]`).join("") + "}",
        events: values.events.length, ...(conversation === undefined ? {} : { conversationCount: values.conversation.length }) });
    const append = (kind: string, json: string) => {
        bytes += Buffer.byteLength(json) + (values[kind].length ? 1 : 0);
        values[kind].push(json);
        items++;
    };
    for (const [kind, list] of [["sessions", sessions], ["harnessState", harnessState ?? []], ["events", events], ["conversation", conversation ?? []]] as const) {
        for (const value of list) {
            const json = encoded(value);
            const dependent = kind === "events" || kind === "conversation" ? (value as {
                sessionKey?: string;
            }).sessionKey : undefined;
            const dependency = () => dependent && !present.has(dependent) && sessionMap.has(dependent) ? encoded(sessionMap.get(dependent)) : null;
            let session = dependency();
            const needed = () => Buffer.byteLength(json) + (values[kind].length ? 1 : 0) + (session === null ? 0 : Buffer.byteLength(session) + (values.sessions.length ? 1 : 0));
            if ((bytes + needed() > INGEST_MAX_BYTES || kind === "conversation" && values.conversation.length >= CONVERSATION_MAX_BATCH) && items) {
                yield render();
                reset();
                session = dependency();
            }
            if (bytes + needed() > INGEST_MAX_BYTES)
                throw new DeliveryError("Ingest item and session exceed 32 MiB");
            if (session !== null) {
                append("sessions", session);
                present.add(dependent!);
            }
            append(kind, json);
            if (kind === "sessions" && value && typeof (value as {
                sessionKey?: string;
            }).sessionKey === "string")
                present.add((value as {
                    sessionKey: string;
                }).sessionKey);
        }
    }
    if (items || sessions.length === 0 && events.length === 0 && !harnessState?.length && !conversation?.length)
        yield render();
}
export function deliverInBackground(sink: Sink, batch: IngestBatch, what: string, log: (line: string) => void = console.error): Promise<boolean> {
    return sink(batch).then(() => true, error => {
        log(`earmark: ${what} not delivered; the next attempt retries: ${error instanceof DeliveryError ? error.message : "delivery details withheld"}`);
        return false;
    });
}
export function makeHttpSink(hubUrl: string, token: string, options: Options = {}): HttpSink {
    const url = secureHubOrigin(hubUrl) + "/api/v1/ingest", spoolDir = path.resolve(options.spoolDir ?? SPOOL_DIR);
    const request = options.fetch ?? fetch;
    const timeout = bounded(options.timeoutMs, 5000, 1, 30000);
    const maxFiles = bounded(options.flushMaxFiles, 1, 1, 4);
    const maxBytes = bounded(options.flushMaxBytes, 64 * 1024 * 1024, INGEST_MAX_BYTES, 128 * 1024 * 1024);
    let flushing = false, iterator: fs.Dir | null = null;
    let oldest: SpoolEntry[] = [], retryAt = 0, retryDelay = REPLAY_RETRY_MS;
    let ready: SpoolEntry[] = [], roundAfter: SpoolEntry | null = null, roundIdentity: fs.Stats | null = null;
    let roundEnd: SpoolEntry | null = null, scanEnd: SpoolEntry | null = null;
    const unpublishedDirectories = new Set<string>();
    const closeIterator = () => { try {
        iterator?.closeSync();
    }
    catch { } iterator = null; oldest = []; };
    function physicalPath(allowMissing: boolean): void {
        let parent = path.parse(spoolDir).root;
        for (const component of spoolDir.slice(parent.length).split(path.sep)) {
            if (!component)
                continue;
            parent = path.join(parent, component);
            let stat: fs.Stats;
            try {
                stat = fs.lstatSync(parent);
            }
            catch (error) {
                if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT")
                    return;
                throw error;
            }
            const stickySystem = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
            if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 && stat.uid !== process.getuid?.() ||
                (stat.mode & 0o022) !== 0 && !stickySystem)
                throw new DeliveryError("Unsafe spool directory path; permissions were left unchanged");
        }
        if (fs.realpathSync(spoolDir) !== spoolDir)
            throw new DeliveryError("Spool directory path is not physical");
    }
    function directory(create: boolean): Directory | null {
        try {
            physicalPath(create);
        }
        catch (error) {
            if (!create && (error as NodeJS.ErrnoException).code === "ENOENT")
                return null;
            throw error;
        }
        if (create) {
            const firstCreated = fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
            physicalPath(false);
            if (firstCreated)
                for (let created = spoolDir;; created = path.dirname(created)) {
                    unpublishedDirectories.add(created);
                    if (created === firstCreated)
                        break;
                }
            unpublishedDirectories.add(spoolDir);
            for (const created of unpublishedDirectories) {
                const parent = fs.openSync(path.dirname(created), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
                try {
                    fs.fsyncSync(parent);
                }
                finally {
                    fs.closeSync(parent);
                }
                unpublishedDirectories.delete(created);
            }
        }
        let fd: number;
        try {
            fd = fs.openSync(spoolDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        }
        catch (error) {
            if (!create && (error as NodeJS.ErrnoException).code === "ENOENT")
                return null;
            throw error;
        }
        try {
            const stat = fs.fstatSync(fd), named = fs.lstatSync(spoolDir);
            if (!stat.isDirectory() || named.isSymbolicLink() || !same(stat, named) || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
                throw new DeliveryError("Unsafe spool directory; permissions were left unchanged");
            return { fd, stat };
        }
        catch (error) {
            fs.closeSync(fd);
            throw error;
        }
    }
    function guard(dir: Directory): void {
        physicalPath(false);
        const named = fs.lstatSync(spoolDir), opened = fs.fstatSync(dir.fd);
        if (!named.isDirectory() || named.isSymbolicLink() || !same(dir.stat, named) || !same(dir.stat, opened) ||
            named.uid !== process.getuid?.() || (named.mode & 0o077) !== 0)
            throw new DeliveryError("Spool directory identity changed");
    }
    function fileSafe(stat: fs.Stats): boolean {
        return stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && stat.size <= INGEST_MAX_BYTES;
    }
    function entrySame(file: string, stat: fs.Stats, dir: Directory): boolean {
        guard(dir);
        const current = fs.lstatSync(file);
        return !current.isSymbolicLink() && fileSafe(current) && unchanged(stat, current);
    }
    async function post(batch: Serialized, budget: number, replay = false): Promise<void> {
        const controller = new AbortController();
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        const responseState: {
            body: ReadableStream<Uint8Array> | null;
        } = { body: null };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const operation = async () => {
            const resp = await request(url, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
                    ...(replay ? { "x-earmark-spool-replay": "1" } : {}) },
                body: batch.body, signal: controller.signal });
            responseState.body = resp.body;
            if (controller.signal.aborted) {
                void resp.body?.cancel().catch(() => { });
                throw new DeliveryError("Ingest acknowledgement timed out");
            }
            if (!resp.ok) {
                void resp.body?.cancel().catch(() => { });
                throw new DeliveryError("Ingest delivery was not acknowledged");
            }
            if (batch.conversationCount === undefined) {
                void resp.body?.cancel().catch(() => { });
                return;
            }
            const length = resp.headers.get("content-length");
            if (length !== null && (!/^\d+$/.test(length) || Number(length) > INGEST_ACK_MAX_BYTES) || !resp.body)
                throw new DeliveryError("Invalid conversation acknowledgement size");
            reader = resp.body.getReader();
            const chunks: Uint8Array[] = [];
            let bytes = 0, reads = 0;
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done)
                    break;
                bytes += chunk.value.byteLength;
                if (++reads > 1024 || bytes > INGEST_ACK_MAX_BYTES)
                    throw new DeliveryError("Conversation acknowledgement exceeds bound");
                chunks.push(chunk.value);
            }
            const raw = Buffer.concat(chunks, bytes);
            let ack: any;
            try {
                ack = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
            }
            catch {
                throw new DeliveryError("Invalid conversation acknowledgement");
            }
            if (ack?.conversation?.schemaVersion !== 1 || !Number.isSafeInteger(ack.conversation.accepted) || ack.conversation.accepted !== batch.conversationCount)
                throw new DeliveryError("Hub did not acknowledge the conversation archive contract");
        };
        try {
            await Promise.race([operation(), new Promise<never>((_, reject) => {
                    timer = setTimeout(() => { controller.abort(); reject(new Error("Ingest acknowledgement timed out")); }, Math.max(1, Math.min(timeout, budget)));
                })]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
            controller.abort();
            if (reader)
                void reader.cancel().catch(() => { });
            else if (responseState.body)
                void responseState.body.cancel().catch(() => { });
        }
    }
    function spool(batch: Serialized): void {
        const dir = directory(true)!;
        const name = `${Date.now()}-${randomUUID()}.json`, file = path.join(spoolDir, name), temporary = file + ".next";
        try {
            guard(dir);
            const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
            try {
                fs.writeFileSync(fd, batch.body);
                fs.fsyncSync(fd);
                if (!fileSafe(fs.fstatSync(fd)))
                    throw new DeliveryError("Unsafe spool file");
            }
            finally {
                fs.closeSync(fd);
            }
            guard(dir);
            fs.linkSync(temporary, file);
            fs.unlinkSync(temporary);
            fs.fsyncSync(dir.fd);
            guard(dir);
        }
        finally {
            fs.closeSync(dir.fd);
        }
    }
    function quarantine(file: string, stat: fs.Stats, dir: Directory): void {
        if (!entrySame(file, stat, dir))
            throw new DeliveryError("Spool entry changed before quarantine");
        let target = file + ".corrupt";
        try {
            fs.linkSync(file, target);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                throw error;
            target = file + `.${randomUUID()}.corrupt`;
            fs.linkSync(file, target);
        }
        const linked = fs.lstatSync(target), current = fs.lstatSync(file);
        if (!same(linked, stat) || !same(current, stat) || current.isSymbolicLink())
            throw new DeliveryError("Spool entry changed during quarantine");
        fs.unlinkSync(file);
        fs.fsyncSync(dir.fd);
        console.error("earmark: corrupt local spool preserved for inspection");
    }
    async function flushSpool(): Promise<void> {
        if (flushing || performance.now() < retryAt)
            return;
        const dir = directory(false);
        if (!dir)
            return;
        flushing = true;
        let bytes = 0;
        try {
            if (!roundIdentity || !same(roundIdentity, dir.stat)) {
                closeIterator();
                ready = [];
                roundAfter = null;
                roundEnd = null;
                scanEnd = null;
                roundIdentity = dir.stat;
            }
            if (!ready.length && roundAfter && roundEnd && spoolOrder(roundAfter, roundEnd) >= 0) {
                roundAfter = null;
                roundEnd = null;
                scanEnd = null;
            }
            if (!ready.length && !iterator) {
                guard(dir);
                iterator = fs.opendirSync(spoolDir);
                guard(dir);
            }
            for (let entries = 0; !ready.length && entries < 64; entries++) {
                guard(dir);
                const entry = iterator!.readSync();
                if (!entry) {
                    ready = oldest;
                    closeIterator();
                    if (ready.length) {
                        if (!roundEnd) {
                            roundEnd = scanEnd;
                            scanEnd = null;
                        }
                        roundAfter = ready[ready.length - 1];
                        break;
                    }
                    if (!roundAfter)
                        break;
                    roundAfter = null;
                    roundEnd = null;
                    scanEnd = null;
                    guard(dir);
                    iterator = fs.opendirSync(spoolDir);
                    guard(dir);
                    continue;
                }
                if (!entry.name.endsWith(".json"))
                    continue;
                const file = path.join(spoolDir, entry.name);
                let fd: number | undefined;
                try {
                    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
                    const stat = fs.fstatSync(fd);
                    if (!fileSafe(stat) || !entrySame(file, stat, dir))
                        continue;
                    const candidate = { name: entry.name, stat };
                    if (roundEnd && spoolOrder(candidate, roundEnd) > 0)
                        continue;
                    if (!roundEnd && (!scanEnd || spoolOrder(candidate, scanEnd) > 0))
                        scanEnd = candidate;
                    if (roundAfter && spoolOrder(candidate, roundAfter) <= 0)
                        continue;
                    oldest.push(candidate);
                    oldest.sort(spoolOrder);
                    if (oldest.length > REPLAY_CANDIDATES)
                        oldest.pop();
                }
                catch { }
                finally {
                    if (fd !== undefined)
                        fs.closeSync(fd);
                }
            }
            for (let files = 0; files < maxFiles && ready.length; files++) {
                const entry = ready.shift()!;
                const file = path.join(spoolDir, entry.name);
                let fd: number | undefined;
                try {
                    guard(dir);
                    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
                    const stat = fs.fstatSync(fd);
                    if (!unchanged(entry.stat, stat) || !fileSafe(stat) || !entrySame(file, stat, dir))
                        continue;
                    if (bytes + stat.size > maxBytes) {
                        ready.unshift(entry);
                        break;
                    }
                    bytes += stat.size;
                    const raw = Buffer.alloc(stat.size);
                    for (let offset = 0; offset < raw.length;) {
                        const read = fs.readSync(fd, raw, offset, Math.min(65536, raw.length - offset), offset);
                        if (!read)
                            throw new DeliveryError("Spool entry was truncated during read");
                        offset += read;
                    }
                    if (!unchanged(stat, fs.fstatSync(fd)) || !entrySame(file, stat, dir))
                        throw new DeliveryError("Spool changed during read");
                    let batch: IngestBatch, data: string;
                    try {
                        data = new TextDecoder("utf-8", { fatal: true }).decode(raw);
                        batch = JSON.parse(data) as IngestBatch;
                    }
                    catch (error) {
                        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ERR_ENCODING_INVALID_ENCODED_DATA")
                            throw error;
                        quarantine(file, stat, dir);
                        continue;
                    }
                    batchShape(batch);
                    await post({ body: data, events: batch.events.length,
                        ...(batch.conversation === undefined ? {} : { conversationCount: batch.conversation.length }) }, timeout, true);
                    if (!entrySame(file, stat, dir))
                        throw new DeliveryError("Acknowledged spool entry changed");
                    fs.unlinkSync(file);
                    fs.fsyncSync(dir.fd);
                    retryAt = 0;
                    retryDelay = REPLAY_RETRY_MS;
                }
                catch {
                    retryAt = performance.now() + retryDelay;
                    retryDelay = Math.min(retryDelay * 2, REPLAY_RETRY_MAX_MS);
                    console.error("earmark: spool entry retained for inspection or retry");
                    break;
                }
                finally {
                    if (fd !== undefined)
                        fs.closeSync(fd);
                }
            }
        }
        finally {
            flushing = false;
            fs.closeSync(dir.fd);
        }
    }
    const sink = (async (batch: IngestBatch) => {
        try {
            await flushSpool();
        }
        catch {
            console.error("earmark: spool directory unavailable; queued data was left unchanged");
        }
        const deadline = performance.now() + timeout;
        let online = true;
        for (const part of serialize(batch)) {
            if (online && performance.now() < deadline) {
                try {
                    await post(part, deadline - performance.now());
                    continue;
                }
                catch {
                    online = false;
                }
            }
            spool(part);
        }
    }) as HttpSink;
    sink.flush = () => flushSpool().catch(() => console.error("earmark: spool flush unavailable; queued data was left unchanged"));
    return sink;
}
