import { createHash, randomUUID } from "node:crypto";
import { speechModeBusy } from "./resident-speech-lease-state.js";
import type { DB } from "./db.js";
export type VoicePhase = "preparing" | "active" | "ending" | "needs_reconcile" | "closed";
export interface VoiceBinding {
    sessionUuid: string;
    nativePid: number;
    processStartedAt: number;
    residentGeneration: string;
}
export interface VoiceFence {
    callId: string;
    generation: number;
    binding: VoiceBinding;
}
export interface ResidentVoiceAdapter {
    readonly available: boolean;
    readonly unavailableReason?: string;
    start(input: VoiceFence & {
        sdp: string;
    }): Promise<{
        sdp: string;
        nativeId: string;
    }>;
    stop(input: VoiceFence & {
        nativeId: string | null;
    }): Promise<"closed" | "unknown">;
    inspect(input: VoiceFence & {
        nativeId: string | null;
    }): Promise<"closed" | "live" | "ready" | "unknown">;
}
export const unavailableVoiceAdapter: ResidentVoiceAdapter = {
    available: false, unavailableReason: "Calling isn’t available for this Resident session yet.",
    start: async () => { throw Error("Voice unavailable"); }, stop: async () => "unknown", inspect: async () => "unknown",
};
export class VoiceError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 429 | 503 = 409) { super(message); }
}
export const voiceHash = (value: string) => createHash("sha256").update(value).digest("hex");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function voiceUuid(value: unknown): asserts value is string { if (typeof value !== "string" || !UUID.test(value))
    throw new VoiceError("A UUID is required.", 400); }
export function voiceLabel(value: unknown): asserts value is string { if (typeof value !== "string" || !value.trim() || value.length > 64 || /[\x00-\x1f\x7f]/.test(value))
    throw new VoiceError("Use a short device label.", 400); }
export function validateVoiceOffer(sdp: unknown): asserts sdp is string {
    if (typeof sdp !== "string" || Buffer.byteLength(sdp) > 16384 || !sdp.startsWith("v=0\r\n") || /[^\x09\x0a\x0d\x20-\x7e]/.test(sdp))
        throw new VoiceError("Invalid audio SDP.", 400);
    const lines = sdp.split(/\r?\n/), media = lines.filter(l => l.startsWith("m="));
    if (lines.length > 256 || lines.some(l => l.length > 1024) || media.filter(l => /^m=audio \d+ UDP\/TLS\/RTP\/SAVPF [\d ]+$/.test(l)).length !== 1 || media.length > 2 || media.filter(l => l.startsWith("m=audio ")).length !== 1 || media.some(l => !/^m=audio /.test(l) && !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(l)) || !lines.some(l => /^a=fingerprint:sha-256 ([A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/.test(l)) || !lines.some(l => /^a=ice-ufrag:[A-Za-z0-9+/]{4,256}$/.test(l)) || !lines.some(l => /^a=ice-pwd:[A-Za-z0-9+/]{22,256}$/.test(l)))
        throw new VoiceError("Offer must contain one secured audio stream.", 400);
}
interface CallRow {
    id: string;
    generation: number;
    principal: string;
    client_id: string;
    label: string;
    binding_json: string;
    phase: VoicePhase;
    expires: number;
    connect_deadline: number;
    heartbeat_sequence: number;
    muted: number;
    native_id: string | null;
    start_attempted: number;
    stop_attempted: number;
    stop_native_id: string | null;
    offer_hash: string | null;
    reason: string | null;
    revision: number;
}
interface Receipt {
    digest: string;
    response: string | null;
}
export interface VoiceReservation {
    callId: string;
    generation: number;
    leaseExpiresAt: number;
    heartbeatMs: number;
}
export class ResidentVoiceController {
    readonly heartbeatMs = 5000;
    readonly leaseMs = 20000;
    readonly connectMs = 30000;
    private starts = new Map<string, Promise<unknown>>();
    private ends = new Map<string, Promise<void>>();
    private timer: ReturnType<typeof setInterval> | undefined;
    constructor(readonly db: DB, readonly adapter: ResidentVoiceAdapter, readonly binding: () => VoiceBinding | null, readonly now: () => number = Date.now, readonly rpcTimeoutMs = 10000, readonly principalValid: (principal: string) => boolean = () => true) {
        db.exec(`CREATE TABLE IF NOT EXISTS resident_voice_calls (
      id TEXT PRIMARY KEY,generation INTEGER NOT NULL UNIQUE,principal TEXT NOT NULL,client_id TEXT NOT NULL,label TEXT NOT NULL,
      binding_json TEXT NOT NULL,phase TEXT NOT NULL,expires INTEGER NOT NULL,connect_deadline INTEGER NOT NULL,
      heartbeat_sequence INTEGER NOT NULL DEFAULT -1,muted INTEGER NOT NULL DEFAULT 0,native_id TEXT,
      start_attempted INTEGER NOT NULL DEFAULT 0,stop_attempted INTEGER NOT NULL DEFAULT 0,stop_native_id TEXT,offer_hash TEXT,reason TEXT,revision INTEGER NOT NULL DEFAULT 1);
      CREATE UNIQUE INDEX IF NOT EXISTS resident_voice_exclusive ON resident_voice_calls((1)) WHERE phase!='closed';
      CREATE TABLE IF NOT EXISTS resident_voice_receipts (principal TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,response TEXT,PRIMARY KEY(principal,request_id));
      CREATE TABLE IF NOT EXISTS resident_voice_sequence (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO resident_voice_sequence(id,revision) VALUES (1,0);
      CREATE TRIGGER IF NOT EXISTS resident_voice_insert_revision AFTER INSERT ON resident_voice_calls BEGIN UPDATE resident_voice_sequence SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS resident_voice_update_revision AFTER UPDATE ON resident_voice_calls BEGIN UPDATE resident_voice_sequence SET revision=revision+1 WHERE id=1; END;
      CREATE TABLE IF NOT EXISTS resident_voice_items (call_id TEXT NOT NULL,item_hash TEXT NOT NULL,PRIMARY KEY(call_id,item_hash));`);
    }
    private maintenance: (() => void)[] = [];
    onMaintenance(work: () => void) { this.maintenance.push(work); }
    private upkeep() { for (const work of this.maintenance) {
        try {
            work();
        }
        catch { }
    } }
    startMonitor() { if (!this.timer) {
        void this.recover().catch(() => { });
        this.timer = setInterval(() => { this.upkeep(); void this.tick().catch(() => { }); }, 1000);
        this.timer.unref();
    } }
    dispose() { if (this.timer)
        clearInterval(this.timer); this.timer = undefined; }
    private row(id: string) { return this.db.prepare("SELECT * FROM resident_voice_calls WHERE id=?").get(id) as CallRow | undefined; }
    private live() { return this.db.prepare("SELECT * FROM resident_voice_calls WHERE phase!='closed'").get() as CallRow | undefined; }
    private fence(r: CallRow): VoiceFence { return { callId: r.id, generation: r.generation, binding: JSON.parse(r.binding_json) }; }
    private sameBinding(r: CallRow) { const current = this.binding(); return current !== null && JSON.stringify(current) === r.binding_json; }
    private update(id: string, phase: VoicePhase, reason: string | null = null) { this.db.prepare("UPDATE resident_voice_calls SET phase=?,reason=?,revision=revision+1 WHERE id=? AND phase!='closed'").run(phase, reason, id); }
    private close(id: string) { this.update(id, "closed"); }
    private receipt(principal: string, requestId: string, payload: unknown): Receipt | undefined {
        voiceUuid(requestId);
        const digest = voiceHash(JSON.stringify(payload, Object.keys(payload as object).sort()));
        const r = this.db.prepare("SELECT digest,response FROM resident_voice_receipts WHERE principal=? AND request_id=?").get(principal, requestId) as Receipt | undefined;
        if (r && r.digest !== digest)
            throw new VoiceError("Request ID was already used with different input.");
        return r;
    }
    private saveReceipt(principal: string, requestId: string, payload: unknown, response: unknown) { this.db.prepare("INSERT INTO resident_voice_receipts(principal,request_id,digest,response) VALUES (?,?,?,?)").run(principal, requestId, voiceHash(JSON.stringify(payload, Object.keys(payload as object).sort())), JSON.stringify(response)); }
    private reserve(principal: string, clientId: string, label: string): VoiceReservation {
        if (!this.adapter.available)
            throw new VoiceError(this.adapter.unavailableReason ?? "Voice unavailable.", 503);
        const binding = this.binding();
        if (!binding)
            throw new VoiceError("Resident is paused or its exact native identity is unavailable.", 503);
        if (this.live())
            throw new VoiceError("A call already owns Resident audio. End or explicitly switch it first.");
        if (speechModeBusy(this.db, this.now()))
            throw new VoiceError("Call Resident is in use from a browser speech session. End that first.");
        const id = randomUUID(), generation = Number((this.db.prepare("SELECT COALESCE(MAX(generation),0)+1 n FROM resident_voice_calls").get() as {
            n: number;
        }).n), now = this.now();
        this.db.prepare("INSERT INTO resident_voice_calls(id,generation,principal,client_id,label,binding_json,phase,expires,connect_deadline) VALUES (?,?,?,?,?,?,'preparing',?,?)").run(id, generation, principal, clientId, label, JSON.stringify(binding), now + this.leaseMs, now + this.connectMs);
        return { callId: id, generation, leaseExpiresAt: now + this.leaseMs, heartbeatMs: this.heartbeatMs };
    }
    create(principal: string, b: {
        requestId: string;
        clientInstanceId: string;
        requestedDeviceLabel: string;
    }) {
        voiceUuid(b.clientInstanceId);
        voiceLabel(b.requestedDeviceLabel);
        return this.db.transaction(() => {
            const prior = this.receipt(principal, b.requestId, { op: "create", ...b });
            if (prior)
                return JSON.parse(prior.response!);
            const response = this.reserve(principal, b.clientInstanceId, b.requestedDeviceLabel);
            this.saveReceipt(principal, b.requestId, { op: "create", ...b }, response);
            return response;
        }).immediate();
    }
    status(principal: string) {
        const r = this.live(), binding = this.adapter.available ? this.binding() : null;
        return {
            supported: this.adapter.available && !!binding, unavailableReason: !this.adapter.available ? this.adapter.unavailableReason : !binding ? "Resident is paused or its exact native identity is unavailable." : null,
            residentGeneration: binding?.residentGeneration ?? null, phase: r?.phase ?? "idle", callId: r?.id ?? null, generation: r?.generation ?? null,
            ownerDeviceLabel: r?.label ?? null, clientInstanceId: r?.principal === principal ? r.client_id : null, leaseExpiresAt: r?.expires ?? null,
            muted: !!r?.muted, revision: (this.db.prepare("SELECT revision FROM resident_voice_sequence WHERE id=1").get() as {
                revision: number;
            }).revision, heartbeatMs: this.heartbeatMs,
        };
    }
    private owned(principal: string, id: string, generation: number, clientId: string, allowClosed = false) { const r = this.row(id); if (!r)
        throw new VoiceError("Unknown call.", 404); if (r.principal !== principal || r.client_id !== clientId)
        throw new VoiceError("This browser session does not own the call.", 403); if (r.generation !== generation)
        throw new VoiceError("Stale call generation."); if (!allowClosed && (r.phase === "closed" || r.phase === "ending" || r.phase === "needs_reconcile"))
        throw new VoiceError("Call is no longer available."); return r; }
    private requireLiveBinding(r: CallRow) { if (!this.adapter.available || !this.principalValid(r.principal) || r.expires <= this.now() || (r.phase === "preparing" && r.connect_deadline <= this.now()) || !this.sameBinding(r)) {
        void this.endRow(r);
        throw new VoiceError("Call expired or Resident identity changed.");
    } }
    private async bounded<T>(p: Promise<T>): Promise<T> { let t: ReturnType<typeof setTimeout>; try {
        return await Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(Error("uncertain")), this.rpcTimeoutMs); })]);
    }
    finally {
        clearTimeout(t!);
    } }
    async offer(principal: string, id: string, b: {
        generation: number;
        clientInstanceId: string;
        sdp: string;
    }) {
        validateVoiceOffer(b.sdp);
        const r = this.owned(principal, id, b.generation, b.clientInstanceId);
        this.requireLiveBinding(r);
        if (r.start_attempted)
            throw new VoiceError("Offer was already submitted; an uncertain negotiation must be ended, never replayed.");
        const changed = this.db.prepare("UPDATE resident_voice_calls SET start_attempted=1,offer_hash=?,revision=revision+1 WHERE id=? AND phase='preparing' AND start_attempted=0").run(voiceHash(b.sdp), id).changes;
        if (!changed)
            throw new VoiceError("Call negotiation is no longer available.");
        const start = Promise.resolve().then(() => this.adapter.start({ ...this.fence(r), sdp: b.sdp }));
        this.starts.set(id, start);
        void start.then(async (result) => { const current = this.row(id); if (!current)
            return; this.db.prepare("UPDATE resident_voice_calls SET native_id=? WHERE id=?").run(result.nativeId, id); if (current.phase !== "preparing" && current.phase !== "active") {
            this.starts.delete(id);
            await this.endRow(this.row(id)!);
        } }, () => { }).finally(() => this.starts.delete(id)).catch(() => { });
        try {
            const result = await this.bounded(start), current = this.row(id)!;
            if (current.phase !== "preparing" || !this.principalValid(current.principal) || !this.sameBinding(current) || current.expires <= this.now() || current.connect_deadline <= this.now()) {
                await this.endRow(current);
                throw new VoiceError("Call was cancelled or identity changed during negotiation.");
            }
            this.db.prepare("UPDATE resident_voice_calls SET native_id=?,revision=revision+1 WHERE id=? AND phase='preparing'").run(result.nativeId, id);
            return { sdp: result.sdp };
        }
        catch {
            this.update(id, "needs_reconcile", "Native start is uncertain; closure must be verified.");
            void this.endRow(this.row(id)!);
            throw new VoiceError("Native start did not complete safely. The call is held until closure is verified.", 503);
        }
    }
    async ready(principal: string, id: string, b: {
        generation: number;
        clientInstanceId: string;
    }) {
        const r = this.owned(principal, id, b.generation, b.clientInstanceId);
        this.requireLiveBinding(r);
        if (r.phase === "active")
            return { ready: true };
        if (!r.native_id)
            throw new VoiceError("Apply the negotiated answer before reporting media readiness.");
        let state: Awaited<ReturnType<ResidentVoiceAdapter["inspect"]>>;
        try {
            state = await this.bounded(this.adapter.inspect({ ...this.fence(r), nativeId: r.native_id }));
        }
        catch {
            return { ready: false };
        }
        const current = this.owned(principal, id, b.generation, b.clientInstanceId);
        this.requireLiveBinding(current);
        if (current.native_id !== r.native_id)
            throw new VoiceError("Native call identity changed during readiness check.");
        if (state !== "ready")
            return { ready: false };
        this.db.prepare("UPDATE resident_voice_calls SET phase='active',revision=revision+1 WHERE id=? AND phase='preparing'").run(id);
        return { ready: true };
    }
    heartbeat(principal: string, id: string, b: {
        generation: number;
        clientInstanceId: string;
        sequence: number;
    }) { const r = this.owned(principal, id, b.generation, b.clientInstanceId); this.requireLiveBinding(r); if (!Number.isSafeInteger(b.sequence) || b.sequence <= r.heartbeat_sequence)
        throw new VoiceError("Stale heartbeat."); const expires = this.now() + this.leaseMs; this.db.prepare("UPDATE resident_voice_calls SET expires=?,heartbeat_sequence=?,revision=revision+1 WHERE id=?").run(expires, b.sequence, id); return { leaseExpiresAt: expires }; }
    mute(principal: string, id: string, b: {
        generation: number;
        clientInstanceId: string;
        muted: boolean;
    }) { const r = this.owned(principal, id, b.generation, b.clientInstanceId); this.requireLiveBinding(r); if (typeof b.muted !== "boolean")
        throw new VoiceError("muted must be boolean.", 400); this.db.prepare("UPDATE resident_voice_calls SET muted=?,revision=revision+1 WHERE id=?").run(Number(b.muted), id); return { muted: b.muted }; }
    private endRow(r: CallRow): Promise<void> { const previous = this.ends.get(r.id); if (previous)
        return previous; const p = this.performEnd(r).finally(() => this.ends.delete(r.id)); this.ends.set(r.id, p); return p; }
    private async performEnd(r: CallRow) {
        r = this.row(r.id)!;
        if (r.phase === "closed")
            return;
        this.update(r.id, "ending");
        if (!r.start_attempted) {
            this.close(r.id);
            return;
        }
        if (r.stop_attempted && r.stop_native_id === r.native_id) {
            await this.reconcile(r);
            return;
        }
        const claimed = this.db.prepare("UPDATE resident_voice_calls SET stop_attempted=1,stop_native_id=? WHERE id=? AND (stop_attempted=0 OR stop_native_id IS NOT native_id) AND phase!='closed'").run(r.native_id, r.id).changes;
        if (!claimed)
            return;
        try {
            const outcome = await this.bounded(this.adapter.stop({ ...this.fence(r), nativeId: r.native_id }));
            if (outcome === "closed") {
                this.close(r.id);
                return;
            }
        }
        catch { }
        this.update(r.id, "needs_reconcile", "Native stop is uncertain; closure must be verified.");
    }
    private async reconcile(r: CallRow) { try {
        const state = await this.bounded(this.adapter.inspect({ ...this.fence(r), nativeId: r.native_id }));
        if (state === "closed") {
            this.close(r.id);
            return;
        }
    }
    catch { } this.update(r.id, "needs_reconcile", "Native closure is unverified."); }
    async end(principal: string, id: string, b: {
        generation: number;
        clientInstanceId: string;
        requestId: string;
        reason: string;
    }) {
        if (typeof b.reason !== "string" || b.reason.length > 80)
            throw new VoiceError("Use a short end reason.", 400);
        const payload = { op: "end", id, ...b };
        const response = this.db.transaction(() => { const r = this.owned(principal, id, b.generation, b.clientInstanceId, true), prior = this.receipt(principal, b.requestId, payload); if (prior)
            return JSON.parse(prior.response!); const result = { callId: id, generation: r.generation, accepted: true }; this.saveReceipt(principal, b.requestId, payload, result); this.update(id, "ending"); return result; }).immediate();
        await this.endRow(this.row(id)!);
        return response;
    }
    async switch(principal: string, id: string, b: {
        generation: number;
        requestId: string;
        clientInstanceId: string;
        requestedDeviceLabel: string;
    }) {
        voiceUuid(b.clientInstanceId);
        voiceLabel(b.requestedDeviceLabel);
        const payload = { op: "switch", id, ...b };
        const result = this.db.transaction(() => {
            const prior = this.receipt(principal, b.requestId, payload);
            if (prior?.response)
                return { response: JSON.parse(prior.response) };
            const r = this.row(id);
            if (!r || r.generation !== b.generation)
                throw new VoiceError("Stale switch generation.");
            if (!prior) {
                if (r.phase === "closed")
                    throw new VoiceError("Call already ended; click Call Resident.");
                this.db.prepare("INSERT INTO resident_voice_receipts(principal,request_id,digest) VALUES (?,?,?)").run(principal, b.requestId, voiceHash(JSON.stringify(payload, Object.keys(payload as object).sort())));
            }
            return { row: r };
        }).immediate();
        if (result.response)
            return result.response;
        await this.endRow(result.row!);
        return this.db.transaction(() => {
            const prior = this.receipt(principal, b.requestId, payload)!;
            if (prior.response)
                return JSON.parse(prior.response);
            if ((this.db.prepare("SELECT MAX(generation) n FROM resident_voice_calls").get() as {
                n: number;
            }).n !== b.generation)
                throw new VoiceError("Another call was allocated after this switch request. Click again to switch that call.");
            if (this.row(id)?.phase !== "closed")
                throw new VoiceError("Previous native media closure is unverified. Switch is blocked.");
            const response = this.reserve(principal, b.clientInstanceId, b.requestedDeviceLabel);
            this.db.prepare("UPDATE resident_voice_receipts SET response=? WHERE principal=? AND request_id=?").run(JSON.stringify(response), principal, b.requestId);
            return response;
        }).immediate();
    }
    async recover() { const r = this.live(); if (r) {
        this.update(r.id, "needs_reconcile", "Hub restarted; closing prior media.");
        await this.endRow(r);
    } }
    async tick() { const r = this.live(); if (!r)
        return; if (r.phase === "needs_reconcile" || r.phase === "ending") {
        await this.endRow(r);
        return;
    } if (!this.adapter.available || !this.principalValid(r.principal) || r.expires <= this.now() || (r.phase === "preparing" && r.connect_deadline <= this.now()) || !this.sameBinding(r))
        await this.endRow(r); }
    acceptTranscript(fence: VoiceFence, itemId: string): boolean { const r = this.row(fence.callId); if (!r || r.phase !== "active" || r.generation !== fence.generation || r.binding_json !== JSON.stringify(fence.binding) || !this.sameBinding(r) || r.expires <= this.now() || typeof itemId !== "string" || !itemId || itemId.length > 512)
        return false; return !!this.db.prepare("INSERT OR IGNORE INTO resident_voice_items(call_id,item_hash) VALUES (?,?)").run(r.id, voiceHash(itemId)).changes; }
}
