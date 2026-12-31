import { createHash } from "node:crypto";
export interface NativeQueueExpectation {
    threadId: string;
    clientId: string;
    textSha256: string;
    since: number;
}
export type NativeQueueObservation = {
    state: "pending";
    queueId: string;
} | {
    state: "consumed";
    itemId: string;
    turnId: string;
    completed: boolean;
} | {
    state: "held";
    reason: "invalid-expectation" | "incomplete-readback" | "invalid-readback" | "content-conflict" | "duplicate-client-id" | "overlapping-snapshots" | "no-positive-evidence";
};
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const held = (reason: Extract<NativeQueueObservation, {
    state: "held";
}>["reason"]): NativeQueueObservation => ({ state: "held", reason });
export const nativeQueueTextDigest = (text: string): string => createHash("sha256").update(text).digest("hex");
function textDigest(input: unknown): string | null {
    if (!Array.isArray(input) || input.length !== 1 || !object(input[0]))
        return null;
    const part = input[0];
    if (part.type !== "text" || typeof part.text !== "string" ||
        (part.text_elements !== undefined && (!Array.isArray(part.text_elements) || part.text_elements.length !== 0)))
        return null;
    if (Object.keys(part).some(k => !["type", "text", "text_elements"].includes(k)))
        return null;
    return nativeQueueTextDigest(part.text);
}
function matchingUserItem(row: Record<string, any>, expected: {
    threadId: string;
    clientId: string;
}): boolean {
    const p = row.payload;
    return row.type === "event_msg" && object(p) && p.type === "item_completed" && p.thread_id === expected.threadId &&
        object(p.item) && p.item.type === "UserMessage" && p.item.client_id === expected.clientId;
}
export function narrowNativeReadback(expected: {
    threadId: string;
    clientId: string;
}, carried: readonly unknown[], rows: readonly unknown[]): unknown[] | null {
    const kept: unknown[] = [], turns = new Set<unknown>();
    for (const row of [...carried, ...rows]) {
        if (!object(row))
            return null;
        if (matchingUserItem(row, expected)) {
            kept.push(row);
            turns.add(row.payload.turn_id);
        }
        else if (row.type === "event_msg" && object(row.payload) && row.payload.type === "task_complete" && turns.has(row.payload.turn_id))
            kept.push(row);
        if (kept.length > 64)
            return null;
    }
    return kept;
}
export function observeNativeQueueReadback(expected: NativeQueueExpectation, readback: {
    queue: unknown;
    queueComplete: boolean;
    records: unknown;
    transcriptComplete: boolean;
}): NativeQueueObservation {
    if (!object(expected) || !uuid(expected.threadId) || !uuid(expected.clientId) ||
        typeof expected.textSha256 !== "string" || !/^[a-f0-9]{64}$/.test(expected.textSha256) ||
        !Number.isSafeInteger(expected.since) || expected.since <= 0)
        return held("invalid-expectation");
    if (!object(readback))
        return held("invalid-readback");
    if (readback.queueComplete !== true || readback.transcriptComplete !== true)
        return held("incomplete-readback");
    if (!Array.isArray(readback.queue) || readback.queue.length > 1000 ||
        !Array.isArray(readback.records) || readback.records.length > 100000)
        return held("invalid-readback");
    const queued = new Set<string>();
    for (const item of readback.queue) {
        if (!object(item))
            return held("invalid-readback");
        if (item.clientUserMessageId !== expected.clientId)
            continue;
        if (!uuid(item.id))
            return held("invalid-readback");
        const digest = textDigest(item.input);
        if (!digest || digest !== expected.textSha256)
            return held("content-conflict");
        queued.add(item.id);
    }
    if (queued.size > 1)
        return held("duplicate-client-id");
    const native = new Map<string, {
        itemId: string;
        turnId: string;
    }>(), completed = new Set<string>();
    for (const row of readback.records) {
        if (!object(row))
            return held("invalid-readback");
        if (row.type !== "event_msg" || !object(row.payload))
            continue;
        const p = row.payload;
        const matchingItem = matchingUserItem(row, expected);
        const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        if (!Number.isFinite(at)) {
            if (matchingItem)
                return held("invalid-readback");
            continue;
        }
        if (at < expected.since)
            continue;
        if (p.type === "task_complete" && uuid(p.turn_id) && (!p.thread_id || p.thread_id === expected.threadId))
            completed.add(p.turn_id);
        if (p.type !== "item_completed" || p.thread_id !== expected.threadId ||
            !object(p.item) || p.item.type !== "UserMessage" || p.item.client_id !== expected.clientId)
            continue;
        if (!uuid(p.turn_id) || !uuid(p.item.id))
            return held("invalid-readback");
        const digest = textDigest(p.item.content);
        if (!digest || digest !== expected.textSha256)
            return held("content-conflict");
        native.set(p.turn_id + ":" + p.item.id, { itemId: p.item.id, turnId: p.turn_id });
    }
    if (native.size > 1)
        return held("duplicate-client-id");
    if (queued.size && native.size)
        return held("overlapping-snapshots");
    if (native.size) {
        const item = [...native.values()][0];
        return { state: "consumed", ...item, completed: completed.has(item.turnId) };
    }
    if (queued.size)
        return { state: "pending", queueId: [...queued][0] };
    return held("no-positive-evidence");
}
