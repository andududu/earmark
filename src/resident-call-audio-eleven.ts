import { CALL_AUDIO_CHANNELS, CALL_AUDIO_FORMAT, CALL_AUDIO_RATE, CallAudioProviderError, type CallAudioProvider, type CallAudioSession } from "./resident-call-audio.js";
export const ELEVEN_HOST = "https://api.elevenlabs.io";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const ELEVEN_LIST_TIMEOUT_MS = 10000, ELEVEN_LIST_MAX_BYTES = 1024 * 1024, ELEVEN_LIST_PAGE = 100, ELEVEN_LIST_MAX_PAGES = 5;
const RAW_AUDIO = new Set(["audio/pcm", "audio/x-pcm", "application/octet-stream", "binary/octet-stream"]);
const DECLARED: Record<string, (value: string) => boolean> = {
    rate: v => Number(v) === CALL_AUDIO_RATE,
    "sample-rate": v => Number(v) === CALL_AUDIO_RATE,
    samplerate: v => Number(v) === CALL_AUDIO_RATE,
    channels: v => Number(v) === CALL_AUDIO_CHANNELS,
    channel: v => Number(v) === CALL_AUDIO_CHANNELS,
    bits: v => Number(v) === 16,
    bitdepth: v => Number(v) === 16,
    format: v => v === CALL_AUDIO_FORMAT || v === `pcm_${CALL_AUDIO_FORMAT}`,
    encoding: v => v === CALL_AUDIO_FORMAT || v === `pcm_${CALL_AUDIO_FORMAT}` || v === "pcm" || v === "linear",
    endian: v => v === "little" || v === "le",
    endianness: v => v === "little" || v === "le",
    "byte-order": v => v === "little" || v === "le" || v === "little-endian",
};
export function elevenAudioPayloadFault(contentType: string | null | undefined): string | null {
    const parts = String(contentType ?? "").toLowerCase().split(";").map(p => p.trim()).filter(Boolean);
    if (!parts.length)
        return null;
    const [declared, ...params] = parts;
    if (!RAW_AUDIO.has(declared))
        return "eleven_unexpected_payload";
    for (const param of params) {
        const at = param.indexOf("=");
        if (at < 0)
            continue;
        const check = DECLARED[param.slice(0, at)];
        if (check && !check(param.slice(at + 1).replace(/^"|"$/g, "")))
            return "eleven_unexpected_format";
    }
    return null;
}
export interface ElevenVoiceSettings {
    stability?: number;
    similarity_boost?: number;
    style?: number;
    speed?: number;
    use_speaker_boost?: boolean;
}
export interface ElevenProviderOptions {
    fetch?: typeof globalThis.fetch;
    voiceSettings?: ElevenVoiceSettings | null;
}
export function elevenOutputFormat(mime: string): string {
    const parts = String(mime).toLowerCase().split(";").map(p => p.trim());
    const params = new Map(parts.slice(1).map(p => {
        const at = p.indexOf("=");
        return at < 0 ? [p, ""] : [p.slice(0, at), p.slice(at + 1)];
    }));
    if (parts[0] === "audio/pcm" && Number(params.get("rate")) === CALL_AUDIO_RATE &&
        Number(params.get("channels")) === CALL_AUDIO_CHANNELS && params.get("format") === CALL_AUDIO_FORMAT)
        return `pcm_${CALL_AUDIO_RATE}`;
    throw new CallAudioProviderError("unsupported_output_format");
}
export function elevenFailure(status: number): string {
    if (status === 401 || status === 403)
        return "eleven_unauthorized";
    if (status === 402)
        return "eleven_quota";
    if (status === 404)
        return "eleven_voice_not_found";
    if (status === 422)
        return "eleven_request_rejected";
    if (status === 429)
        return "eleven_rate_limited";
    return `eleven_http_${status}`;
}
export function elevenReason(error: unknown): string {
    if (error instanceof CallAudioProviderError && /^[a-z0-9_]{1,40}$/.test(error.reason))
        return error.reason;
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
        return "eleven_timeout";
    return "eleven_unreachable";
}
export function elevenCallAudioProvider(options: ElevenProviderOptions = {}): CallAudioProvider {
    const call = options.fetch ?? globalThis.fetch;
    return {
        warm: () => {
            void Promise.resolve().then(() => call(`${ELEVEN_HOST}/`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(3000) }))
                .then(res => { try {
                void res.body?.cancel();
            }
            catch { } }, () => { });
        },
        open: async ({ key, voiceId, model, mime, signal }): Promise<CallAudioSession> => {
            if (!ID.test(voiceId))
                throw new CallAudioProviderError("unusable_voice_id");
            if (!ID.test(model))
                throw new CallAudioProviderError("unusable_model_id");
            const format = elevenOutputFormat(mime);
            const url = `${ELEVEN_HOST}/v1/text-to-speech/${voiceId}/stream?output_format=${format}`;
            let body: ReadableStream<Uint8Array> | null = null;
            return {
                send: async (text) => {
                    const res = await call(url, {
                        method: "POST", signal, redirect: "error",
                        headers: { "xi-api-key": key, "content-type": "application/json", accept: "audio/*" },
                        body: JSON.stringify({ text, model_id: model,
                            ...(options.voiceSettings ? { voice_settings: options.voiceSettings } : {}) }),
                    });
                    if (!res.ok)
                        throw new CallAudioProviderError(elevenFailure(res.status));
                    const fault = elevenAudioPayloadFault(res.headers?.get?.("content-type"));
                    if (fault) {
                        try {
                            void res.body?.cancel();
                        }
                        catch { }
                        throw new CallAudioProviderError(fault);
                    }
                    if (!res.body)
                        throw new CallAudioProviderError("eleven_empty_body");
                    body = res.body;
                },
                receive: async function* () {
                    if (!body)
                        return;
                    const reader = body.getReader();
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done)
                                return;
                            if (value && value.byteLength)
                                yield value instanceof Uint8Array ? value : new Uint8Array(value);
                        }
                    }
                    finally {
                        try {
                            reader.releaseLock();
                        }
                        catch { }
                    }
                },
                close: () => { try {
                    void body?.cancel().catch(() => { });
                }
                catch { } },
            };
        },
    };
}
export interface ElevenAccountCheck {
    ok: boolean;
    reason: string | null;
    voices: {
        id: string;
        name: string;
        category: string | null;
    }[];
    truncated: boolean;
    models: {
        id: string;
        name: string | null;
        textToSpeech: boolean;
    }[];
    modelsReadable: boolean;
    modelsReason: string | null;
    voiceId: string | null;
    voiceFound: boolean;
    model: string;
    modelFound: boolean;
}
async function boundedJson(res: {
    body?: ReadableStream<Uint8Array> | null;
    text?: () => Promise<string>;
    headers?: {
        get(name: string): string | null;
    };
}, limit: number): Promise<unknown> {
    const declared = Number(res.headers?.get?.("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > limit)
        throw new CallAudioProviderError("eleven_payload_too_large");
    let text: string;
    if (res.body) {
        const reader = res.body.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (!value?.byteLength)
                    continue;
                size += value.byteLength;
                if (size > limit) {
                    try {
                        void reader.cancel();
                    }
                    catch { }
                    throw new CallAudioProviderError("eleven_payload_too_large");
                }
                parts.push(value);
            }
        }
        finally {
            try {
                reader.releaseLock();
            }
            catch { }
        }
        text = Buffer.concat(parts).toString("utf8");
    }
    else {
        text = await res.text!();
        if (text.length > limit)
            throw new CallAudioProviderError("eleven_payload_too_large");
    }
    try {
        return JSON.parse(text);
    }
    catch {
        throw new CallAudioProviderError("eleven_unreadable_payload");
    }
}
export async function elevenAccountCheck(input: {
    key: string;
    model: string;
    voiceId?: string | null;
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
    maxPages?: number;
}): Promise<ElevenAccountCheck> {
    const call = input.fetch ?? globalThis.fetch;
    const timeoutMs = input.timeoutMs ?? ELEVEN_LIST_TIMEOUT_MS;
    const maxPages = Math.max(1, Math.min(input.maxPages ?? ELEVEN_LIST_MAX_PAGES, ELEVEN_LIST_MAX_PAGES));
    const empty: ElevenAccountCheck = { ok: false, reason: null, voices: [], truncated: false, models: [],
        modelsReadable: false, modelsReason: null,
        voiceId: input.voiceId ?? null, voiceFound: false, model: input.model, modelFound: false };
    const read = async (path: string) => {
        const timer = new AbortController();
        const deadline = setTimeout(() => timer.abort(), timeoutMs);
        try {
            const res = await call(`${ELEVEN_HOST}${path}`, { headers: { "xi-api-key": input.key, accept: "application/json" },
                redirect: "error", signal: timer.signal });
            if (!res.ok)
                throw new CallAudioProviderError(elevenFailure(res.status));
            return await boundedJson(res as any, ELEVEN_LIST_MAX_BYTES);
        }
        finally {
            clearTimeout(deadline);
        }
    };
    const text = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";
    const voices: ElevenAccountCheck["voices"] = [];
    let truncated = false, modelsBody: any, modelsReadable = true, modelsReason: string | null = null;
    try {
        let token: string | null = null;
        for (let page = 0; page < maxPages; page++) {
            const query = new URLSearchParams({ page_size: String(ELEVEN_LIST_PAGE), include_total_count: "false" });
            if (token)
                query.set("next_page_token", token);
            const body: any = await read(`/v2/voices?${query}`);
            for (const voice of Array.isArray(body?.voices) ? body.voices : []) {
                if (typeof voice?.voice_id !== "string" || !voice.voice_id)
                    continue;
                voices.push({ id: voice.voice_id.slice(0, 64), name: text(voice.name, 120),
                    category: typeof voice.category === "string" ? voice.category.slice(0, 40) : null });
            }
            token = typeof body?.next_page_token === "string" && body.next_page_token ? body.next_page_token : null;
            if (!body?.has_more || !token) {
                token = null;
                break;
            }
            if (page + 1 === maxPages)
                truncated = true;
        }
    }
    catch (e) {
        return { ...empty, voices, truncated, reason: elevenReason(e) };
    }
    try {
        modelsBody = await read("/v1/models");
    }
    catch (e) {
        modelsReadable = false;
        modelsReason = elevenReason(e);
        modelsBody = null;
    }
    const models = (Array.isArray(modelsBody) ? modelsBody : Array.isArray(modelsBody?.models) ? modelsBody.models : [])
        .filter((m: any) => typeof m?.model_id === "string" && m.model_id)
        .map((m: any) => ({ id: m.model_id.slice(0, 64), name: typeof m.name === "string" ? m.name.slice(0, 120) : null,
        textToSpeech: m.can_do_text_to_speech === true }));
    const voiceFound = Boolean(input.voiceId && voices.some(v => v.id === input.voiceId));
    const modelFound = models.some((m: {
        id: string;
        textToSpeech: boolean;
    }) => m.id === input.model && m.textToSpeech);
    const reason = !voices.length ? "The account lists no voices."
        : modelsReadable && !modelFound ? `This account cannot use ${input.model} for text to speech.`
            : !input.voiceId ? "No voice is configured yet; choose one of the listed voices."
                : !voiceFound ? truncated ? "The configured voice was not in the voices read; the list was truncated."
                    : "The configured voice is not in this account's voices."
                    : null;
    return { ok: reason === null, reason, voices, truncated, models, modelsReadable, modelsReason,
        voiceId: input.voiceId ?? null, voiceFound, model: input.model, modelFound };
}
