import { harnessProfileHome } from "./harness-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { openCodexHistory, HISTORY_TABLES } from "./codex-history.js";
export const COPY_TIMEOUT = 30 * 60000;
const CHUNK = 256 * 1024;
export function codexMetadata(file: string, uuid: string): {
    meta: any;
    headerBytes: number;
} {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const head = Buffer.alloc(1024 * 1024);
        const size = fs.readSync(fd, head, 0, head.length, 0), end = head.subarray(0, size).indexOf(10);
        if (end < 0)
            throw new Error("The saved conversation has no valid Codex metadata.");
        const meta = JSON.parse(head.subarray(0, end).toString());
        if (meta.type !== "session_meta" || meta.payload?.id !== uuid)
            throw new Error("The saved conversation identity does not match the requested session.");
        return { meta, headerBytes: end + 1 };
    }
    finally {
        fs.closeSync(fd);
    }
}
function completePrefix(fd: number, size: number): number {
    let bytes = size;
    const tail = Buffer.alloc(CHUNK);
    while (bytes) {
        const start = Math.max(0, bytes - CHUNK), count = fs.readSync(fd, tail, 0, bytes - start, start);
        const end = tail.subarray(0, count).lastIndexOf(10);
        if (end >= 0)
            return start + end + 1;
        bytes = start;
    }
    throw new Error("Incomplete conversation snapshot.");
}
export async function snapshotCodex(file: string, uuid: string, home = harnessProfileHome("codex")) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earmark-copy-export-")), archive = path.join(dir, "history.gz");
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    let fd: number | undefined;
    let history: ReturnType<typeof openCodexHistory> | undefined;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        if (!fs.fstatSync(fd).isFile())
            throw new Error("The saved conversation is not a regular file.");
        const { meta } = codexMetadata(file, uuid);
        if (meta.payload.history_base)
            throw new Error("Incompatible: this native fork still links to a parent conversation. Earmark cannot yet export that linked source.");
        const hasHistory = meta.payload.history_mode === "paginated";
        if (hasHistory)
            history = openCodexHistory(home, uuid);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile())
            throw new Error("The saved conversation is not a regular file.");
        const bytes = completePrefix(fd, stat.size);
        const source = fs.createReadStream(file, { fd, autoClose: false, start: 0, end: bytes - 1, highWaterMark: CHUNK });
        async function* records() {
            yield JSON.stringify({ earmark_copy: 2, uuid, rolloutBytes: bytes, hasHistory }) + "\n";
            yield* source;
            let rows = 0;
            if (history) {
                yield JSON.stringify({ table: "threads", row: history.thread }) + "\n";
                rows++;
                for (const table of HISTORY_TABLES)
                    for (const row of history.rows(table)) {
                        yield JSON.stringify({ table, row }) + "\n";
                        rows++;
                    }
            }
            yield JSON.stringify({ end: true, rows }) + "\n";
        }
        await pipeline(Readable.from(records()), createGzip(), fs.createWriteStream(archive, { flags: "wx", mode: 0o600 }));
        return { file: archive, bytes: fs.statSync(archive).size, cleanup };
    }
    catch (error) {
        cleanup();
        throw error;
    }
    finally {
        history?.close();
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
class ArchiveReader {
    private iterator: AsyncIterator<Buffer>;
    private chunk = Buffer.alloc(0);
    constructor(input: Readable) { this.iterator = input[Symbol.asyncIterator](); }
    async more(): Promise<boolean> {
        if (this.chunk.length)
            return true;
        const next = await this.iterator.next();
        if (next.done)
            return false;
        this.chunk = Buffer.from(next.value);
        return true;
    }
    async header(): Promise<any> {
        const pieces: Buffer[] = [];
        let size = 0;
        while (await this.more()) {
            const end = this.chunk.indexOf(10), n = end < 0 ? this.chunk.length : end + 1;
            size += n;
            if (size > 1024 * 1024)
                throw new Error("Invalid conversation package header.");
            pieces.push(this.chunk.subarray(0, n));
            this.chunk = this.chunk.subarray(n);
            if (end >= 0)
                return JSON.parse(Buffer.concat(pieces).toString());
        }
        throw new Error("Incomplete conversation package.");
    }
    async *take(bytes: number): AsyncGenerator<Buffer> {
        while (bytes) {
            if (!await this.more())
                throw new Error("Incomplete conversation snapshot.");
            const n = Math.min(bytes, this.chunk.length), piece = this.chunk.subarray(0, n);
            this.chunk = this.chunk.subarray(n);
            bytes -= n;
            yield piece;
        }
    }
    async *remaining(): AsyncGenerator<Buffer> {
        while (await this.more()) {
            const piece = this.chunk;
            this.chunk = Buffer.alloc(0);
            yield piece;
        }
    }
}
export async function unpackCodex(input: Readable, uuid: string, dir?: string): Promise<{
    file: string;
    historyFile?: string;
}> {
    const unzip = createGunzip();
    const pumping = pipeline(input, unzip);
    pumping.catch(() => { });
    const reader = new ArchiveReader(unzip);
    let raw: fs.promises.FileHandle | undefined, history: fs.promises.FileHandle | undefined;
    const file = dir ? path.join(dir, "source.jsonl") : "";
    try {
        const header = await reader.header();
        if (header.earmark_copy !== 2 || header.uuid !== uuid || !Number.isSafeInteger(header.rolloutBytes) || header.rolloutBytes < 1 || typeof header.hasHistory !== "boolean")
            throw new Error("Unsupported conversation package or session identity.");
        if (dir)
            raw = await fs.promises.open(file, "wx", 0o600);
        let head = Buffer.alloc(0), meta: any, last = -1;
        for await (const chunk of reader.take(header.rolloutBytes)) {
            if (!meta) {
                const end = chunk.indexOf(10);
                head = Buffer.concat([head, end < 0 ? chunk : chunk.subarray(0, end + 1)]);
                if (head.length > 1024 * 1024)
                    throw new Error("Invalid Codex metadata.");
                if (end >= 0) {
                    meta = JSON.parse(head.toString());
                    if (meta.type !== "session_meta" || meta.payload?.id !== uuid || meta.payload.history_base || (meta.payload.history_mode === "paginated") !== header.hasHistory)
                        throw new Error("Invalid Codex conversation identity or history.");
                }
            }
            if (raw)
                await raw.writeFile(chunk);
            last = chunk.at(-1)!;
        }
        if (!meta || last !== 10)
            throw new Error("Incomplete conversation snapshot.");
        const historyFile = dir && header.hasHistory ? path.join(dir, "history.jsonl") : undefined;
        if (historyFile)
            history = await fs.promises.open(historyFile, "wx", 0o600);
        let rows = 0, thread = false, ended = false;
        const lines = createInterface({ input: Readable.from(reader.remaining()), crlfDelay: Infinity });
        try {
            for await (const line of lines) {
                if (ended)
                    throw new Error("Unexpected data after conversation package.");
                const entry = JSON.parse(line);
                if (entry.end === true) {
                    if (entry.rows !== rows || thread !== header.hasHistory)
                        throw new Error("Incomplete conversation history.");
                    ended = true;
                    continue;
                }
                if (!header.hasHistory || !entry.row || Object.keys(entry.row).some((key) => !/^[a-z_]+$/.test(key)))
                    throw new Error("Invalid conversation history row.");
                if (entry.table === "threads") {
                    if (thread || rows || entry.row.id !== uuid)
                        throw new Error("Unexpected conversation history identity.");
                    thread = true;
                }
                else if (!thread || !HISTORY_TABLES.includes(entry.table) || entry.row.thread_id !== uuid)
                    throw new Error("History package includes another conversation.");
                if (history)
                    await history.writeFile(line + "\n");
                rows++;
            }
        }
        finally {
            lines.close();
        }
        await pumping;
        if (!ended)
            throw new Error("Incomplete conversation package.");
        return { file, historyFile };
    }
    finally {
        unzip.destroy();
        input.destroy();
        await Promise.all([raw?.close(), history?.close()]);
        await pumping.catch(() => { });
    }
}
const CLAUDE_LINE_MAX = 64 * 1024 * 1024;
class ClaudeTranscript {
    private pending: Buffer[] = [];
    private size = 0;
    private seen = false;
    until: string | null = null;
    constructor(private uuid: string) { }
    push(chunk: Buffer) {
        let start = 0;
        for (let end = chunk.indexOf(10); end >= 0; start = end + 1, end = chunk.indexOf(10, start)) {
            this.pending.push(chunk.subarray(start, end));
            this.line(Buffer.concat(this.pending));
            this.pending = [];
            this.size = 0;
        }
        if (start < chunk.length) {
            this.size += chunk.length - start;
            if (this.size > CLAUDE_LINE_MAX)
                throw new Error("Invalid Claude Code transcript line.");
            this.pending.push(chunk.subarray(start));
        }
    }
    private line(raw: Buffer) {
        if (!raw.length)
            return;
        let record: any;
        try {
            record = JSON.parse(raw.toString());
        }
        catch {
            throw new Error("Invalid Claude Code transcript line.");
        }
        if (!record || typeof record !== "object" || Array.isArray(record))
            throw new Error("Invalid Claude Code transcript line.");
        if (record.sessionId !== undefined) {
            if (record.sessionId !== this.uuid)
                throw new Error("The transcript includes another conversation.");
            this.seen = true;
        }
        const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
        if (Number.isFinite(at) && (this.until === null || at > Date.parse(this.until)))
            this.until = new Date(at).toISOString();
    }
    end() {
        if (this.size || this.pending.length)
            throw new Error("Incomplete conversation snapshot.");
        if (!this.seen)
            throw new Error("The saved conversation identity does not match the requested session.");
    }
}
export async function snapshotClaude(file: string, uuid: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earmark-copy-export-")), archive = path.join(dir, "history.gz");
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    let fd: number | undefined;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile())
            throw new Error("The saved conversation is not a regular file.");
        const bytes = completePrefix(fd, stat.size), check = new ClaudeTranscript(uuid);
        const source = fs.createReadStream(file, { fd, autoClose: true, start: 0, end: bytes - 1, highWaterMark: CHUNK });
        fd = undefined;
        async function* records() {
            try {
                yield JSON.stringify({ earmark_copy: 3, harness: "claude-code", uuid, rolloutBytes: bytes }) + "\n";
                for await (const chunk of source) {
                    check.push(chunk);
                    yield chunk;
                }
                check.end();
                yield JSON.stringify({ end: true, rows: 0 }) + "\n";
            }
            finally {
                source.destroy();
            }
        }
        try {
            await pipeline(Readable.from(records()), createGzip(), fs.createWriteStream(archive, { flags: "wx", mode: 0o600 }));
        }
        finally {
            source.destroy();
        }
        return { file: archive, bytes: fs.statSync(archive).size, cleanup };
    }
    catch (error) {
        cleanup();
        throw error;
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
export async function unpackClaude(input: Readable, uuid: string, file?: string): Promise<{
    until: string | null;
}> {
    const unzip = createGunzip();
    const pumping = pipeline(input, unzip);
    pumping.catch(() => { });
    const reader = new ArchiveReader(unzip);
    let raw: fs.promises.FileHandle | undefined;
    try {
        const header = await reader.header();
        if (header.earmark_copy !== 3 || header.harness !== "claude-code" || header.uuid !== uuid || !Number.isSafeInteger(header.rolloutBytes) || header.rolloutBytes < 1)
            throw new Error("Unsupported conversation package or session identity.");
        if (file)
            raw = await fs.promises.open(file, "wx", 0o600);
        const check = new ClaudeTranscript(uuid);
        for await (const chunk of reader.take(header.rolloutBytes)) {
            check.push(chunk);
            if (raw)
                await raw.writeFile(chunk);
        }
        check.end();
        let ended = false;
        const lines = createInterface({ input: Readable.from(reader.remaining()), crlfDelay: Infinity });
        try {
            for await (const line of lines) {
                if (ended)
                    throw new Error("Unexpected data after conversation package.");
                const entry = JSON.parse(line);
                if (entry.end !== true || entry.rows !== 0)
                    throw new Error("Invalid conversation package.");
                ended = true;
            }
        }
        finally {
            lines.close();
        }
        await pumping;
        if (!ended)
            throw new Error("Incomplete conversation package.");
        return { until: check.until };
    }
    finally {
        unzip.destroy();
        input.destroy();
        await raw?.close();
        await pumping.catch(() => { });
    }
}
