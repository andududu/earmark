export type ConversationCoverage = "complete" | "text_overflow" | "invalid_record" | "depth_limit" | "field_limit";
type Spec = {
    scalar?: "metadata" | "text" | "numeric";
    object?: Record<string, Spec>;
    array?: Spec;
    numericFields?: boolean;
};
const metadata: Spec = { scalar: "metadata" }, text: Spec = { scalar: "text" };
const numeric: Spec = { scalar: "numeric" };
const object = (fields: Record<string, Spec>): Spec => ({ object: fields });
const block = object({ type: metadata, text });
const content: Spec = { scalar: "text", array: block };
const spawn = object({ parent_thread_id: metadata, agent_path: metadata });
const source: Spec = { scalar: "metadata", object: {
        subagent: { scalar: "metadata", object: { thread_spawn: spawn, parent_thread_id: metadata, agent_path: metadata } },
        thread_spawn: spawn, parent_thread_id: metadata, agent_path: metadata,
    } };
const cacheCreation: Spec = { object: {}, numericFields: true };
const iteration: Spec = { object: { model: metadata, type: metadata, cache_creation: cacheCreation }, numericFields: true };
const usage: Spec = { object: { cache_creation: cacheCreation, iterations: { array: iteration } }, numericFields: true };
const numericCounters: Spec = { object: {}, numericFields: true };
const rateLimits: Spec = { object: { plan_type: metadata, limit_id: metadata, limit_name: metadata,
        primary: numericCounters, secondary: numericCounters }, numericFields: true };
const rootSpec = object({
    type: metadata, timestamp: metadata, uuid: metadata, sessionId: metadata,
    isSidechain: metadata, isMeta: metadata, parentUuid: metadata, agentId: metadata,
    promptSource: metadata, turnOrigin: metadata,
    cwd: metadata, gitBranch: metadata, requestId: metadata,
    payload: object({
        type: metadata, id: metadata, role: metadata, turn_id: metadata, message: text, text,
        parent_id: metadata, message_id: metadata, call_id: metadata, forked_from_id: metadata, model: metadata,
        info: object({ total_token_usage: numericCounters }), rate_limits: rateLimits,
        content: { array: block }, session_id: metadata, timestamp: metadata, cwd: metadata,
        source, originator: metadata, thread_source: source,
        internal_chat_message_metadata_passthrough: object({
            turn_id: metadata, create_time: metadata, content_item_kinds: { array: metadata },
        }),
    }),
    message: object({ role: metadata, id: metadata, model: metadata, usage, content }),
    origin: object({ kind: metadata, promptSource: metadata, turnOrigin: metadata }),
    metadata: object({ retained_source: object({ id: object({
                message_id: metadata, turn_id: metadata, role: metadata,
            }) }) }),
});
type Frame = {
    kind: "object" | "array";
    state: string;
    spec?: Spec;
    output?: any;
    key: string | null;
    seen: Set<string>;
};
type Slot = {
    spec?: Spec;
    parent?: Frame;
    key?: string;
};
const LIMITS = { maxTextChars: 16 * 1024 * 1024, maxFields: 8192, maxDepth: 128 };
const bounded = (value: number | undefined, fallback: number, maximum: number): number => {
    const result = value ?? fallback;
    if (!Number.isSafeInteger(result) || result < 1 || result > maximum)
        throw new RangeError("Invalid conversation projection limit");
    return result;
};
export class ConversationProjection {
    private readonly maxTextChars: number;
    private readonly maxFields: number;
    private readonly maxDepth: number;
    private stack: Frame[] = [];
    private started = false;
    private rootObject = false;
    private record: Record<string, any> | null = null;
    private failure: ConversationCoverage | null = null;
    private finalized = false;
    private fields = 0;
    private textChars = 0;
    private token: "string" | "number" | "literal" | null = null;
    private slot: Slot = {};
    private keyToken = false;
    private buffer = "";
    private dropped = false;
    private escaped = false;
    private unicode = "";
    private unicodeLeft = 0;
    private numberState = "";
    private literal = "";
    private literalOffset = 0;
    constructor(options: {
        maxTextChars?: number;
        maxFields?: number;
        maxDepth?: number;
    } = {}) {
        this.maxTextChars = bounded(options.maxTextChars, 1024 * 1024, LIMITS.maxTextChars);
        this.maxFields = bounded(options.maxFields, 8192, LIMITS.maxFields);
        this.maxDepth = bounded(options.maxDepth, 128, LIMITS.maxDepth);
    }
    private fail(coverage: ConversationCoverage = "invalid_record"): never { throw new Error(coverage); }
    private frame(): Frame | undefined { return this.stack[this.stack.length - 1]; }
    private count() { if (++this.fields > this.maxFields)
        this.fail("field_limit"); }
    private begin(): Slot {
        const frame = this.frame();
        if (!frame) {
            if (this.started)
                this.fail();
            this.started = true;
            return { spec: rootSpec };
        }
        if (frame.kind === "object") {
            if (frame.state !== "value")
                this.fail();
            frame.state = "commaOrEnd";
            const fields = frame.spec?.object;
            const spec = frame.key !== null && fields && Object.hasOwn(fields, frame.key) ? fields[frame.key] :
                frame.key !== null && frame.spec?.numericFields ? numeric : undefined;
            return { spec, parent: frame, ...(frame.key === null ? {} : { key: frame.key }) };
        }
        if (frame.state !== "value" && frame.state !== "valueOrEnd")
            this.fail();
        frame.state = "commaOrEnd";
        return { spec: frame.spec?.array, parent: frame };
    }
    private assign(slot: Slot, value: any) {
        if (!slot.spec)
            return;
        this.count();
        if (!slot.parent)
            this.record = value;
        else if (slot.parent.kind === "array")
            slot.parent.output.push(value);
        else
            Object.defineProperty(slot.parent.output, slot.key!, { value, enumerable: true, writable: true, configurable: true });
    }
    private append(c: string) {
        if (this.dropped)
            return;
        if (this.keyToken) {
            if (this.buffer.length + c.length > 64) {
                this.buffer = "";
                this.dropped = true;
            }
            else
                this.buffer += c;
            return;
        }
        const kind = this.slot.spec?.scalar;
        if (!kind)
            return;
        if (kind === "numeric" && this.token !== "number")
            return;
        if (kind === "text") {
            this.textChars += c.length;
            if (this.textChars > this.maxTextChars)
                this.fail("text_overflow");
        }
        else if (this.buffer.length + c.length > 4096)
            this.fail("field_limit");
        this.buffer += c;
    }
    private endString() {
        if (this.keyToken) {
            const f = this.frame();
            if (!f || f.kind !== "object")
                this.fail();
            const key = this.dropped ? null : this.buffer;
            if (f.spec?.numericFields && key === null)
                this.fail("field_limit");
            if (key !== null && (Object.hasOwn(f.spec?.object ?? {}, key) || f.spec?.numericFields)) {
                if (f.spec?.numericFields)
                    this.count();
                if (f.seen.has(key))
                    this.fail();
                f.seen.add(key);
            }
            f.key = key;
            f.state = "colon";
        }
        else if (this.slot.spec?.scalar && this.slot.spec.scalar !== "numeric")
            this.assign(this.slot, this.buffer);
        this.token = null;
        this.buffer = "";
    }
    private endNumber() {
        if (!["zero", "int", "frac", "expDigits"].includes(this.numberState))
            this.fail();
        if (this.slot.spec?.scalar) {
            const value = Number(this.buffer);
            if (!Number.isFinite(value))
                this.fail("field_limit");
            this.assign(this.slot, value);
        }
        this.token = null;
        this.buffer = "";
    }
    private consume(c: string): void {
        if (this.token === "string") {
            if (c.charCodeAt(0) < 32)
                this.fail();
            if (this.unicodeLeft) {
                if (!/^[0-9a-fA-F]$/.test(c))
                    this.fail();
                this.unicode += c;
                if (--this.unicodeLeft === 0)
                    this.append(String.fromCharCode(parseInt(this.unicode, 16)));
            }
            else if (this.escaped) {
                this.escaped = false;
                if (c === "u") {
                    this.unicode = "";
                    this.unicodeLeft = 4;
                }
                else {
                    const escapes: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
                    if (!Object.hasOwn(escapes, c))
                        this.fail();
                    this.append(escapes[c]);
                }
            }
            else if (c === "\\")
                this.escaped = true;
            else if (c === '"')
                this.endString();
            else
                this.append(c);
            return;
        }
        if (this.token === "literal") {
            if (c !== this.literal[this.literalOffset++])
                this.fail();
            if (this.literalOffset === this.literal.length) {
                if (this.slot.spec?.scalar && this.slot.spec.scalar !== "numeric")
                    this.assign(this.slot, this.literal === "null" ? null : this.literal === "true");
                this.token = null;
            }
            return;
        }
        if (this.token === "number") {
            const digit = c >= "0" && c <= "9", n = this.numberState;
            if (n === "minus" && digit)
                this.numberState = c === "0" ? "zero" : "int";
            else if (n === "int" && digit) { }
            else if (["zero", "int"].includes(n) && c === ".")
                this.numberState = "dot";
            else if (n === "dot" && digit)
                this.numberState = "frac";
            else if (n === "frac" && digit) { }
            else if (["zero", "int", "frac"].includes(n) && /[eE]/.test(c))
                this.numberState = "exp";
            else if (n === "exp" && /[+-]/.test(c))
                this.numberState = "expSign";
            else if (["exp", "expSign"].includes(n) && digit)
                this.numberState = "expDigits";
            else if (n === "expDigits" && digit) { }
            else {
                if (!" \t\r\n,]}".includes(c))
                    this.fail();
                this.endNumber();
                this.consume(c);
                return;
            }
            this.append(c);
            return;
        }
        if (" \t\r\n".includes(c))
            return;
        const f = this.frame();
        if (c === '"') {
            this.keyToken = f?.kind === "object" && ["keyOrEnd", "key"].includes(f.state);
            if (!this.keyToken)
                this.slot = this.begin();
            this.buffer = "";
            this.dropped = false;
            this.escaped = false;
            this.unicodeLeft = 0;
            this.token = "string";
            return;
        }
        if (c === "{" || c === "[") {
            const slot = this.begin(), kind = c === "{" ? "object" : "array";
            if (this.stack.length >= this.maxDepth)
                this.fail("depth_limit");
            const spec = kind === "object" ? slot.spec?.object ? slot.spec : undefined : slot.spec?.array ? slot.spec : undefined;
            const output = spec ? kind === "object" ? {} : [] : undefined;
            if (!slot.parent)
                this.rootObject = kind === "object";
            if (spec)
                this.assign(slot, output);
            this.stack.push({ kind, state: kind === "object" ? "keyOrEnd" : "valueOrEnd", spec, output, key: null, seen: new Set() });
            return;
        }
        if (c === "}" || c === "]") {
            if (!f || f.kind !== (c === "}" ? "object" : "array") ||
                !(f.kind === "object" ? ["keyOrEnd", "commaOrEnd"] : ["valueOrEnd", "commaOrEnd"]).includes(f.state))
                this.fail();
            this.stack.pop();
            return;
        }
        if (c === ":") {
            if (!f || f.kind !== "object" || f.state !== "colon")
                this.fail();
            f.state = "value";
            return;
        }
        if (c === ",") {
            if (!f || f.state !== "commaOrEnd")
                this.fail();
            f.state = f.kind === "object" ? "key" : "value";
            return;
        }
        this.slot = this.begin();
        this.keyToken = false;
        this.buffer = "";
        this.dropped = false;
        if (c === "-" || c >= "0" && c <= "9") {
            this.token = "number";
            this.numberState = c === "-" ? "minus" : c === "0" ? "zero" : "int";
            this.append(c);
            return;
        }
        if (c === "t" || c === "f" || c === "n") {
            this.token = "literal";
            this.literal = c === "t" ? "true" : c === "f" ? "false" : "null";
            this.literalOffset = 1;
            return;
        }
        this.fail();
    }
    feed(text: string): void {
        if (this.finalized) {
            if (text.length)
                this.failure = "invalid_record";
            return;
        }
        if (this.failure)
            return;
        try {
            for (let i = 0; i < text.length; i++)
                this.consume(text[i]);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : "invalid_record";
            this.failure = ["text_overflow", "depth_limit", "field_limit"].includes(message) ? message as ConversationCoverage : "invalid_record";
            this.stack = [];
            this.record = null;
            this.buffer = "";
        }
    }
    finish(): {
        record: Record<string, any> | null;
        coverage: ConversationCoverage;
    } {
        if (!this.finalized && !this.failure) {
            try {
                if (this.token === "number")
                    this.endNumber();
                if (this.token || this.stack.length || !this.started || !this.rootObject)
                    this.fail();
            }
            catch {
                this.failure = "invalid_record";
            }
        }
        this.finalized = true;
        return { record: this.failure ? null : this.record, coverage: this.failure ?? "complete" };
    }
}
