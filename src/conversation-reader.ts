import fs from "node:fs";
import { createHash, type Hash } from "node:crypto";
import { TextDecoder } from "node:util";
import { ConversationProjection, type ConversationCoverage } from "./conversation-projection.js";
export type ConversationReadRecord = {
    start: number;
    end: number;
    sha256: string;
    record: Record<string, any> | null;
    coverage: ConversationCoverage;
    json: string | null;
};
export type ConversationReadResult = {
    records: ConversationReadRecord[];
    offset: number;
    scannedOffset: number;
    backlog: boolean;
    partial: boolean;
    generation: string;
    reset: boolean;
    scannedBytes: number;
};
type Pin = {
    offset: number;
    bytes: Buffer;
};
type State = {
    identity: string;
    generation: string;
    size: number;
    mtime: bigint;
    ctime: bigint;
    committed: number;
    scanned: number;
    start: number;
    prefix: Pin;
    tail: Pin;
    projection: ConversationProjection;
    decoder: TextDecoder;
    hash: Hash;
    raw: Buffer[] | null;
    rawBytes: number;
    invalidUtf8: boolean;
};
const RAW_LIMIT = 1024 * 1024, CHUNK = 64 * 1024;
const identity = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
const limit = (n: number | undefined, fallback: number, maximum: number): number => {
    const value = n ?? fallback;
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
        throw new RangeError("Invalid conversation read limit");
    return value;
};
function pin(fd: number, offset: number, length: number): Pin {
    const bytes = Buffer.alloc(length);
    if (fs.readSync(fd, bytes, 0, length, offset) !== length)
        throw new Error("Conversation source changed during read");
    return { offset, bytes };
}
function matches(fd: number, p: Pin): boolean { return pin(fd, p.offset, p.bytes.length).bytes.equals(p.bytes); }
const decoder = () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function fresh(fd: number, s: fs.BigIntStats, offset: number, generation = identity(s)): State {
    return { identity: identity(s), generation, size: Number(s.size), mtime: s.mtimeNs, ctime: s.ctimeNs,
        committed: offset, scanned: offset, start: offset,
        prefix: pin(fd, 0, Math.min(512, Number(s.size))), tail: pin(fd, Math.max(0, offset - 256), Math.min(256, offset)),
        projection: new ConversationProjection(), decoder: decoder(), hash: createHash("sha256"), raw: [], rawBytes: 0, invalidUtf8: false };
}
function nextLine(s: State, offset: number): void {
    s.committed = offset;
    s.start = offset;
    s.projection = new ConversationProjection();
    s.decoder = decoder();
    s.hash = createHash("sha256");
    s.raw = [];
    s.rawBytes = 0;
    s.invalidUtf8 = false;
}
function feed(s: State, bytes: Buffer): void {
    s.hash.update(bytes);
    s.rawBytes += bytes.length;
    if (s.raw && s.rawBytes <= RAW_LIMIT)
        s.raw.push(Buffer.from(bytes));
    else
        s.raw = null;
    if (!s.invalidUtf8) {
        try {
            s.projection.feed(s.decoder.decode(bytes, { stream: true }));
        }
        catch {
            s.invalidUtf8 = true;
            s.raw = null;
        }
    }
}
function finishLine(s: State, end: number): ConversationReadRecord {
    if (!s.invalidUtf8) {
        try {
            s.projection.feed(s.decoder.decode());
        }
        catch {
            s.invalidUtf8 = true;
        }
    }
    const projected = s.projection.finish();
    let coverage: ConversationCoverage = s.invalidUtf8 ? "invalid_record" : projected.coverage;
    let record = projected.record, json: string | null = null;
    if (coverage === "complete") {
        if (s.raw) {
            json = Buffer.concat(s.raw, s.rawBytes).toString("utf8");
            try {
                record = JSON.parse(json);
            }
            catch {
                coverage = "invalid_record";
            }
        }
        else
            json = JSON.stringify(record);
    }
    if (coverage !== "complete") {
        record = null;
        json = null;
    }
    return { start: s.start, end, sha256: s.hash.digest("hex"), record, coverage, json };
}
export class ConversationReader {
    private states = new Map<string, State>();
    forget(file: string): void { this.states.delete(file); }
    read(file: string, offset: number, options: {
        maxBytes?: number;
        maxRecords?: number;
        endOffset?: number;
    } = {}): ConversationReadResult {
        if (!Number.isSafeInteger(offset) || offset < 0)
            throw new RangeError("Invalid conversation offset");
        const maxBytes = limit(options.maxBytes, 4 * 1024 * 1024, 16 * 1024 * 1024);
        const maxRecords = limit(options.maxRecords, 256, 1024);
        if (options.endOffset !== undefined && (!Number.isSafeInteger(options.endOffset) || options.endOffset < 0))
            throw new RangeError("Invalid conversation end offset");
        let fd: number | undefined;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const before = fs.fstatSync(fd, { bigint: true });
            if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER))
                throw new Error("Conversation source is not a regular supported file");
            const size = Number(before.size), endOffset = Math.min(size, options.endOffset ?? size), prior = this.states.get(file);
            let s = prior, reset = false;
            const changed = prior && (prior.identity !== identity(before) || size < prior.size || size < prior.scanned ||
                !matches(fd, prior.prefix) || !matches(fd, prior.tail));
            if (changed || offset > size) {
                reset = true;
                const generation = identity(before) === prior?.identity ? `${identity(before)}:${before.mtimeNs}:${before.ctimeNs}` : identity(before);
                s = fresh(fd, before, 0, generation);
            }
            else if (!s || s.committed !== offset || s.scanned > endOffset) {
                s = fresh(fd, before, offset, s?.generation);
            }
            s = s!;
            const scanStart = s.scanned;
            this.states.delete(file);
            this.states.set(file, s);
            while (this.states.size > 16)
                this.states.delete(this.states.keys().next().value!);
            const records: ConversationReadRecord[] = [];
            let budget = maxBytes;
            while (budget > 0 && s.scanned < endOffset && records.length < maxRecords) {
                const length = Math.min(CHUNK, budget, endOffset - s.scanned);
                const bytes = pin(fd, s.scanned, length).bytes;
                budget -= length;
                let from = 0;
                while (from < bytes.length && records.length < maxRecords) {
                    const newline = bytes.indexOf(10, from), end = newline < 0 ? bytes.length : newline;
                    feed(s, bytes.subarray(from, end));
                    s.scanned += end - from;
                    if (newline < 0)
                        break;
                    s.scanned++;
                    records.push(finishLine(s, s.scanned));
                    nextLine(s, s.scanned);
                    from = end + 1;
                }
            }
            const after = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(file, { bigint: true });
            if (!named.isFile() || named.isSymbolicLink() || identity(named) !== identity(before) || identity(after) !== identity(before) ||
                after.size < before.size || !matches(fd, s.prefix) || !matches(fd, s.tail)) {
                this.states.delete(file);
                return { records: [], offset: 0, scannedOffset: 0, backlog: after.size > 0n, partial: false,
                    generation: `${identity(after)}:${after.mtimeNs}:${after.ctimeNs}`, reset: true, scannedBytes: 0 };
            }
            s.prefix = pin(fd, 0, Math.min(512, Number(after.size)));
            s.tail = pin(fd, Math.max(0, s.scanned - 256), Math.min(256, s.scanned));
            s.size = Number(after.size);
            s.mtime = after.mtimeNs;
            s.ctime = after.ctimeNs;
            return { records, offset: s.committed, scannedOffset: s.scanned, backlog: s.scanned < Math.min(s.size, options.endOffset ?? s.size),
                partial: s.scanned > s.committed, generation: s.generation, reset, scannedBytes: s.scanned - scanStart };
        }
        catch (error) {
            this.states.delete(file);
            throw error;
        }
        finally {
            if (fd !== undefined)
                fs.closeSync(fd);
        }
    }
}
