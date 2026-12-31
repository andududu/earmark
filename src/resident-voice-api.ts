import { speechMessage } from "./message-speech.js";
import { providerForCall, readVoiceChoice, localSelection } from "./call-voice-choice.js";
import { createCallTrialAccess } from './resident-call-trial.js';
import { claimSpeechLease, releaseSpeechLease, submitSpeechUtterance, readSpeechTurn, speechBinding, publicSpeechLease, voiceModeBusy, speechLeaseHeld } from './resident-speech-relay.js';
import { residentActivity } from './resident-chat.js';
import { DICTATION_MODEL, DICTATION_SOCKET, DictationError, dictationLimiter, mintDictationToken, type DictationKey } from './dictation.js';
import { mountResidentCallAudio, type CallAudioApiOptions } from './resident-call-audio-api.js';
import { awaitSpeechTurn, createSpeechWaitGate, speechWaitBounds } from './resident-call-wait.js';
import { untilDrain } from './hub-listen.js';
import type { LocalSttProxy } from './call-stt-local.js';
import { localSttModel, sttProviderForCall } from './call-stt-choice.js';
import { clearScreenContext, readScreenContext, screenContextForUtterance, shareScreenContext, sweepScreenContext, SCREEN_MAX_CHARS, SCREEN_MIN_INTERVAL_MS } from './resident-call-screen.js';
import { callAudioReadiness } from './resident-call-audio.js';
import { createSelectedPairVoice } from './resident-native-pair-voice.js';
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { createProductionVoice, readProductionVoiceQualification, type ProductionVoiceOptions } from "./resident-voice-production.js";
import { ResidentVoiceController, VoiceError, type ResidentVoiceAdapter, type VoiceBinding, voiceUuid } from "./resident-voice.js";
import { ownerBrowserSession, browserSessionExists, browserCsrf, verifiedBrowserOrigin, sameBrowserOrigin, validBrowserCsrf, type BrowserOriginPolicy } from "./browser-security.js";
const BASE = "/api/v1/ledger/resident/voice";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export interface CallSttOptions {
    key: DictationKey;
    fetch?: typeof fetch;
    allowed?: () => boolean;
}
export const CALL_STT_TOKENS_PER_WINDOW = 60, CALL_STT_WINDOW_MS = 10 * 60000;
export interface ResidentVoiceApiOptions {
    machine: string;
    callAudio?: CallAudioApiOptions;
    stt?: CallSttOptions;
    sttLocal?: LocalSttProxy;
    sttFallbackAllowed?: () => boolean;
    responder?: import('./call-responder.js').CallResponder;
    adapter?: ResidentVoiceAdapter;
    binding?: () => VoiceBinding | null;
    controller?: ResidentVoiceController;
    monitor?: boolean;
    originPolicy?: () => BrowserOriginPolicy;
    production?: ProductionVoiceOptions;
}
export function mountResidentVoice(app: Hono, db: DB, options: ResidentVoiceApiOptions): ResidentVoiceController {
    let controller: ResidentVoiceController;
    const production = createProductionVoice({ ...options.production, trial: options.production?.trial ?? createCallTrialAccess(db), qualification: options.production?.qualification ?? (() => readProductionVoiceQualification(db)), pair: options.production?.pair ?? createSelectedPairVoice(db, { machine: options.machine }), onTranscriptItem: (fence, itemId) => { controller?.acceptTranscript(fence, itemId); } });
    const adapter = options.adapter ?? production.adapter;
    const binding = options.binding ?? production.binding;
    controller = options.controller ?? new ResidentVoiceController(db, adapter, binding, Date.now, 10000, p => browserSessionExists(db, p));
    const policy = options.originPolicy ?? (() => ({ port: 4747 }));
    app.use(BASE + "/*", bodyLimit({ maxSize: 20000, onError: c => c.json({ error: "Voice request too large." }, 413) }));
    app.use(BASE + "/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        c.header("X-Frame-Options", "DENY");
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Sign in to the owner dashboard to use Call Resident." }, 403);
        const origin = verifiedBrowserOrigin(c, policy());
        if (!origin)
            return c.json({ error: "Call Resident requires a verified HTTPS or loopback browser origin." }, 403);
        if (!sameBrowserOrigin(c, origin))
            return c.json({ error: "Same-origin dashboard access required." }, 403);
        if (c.req.method !== "GET" && !validBrowserCsrf(c, principal))
            return c.json({ error: "Voice CSRF verification failed." }, 403);
        await next();
    });
    const respond = async (c: any, fn: (principal: string, b: any) => unknown) => { try {
        const principal = ownerBrowserSession(c, db)!;
        const b = await c.req.json();
        if (!b || typeof b !== "object" || Array.isArray(b))
            throw new VoiceError("A request object is required.", 400);
        return c.json(await fn(principal, b));
    }
    catch (e) {
        if (e instanceof VoiceError)
            return c.json({ error: e.message }, e.status);
        return c.json({ error: "Voice request could not be completed safely." }, 503);
    } };
    const fields = (b: any, names: string[]) => { if (Object.keys(b).some(k => !names.includes(k)) || names.some(k => !(k in b)))
        throw new VoiceError("Unexpected or missing voice field.", 400); if ("generation" in b && (!Number.isSafeInteger(b.generation) || b.generation < 1))
        throw new VoiceError("Invalid generation.", 400); };
    app.get(BASE + "/status", c => { const p = ownerBrowserSession(c, db)!; return c.json({ ...controller.status(p), csrfToken: browserCsrf(p) }); });
    app.post(BASE + "/calls", c => respond(c, (p, b) => { fields(b, ["requestId", "clientInstanceId", "requestedDeviceLabel"]); return controller.create(p, b); }));
    for (const operation of ["offer", "ready", "heartbeat", "mute", "end", "switch"] as const)
        app.post(BASE + "/calls/:id/" + operation, c => respond(c, (p, b) => {
            const extra = { offer: ["sdp"], ready: [], heartbeat: ["sequence"], mute: ["muted"], end: ["requestId", "reason"], switch: ["requestId", "requestedDeviceLabel"] }[operation];
            fields(b, ["generation", "clientInstanceId", ...extra]);
            return controller[operation](p, c.req.param("id")!, b);
        }));
    app.get(BASE + "/speech", c => {
        const p = ownerBrowserSession(c, db)!;
        const binding = speechBinding(db), busy = voiceModeBusy(db);
        let audio = callAudioReadiness(null);
        try {
            audio = callAudioReadiness(options.callAudio?.config?.() ?? null);
            const choice = readVoiceChoice(db), selected = choice.nextCall?.provider ?? choice.defaultProvider;
            if (localSelection(selected) && !options.callAudio?.local?.config())
                audio = { ...audio, configured: false, reason: speechMessage("local_not_configured") };
        }
        catch {
            audio = { ...audio, configured: false, reason: speechMessage("voice_unavailable") };
        }
        return c.json({ binding, available: Boolean(binding) && !busy, csrfToken: browserCsrf(p), audio,
            screen: { maxChars: SCREEN_MAX_CHARS, minIntervalMs: SCREEN_MIN_INTERVAL_MS },
            unavailableReason: !binding ? "Resident is paused or its session is unavailable."
                : busy ? "Call Resident is already in use on this machine." : null });
    });
    app.post(BASE + "/speech/lease", c => respond(c, (p, b) => {
        fields(b, ["clientInstanceId"]);
        voiceUuid(b.clientInstanceId);
        const lease = claimSpeechLease(db, p, b.clientInstanceId);
        if (!lease)
            throw new VoiceError(speechBinding(db) ? "Another device is using Call Resident." : "Resident is paused or its session is unavailable.", 409);
        try {
            if (options.callAudio?.config?.() && providerForCall(db, lease) === "elevenlabs")
                options.callAudio.provider?.warm?.();
        }
        catch { }
        let recordingEnabled = false;
        try {
            recordingEnabled = options.callAudio?.recorder?.enabled?.() === true;
        }
        catch { }
        return { ...publicSpeechLease(lease), recording: { enabled: recordingEnabled } };
    }));
    app.post(BASE + "/speech/release", c => respond(c, (p, b) => {
        fields(b, ["clientInstanceId", "generation"]);
        voiceUuid(b.clientInstanceId);
        const released = releaseSpeechLease(db, p, b.clientInstanceId, b.generation);
        const cleared = clearScreenContext(db, p, b.clientInstanceId, b.generation);
        return { released, screenContextCleared: cleared.cleared, screenEpoch: cleared.epoch };
    }));
    app.post(BASE + "/speech/utterances", c => respond(c, (p, b) => {
        fields(b, ["clientInstanceId", "generation", "utteranceId", "text"]);
        voiceUuid(b.clientInstanceId);
        voiceUuid(b.utteranceId);
        const context = screenContextForUtterance(db, { principal: p, clientInstanceId: b.clientInstanceId, generation: b.generation });
        const sent = submitSpeechUtterance(db, { utteranceId: b.utteranceId, text: b.text, principal: p,
            clientInstanceId: b.clientInstanceId, generation: b.generation, context });
        if (!sent)
            throw new VoiceError("This speech turn is no longer active, or the text was unusable.", 409);
        if (sent.created && options.responder)
            void options.responder.handle(sent.requestId).catch(() => { });
        return { ...sent, screenContextAttached: Boolean(context) };
    }));
    app.post(BASE + "/speech/drafts", c => respond(c, (p, b) => {
        fields(b, ["clientInstanceId", "generation", "text"]);
        voiceUuid(b.clientInstanceId);
        if (typeof b.text !== "string" || !b.text.trim() || b.text.length > 4000)
            throw new VoiceError("Unusable draft text.", 400);
        if (!speechLeaseHeld(db, p, b.clientInstanceId, b.generation))
            throw new VoiceError("This speech turn is no longer active.", 409);
        if (options.responder)
            void options.responder.draft({ clientInstanceId: b.clientInstanceId, generation: b.generation, text: b.text.trim() }).catch(() => { });
        return { accepted: Boolean(options.responder) };
    }));
    const sttAllowed = options.stt?.allowed ?? dictationLimiter(Date.now, CALL_STT_TOKENS_PER_WINDOW, CALL_STT_WINDOW_MS);
    app.post(BASE + "/speech/stt-token", async (c) => {
        const p = ownerBrowserSession(c, db)!;
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(k => !["clientInstanceId", "generation", "accept"].includes(k)) || !uuid(b.clientInstanceId) || !Number.isSafeInteger(b.generation) || b.generation < 1
            || (b.accept !== undefined && (!Array.isArray(b.accept) || b.accept.length > 4 || !b.accept.every((v: unknown) => typeof v === "string"))))
            return c.json({ error: "Supply clientInstanceId and generation.", reason: "bad_request" }, 400);
        if (!speechLeaseHeld(db, p, b.clientInstanceId, b.generation))
            return c.json({ error: "This call is no longer active.", reason: "lease_lost" }, 409);
        const selectedModel = localSttModel(sttProviderForCall(db, { clientInstanceId: b.clientInstanceId, generation: b.generation }));
        if (options.sttLocal && Array.isArray(b.accept) && b.accept.includes("local")) {
            const lease = { clientInstanceId: b.clientInstanceId, generation: b.generation };
            let model: string | null | undefined;
            try {
                model = localSttModel(sttProviderForCall(db, lease));
            }
            catch {
                model = undefined;
            }
            if (model !== undefined) {
                if (!sttAllowed())
                    return c.json({ error: "Too many transcription sessions just now.", reason: "local_rate_limited" }, 429);
                const offer = await options.sttLocal.offer(p, lease, model);
                if ("url" in offer) {
                    if (!speechLeaseHeld(db, p, b.clientInstanceId, b.generation))
                        return c.json({ error: "This call is no longer active.", reason: "lease_lost" }, 409);
                    return c.json({ kind: "local", url: offer.url, model: offer.model });
                }
            }
        }
        if (selectedModel !== undefined && options.sttFallbackAllowed?.() !== true)
            return c.json({ error: "Local transcription is unavailable; cloud fallback is off.", reason: "fallback_disabled" }, 503);
        const ready = options.stt?.key.ready();
        if (!options.stt || !ready?.available)
            return c.json({ error: ready?.reason ?? "Call transcription needs the ElevenLabs key in Settings.", reason: "not_configured" }, 503);
        if (!sttAllowed())
            return c.json({ error: "Too many transcription sessions just now.", reason: "local_rate_limited" }, 429);
        let key: string;
        try {
            key = await options.stt.key.open();
        }
        catch (e) {
            return c.json({ error: "The ElevenLabs key could not be opened on this machine.", reason: e instanceof DictationError ? e.reason : "key_unavailable" }, 503);
        }
        try {
            const token = await mintDictationToken(key, options.stt.fetch);
            if (!speechLeaseHeld(db, p, b.clientInstanceId, b.generation))
                return c.json({ error: "This call is no longer active.", reason: "lease_lost" }, 409);
            return c.json({ token, url: DICTATION_SOCKET, model_id: DICTATION_MODEL });
        }
        catch (e) {
            const reason = e instanceof DictationError ? e.reason : "eleven_unavailable";
            return c.json({ error: "ElevenLabs transcription is unavailable right now.", reason }, reason === "eleven_rate_limited" ? 429 : 502);
        }
    });
    app.put(BASE + "/speech/screen", c => respond(c, (p, b) => {
        const allowed = ["clientInstanceId", "generation", "text", "capturedAt", "shareEpoch"];
        if (Object.keys(b).some(k => !allowed.includes(k)) || !("clientInstanceId" in b) || !("generation" in b) || !("text" in b))
            throw new VoiceError("Unexpected or missing voice field.", 400);
        if (!Number.isSafeInteger(b.generation) || b.generation < 1)
            throw new VoiceError("Invalid generation.", 400);
        voiceUuid(b.clientInstanceId);
        if (typeof b.text !== "string")
            throw new VoiceError("Screen context must be text.", 400);
        if (b.capturedAt !== null && b.capturedAt !== undefined && !Number.isSafeInteger(b.capturedAt))
            throw new VoiceError("Invalid capture time.", 400);
        if (b.shareEpoch !== undefined && b.shareEpoch !== null && (!Number.isSafeInteger(b.shareEpoch) || b.shareEpoch < 1))
            throw new VoiceError("Invalid share epoch.", 400);
        const shared = shareScreenContext(db, { principal: p, clientInstanceId: b.clientInstanceId,
            generation: b.generation, text: b.text, capturedAt: b.capturedAt ?? null, shareEpoch: b.shareEpoch ?? null });
        if (!shared.accepted) {
            const bounds = { epoch: shared.epoch, clearedAt: shared.clearedAt };
            if (shared.reason === "too_frequent")
                throw new VoiceError("Screen context was updated too recently.", 429);
            if (shared.reason === "unusable_text")
                throw new VoiceError("That screen text was empty after cleaning.", 400);
            if (shared.reason === "share_epoch_required" || shared.reason === "stale_share_epoch")
                throw new VoiceError(`Screen sharing needs the current share epoch (${shared.reason}); epoch ${bounds.epoch} is current.`, 409);
            throw new VoiceError("This call is no longer active.", 409);
        }
        return { ...shared, maxChars: SCREEN_MAX_CHARS, minIntervalMs: SCREEN_MIN_INTERVAL_MS };
    }));
    app.get(BASE + "/speech/screen", c => {
        const p = ownerBrowserSession(c, db)!;
        const client = c.req.query("clientInstanceId") ?? "", generation = Number(c.req.query("generation"));
        if (!Number.isSafeInteger(generation) || generation < 1 || !client)
            return c.json({ error: "Supply the current client instance and generation." }, 400);
        return c.json({ ...readScreenContext(db, { principal: p, clientInstanceId: client, generation }),
            maxChars: SCREEN_MAX_CHARS, minIntervalMs: SCREEN_MIN_INTERVAL_MS });
    });
    app.post(BASE + "/speech/screen/clear", c => respond(c, (p, b) => {
        fields(b, ["clientInstanceId", "generation", "shareEpoch"]);
        voiceUuid(b.clientInstanceId);
        if (!Number.isSafeInteger(b.shareEpoch) || b.shareEpoch < 1)
            throw new VoiceError("Invalid share epoch.", 400);
        return clearScreenContext(db, p, b.clientInstanceId, b.generation, { expectedEpoch: b.shareEpoch });
    }));
    const waits = createSpeechWaitGate();
    app.get(BASE + "/speech/utterances/:id", async (c) => {
        const p = ownerBrowserSession(c, db)!;
        const client = c.req.query("clientInstanceId") ?? "", generation = Number(c.req.query("generation"));
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(client) || !Number.isSafeInteger(generation) || generation < 1)
            return c.json({ error: "Supply the current client instance and generation." }, 400);
        const bounds = speechWaitBounds(c.req.query("afterLedgerId"), c.req.query("waitMs"));
        if (!bounds)
            return c.json({ error: "Supply a whole-millisecond wait and item id." }, 400);
        const read = () => browserSessionExists(db, p)
            ? readSpeechTurn(db, c.req.param("id") ?? "", { principal: p, clientInstanceId: client, generation })
            : null;
        const missing = () => c.json({ error: "This speech turn is not readable." }, 404);
        const assistant = (turn: {
            complete: boolean;
        }) => turn.complete ? {} : { assistant: residentActivity(db, { machine: options.machine }) };
        try {
            if (bounds.waitMs <= 0) {
                const turn = read();
                return turn ? c.json(turn) : missing();
            }
            const release = waits.enter(p + ":" + client + ":" + generation);
            if (!release) {
                const turn = read();
                return turn ? c.json({ ...turn, ...assistant(turn), waitedMs: 0, timedOut: false, waitDeclined: true }) : missing();
            }
            try {
                const held = await awaitSpeechTurn(read, { ...bounds, signal: untilDrain(c.req.raw.signal) });
                return held.turn ? c.json({ ...held.turn, ...assistant(held.turn), waitedMs: held.waitedMs, timedOut: held.timedOut }) : missing();
            }
            finally {
                release();
            }
        }
        catch {
            return c.json({ error: "This speech turn could not be read safely." }, 503);
        }
    });
    mountResidentCallAudio(app, db, BASE, options.callAudio ?? {});
    sweepScreenContext(db);
    controller.onMaintenance(() => { sweepScreenContext(db); });
    if (options.monitor !== false)
        controller.startMonitor();
    return controller;
}
