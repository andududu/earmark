import { pairOwnsInputRoute } from "./resident-input-state.js";
import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import type { ResidentProfile, ResidentStore } from "./resident-store.js";
import { acceptanceSubjectKey, lookupNativeAcceptance, type NativeAcceptanceSubject } from "./native-runtime-acceptance.js";
import { observeNativeQueueReadback, type NativeQueueObservation } from "./native-queue-observation.js";
import { recordNativeDispatch, recordNativeState, cancelDispatchBeforeWrite } from "./resident-reliability.js";
import { WAKE_PENDING, pendingWake, nativeWakeMarker, nativeWakeBindingDigest, wakeDigest, validateNativeWake, type PendingWake, type NativeWakeQueue } from "./resident-wake.js";
export interface ResidentNativeQueueClient {
    add(threadId: string, clientId: string, exactPrompt: string): Promise<unknown>;
    list(threadId: string): Promise<{
        items: unknown;
        complete: boolean;
    }>;
}
export type NativeQueueFence = (intent: Readonly<PendingWake>, profile: Readonly<ResidentProfile>) => boolean;
export type NativeQueueIntentInput = Pick<PendingWake, "sessionUuid" | "launchId" | "paneId" | "panePid" | "nativePid" | "target" | "prompt" | "requestId" | "newestRequestId" | "checkpoint">;
export interface NativeQueueContext {
    db: DB;
    store: ResidentStore;
    client: ResidentNativeQueueClient;
    fence: NativeQueueFence;
}
export type NativeQueueResult = {
    status: "disabled" | "unqualified" | "blocked" | "cancelled" | "superseded" | "reserved" | "submitting" | "accepted" | "held" | "consumed" | "isolated";
    intent?: PendingWake;
    observation?: NativeQueueObservation;
};
const STEERING_PENDING = "resident_steering_pending";
export class NativeQueueNotWrittenError extends Error {
    constructor() { super("Native queue frame not written before the local handoff fence closed"); }
}
function freeze<T>(value: T): T {
    if (value && typeof value === "object") {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}
function fenced(ctx: NativeQueueContext, intent: PendingWake, profile: ResidentProfile): boolean {
    try {
        return ctx.fence(freeze(structuredClone(intent)), freeze(structuredClone(profile))) === true;
    }
    catch {
        return false;
    }
}
function ownerMatches(p: ResidentProfile, v: PendingWake): boolean {
    return p.machine === v.queue!.machine && p.harness === "codex" && p.session_uuid === v.sessionUuid && p.launch_id === v.launchId;
}
function timingMatches(p: ResidentProfile, v: PendingWake): boolean {
    return p.runtime_last_wake_at === new Date(v.createdAt).toISOString() && p.runtime_last_wake_request_id === v.requestId;
}
function raw(db: DB): string | undefined {
    return (db.prepare("SELECT v FROM meta WHERE k=?").get(WAKE_PENDING) as {
        v: string;
    } | undefined)?.v;
}
function same(current: PendingWake | null, expected: PendingWake): current is PendingWake {
    return current?.transport === "native-queue" && current.id === expected.id &&
        current.queue!.bindingSha256 === expected.queue!.bindingSha256;
}
function result(intent: PendingWake): NativeQueueResult { return { status: intent.queue!.state, intent }; }
function replace(db: DB, previous: string, intent: PendingWake): boolean {
    validateNativeWake(intent);
    const changed = db.prepare("UPDATE meta SET v=? WHERE k=? AND v=?").run(JSON.stringify(intent), WAKE_PENDING, previous).changes === 1;
    if (changed)
        recordNativeState(db, intent);
    return changed;
}
function state(intent: PendingWake, next: NativeWakeQueue["state"], reason?: string, queueId?: string): PendingWake {
    const queue = { ...intent.queue!, state: next };
    delete queue.heldReason;
    if (!["consumed", "held"].includes(next)) {
        delete queue.nativeItemId;
        delete queue.nativeTurnId;
    }
    if (reason)
        queue.heldReason = reason;
    if (queueId)
        queue.nativeQueueId = queueId;
    return { ...intent, queue };
}
function transition(ctx: NativeQueueContext, expected: PendingWake, next: PendingWake): NativeQueueResult {
    return ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db);
        if (!same(current, expected))
            return { status: "superseded" } as NativeQueueResult;
        if (JSON.stringify(current) !== JSON.stringify(expected))
            return result(current);
        const p = ctx.store.getProfile();
        if (!ownerMatches(p, current) || !timingMatches(p, current) || !p.runtime_wake_uncertain || !fenced(ctx, current, p))
            next = state(current, "held", "ownership-changed");
        if (!replace(ctx.db, previous!, next))
            return { status: "superseded" } as NativeQueueResult;
        return result(next);
    }).immediate();
}
function qualified(db: DB, subject: NativeAcceptanceSubject): boolean {
    return subject?.operation === "idle-queue" && subject.harness === "codex" &&
        lookupNativeAcceptance(db, subject).outcome === "passed";
}
function cancelNotWritten(ctx: NativeQueueContext, expected: PendingWake): NativeQueueResult {
    return ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db);
        if (!same(current, expected))
            return { status: "superseded" } as NativeQueueResult;
        const q = current.queue!;
        if (!["submitting", "held"].includes(q.state) || q.nativeQueueId || q.nativeItemId ||
            ["duplicate-client-id", "content-conflict", "queue-id-conflict"].includes(q.heldReason!))
            return result(current);
        if (!ctx.db.prepare("DELETE FROM meta WHERE k=? AND v=?").run(WAKE_PENDING, previous!).changes)
            return { status: "superseded" } as NativeQueueResult;
        cancelDispatchBeforeWrite(ctx.db, current.id);
        const p = ctx.store.getProfile();
        if (ownerMatches(p, current) && timingMatches(p, current))
            ctx.store.patchProfile({ runtime_wake_uncertain: false,
                runtime_last_wake_at: q.previousWakeAt, runtime_last_wake_request_id: q.previousWakeRequestId });
        return { status: "cancelled" } as NativeQueueResult;
    }).immediate();
}
export async function submitResidentNativeQueue(ctx: NativeQueueContext, options: {
    enabled?: boolean;
    subject: NativeAcceptanceSubject;
    intent: NativeQueueIntentInput;
    beforeSubmit?: (intent: Readonly<PendingWake>) => Promise<boolean | void>;
}): Promise<NativeQueueResult> {
    if (options.enabled !== true)
        return { status: "disabled" };
    if (!qualified(ctx.db, options.subject))
        return { status: "unqualified" };
    const subject = structuredClone(options.subject), id = randomUUID();
    const input = structuredClone(options.intent);
    const prompt = `${input.prompt}\n\n${nativeWakeMarker(id)}`;
    const intent: PendingWake = { ...input, id, prompt, createdAt: Date.now(), transport: "native-queue",
        phase: "awaiting_ack", recoveries: 0,
        queue: { machine: subject.machine, acceptanceKey: acceptanceSubjectKey(subject), previousWakeAt: null, previousWakeRequestId: null,
            clientId: id, promptSha256: wakeDigest(prompt), bindingSha256: "", state: "reserved" } };
    intent.queue!.bindingSha256 = nativeWakeBindingDigest(intent);
    validateNativeWake(intent);
    const claimed = ctx.db.transaction(() => {
        const p = ctx.store.getProfile();
        if (pairOwnsInputRoute(ctx.db) || !qualified(ctx.db, subject) || p.machine !== subject.machine || !p.enabled || p.last_error ||
            !ownerMatches(p, intent) || p.runtime_wake_uncertain || raw(ctx.db) !== undefined ||
            ctx.db.prepare("SELECT 1 FROM meta WHERE k=?").get(STEERING_PENDING) || !fenced(ctx, intent, p))
            return false;
        intent.queue!.previousWakeAt = p.runtime_last_wake_at;
        intent.queue!.previousWakeRequestId = p.runtime_last_wake_request_id;
        intent.queue!.bindingSha256 = nativeWakeBindingDigest(intent);
        validateNativeWake(intent);
        ctx.db.prepare("INSERT INTO meta(k,v) VALUES (?,?)").run(WAKE_PENDING, JSON.stringify(intent));
        recordNativeDispatch(ctx.db, intent);
        ctx.store.patchProfile({ runtime_wake_uncertain: true, runtime_last_wake_at: new Date(intent.createdAt).toISOString(),
            runtime_last_wake_request_id: intent.requestId });
        return true;
    }).immediate();
    if (!claimed)
        return { status: "blocked" };
    try {
        if (await options.beforeSubmit?.(freeze(structuredClone(intent))) === false)
            return stopResidentNativeQueue(ctx, intent, "local-refusal");
    }
    catch {
        return transition(ctx, intent, state(intent, "held", "before-submit-failed"));
    }
    const publishing = ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db);
        if (!same(current, intent))
            return { status: "superseded" } as NativeQueueResult;
        if (current.queue!.state !== "reserved")
            return result(current);
        if (options.enabled !== true)
            return stopResidentNativeQueue(ctx, current, "local-refusal");
        const p = ctx.store.getProfile();
        if (pairOwnsInputRoute(ctx.db) || !qualified(ctx.db, subject) || p.machine !== subject.machine || !p.enabled || p.last_error ||
            !ownerMatches(p, current) || !p.runtime_wake_uncertain || !timingMatches(p, current) ||
            ctx.db.prepare("SELECT 1 FROM meta WHERE k=?").get(STEERING_PENDING) || !fenced(ctx, current, p)) {
            const held = state(current, "held", "pre-submit-fence-failed");
            replace(ctx.db, previous!, held);
            return result(held);
        }
        const submitting = state(current, "submitting");
        return replace(ctx.db, previous!, submitting) ? result(submitting) : { status: "superseded" } as NativeQueueResult;
    }).immediate();
    if (publishing.status !== "submitting")
        return publishing;
    const submitting = publishing.intent!;
    try {
        const receipt = await ctx.client.add(intent.sessionUuid, id, prompt);
        if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
            Object.keys(receipt).length !== 3 || !["id", "input", "clientUserMessageId"].every(k => Object.hasOwn(receipt, k)))
            return transition(ctx, submitting, state(submitting, "held", "invalid-add-receipt"));
        const observation = observeNativeQueueReadback({ threadId: intent.sessionUuid, clientId: id,
            textSha256: intent.queue!.promptSha256, since: intent.checkpoint.nativeSince! }, { queue: [receipt], queueComplete: true, records: [], transcriptComplete: true });
        if (observation.state !== "pending")
            return transition(ctx, submitting, state(submitting, "held", "invalid-add-receipt"));
        return transition(ctx, submitting, state(submitting, "accepted", undefined, observation.queueId));
    }
    catch (error) {
        if (error instanceof NativeQueueNotWrittenError)
            return cancelNotWritten(ctx, submitting);
        return transition(ctx, submitting, state(submitting, "held", "add-result-unknown"));
    }
}
export async function reconcileResidentNativeQueue(ctx: NativeQueueContext, expected: PendingWake, transcript: {
    records: unknown;
    complete: boolean;
}): Promise<NativeQueueResult> {
    validateNativeWake(expected);
    const intent = pendingWake(ctx.db);
    if (!same(intent, expected))
        return { status: "superseded" };
    if (intent.queue!.state === "reserved")
        return result(intent);
    if (intent.queue!.state === "held" && ["duplicate-client-id", "content-conflict", "queue-id-conflict"].includes(intent.queue!.heldReason!))
        return result(intent);
    const p = ctx.store.getProfile();
    if (!ownerMatches(p, intent) || !timingMatches(p, intent) || !fenced(ctx, intent, p))
        return transition(ctx, intent, state(intent, "held", "ownership-changed"));
    let observation: NativeQueueObservation;
    try {
        if (!Array.isArray(transcript.records) || transcript.records.length > 100000)
            return transition(ctx, intent, state(intent, "held", "invalid-readback"));
        const records = structuredClone(transcript.records), complete = transcript.complete === true;
        const snapshot = await ctx.client.list(intent.sessionUuid);
        observation = observeNativeQueueReadback({ threadId: intent.sessionUuid, clientId: intent.queue!.clientId,
            textSha256: intent.queue!.promptSha256, since: intent.checkpoint.nativeSince! }, { queue: snapshot.items, queueComplete: snapshot.complete === true, records, transcriptComplete: complete });
    }
    catch {
        return transition(ctx, intent, state(intent, "held", "readback-failed"));
    }
    let next: PendingWake;
    const priorItem = intent.queue!.nativeItemId, priorTurn = intent.queue!.nativeTurnId;
    if (observation.state === "held") {
        const reason = intent.queue!.heldReason === "stopped" && !["duplicate-client-id", "content-conflict"].includes(observation.reason) ? "stopped" : observation.reason;
        next = state(intent, "held", reason);
    }
    else if (observation.state === "consumed") {
        if (priorItem && (priorItem !== observation.itemId || priorTurn !== observation.turnId))
            next = state(intent, "held", "duplicate-client-id");
        else {
            next = state(intent, "consumed");
            next.queue = { ...next.queue!, nativeItemId: observation.itemId, nativeTurnId: observation.turnId };
        }
    }
    else if (priorItem)
        next = state(intent, "held", "overlapping-snapshots");
    else if (intent.queue!.heldReason === "stopped")
        next = state(intent, "held", "stopped", observation.queueId);
    else if (intent.queue!.nativeQueueId && intent.queue!.nativeQueueId !== observation.queueId)
        next = state(intent, "held", "queue-id-conflict");
    else
        next = state(intent, "accepted", undefined, observation.queueId);
    return { ...transition(ctx, intent, next), observation };
}
export function stopResidentNativeQueue(ctx: Pick<NativeQueueContext, "db" | "store">, expected: PendingWake, reason: "stopped" | "local-refusal" = "stopped"): NativeQueueResult {
    validateNativeWake(expected);
    return ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db);
        if (!same(current, expected))
            return { status: "superseded" } as NativeQueueResult;
        if (current.queue!.state === "reserved") {
            const changed = ctx.db.prepare("DELETE FROM meta WHERE k=? AND v=?").run(WAKE_PENDING, previous!).changes;
            if (!changed)
                return { status: "superseded" } as NativeQueueResult;
            cancelDispatchBeforeWrite(ctx.db, current.id);
            const p = ctx.store.getProfile();
            if (ownerMatches(p, current) && timingMatches(p, current))
                ctx.store.patchProfile({ runtime_wake_uncertain: false,
                    runtime_last_wake_at: current.queue!.previousWakeAt, runtime_last_wake_request_id: current.queue!.previousWakeRequestId });
            return { status: "cancelled" } as NativeQueueResult;
        }
        if (current.queue!.state === "consumed")
            return result(current);
        if (current.queue!.state === "held" && ["duplicate-client-id", "content-conflict", "queue-id-conflict"].includes(current.queue!.heldReason!))
            return result(current);
        const held = state(current, "held", reason);
        replace(ctx.db, previous!, held);
        return result(held);
    }).immediate();
}
export const NATIVE_ISOLATED_PREFIX = "resident_native_isolated:v1:";
export const NATIVE_ISOLATION_MIN_AGE_MS = 10 * 60000;
export function isolateResidentNativeQueue(ctx: NativeQueueContext, expected: PendingWake, evidence: {
    newerOwner: () => readonly number[];
    queueEmptyAt: number;
    now: number;
    notify?: (intent: Readonly<PendingWake>, covered: ReadonlyArray<{
        kind: string;
        id: number;
    }>) => unknown;
}): NativeQueueResult {
    validateNativeWake(expected);
    return ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db), p = ctx.store.getProfile();
        if (!same(current, expected) || JSON.stringify(current) !== JSON.stringify(expected))
            return { status: "superseded" } as NativeQueueResult;
        const q = current.queue!;
        if (q.state !== "held" || q.heldReason !== "no-positive-evidence" || q.nativeQueueId || q.nativeItemId || q.deletion ||
            !(evidence.now - current.createdAt >= NATIVE_ISOLATION_MIN_AGE_MS) ||
            !p.enabled || !ownerMatches(p, current) || !timingMatches(p, current) || !p.runtime_wake_uncertain || !fenced(ctx, current, p))
            return result(current);
        const newer = [...evidence.newerOwner()];
        if (!newer.length)
            return result(current);
        const covered = ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_dispatch_work'").get()
            ? ctx.db.prepare("SELECT kind,ref_id id FROM resident_dispatch_work WHERE dispatch_id=? ORDER BY kind,ref_id").all(current.id) as {
                kind: string;
                id: number;
            }[] : [];
        if (!ctx.db.prepare("DELETE FROM meta WHERE k=? AND v=?").run(WAKE_PENDING, previous!).changes)
            return { status: "superseded" } as NativeQueueResult;
        const notice = evidence.notify?.(freeze(structuredClone(current)), freeze(structuredClone(covered))) ?? null;
        ctx.db.prepare("INSERT INTO meta(k,v) VALUES(?,?)").run(NATIVE_ISOLATED_PREFIX + current.id, JSON.stringify({ intent: current, isolatedAt: evidence.now, queueEmptyAt: evidence.queueEmptyAt,
            newerOwnerRequestIds: newer, coveredWork: covered, notice }));
        ctx.store.patchProfile({ runtime_wake_uncertain: false });
        return { status: "isolated", intent: current } as NativeQueueResult;
    }).immediate();
}
export function settleResidentNativeQueue(ctx: NativeQueueContext, expected: PendingWake): boolean {
    validateNativeWake(expected);
    return ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db), p = ctx.store.getProfile();
        if (!same(current, expected) || current.queue!.state !== "consumed" || !ownerMatches(p, current) ||
            !timingMatches(p, current) || !fenced(ctx, current, p))
            return false;
        if (!ctx.db.prepare("DELETE FROM meta WHERE k=? AND v=?").run(WAKE_PENDING, previous!).changes)
            return false;
        ctx.store.patchProfile({ runtime_wake_uncertain: false });
        return true;
    }).immediate();
}
export async function drainResidentNativeQueue(ctx: NativeQueueContext, expected: PendingWake, remove: (intent: Readonly<PendingWake>) => Promise<{
    status: "removed" | "absent" | "unknown" | "conflict";
}>, stopped: () => boolean): Promise<NativeQueueResult> {
    let won = false;
    const claimed = ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db), p = ctx.store.getProfile();
        if (!same(current, expected))
            return { status: "superseded" } as NativeQueueResult;
        if (current.queue!.deletion || current.queue!.state !== "held" || current.queue!.heldReason !== "stopped" ||
            !current.queue!.nativeQueueId || current.queue!.nativeItemId || !stopped() || !ownerMatches(p, current) ||
            !timingMatches(p, current) || !fenced(ctx, current, p))
            return result(current);
        const next = { ...current, queue: { ...current.queue!, deletion: { state: "claimed" as const, queueId: current.queue!.nativeQueueId!, at: Date.now() } } };
        if (!replace(ctx.db, previous!, next))
            return { status: "superseded" } as NativeQueueResult;
        won = true;
        return result(next);
    }).immediate();
    if (!won || !claimed.intent?.queue?.deletion)
        return claimed;
    const token = claimed.intent.queue.deletion;
    let status: "removed" | "absent" | "unknown" | "conflict" = "unknown";
    try {
        const response = await remove(freeze(structuredClone(claimed.intent)));
        if (["removed", "absent", "unknown", "conflict"].includes(response.status))
            status = response.status;
    }
    catch { }
    return ctx.db.transaction(() => {
        const current = pendingWake(ctx.db), previous = raw(ctx.db);
        if (!same(current, claimed.intent!))
            return { status: "superseded" } as NativeQueueResult;
        if (current.queue!.state !== "held" || current.queue!.heldReason !== "stopped" ||
            current.queue!.deletion?.state !== "claimed" || current.queue!.deletion.at !== token.at)
            return result(current);
        const next = { ...current, queue: { ...current.queue!, deletion: { ...token, state: status } } };
        return replace(ctx.db, previous!, next) ? result(next) : { status: "superseded" } as NativeQueueResult;
    }).immediate();
}
