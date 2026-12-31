import type { Hono } from "hono";
import type { DB } from "./db.js";
import { browserSessionExists, ownerBrowserSession } from "./browser-security.js";
import { readSpeechItemText, readSpeechTurn } from "./resident-speech-relay.js";
import { speakableText } from "./speakable.js";
import { residentRequestRevision } from "./resident-replies.js";
import { ResidentStore } from "./resident-store.js";
import { startProofMonitor } from "./resident-call-proof.js";
import { callLatencyReport } from "./resident-call-latency.js";
import type { CallRecorderHooks } from "./call-recorder.js";
import { CALL_AUDIO_CHANNELS, CALL_AUDIO_FORMAT, CALL_AUDIO_RATE, callAudioReadiness, streamCallAudio, type CallAudioKeySource, type CallAudioConfig, type CallAudioOutcome, type CallAudioProvider, type CallAudioStop } from "./resident-call-audio.js";
import type { LocalVoiceConfig } from "./resident-call-audio-local.js";
import { localSelection, providerForCall, type VoiceProvider } from "./call-voice-choice.js";
export { CALL_AUDIO_RATE, CALL_AUDIO_CHANNELS, CALL_AUDIO_FORMAT };
export const CALL_AUDIO_STREAM_FAILED = "call_audio_failed";
export const callAudioHeaders = () => ({
    "content-type": `audio/pcm;rate=${CALL_AUDIO_RATE};channels=${CALL_AUDIO_CHANNELS};format=${CALL_AUDIO_FORMAT}`,
    "x-earmark-audio-rate": String(CALL_AUDIO_RATE),
    "x-earmark-audio-channels": String(CALL_AUDIO_CHANNELS),
    "x-earmark-audio-format": CALL_AUDIO_FORMAT,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
});
export interface CallAudioApiOptions {
    fallbackAllowed?: () => boolean;
    config?: () => CallAudioConfig | null;
    provider?: CallAudioProvider;
    now?: () => number;
    proofIntervalMs?: number;
    firstByteMs?: number;
    totalMs?: number;
    keySource?: () => CallAudioKeySource;
    local?: {
        provider: CallAudioProvider;
        config: () => LocalVoiceConfig | null;
    };
    log?: (message: string) => void;
    recorder?: CallRecorderHooks;
}
export function ensureCallAudioSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_speech_audio (
    utterance_id TEXT NOT NULL, ledger_id INTEGER NOT NULL,
    requested_at INTEGER NOT NULL, first_byte_at INTEGER, completed_at INTEGER,
    bytes INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL, reason TEXT,
    provider_first_byte_at INTEGER, provider TEXT, fallback_reason TEXT,
    PRIMARY KEY(utterance_id,ledger_id));`);
    const columns = (db.prepare("PRAGMA table_info(resident_speech_audio)").all() as {
        name: string;
    }[]).map(c => c.name);
    if (!columns.includes("provider_first_byte_at"))
        db.exec("ALTER TABLE resident_speech_audio ADD COLUMN provider_first_byte_at INTEGER");
    if (!columns.includes("provider"))
        db.exec("ALTER TABLE resident_speech_audio ADD COLUMN provider TEXT");
    if (!columns.includes("fallback_reason"))
        db.exec("ALTER TABLE resident_speech_audio ADD COLUMN fallback_reason TEXT");
}
export function mountResidentCallAudio(app: Hono, db: DB, base: string, options: CallAudioApiOptions = {}): void {
    const now = options.now ?? Date.now;
    const active = new Map<string, Map<symbol, number>>();
    const MAX_PLAYBACKS_PER_LEASE = 2;
    const config = () => (options.config ? options.config() : null);
    app.post(base + "/speech/utterances/:id/audio", async (c) => {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Sign in to the owner dashboard to use Call Resident." }, 403);
        const body = await c.req.json().catch(() => null);
        const keys = ["clientInstanceId", "generation", "ledgerId", "speechFinalAt"];
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !keys.includes(k)) ||
            typeof body.clientInstanceId !== "string" || !Number.isSafeInteger(body.generation) || body.generation < 1 ||
            !Number.isSafeInteger(body.ledgerId) || body.ledgerId < 1 ||
            (body.speechFinalAt !== undefined && !Number.isSafeInteger(body.speechFinalAt)))
            return c.json({ error: "Supply the current client instance, generation and an item id." }, 400);
        const utteranceId = c.req.param("id") ?? "";
        const caller = { principal, clientInstanceId: body.clientInstanceId, generation: body.generation };
        let item: {
            kind: string;
            text: string;
        } | null = null;
        try {
            item = readSpeechItemText(db, utteranceId, body.ledgerId, caller, now());
        }
        catch {
            return c.json({ error: "That reply could not be verified." }, 503);
        }
        if (!item)
            return c.json({ error: "That reply is not available to speak." }, 404);
        let committedRevision: string | null = null;
        try {
            const link = db.prepare("SELECT request_id FROM resident_speech_utterances WHERE utterance_id=?")
                .get(utteranceId) as {
                request_id: number;
            } | undefined;
            const request = link ? new ResidentStore(db).request(link.request_id) : null;
            committedRevision = request ? residentRequestRevision(request) : null;
        }
        catch {
            committedRevision = null;
        }
        if (!committedRevision)
            return c.json({ error: "That reply could not be verified." }, 503);
        let chosen: VoiceProvider;
        let localConfig: LocalVoiceConfig | null = null;
        try {
            chosen = providerForCall(db, { clientInstanceId: body.clientInstanceId, generation: body.generation }, now());
            if (localSelection(chosen))
                localConfig = options.local?.config() ?? null;
        }
        catch {
            return c.json({ error: "The saved voice settings could not be read. Check them before playing audio.", reason: "voice_unavailable" }, 503);
        }
        if (localSelection(chosen) && !localConfig)
            return c.json({ error: "The selected local voice has no configured address. Restore its address, or ask your assistant to switch the call voice to ElevenLabs.", reason: "local_not_configured" }, 503);
        const keySource = options.keySource?.() ?? { kind: "file" as const };
        const ready = callAudioReadiness(config(), undefined, keySource);
        if (!ready.configured)
            return c.json({ error: ready.reason, audio: ready }, 503);
        if (!options.provider)
            return c.json({ error: "Call audio has no configured provider on this machine." }, 503);
        let used: VoiceProvider = "elevenlabs", fallbackReason: string | null = null;
        const slot = `${body.clientInstanceId}:${body.generation}`;
        const running = active.get(slot) ?? new Map<symbol, number>();
        if (running.size >= MAX_PLAYBACKS_PER_LEASE || [...running.values()].includes(body.ledgerId))
            return c.json({ error: "A reply is already being spoken for this call." }, 409);
        const playback = Symbol("playback");
        running.set(playback, body.ledgerId);
        active.set(slot, running);
        const releaseSlot = () => {
            const now = active.get(slot);
            if (!now)
                return;
            now.delete(playback);
            if (!now.size)
                active.delete(slot);
        };
        ensureCallAudioSchema(db);
        const requestedAt = now();
        const callKey = { clientInstanceId: body.clientInstanceId, generation: body.generation };
        const record = (outcome: string, marks: {
            firstByteAt: number | null;
            completedAt: number | null;
            bytes: number;
        }, reason: string | null) => {
            try {
                db.prepare(`INSERT INTO resident_speech_audio
          (utterance_id,ledger_id,requested_at,first_byte_at,completed_at,bytes,outcome,reason,provider_first_byte_at,provider,fallback_reason)
          VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(utterance_id,ledger_id) DO UPDATE SET
          requested_at=excluded.requested_at,first_byte_at=excluded.first_byte_at,
          completed_at=excluded.completed_at,bytes=excluded.bytes,outcome=excluded.outcome,reason=excluded.reason,
          provider_first_byte_at=excluded.provider_first_byte_at,provider=excluded.provider,fallback_reason=excluded.fallback_reason`)
                    .run(utteranceId, body.ledgerId, requestedAt, deliveredFirstByteAt, marks.completedAt, delivered, outcome, reason, marks.firstByteAt, used, fallbackReason);
            }
            catch { }
            try {
                options.recorder?.piece(callKey, { ledgerId: body.ledgerId, requestedAt, firstAudioAt: deliveredFirstByteAt,
                    completedAt: marks.completedAt, bytes: delivered, outcome, reason, provider: used, fallbackReason });
            }
            catch { }
        };
        const clientSignal = c.req.raw.signal;
        const stop = new AbortController();
        let stopped: CallAudioStop | null = null;
        const halt = (reason: CallAudioStop) => { stopped ??= reason; if (!stop.signal.aborted)
            stop.abort(); };
        const onAbort = () => halt("barge");
        clientSignal?.addEventListener("abort", onAbort, { once: true });
        let revoked = false;
        let delivered = 0;
        let deliveredFirstByteAt: number | null = null;
        const monitor = startProofMonitor({
            intervalMs: options.proofIntervalMs, now,
            proof: at => {
                if (!browserSessionExists(db, principal))
                    return false;
                if (!readSpeechItemText(db, utteranceId, body.ledgerId, caller, at))
                    return false;
                const link = db.prepare("SELECT request_id FROM resident_speech_utterances WHERE utterance_id=?")
                    .get(utteranceId) as {
                    request_id: number;
                } | undefined;
                const request = link ? new ResidentStore(db).request(link.request_id) : null;
                return Boolean(request) && residentRequestRevision(request!) === committedRevision;
            },
            onRevoked: () => { revoked = true; halt("stop"); },
        });
        const stream = new ReadableStream<Uint8Array>({
            start: async (controller) => {
                const common = {
                    text: speakableText(item.text), config: config()!, now, signal: stop.signal, keySource, totalMs: options.totalMs,
                    cancelled: () => stopped ?? (clientSignal?.aborted ? "barge" as const : null),
                    onChunk: (bytes: Uint8Array) => {
                        if (!monitor.fresh()) {
                            halt("stop");
                            return;
                        }
                        try {
                            controller.enqueue(bytes);
                            delivered += bytes.byteLength;
                            deliveredFirstByteAt ??= now();
                        }
                        catch {
                            halt("stop");
                            return;
                        }
                        try {
                            options.recorder?.assistant(callKey, body.ledgerId, bytes);
                        }
                        catch { }
                    },
                };
                const eleven = () => streamCallAudio({ ...common, provider: options.provider!, firstByteMs: options.firstByteMs });
                let outcome: CallAudioOutcome;
                const selection = localSelection(chosen);
                if (selection && localConfig && options.local) {
                    used = chosen;
                    outcome = await streamCallAudio({ ...common, provider: options.local.provider, firstByteMs: localConfig.firstAudioMs,
                        keyless: { voice: selection.voice ?? "", model: selection.model ?? "" } });
                    if (outcome.state === "failed" && delivered === 0 && !revoked && !stopped && outcome.reason !== "unusable_text"
                        && options.fallbackAllowed?.() === true && monitor.fresh()) {
                        fallbackReason = outcome.reason;
                        used = "elevenlabs";
                        options.log?.(`call audio: ${chosen} ${outcome.reason}; ElevenLabs spoke the piece`);
                        outcome = await eleven();
                    }
                    else if (outcome.marks.firstByteAt !== null)
                        options.log?.(`call audio: ${chosen} first audio ${outcome.marks.firstByteAt - requestedAt} ms`);
                }
                else
                    outcome = await eleven();
                monitor.stop();
                if (revoked) {
                    record("failed", outcome.marks, "proof_revoked");
                    clientSignal?.removeEventListener("abort", onAbort);
                    releaseSlot();
                    try {
                        controller.error(new Error(CALL_AUDIO_STREAM_FAILED));
                    }
                    catch { }
                    return;
                }
                record(outcome.state, outcome.marks, outcome.state === "complete" ? null
                    : outcome.state === "cancelled" ? outcome.reason : outcome.reason);
                clientSignal?.removeEventListener("abort", onAbort);
                releaseSlot();
                if (outcome.state === "failed") {
                    try {
                        controller.error(new Error(CALL_AUDIO_STREAM_FAILED));
                    }
                    catch { }
                    return;
                }
                try {
                    controller.close();
                }
                catch { }
            },
            cancel: () => { monitor.stop(); halt("barge"); },
        });
        return new Response(stream, { headers: callAudioHeaders() });
    });
    app.get(base + "/speech/utterances/:id/latency", c => {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Sign in to the owner dashboard to use Call Resident." }, 403);
        const utteranceId = c.req.param("id") ?? "";
        ensureCallAudioSchema(db);
        const client = c.req.query("clientInstanceId") ?? "", generation = Number(c.req.query("generation"));
        const ledgerId = Number(c.req.query("ledgerId"));
        if (!Number.isSafeInteger(generation) || generation < 1 || !client)
            return c.json({ error: "Supply the current client instance and generation." }, 400);
        let turn = null;
        try {
            turn = readSpeechTurn(db, utteranceId, { principal, clientInstanceId: client, generation }, now());
        }
        catch {
            return c.json({ error: "That turn could not be verified." }, 503);
        }
        if (!turn)
            return c.json({ error: "That turn is not available." }, 404);
        const audio = Number.isSafeInteger(ledgerId) && ledgerId >= 1
            ? db.prepare(`SELECT requested_at,first_byte_at,completed_at,bytes,outcome,reason,provider_first_byte_at,provider,fallback_reason
          FROM resident_speech_audio WHERE utterance_id=? AND ledger_id=?`)
                .get(utteranceId, ledgerId) as {
                requested_at: number;
                first_byte_at: number | null;
                completed_at: number | null;
                bytes: number;
                outcome: string;
                reason: string | null;
                provider_first_byte_at: number | null;
                provider: string | null;
                fallback_reason: string | null;
            } | undefined
            : undefined;
        const report = callLatencyReport(db, utteranceId, {
            speechFinalAtClient: Number.isSafeInteger(Number(c.req.query("speechFinalAt"))) ? Number(c.req.query("speechFinalAt")) : null,
            audioRequestedAt: audio?.requested_at ?? null,
            firstAudioAt: audio?.first_byte_at ?? null,
        });
        return c.json({ ...report, audio: audio ? { bytes: audio.bytes, outcome: audio.outcome, reason: audio.reason,
                providerFirstByteAt: audio.provider_first_byte_at, provider: audio.provider ?? "elevenlabs", fallbackReason: audio.fallback_reason } : null });
    });
}
