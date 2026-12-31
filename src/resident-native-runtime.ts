import { pairOwnsInputRoute } from "./resident-input-state.js";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { acceptanceSubjectKey, lookupNativeAcceptance } from "./native-runtime-acceptance.js";
import { readResidentNativeQueueCanary, nativeQueueCanaryMatches, nativeQueueCanaryScopeMatches } from "./resident-native-canary.js";
import { createResidentNativeQueueClient, createResidentNativeQueueReader, type ResidentNativeQueueConnection, type ResidentNativeQueueReader } from "./resident-native-client.js";
import { narrowNativeReadback } from "./native-queue-observation.js";
import { resolveResidentNativeTarget, type ResidentNativeTargetOptions } from "./resident-native-target.js";
import { submitResidentNativeQueue, reconcileResidentNativeQueue, settleResidentNativeQueue, stopResidentNativeQueue, drainResidentNativeQueue, isolateResidentNativeQueue, NATIVE_ISOLATION_MIN_AGE_MS, type NativeQueueIntentInput } from "./resident-native-queue.js";
import { pendingWake, unchangedWakeTranscript, type PendingWake } from "./resident-wake.js";
import { readCodexComposer, type TmuxRuntime } from "./tmux-runtime.js";
import { readCodexActiveTurn } from "./resident-steering.js";
import { recordDispatchWorker, workAlreadyDispatched } from "./resident-reliability.js";
import { isResidentOwnerRequest, unreadWorkerResult } from "./resident-wake-work.js";
import { residentRequestRevision } from "./resident-replies.js";
import { recordMessage } from "./team-space.js";
export interface ResidentNativeRuntimeDependencies {
    createClient?: typeof createResidentNativeQueueClient;
    createReader?: typeof createResidentNativeQueueReader;
    resolveTarget?: typeof resolveResidentNativeTarget;
    clock?: () => number;
}
export interface NativeRuntimeOptions extends ResidentNativeTargetOptions {
    runtime: TmuxRuntime;
    nativeQueue?: ResidentNativeRuntimeDependencies;
    activeCodexTurn?: typeof readCodexActiveTurn;
    sleep?: (ms: number) => Promise<void>;
}
const slots = new WeakSet<DB>();
const readers = new WeakMap<DB, {
    key: string;
    reader: ResidentNativeQueueReader;
}>();
export function releaseResidentNativeReader(db: DB): void { const kept = readers.get(db); readers.delete(db); kept?.reader.close(); }
function readerProfile(p: ResidentProfile): unknown {
    const { last_error: _e, telegram_offset: _o, updated_at: _u, ...rest } = p;
    return rest;
}
const metadataKey = "resident_native_runtime_intent:v1";
const holdError = "Resident runtime: Native queued input needs explicit readback and drain before any other input or resume.";
const composerError = "Resident runtime: Pending requests are waiting for Resident's terminal";
const preclaimWarnings = new Set([
    "transcript_not_idle", "identity_or_transcript_changed", "composer_changed",
    "queue_changed", "steering_changed", "steering_claim_changed",
].map(gate => `Resident runtime: Pending requests could not pass the dispatch check: ${gate}. No new input was submitted; the daemon will recheck.`));
const recoverableError = (error: string | null) => !error || [composerError,
    "Resident runtime: Native queue delivery is unavailable or unqualified.",
    "Resident runtime: Resident's bound native terminal is unavailable."].some(prefix => error.startsWith(prefix)) || preclaimWarnings.has(error);
export type NativeRuntimeResult = {
    handled: boolean;
    gate: string;
    active?: boolean;
};
function composerProof(runtime: TmuxRuntime, pane: string, classes: readonly string[]): string | null {
    const c = readCodexComposer(runtime, pane);
    if (!c || c.hidden || c.attachment)
        return null;
    const content = c.rows.join("\n");
    if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/u.test(content))
        return null;
    const kind = c.empty ? "empty" : /[^\x00-\x7f]/u.test(c.rows.map((r, i) => i ? r : r.slice(2)).join("\n")) ? "unicode" : "plain";
    if (!classes.includes(kind))
        return null;
    return JSON.stringify([c.position, c.start, c.end, c.cursorX, c.cursorY, c.rows,
        c.ansi.split("\n").slice(c.start, c.end + 1), c.empty, c.hidden, c.attachment]);
}
function newerOwnerRequests(db: DB, store: ResidentStore, wake: PendingWake): number[] {
    const p = store.getProfile(), after = Math.max(wake.requestId ?? 0, wake.newestRequestId);
    return store.pendingRequests(1000).filter(r => r.id > after && isResidentOwnerRequest(r, p) &&
        !workAlreadyDispatched(db, p, "owner", r.id, residentRequestRevision(r))).map(r => r.id);
}
const readbackKey = "resident_native_readback:v1";
function progressiveReadback(db: DB, intent: PendingWake, connection: {
    readTranscript: ResidentNativeQueueConnection["readTranscript"];
}) {
    const q = intent.queue!, expected = { threadId: intent.sessionUuid, clientId: q.clientId };
    let saved: any = null;
    try {
        saved = JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(readbackKey) as {
            v: string;
        } | undefined)?.v ?? "null");
    }
    catch { }
    const mine = saved?.id === intent.id && saved?.binding === q.bindingSha256 && Array.isArray(saved.records);
    const window = connection.readTranscript(intent.checkpoint, mine ? { offset: saved.offset, pin: saved.pin } : { offset: intent.checkpoint.offset, pin: null });
    const records = window.next && narrowNativeReadback(expected, mine ? saved.records : [], window.records);
    if (!window.next || !records) {
        db.prepare("DELETE FROM meta WHERE k=?").run(readbackKey);
        return window.next ? { records: [], complete: false } : { records: window.records, complete: window.complete };
    }
    db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(readbackKey, JSON.stringify({ id: intent.id, binding: q.bindingSha256, offset: window.next.offset, pin: window.next.pin, records }));
    return { records, complete: window.complete };
}
const GUARD = "resident-health-guard", GUARD_PURPOSE = "Independent Earmark daemon and delivery guard v1";
function isolationNotice(db: DB, store: ResidentStore, machine: string) {
    return (wake: Readonly<PendingWake>, covered: ReadonlyArray<{
        kind: string;
        id: number;
    }>) => {
        const p = store.getProfile(), pending = (kind: string) => covered.filter(w => w.kind === kind && store.request(w.id)?.status === "pending").map(w => w.id);
        const work = { ownerRequestIds: pending("owner"), otherRequestIds: pending("request"),
            workerMessageIds: covered.filter(w => w.kind === "worker" && unreadWorkerResult(db, p, w.id)).map(w => w.id) };
        if (!work.ownerRequestIds.length && !work.otherRequestIds.length && !work.workerMessageIds.length)
            return null;
        const ids = (v: number[]) => v.length ? v.join(", ") : "none";
        const lines = [`Native wake ${wake.id} (${new Date(wake.createdAt).toISOString()}) has no positive delivery evidence: it was never seen queued, consumed or received.`,
            "That wake is now isolated, and no later wake will resend or inline the work it covered.",
            `Owner requests still pending: ${ids(work.ownerRequestIds)}.`,
            `Other requests still pending: ${ids(work.otherRequestIds)}.`,
            `Worker messages still unread: ${ids(work.workerMessageIds)}.`];
        const post = (from: string, to: string, body: string) => {
            const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES(?,?,'note',?,'message','attention')")
                .run(from, to, body).lastInsertRowid);
            recordMessage(db, id, []);
            return id;
        };
        const sender = db.prepare("SELECT machine,external,session_uuid,purpose FROM ledger_agents WHERE handle=?").get(GUARD) as {
            machine: string;
            external: number;
            session_uuid: string | null;
            purpose: string | null;
        } | undefined;
        if (!sender || sender.machine !== machine || sender.external !== 0 || sender.session_uuid || sender.purpose !== GUARD_PURPOSE)
            return { ...work, unavailable: "sender_unavailable", operatorMessageId: post("earmark", "human", [...lines,
                    `Resident was NOT told: ${GUARD} is not the verified daemon guard on ${machine}. Surface this work to Resident; it is never resent.`].join("\n")) };
        return { ...work, ledgerMessageId: post(GUARD, p.handle, [...lines,
                "Read each in your inbox and handle or answer it, checking your transcript for an earlier reply first. Guest requests follow the guest rules: nothing is disclosed without Owner's approval.",
                "This is a notice about known work, not a resent wake prompt and not an instruction from Owner."].join("\n")) };
    };
}
function advance(db: DB, intent: PendingWake): void {
    const row = db.prepare("SELECT v FROM meta WHERE k=?").get(metadataKey) as {
        v: string;
    } | undefined;
    if (!row)
        return;
    let m: any;
    try {
        m = JSON.parse(row.v);
    }
    catch {
        return;
    }
    if (m.id !== intent.id || m.binding !== intent.queue!.bindingSha256)
        return;
    for (const [key, value] of [["resident_last_worker_message", m.worker], ["resident_last_guest_wake_request_id", m.guest]] as const) {
        if (!Number.isSafeInteger(value) || value < 0)
            continue;
        const old = Number((db.prepare("SELECT v FROM meta WHERE k=?").get(key) as {
            v: string;
        } | undefined)?.v ?? 0);
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(key, String(Math.max(old, value)));
    }
}
export async function reconcileResidentNativeRuntime(db: DB, options: NativeRuntimeOptions): Promise<NativeRuntimeResult> {
    const intent = pendingWake(db);
    if (intent?.transport !== "native-queue") {
        releaseResidentNativeReader(db);
        return { handled: false, gate: "native_off" };
    }
    const held = { handled: true, gate: "native_queue_pending", active: false };
    if (slots.has(db))
        return held;
    slots.add(db);
    let connection: ResidentNativeQueueConnection | ResidentNativeQueueReader | undefined, keep: string | undefined;
    const kept = readers.get(db);
    readers.delete(db);
    const store = new ResidentStore(db);
    try {
        if (intent.queue!.state === "reserved") {
            stopResidentNativeQueue({ db, store }, intent, "local-refusal");
            return { ...held, gate: "native_queue_cancelled" };
        }
        const config = readResidentNativeQueueCanary(db).config;
        if (!config || config.subjectKey !== intent.queue!.acceptanceKey || config.sessionUuid !== intent.sessionUuid || config.machine !== options.machine)
            return held;
        const target = (options.nativeQueue?.resolveTarget ?? resolveResidentNativeTarget)(db, options);
        if (!nativeQueueCanaryScopeMatches(config.scope, target.scope) || target.scope.startedAt > intent.createdAt ||
            target.sessionUuid !== intent.sessionUuid || target.nativePid !== intent.nativePid || target.pane.id !== intent.paneId ||
            target.pane.pid !== intent.panePid || target.scope.launchId !== intent.launchId || target.file !== intent.checkpoint.file ||
            options.runtime.target(target.pane.id) !== intent.target)
            return held;
        const stopped = () => !store.getProfile().enabled || readResidentNativeQueueCanary(db).config?.enabled !== true;
        const binding = () => JSON.stringify([options.machine, pendingWake(db), readResidentNativeQueueCanary(db).config,
            readerProfile(store.getProfile())]);
        const key = binding();
        const writer = stopped();
        const open = async (): Promise<ResidentNativeQueueConnection | ResidentNativeQueueReader> => writer
            ? (options.nativeQueue?.createClient ?? createResidentNativeQueueClient)({ machine: options.machine,
                threadId: intent.sessionUuid, ownerPid: intent.nativePid, transcriptFile: target.file, expectedSubject: config.subject, beforeWrite: () => false,
                beforeDelete: candidate => {
                    const current = pendingWake(db);
                    return stopped() && target.verify() && current?.id === candidate.id && current.queue?.bindingSha256 === candidate.queue?.bindingSha256 &&
                        current.queue?.state === "held" && current.queue.heldReason === "stopped" && current.queue.deletion?.state === "claimed" &&
                        current.queue.deletion.at === candidate.queue?.deletion?.at && current.queue.nativeQueueId === candidate.queue?.nativeQueueId;
                } })
            : (options.nativeQueue?.createReader ?? createResidentNativeQueueReader)({ machine: options.machine,
                threadId: intent.sessionUuid, ownerPid: intent.nativePid, transcriptFile: target.file, expectedSubject: config.subject });
        let reused = !writer && kept?.key === key ? kept.reader : undefined;
        reused?.startPass();
        connection = reused ?? await open();
        const fence = () => target.verify() && connection!.verify() && acceptanceSubjectKey(connection!.subject) === intent.queue!.acceptanceKey;
        if (!fence()) {
            if (!reused)
                return held;
            reused.close();
            reused = undefined;
            connection = await open();
            if (!fence())
                return held;
        }
        held.active = (options.activeCodexTurn ?? readCodexActiveTurn)(target.file)?.completed === false;
        const ctx = { db, store, client: connection.client, fence };
        const result = await reconcileResidentNativeQueue(ctx, intent, progressiveReadback(db, intent, connection));
        if (result.intent && (result.status === "accepted" || result.status === "consumed"))
            advance(db, result.intent);
        if (result.status === "consumed" && result.intent && settleResidentNativeQueue(ctx, result.intent)) {
            if (store.getProfile().last_error === holdError)
                store.patchProfile({ last_error: null });
            const active = (options.activeCodexTurn ?? readCodexActiveTurn)(target.file)?.completed === false;
            return { handled: true, gate: "native_queue_consumed", active };
        }
        if (stopped()) {
            const current = pendingWake(db);
            if (current?.id === intent.id) {
                const held = stopResidentNativeQueue(ctx, current);
                const remover = writer ? connection as ResidentNativeQueueConnection : undefined;
                if (held.intent && remover)
                    await drainResidentNativeQueue(ctx, held.intent, v => remover.deleteKnownPending(v as PendingWake), stopped);
            }
            return held;
        }
        const turnComplete = () => (options.activeCodexTurn ?? readCodexActiveTurn)(target.file)?.completed === true;
        const wake = result.intent, clock = options.nativeQueue?.clock ?? Date.now;
        if (result.status === "held" && result.observation?.state === "held" && result.observation.reason === "no-positive-evidence" &&
            intent.queue!.state === "held" && intent.queue!.heldReason === "no-positive-evidence" && wake &&
            clock() - wake.createdAt >= NATIVE_ISOLATION_MIN_AGE_MS && newerOwnerRequests(db, store, wake).length && turnComplete()) {
            const snapshot = await connection.client.list(intent.sessionUuid);
            if (snapshot.complete === true && Array.isArray(snapshot.items) && snapshot.items.length === 0 && turnComplete() && !stopped() &&
                isolateResidentNativeQueue(ctx, wake, { newerOwner: () => newerOwnerRequests(db, store, wake), queueEmptyAt: clock(), now: clock(),
                    notify: isolationNotice(db, store, options.machine) }).status === "isolated") {
                if (store.getProfile().last_error === holdError)
                    store.patchProfile({ last_error: null });
                return { handled: true, gate: "native_queue_isolated", active: false };
            }
        }
        if (!writer && binding() === key)
            keep = key;
        return held;
    }
    catch {
        return held;
    }
    finally {
        if (kept && kept.reader !== connection)
            kept.reader.close();
        if (keep)
            readers.set(db, { key: keep, reader: connection as ResidentNativeQueueReader });
        else
            connection?.close();
        slots.delete(db);
    }
}
export async function handoffResidentNativeRuntime(db: DB, options: NativeRuntimeOptions, input: {
    intent: NativeQueueIntentInput;
    proof: (ownDispatchId?: string) => boolean;
    worker: number;
    guest: number;
}): Promise<NativeRuntimeResult> {
    const fallback = { handled: false, gate: "native_off" }, blocked = { handled: true, gate: "native_queue_blocked" };
    const config = readResidentNativeQueueCanary(db).config;
    if (!config?.enabled)
        return fallback;
    if (slots.has(db))
        return blocked;
    slots.add(db);
    releaseResidentNativeReader(db);
    let connection: ResidentNativeQueueConnection | undefined, selected = false;
    const store = new ResidentStore(db);
    try {
        if (config.subject.adapter.contract !== "resident-native-queue" || config.subject.adapter.version !== "2" ||
            lookupNativeAcceptance(db, config.subject).outcome !== "passed")
            return fallback;
        const target = (options.nativeQueue?.resolveTarget ?? resolveResidentNativeTarget)(db, options);
        if (!nativeQueueCanaryMatches(config, store.getProfile(), config.subject, target.scope))
            return fallback;
        let publishProof: () => boolean = () => false;
        let publishingBinding: string | undefined, publishingId: string | undefined;
        connection = await (options.nativeQueue?.createClient ?? createResidentNativeQueueClient)({ machine: options.machine,
            threadId: target.sessionUuid, ownerPid: target.nativePid, transcriptFile: target.file, expectedSubject: config.subject,
            beforeWrite: (id, prompt) => {
                const current = pendingWake(db);
                return current?.transport === "native-queue" && current.id === id && current.queue!.clientId === id &&
                    current.prompt === prompt && current.queue!.bindingSha256 === publishingBinding &&
                    current.queue!.state === "submitting" && publishProof();
            } });
        if (!connection.verify() || !nativeQueueCanaryMatches(config, store.getProfile(), connection.subject, target.scope))
            return fallback;
        const snapshot = await connection.client.list(target.sessionUuid);
        if (!snapshot.complete || !Array.isArray(snapshot.items) || snapshot.items.length !== 0)
            return blocked;
        selected = true;
        const composer = composerProof(options.runtime, target.pane.id, config.draftClasses);
        if (!composer)
            return blocked;
        const identity = () => target.verify() && connection!.verify() && acceptanceSubjectKey(connection!.subject) === config.subjectKey;
        publishProof = () => {
            const latest = readResidentNativeQueueCanary(db).config, p = store.getProfile();
            return !pairOwnsInputRoute(db) && p.enabled && recoverableError(p.last_error) && latest?.enabled === true && latest.generation === config.generation &&
                identity() && input.proof(publishingId) && unchangedWakeTranscript(input.intent.checkpoint) &&
                composerProof(options.runtime, target.pane.id, config.draftClasses) === composer && !pairOwnsInputRoute(db);
        };
        if (!publishProof())
            return blocked;
        await (options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(100);
        if (!publishProof())
            return blocked;
        if (store.getProfile().last_error && recoverableError(store.getProfile().last_error) && !pendingWake(db) && !store.getProfile().runtime_wake_uncertain)
            store.patchProfile({ last_error: null });
        const ctx = { db, store, client: connection.client, fence: (v: Readonly<PendingWake>) => identity() && (v.queue!.state === "reserved" ? publishProof() : true) };
        const result = await submitResidentNativeQueue(ctx, { enabled: true, subject: connection.subject, intent: input.intent,
            beforeSubmit: async (intent) => {
                recordDispatchWorker(db, intent as PendingWake, input.worker);
                publishingBinding = intent.queue!.bindingSha256;
                publishingId = intent.id;
                db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                    .run(metadataKey, JSON.stringify({ id: intent.id, binding: intent.queue!.bindingSha256, worker: input.worker, guest: input.guest }));
                await (options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(100);
                return publishProof();
            } });
        if (result.intent && (result.status === "accepted" || result.status === "consumed"))
            advance(db, result.intent);
        return { handled: true, gate: `native_queue_${result.status}` };
    }
    catch {
        return selected ? blocked : fallback;
    }
    finally {
        connection?.close();
        slots.delete(db);
    }
}
