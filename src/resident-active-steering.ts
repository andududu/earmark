import { createHash, randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import type { ResidentStore, ResidentProfile, ResidentRequest } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { isResidentOwnerRequest } from "./resident-wake-work.js";
import { residentInputState, activeSteerClaimFingerprint, activeSteerBindingFingerprint, ACTIVE_STEER_CLAIM_SELECT, assertActiveSteerSchema, ACTIVE_STEER_PENDING_WHERE, activeSteerEvidenceValid } from "./resident-input-state.js";
import { acceptanceSubjectKey, lookupNativeAcceptance, type NativeAcceptanceSubject } from "./native-runtime-acceptance.js";
import type { SteeringCheckpoint } from "./resident-steering.js";
import { ensureReliabilitySchema } from "./resident-reliability.js";
export const ACTIVE_STEER_CONTRACT = Object.freeze({ contract: "resident-active-steer", version: "1",
    settingsSha256: createHash("sha256").update('text-only;expectedTurnId;one-in-flight;no-retry;canonical-readback;no-approval-or-queue').digest('hex') });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
export interface ActiveSteerBinding {
    machine: string;
    sessionUuid: string;
    launchId: number;
    nativePid: number;
    nativeStartedAt: number;
    peerPid: number;
    peerStartedAt: number;
    socketDev: string;
    socketIno: string;
    subjectKey: string;
    transcriptFile: string;
    transcriptDev: number;
    transcriptIno: number;
}
export interface ActiveSteerSnapshot {
    peerVerified: boolean;
    binding: ActiveSteerBinding;
    threadId: string;
    activeTurnId: string | null;
    observedAt: number;
    turnState?: "active" | "complete" | "unknown";
}
export interface ActiveSteerParams {
    threadId: string;
    expectedTurnId: string;
    clientUserMessageId: string;
    input: readonly {
        type: "text";
        text: string;
    }[];
}
export interface ActiveSteerReadback {
    kind: "canonical-user";
    bindingKey: string;
    threadId: string;
    turnId: string;
    clientUserMessageId: string;
    textSha256: string;
    at: number;
}
export interface ActiveSteerTransport {
    snapshot(): ActiveSteerSnapshot;
    checkpoint(): SteeringCheckpoint;
    steer(params: Readonly<ActiveSteerParams>, beforeWrite: () => boolean): Promise<unknown>;
    readback(intent: Readonly<ActiveSteerIntent>): Promise<ActiveSteerReadback | null>;
}
export class ActiveSteerRejected extends Error {
    constructor(readonly reason: "turn_mismatch" | "no_active_turn" | "local_not_written") { super("Steering was definitively not applied"); }
}
export type ActiveSteerState = "reserved" | "submitting" | "accepted" | "uncertain" | "rejected" | "observed";
export interface ActiveSteerIntent {
    id: string;
    requestId: number;
    revision: string;
    binding: ActiveSteerBinding;
    bindingKey: string;
    expectedTurnId: string;
    clientUserMessageId: string;
    textSha256: string;
    createdAt: number;
    state: ActiveSteerState;
    reason: string | null;
    canonicalUserAt: number | null;
    checkpoint: SteeringCheckpoint;
}
export interface ActiveSteerContext {
    db: DB;
    store: ResidentStore;
    transport: ActiveSteerTransport;
    subject: NativeAcceptanceSubject;
    clock?: () => number;
    _testTimeoutMs?: number;
}
export const activeSteerBindingKey = (b: ActiveSteerBinding) => activeSteerBindingFingerprint(b);
const bindingKey = activeSteerBindingKey;
const scopeKey = (b: ActiveSteerBinding) => sha(JSON.stringify([b.machine, b.sessionUuid, b.launchId]));
function validBinding(b: ActiveSteerBinding): boolean {
    return !!b && typeof b.machine === "string" && UUID.test(b.sessionUuid) && [b.launchId, b.nativePid, b.peerPid].every(n => Number.isSafeInteger(n) && n > 0) &&
        [b.nativeStartedAt, b.peerStartedAt].every(n => Number.isSafeInteger(n) && n > 0) && /^\d+$/.test(b.socketDev) && /^\d+$/.test(b.socketIno) && HASH.test(b.subjectKey) &&
        typeof b.transcriptFile === 'string' && b.transcriptFile.endsWith(b.sessionUuid + '.jsonl') && [b.transcriptDev, b.transcriptIno].every(n => Number.isSafeInteger(n) && n >= 0);
}
export const activeSteerText = (text: string, clientId: string, ref: {
    requestId: number;
    revision: string;
}) => `[Earmark owner follow-up: saved request #${ref.requestId}, revision ${ref.revision}. ` +
    `Use the normal resident progress/reply helper for this exact request and its fixed destination. Owner text follows.]\n\n${text}\n\n[earmark-native-queue:${clientId}]`;
function validCheckpoint(cp: SteeringCheckpoint, b: ActiveSteerBinding): boolean {
    return !!cp && !Array.isArray(cp) && JSON.stringify(cp).length <= 16384 && Object.keys(cp).every(k => ['file', 'dev', 'ino', 'offset', 'cursor', 'skipping', 'nativeSince'].includes(k)) &&
        cp.file === b.transcriptFile && cp.dev === b.transcriptDev && cp.ino === b.transcriptIno &&
        [cp.offset, cp.cursor].every(n => Number.isSafeInteger(n) && n >= 0) && cp.cursor === cp.offset && cp.skipping === false;
}
export function ensureActiveSteerSchema(db: DB): void {
    ensureReliabilitySchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS resident_active_steers(
    id TEXT PRIMARY KEY,request_id INTEGER NOT NULL,revision TEXT NOT NULL,binding_key TEXT NOT NULL,
    binding_json TEXT NOT NULL,scope_key TEXT NOT NULL,checkpoint_json TEXT NOT NULL,turn_id TEXT NOT NULL,client_id TEXT NOT NULL UNIQUE,text_sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT,canonical_user_at INTEGER,
    UNIQUE(request_id,revision));
    CREATE UNIQUE INDEX IF NOT EXISTS resident_active_steer_inflight ON resident_active_steers(scope_key)
    WHERE state IN ('reserved','submitting','accepted','uncertain');`);
}
function decode(row: any): ActiveSteerIntent | null {
    if (!row)
        return null;
    if (typeof row.binding_json !== 'string' || row.binding_json.length > 16384 || typeof row.checkpoint_json !== 'string' || row.checkpoint_json.length > 16384)
        throw Error('Active steering state unavailable');
    const binding = JSON.parse(row.binding_json), checkpoint = JSON.parse(row.checkpoint_json);
    if (!validBinding(binding) || bindingKey(binding) !== row.binding_key || scopeKey(binding) !== row.scope_key || !UUID.test(row.id) || row.id !== row.client_id ||
        !HASH.test(row.revision) || !HASH.test(row.text_sha256) || !activeSteerEvidenceValid(row) ||
        !Number.isSafeInteger(row.request_id) || row.request_id < 1 || typeof row.turn_id !== 'string' || !row.turn_id || row.turn_id.length > 200 ||
        !validCheckpoint(checkpoint, binding))
        throw Error("Active steering state unavailable");
    return { id: row.id, requestId: row.request_id, revision: row.revision, binding, bindingKey: row.binding_key,
        expectedTurnId: row.turn_id, clientUserMessageId: row.client_id, textSha256: row.text_sha256, createdAt: row.created_at,
        state: row.state, reason: row.reason, canonicalUserAt: row.canonical_user_at, checkpoint };
}
export function readActiveSteer(db: DB, id: string): ActiveSteerIntent | null {
    return decode(db.prepare(ACTIVE_STEER_CLAIM_SELECT + " WHERE id=?").get(id));
}
export function activeSteerForRequest(db: DB, id: number, revision: string): ActiveSteerIntent | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_active_steers'").get())
        return null;
    return decode(db.prepare(ACTIVE_STEER_CLAIM_SELECT + " WHERE request_id=? AND revision=?").get(id, revision));
}
export function pendingActiveSteer(db: DB, p: ResidentProfile): ActiveSteerIntent | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_active_steers'").get() || !p.session_uuid || !p.launch_id)
        return null;
    assertActiveSteerSchema(db);
    const key = sha(JSON.stringify([p.machine, p.session_uuid, p.launch_id]));
    const rows = db.prepare(ACTIVE_STEER_CLAIM_SELECT + " WHERE " + ACTIVE_STEER_PENDING_WHERE + " LIMIT 51").all();
    if (rows.length > 50)
        throw Error('Active steering scope budget exhausted');
    const matches = rows.map(decode).filter(v => v && scopeKey(v.binding) === key);
    if (matches.length > 1)
        throw Error('Ambiguous active steering scope');
    return matches[0] ?? null;
}
export function activeSteerBlocksRequest(db: DB, requestId: number, revision: string): boolean {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_active_steers'").get())
        return false;
    try {
        const r = decode(db.prepare(ACTIVE_STEER_CLAIM_SELECT + " WHERE request_id=? AND revision=?").get(requestId, revision));
        return !!r && r.state !== "rejected";
    }
    catch {
        return true;
    }
}
function owner(ctx: Pick<ActiveSteerContext, 'db' | 'store'>, v: ActiveSteerIntent, pending: boolean): ResidentRequest | null {
    const p = ctx.store.getProfile(), r = ctx.store.request(v.requestId);
    return p.harness === "codex" && p.machine === v.binding.machine && p.session_uuid === v.binding.sessionUuid && p.launch_id === v.binding.launchId &&
        (!pending || p.enabled && !p.runtime_wake_uncertain && !p.launch_bind_nonce_hash) && r && (!pending || r.status === "pending") && isResidentOwnerRequest(r, p) && residentRequestRevision(r) === v.revision && sha(activeSteerText(r.body, v.clientUserMessageId, { requestId: v.requestId, revision: v.revision })) === v.textSha256 ? r : null;
}
function qualified(ctx: ActiveSteerContext): boolean {
    const s = ctx.subject;
    return s.harness === "codex" && s.operation === "active-steer" && Object.entries(ACTIVE_STEER_CONTRACT).every(([k, v]) => (s.adapter as any)[k] === v) &&
        lookupNativeAcceptance(ctx.db, s).outcome === "passed";
}
function fence(ctx: ActiveSteerContext, v: ActiveSteerIntent, now: number, active: boolean): boolean {
    try {
        if (active) {
            const claim = { id: v.id, request_id: v.requestId, revision: v.revision, binding_key: v.bindingKey, binding_json: JSON.stringify(v.binding), scope_key: scopeKey(v.binding),
                checkpoint_json: JSON.stringify(v.checkpoint), turn_id: v.expectedTurnId, client_id: v.clientUserMessageId, text_sha256: v.textSha256, created_at: v.createdAt, state: v.state, reason: v.reason, canonical_user_at: v.canonicalUserAt };
            const held = residentInputState(ctx.db, { id: v.id, fingerprint: activeSteerClaimFingerprint(claim) });
            if (held.steering || held.legacyWake || held.pairPending || held.pairSelected || held.pairConflict || held.voice || held.lifecycle || held.conflictingPending)
                return false;
        }
        const s = ctx.transport.snapshot();
        return qualified(ctx) && s.peerVerified === true && validBinding(s.binding) && bindingKey(s.binding) === v.bindingKey &&
            s.binding.subjectKey === acceptanceSubjectKey(ctx.subject) && s.binding.machine === ctx.subject.machine && s.threadId === v.binding.sessionUuid &&
            Number.isSafeInteger(s.observedAt) && s.observedAt <= now && now - s.observedAt <= 2000 &&
            (!active || s.activeTurnId === v.expectedTurnId) && !!owner(ctx, v, active);
    }
    catch {
        return false;
    }
}
function transition(ctx: Pick<ActiveSteerContext, 'db' | 'store'>, v: ActiveSteerIntent, state: ActiveSteerState, reason: string | null = null, at: number | null = null): ActiveSteerIntent {
    if (v.state === 'observed' || v.state === 'rejected')
        return readActiveSteer(ctx.db, v.id)!;
    return ctx.db.transaction(() => {
        const changed = ctx.db.prepare(`UPDATE resident_active_steers SET state=?,reason=?,canonical_user_at=?
      WHERE id=? AND state=? AND binding_key=? AND client_id=?`).run(state, reason, at, v.id, v.state, v.bindingKey, v.clientUserMessageId).changes;
        if (changed)
            ctx.db.prepare(`UPDATE resident_dispatch_receipts SET native_state=?,native_at=COALESCE(native_at,?),fault=? WHERE id=? AND binding_sha256=?`)
                .run(state === 'observed' ? 'consumed' : state === 'rejected' ? 'cancelled' : state === 'uncertain' ? 'held' : state, at, reason, v.id, v.bindingKey);
        return readActiveSteer(ctx.db, v.id)!;
    }).immediate();
}
const freeze = <T>(value: T): Readonly<T> => { if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
} return value; };
async function bounded<T>(ctx: ActiveSteerContext, work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(Error('Steering outcome unknown')), ctx._testTimeoutMs ?? 8000); })]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
export async function submitActiveSteer(ctx: ActiveSteerContext, input: {
    enabled?: boolean;
    requestId: number;
    revision: string;
    binding: ActiveSteerBinding;
    expectedTurnId: string;
}, now = (ctx.clock ?? Date.now)()) {
    if (input.enabled !== true)
        return { status: "disabled" as const };
    if (!qualified(ctx))
        return { status: "unqualified" as const };
    if (!validBinding(input.binding) || !HASH.test(input.revision) || !Number.isSafeInteger(input.requestId) || input.requestId < 1 ||
        typeof input.expectedTurnId !== "string" || !input.expectedTurnId || input.expectedTurnId.length > 200 || !Number.isSafeInteger(now) || now < 0)
        return { status: "blocked" as const };
    const reserved = ctx.db.transaction(() => {
        const old = decode(ctx.db.prepare(ACTIVE_STEER_CLAIM_SELECT + " WHERE request_id=? AND revision=?").get(input.requestId, input.revision));
        if (old)
            return owner(ctx, old, false) && bindingKey(input.binding) === old.bindingKey ? { intent: old, created: false } : null;
        const p = ctx.store.getProfile(), r = ctx.store.request(input.requestId);
        const held = residentInputState(ctx.db);
        if (!r || r.status !== "pending" || !isResidentOwnerRequest(r, p) || residentRequestRevision(r) !== input.revision || r.attachments.length ||
            !r.body.trim() || r.body.length > 16000 || held.conflictingPending || held.legacyWake || held.steering || held.pairPending || held.pairSelected || held.lifecycle || held.voice)
            return null;
        const clientUserMessageId = randomUUID(), checkpoint = ctx.transport.checkpoint();
        if (!validCheckpoint(checkpoint, input.binding))
            return null;
        const v: ActiveSteerIntent = { id: clientUserMessageId, requestId: r.id, revision: input.revision, binding: structuredClone(input.binding), bindingKey: bindingKey(input.binding), checkpoint,
            expectedTurnId: input.expectedTurnId, clientUserMessageId, textSha256: sha(activeSteerText(r.body, clientUserMessageId, { requestId: r.id, revision: input.revision })), createdAt: now, state: "reserved", reason: null, canonicalUserAt: null };
        if (!fence(ctx, v, now, true) || pendingActiveSteer(ctx.db, p))
            return null;
        ctx.db.prepare(`INSERT INTO resident_active_steers VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`)
            .run(v.id, v.requestId, v.revision, v.bindingKey, JSON.stringify(v.binding), scopeKey(v.binding), JSON.stringify(v.checkpoint), v.expectedTurnId, v.clientUserMessageId, v.textSha256, v.createdAt, v.state);
        ctx.db.prepare(`INSERT INTO resident_dispatch_receipts(id,session_uuid,launch_id,machine,created_at,prompt_sha256,checkpoint_json,native_state,binding_sha256,native_pid)
      VALUES(?,?,?,?,?,?,?,'reserved',?,?)`).run(v.id, v.binding.sessionUuid, v.binding.launchId, v.binding.machine, v.createdAt, v.textSha256, JSON.stringify(v.checkpoint), v.bindingKey, v.binding.nativePid);
        ctx.db.prepare("INSERT INTO resident_dispatch_work VALUES(?,'owner',?,?,?)").run(v.id, r.id, v.revision, Date.parse(r.created_at));
        return { intent: v, created: true };
    }).immediate();
    if (!reserved)
        return { status: "blocked" as const };
    if (!reserved.created)
        return { status: reserved.intent.state, intent: reserved.intent };
    let v = transition(ctx, reserved.intent, "submitting");
    if (v.state !== "submitting")
        return { status: v.state, intent: v };
    const r = owner(ctx, v, true);
    if (!r || !fence(ctx, v, now, true))
        return { status: "rejected" as const, intent: transition(ctx, v, "rejected", "local_not_written") };
    const params = freeze<ActiveSteerParams>({ threadId: v.binding.sessionUuid, expectedTurnId: v.expectedTurnId,
        clientUserMessageId: v.clientUserMessageId, input: [{ type: "text", text: activeSteerText(r.body, v.clientUserMessageId, { requestId: v.requestId, revision: v.revision }) }] });
    let writeFenced = false;
    try {
        const response = await bounded(ctx, ctx.transport.steer(params, () => {
            const current = readActiveSteer(ctx.db, v.id);
            if (writeFenced || !current || current.state !== "submitting" || !fence(ctx, current, (ctx.clock ?? Date.now)(), true))
                return false;
            writeFenced = true;
            return true;
        }));
        const good = writeFenced && fence(ctx, v, (ctx.clock ?? Date.now)(), false) && response && typeof response === 'object' && Object.keys(response).length === 1 && (response as any).turnId === v.expectedTurnId;
        v = transition(ctx, v, good ? "accepted" : "uncertain", good ? null : "unconfirmed_response");
    }
    catch (error) {
        const rejected = error instanceof ActiveSteerRejected && ["turn_mismatch", "no_active_turn", "local_not_written"].includes(error.reason);
        v = transition(ctx, v, rejected ? "rejected" : "uncertain", rejected ? error.reason : "unknown_send_outcome");
    }
    return { status: v.state, intent: v, model_read: false };
}
export function settleActiveSteerReceipt(ctx: Pick<ActiveSteerContext, 'db' | 'store'>, id: string, now = Date.now()) {
    const v = readActiveSteer(ctx.db, id);
    if (!v)
        return null;
    if (v.state === 'observed' || v.state === 'rejected')
        return v;
    const receipt = ctx.db.prepare("SELECT native_at,read_at,handled_at,prompt_sha256,binding_sha256 FROM resident_dispatch_receipts WHERE id=?").get(id) as {
        native_at: number | null;
        read_at: number | null;
        handled_at: number | null;
        prompt_sha256: string;
        binding_sha256: string;
    } | undefined;
    if (receipt && owner(ctx, v, false) && Number.isSafeInteger(receipt.native_at) && receipt.native_at! >= v.createdAt && receipt.native_at! <= now + 5000 &&
        (Number.isSafeInteger(receipt.read_at) && receipt.read_at! >= 0 || Number.isSafeInteger(receipt.handled_at) && receipt.handled_at! >= 0) &&
        receipt.prompt_sha256 === v.textSha256 && receipt.binding_sha256 === v.bindingKey)
        return transition(ctx, v, 'observed', null, receipt.native_at);
    return v;
}
export async function reconcileActiveSteer(ctx: ActiveSteerContext, id: string, now = (ctx.clock ?? Date.now)()) {
    const v = settleActiveSteerReceipt(ctx, id, now);
    if (!v || v.state === 'observed' || v.state === 'rejected')
        return v;
    if (!fence(ctx, v, now, false))
        return v;
    let proof: ActiveSteerReadback | null;
    try {
        proof = await bounded(ctx, ctx.transport.readback(freeze(structuredClone(v))));
    }
    catch {
        return v;
    }
    const after = (ctx.clock ?? Date.now)(), current = readActiveSteer(ctx.db, id);
    if (!current || !fence(ctx, current, after, false))
        return current;
    if (proof?.kind === 'canonical-user' && proof.bindingKey === current.bindingKey && proof.threadId === current.binding.sessionUuid &&
        proof.turnId === current.expectedTurnId && proof.clientUserMessageId === current.clientUserMessageId && proof.textSha256 === current.textSha256 &&
        Number.isSafeInteger(proof.at) && proof.at >= current.createdAt && proof.at <= after + 5000)
        return transition(ctx, current, 'observed', null, proof.at);
    return current;
}
