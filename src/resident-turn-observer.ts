import fs from "node:fs";
import { TextDecoder } from "node:util";
export interface CodexActiveTurn {
    key: string;
    id: string;
    startedAt: string;
    completed: boolean;
}
export const TURN_SCAN_BUDGET = 4 * 1024 * 1024;
const BOOTSTRAP = 16 * 1024 * 1024, MAX_BOOTSTRAP = 64 * 1024 * 1024;
const MAX_STRING = 1024;
type Frame = {
    kind: "object" | "array";
    state: string;
    path: "root" | "payload" | null;
    key: string | null;
    seen: Set<string>;
};
type Slot = {
    path: Frame["path"];
    key: string | null;
};
class RecordProjection {
    peakDepth = 0;
    failure: string | null = null;
    private stack: Frame[] = [];
    private root: "value" | "done" = "value";
    private objectRoot = false;
    private result: any = {};
    private token: "string" | "number" | "literal" | null = null;
    private text = "";
    private long = false;
    private escaped = false;
    private unicode = 0;
    private keyToken = false;
    private slot: Slot = { path: null, key: null };
    private number = "";
    private literal = "";
    private literalOffset = 0;
    private invalid = false;
    private frame() { return this.stack[this.stack.length - 1]; }
    private begin(): Slot {
        const frame = this.frame();
        if (!frame) {
            if (this.root !== "value")
                throw Error("extra_value");
            this.root = "done";
            return { path: null, key: null };
        }
        if (frame.kind === "object") {
            if (frame.state !== "value")
                throw Error("expected_object_value");
            frame.state = "commaOrEnd";
            const slot = { path: frame.path, key: frame.key };
            if (slot.path === "root" && ["type", "timestamp", "payload"].includes(slot.key ?? ""))
                delete this.result[slot.key!];
            if (slot.path === "payload" && ["type", "role", "turn_id"].includes(slot.key ?? ""))
                delete this.result.payload[slot.key!];
            return slot;
        }
        if (!["valueOrEnd", "value"].includes(frame.state))
            throw Error("expected_array_value");
        frame.state = "commaOrEnd";
        return { path: null, key: null };
    }
    private scalar(value?: string) {
        if (value === undefined)
            return;
        if (this.slot.path === "root" && ["type", "timestamp"].includes(this.slot.key ?? ""))
            this.result[this.slot.key!] = value;
        if (this.slot.path === "payload" && ["type", "role", "turn_id"].includes(this.slot.key ?? ""))
            this.result.payload[this.slot.key!] = value;
    }
    private stringEnd() {
        const value = this.long ? undefined : JSON.parse(this.text + '"') as string;
        if (this.keyToken) {
            const frame = this.frame();
            if (!frame || frame.kind !== "object" || !["keyOrEnd", "key"].includes(frame.state))
                throw Error("unexpected_key");
            const critical = frame.path === "root" ? ["type", "timestamp", "payload"] : frame.path === "payload" ? ["type", "role", "turn_id"] : [];
            if (value !== undefined && critical.includes(value)) {
                if (frame.seen.has(value))
                    throw Error("duplicate_metadata_key");
                frame.seen.add(value);
            }
            frame.key = value ?? null;
            frame.state = "colon";
        }
        else
            this.scalar(value);
        this.token = null;
        this.text = "";
        this.long = false;
    }
    private numberEnd() {
        if (!["zero", "int", "frac", "expDigits"].includes(this.number))
            throw Error("invalid_number");
        this.token = null;
    }
    private consume(c: string) {
        if (this.token === "string") {
            if (c.charCodeAt(0) < 32)
                throw Error("control_in_string");
            if (this.unicode) {
                if (!/^[a-fA-F0-9]$/.test(c))
                    throw Error("invalid_unicode_escape");
                this.unicode--;
            }
            else if (this.escaped) {
                if (!'"\\/bfnrtu'.includes(c))
                    throw Error("invalid_escape");
                this.escaped = false;
                if (c === 'u')
                    this.unicode = 4;
            }
            else if (c === '\\')
                this.escaped = true;
            else if (c === '"') {
                this.stringEnd();
                return;
            }
            if (!this.long) {
                this.text += c;
                if (this.text.length > MAX_STRING) {
                    this.text = "";
                    this.long = true;
                }
            }
            return;
        }
        if (this.token === "literal") {
            if (c !== this.literal[this.literalOffset++])
                throw Error("invalid_literal");
            if (this.literalOffset === this.literal.length)
                this.token = null;
            return;
        }
        if (this.token === "number") {
            const digit = c >= '0' && c <= '9';
            if (this.number === "minus" && digit)
                this.number = c === '0' ? "zero" : "int";
            else if (this.number === "int" && digit) { }
            else if (["zero", "int"].includes(this.number) && c === '.')
                this.number = "dot";
            else if (this.number === "dot" && digit)
                this.number = "frac";
            else if (this.number === "frac" && digit) { }
            else if (["zero", "int", "frac"].includes(this.number) && (c === 'e' || c === 'E'))
                this.number = "exp";
            else if (this.number === "exp" && (c === '+' || c === '-'))
                this.number = "expSign";
            else if (["exp", "expSign"].includes(this.number) && digit)
                this.number = "expDigits";
            else if (this.number === "expDigits" && digit) { }
            else {
                if (!' \t\r,]}'.includes(c))
                    throw Error("invalid_number_suffix");
                this.numberEnd();
                this.consume(c);
            }
            return;
        }
        if (' \t\r'.includes(c))
            return;
        const frame = this.frame();
        if (c === '"') {
            this.keyToken = frame?.kind === "object" && ["keyOrEnd", "key"].includes(frame.state);
            if (!this.keyToken)
                this.slot = this.begin();
            this.token = "string";
            this.text = '"';
            return;
        }
        if (c === '{' || c === '[') {
            const isRoot = !frame && this.root === "value", slot = this.begin();
            const path = c === '{' && isRoot ? "root" : c === '{' && slot.path === "root" && slot.key === "payload" ? "payload" : null;
            if (isRoot)
                this.objectRoot = c === '{';
            if (path === "payload")
                this.result.payload = {};
            if (this.stack.length >= 128)
                throw Error("depth_limit");
            this.peakDepth = Math.max(this.peakDepth, this.stack.length + 1);
            this.stack.push({ kind: c === '{' ? "object" : "array", state: c === '{' ? "keyOrEnd" : "valueOrEnd", path, key: null, seen: new Set() });
            return;
        }
        if (c === '}' || c === ']') {
            if (!frame || frame.kind !== (c === '}' ? "object" : "array") ||
                !(c === '}' ? ["keyOrEnd", "commaOrEnd"] : ["valueOrEnd", "commaOrEnd"]).includes(frame.state))
                throw Error("invalid_container_end");
            this.stack.pop();
            return;
        }
        if (c === ':') {
            if (!frame || frame.kind !== "object" || frame.state !== "colon")
                throw Error("unexpected_colon");
            frame.state = "value";
            return;
        }
        if (c === ',') {
            if (!frame || frame.state !== "commaOrEnd")
                throw Error("unexpected_comma");
            frame.state = frame.kind === "object" ? "key" : "value";
            return;
        }
        this.slot = this.begin();
        if (c === '-' || (c >= '0' && c <= '9')) {
            this.token = "number";
            this.number = c === '-' ? "minus" : c === '0' ? "zero" : "int";
            return;
        }
        if (c === 't' || c === 'f' || c === 'n') {
            this.token = "literal";
            this.literal = c === 't' ? "true" : c === 'f' ? "false" : "null";
            this.literalOffset = 1;
            return;
        }
        throw Error("unexpected_token");
    }
    feed(text: string) {
        if (this.invalid)
            return;
        try {
            for (const c of text)
                this.consume(c);
        }
        catch (error) {
            this.invalid = true;
            this.failure = error instanceof Error && error.message === "depth_limit" ? "depth_limit" : "invalid_record";
        }
    }
    finish(): unknown {
        if (this.token === "number" && !this.invalid)
            this.numberEnd();
        if (this.invalid || this.token || this.stack.length)
            throw Error("invalid_record");
        return this.root === "value" ? undefined : this.objectRoot ? this.result : null;
    }
}
type Pin = {
    offset: number;
    bytes: Buffer;
};
type Scan = {
    dev: number;
    ino: number;
    size: number;
    mtime: number;
    ctime: number;
    cursor: number;
    beginning: number;
    window: number;
    skipping: boolean;
    decoder: TextDecoder;
    record: RecordProjection;
    recordOffset: number;
    turn: CodexActiveTurn | null;
    boundary: boolean;
    observedDepth: number;
    observationFault: string | null;
    pins: Pin[];
    tail: Pin | null;
};
const scans = new Map<string, Scan>();
function pin(fd: number, offset: number, length: number): Pin {
    const bytes = Buffer.alloc(length);
    if (fs.readSync(fd, bytes, 0, length, offset) !== length)
        throw new Error("short_read");
    return { offset, bytes };
}
function matches(fd: number, p: Pin) { return pin(fd, p.offset, p.bytes.length).bytes.equals(p.bytes); }
function fresh(stat: fs.Stats, window: number): Scan {
    const beginning = Math.max(0, stat.size - window);
    return { dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs,
        cursor: beginning, beginning, window, skipping: beginning > 0,
        decoder: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), record: new RecordProjection(), recordOffset: beginning,
        turn: null, boundary: false, observedDepth: 0, observationFault: null, pins: [], tail: null };
}
function record(s: Scan, row: any, fd: number, end: number) {
    if (row === undefined)
        return;
    if (!row || typeof row !== "object" || Array.isArray(row)) {
        s.turn = null;
        return;
    }
    const p = row.payload;
    if (row.type === "event_msg" && p?.type === "task_started") {
        const id = p.turn_id, time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        s.boundary = true;
        s.pins = [];
        s.observedDepth = s.record.peakDepth;
        s.observationFault = null;
        if (typeof id !== "string" || !id || id.length > 128 || !Number.isFinite(time)) {
            s.turn = null;
            return;
        }
        const startedAt = new Date(time).toISOString();
        s.turn = { key: `${s.dev}:${s.ino}:${id}:${startedAt}`, id, startedAt, completed: false };
        s.pins.push(pin(fd, s.recordOffset, Math.min(512, end - s.recordOffset)));
    }
    else if (row.type === "event_msg" && p?.type === "task_complete") {
        if (!s.turn || s.turn.completed || p.turn_id !== s.turn.id)
            s.turn = null;
        else {
            s.turn.completed = true;
            s.pins.push(pin(fd, s.recordOffset, Math.min(512, end - s.recordOffset)));
        }
    }
    else if ((row.type === "event_msg" && p?.type === "turn_aborted") ||
        (s.turn?.completed && ((row.type === "response_item" && p?.role === "user") ||
            (row.type === "event_msg" && p?.type === "user_message"))))
        s.turn = null;
}
export function readCodexActiveTurn(file: string, expect?: {
    dev: number;
    ino: number;
}): CodexActiveTurn | null {
    let fd: number | undefined;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.uid !== process.getuid?.() || (expect && (st.dev !== expect.dev || st.ino !== expect.ino))) {
            scans.delete(file);
            return null;
        }
        let s = scans.get(file);
        const same = s && st.dev === s.dev && st.ino === s.ino && st.size >= s.size && st.size >= s.cursor &&
            (st.size !== s.size || (st.mtimeMs === s.mtime && st.ctimeMs === s.ctime)) &&
            s.pins.every(p => matches(fd!, p)) && (!s.tail || matches(fd!, s.tail));
        if (!same)
            s = fresh(st, BOOTSTRAP);
        else if (s!.cursor === st.size && !s!.turn && !s!.boundary && s!.beginning > 0 && s!.window < MAX_BOOTSTRAP)
            s = fresh(st, MAX_BOOTSTRAP);
        s = s!;
        scans.delete(file);
        scans.set(file, s);
        while (scans.size > 16)
            scans.delete(scans.keys().next().value!);
        let budget = TURN_SCAN_BUDGET;
        while (budget > 0 && s.cursor < st.size) {
            const length = Math.min(64 * 1024, budget, st.size - s.cursor);
            const bytes = pin(fd, s.cursor, length).bytes;
            budget -= length;
            let from = 0;
            for (;;) {
                const newline = bytes.indexOf(10, from), end = newline < 0 ? bytes.length : newline;
                if (!s.skipping) {
                    try {
                        s.record.feed(s.decoder.decode(bytes.subarray(from, end), { stream: true }));
                        s.observedDepth = Math.max(s.observedDepth, s.record.peakDepth);
                        if (newline >= 0) {
                            s.record.feed(s.decoder.decode());
                            record(s, s.record.finish(), fd, s.cursor + end);
                        }
                    }
                    catch {
                        s.turn = null;
                        s.skipping = true;
                        s.observationFault = s.record.failure ?? "invalid_record";
                    }
                }
                if (newline < 0)
                    break;
                s.skipping = false;
                s.record = new RecordProjection();
                s.decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
                s.recordOffset = s.cursor + end + 1;
                from = end + 1;
            }
            s.cursor += length;
        }
        s.tail = pin(fd, Math.max(0, s.cursor - 256), Math.min(256, s.cursor));
        const after = fs.fstatSync(fd), pathStat = fs.lstatSync(file);
        if (after.size < st.size || (after.size === st.size &&
            (after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs)) ||
            pathStat.dev !== st.dev || pathStat.ino !== st.ino || pathStat.isSymbolicLink() ||
            !s.pins.every(p => matches(fd!, p)) || !matches(fd, s.tail)) {
            scans.delete(file);
            return null;
        }
        s.size = after.size;
        s.mtime = after.mtimeMs;
        s.ctime = after.ctimeMs;
        return after.size === st.size && s.cursor === st.size && s.recordOffset === s.cursor &&
            !s.skipping && s.turn ? { ...s.turn } : null;
    }
    catch {
        scans.delete(file);
        return null;
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
export function codexTurnObservation(file: string): Record<string, string | number | null> {
    const s = scans.get(file);
    if (!s)
        return { phase: "unavailable" };
    return { phase: s.cursor < s.size ? "catching_up" : s.recordOffset !== s.cursor ? "partial_record" : s.turn ? (s.turn.completed ? "complete" : "active") : s.observationFault ?? (s.boundary ? "unmatched_lifecycle" : "no_turn_boundary"),
        file_bytes: s.size, pending_bytes: Math.max(0, s.size - s.cursor), window_bytes: s.window, cold_limit_bytes: MAX_BOOTSTRAP,
        depth: s.observedDepth, limit_depth: 128 };
}
