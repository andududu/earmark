import { CALL_AUDIO_RATE, CallAudioProviderError, type CallAudioProvider, type CallAudioSession } from "./resident-call-audio.js";
export interface LocalVoiceConfig {
    url: string;
    voice: string | null;
    firstAudioMs: number;
}
export const LOCAL_FIRST_AUDIO_MS = 800;
const VOICE = /^[A-Za-z0-9._ -]{1,64}$/;
export function localVoiceConfig(raw: unknown): LocalVoiceConfig | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const r = raw as {
        url?: unknown;
        voice?: unknown;
        firstAudioMs?: unknown;
    };
    if (typeof r.url !== "string")
        return null;
    let url: URL;
    try {
        url = new URL(r.url);
    }
    catch {
        return null;
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
        return null;
    if (r.voice !== undefined && r.voice !== null && (typeof r.voice !== "string" || !VOICE.test(r.voice)))
        return null;
    const first = r.firstAudioMs === undefined ? LOCAL_FIRST_AUDIO_MS : r.firstAudioMs;
    if (!Number.isSafeInteger(first) || (first as number) < 100 || (first as number) > 5000)
        return null;
    return { url: url.toString(), voice: (r.voice as string | null | undefined) ?? null, firstAudioMs: first as number };
}
export function localPcmRate(contentType: string | null | undefined): number | null {
    const parts = (contentType ?? "").toLowerCase().split(";").map(v => v.trim());
    if (parts[0] !== "audio/pcm" && parts[0] !== "audio/l16")
        return null;
    const params = Object.fromEntries(parts.slice(1).map(v => v.split("=").map(x => x.trim().replace(/^"|"$/g, ""))));
    if (params.channels !== undefined && params.channels !== "1")
        return null;
    if (params.format !== undefined && params.format !== "s16le")
        return null;
    if (parts[0] === "audio/l16" && params.format !== "s16le")
        return null;
    const rate = Number(params.rate);
    return Number.isSafeInteger(rate) && rate >= 8000 && rate <= 48000 ? rate : null;
}
export function localPcmFormat(headers: {
    get(name: string): string | null;
} | undefined): number | null {
    const type = headers?.get("content-type") ?? null;
    const declared = localPcmRate(type);
    if (declared !== null)
        return declared;
    if ((type ?? "").toLowerCase().split(";")[0]!.trim() !== "application/octet-stream")
        return null;
    if ((headers?.get("x-encoding") ?? "").toLowerCase() !== "pcm_s16le")
        return null;
    const channels = headers?.get("x-channels");
    if (channels !== null && channels !== undefined && channels.trim() !== "1")
        return null;
    const rate = Number(headers?.get("x-sample-rate"));
    return Number.isSafeInteger(rate) && rate >= 8000 && rate <= 48000 ? rate : null;
}
export function pcmResampler(from: number, to = CALL_AUDIO_RATE) {
    let carry: number | null = null, prev: number | null = null, pos = 0;
    const step = from / to;
    const unfinished = () => carry !== null;
    return Object.assign((chunk: Uint8Array): Uint8Array => {
        let bytes = chunk;
        if (carry !== null) {
            bytes = new Uint8Array(chunk.byteLength + 1);
            bytes[0] = carry;
            bytes.set(chunk, 1);
            carry = null;
        }
        if (bytes.byteLength % 2) {
            carry = bytes[bytes.byteLength - 1]!;
            bytes = bytes.subarray(0, bytes.byteLength - 1);
        }
        if (from === to)
            return bytes.slice();
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const count = bytes.byteLength / 2, lead = prev === null ? 0 : 1;
        const window = new Int16Array(count + lead);
        if (prev !== null)
            window[0] = prev;
        for (let i = 0; i < count; i++)
            window[lead + i] = view.getInt16(i * 2, true);
        if (window.length < 2) {
            if (window.length)
                prev = window[window.length - 1]!;
            return new Uint8Array(0);
        }
        const out: number[] = [];
        while (pos < window.length - 1) {
            const i = Math.floor(pos), f = pos - i;
            out.push(Math.round(window[i]! * (1 - f) + window[i + 1]! * f));
            pos += step;
        }
        pos -= window.length - 1;
        prev = window[window.length - 1]!;
        const result = new Uint8Array(out.length * 2), w = new DataView(result.buffer);
        out.forEach((s, i) => w.setInt16(i * 2, s, true));
        return result;
    }, { unfinished });
}
let localVoiceSentAt = 0;
export const localVoiceLastUsed = (): number => localVoiceSentAt;
export function localCallAudioProvider(config: () => LocalVoiceConfig | null, fetcher: typeof fetch = globalThis.fetch): CallAudioProvider {
    return {
        open: async (options): Promise<CallAudioSession> => {
            const { signal } = options;
            const local = config();
            if (!local)
                throw new CallAudioProviderError("local_not_configured");
            const model = options.model || null, voice = options.voiceId || local.voice;
            let body: ReadableStream<Uint8Array> | null = null, resample: ReturnType<typeof pcmResampler> | null = null;
            return {
                send: async (text) => {
                    localVoiceSentAt = Date.now();
                    let res: Response;
                    try {
                        res = await fetcher(local.url, { method: "POST", signal, redirect: "error",
                            headers: { "content-type": "application/json", accept: "audio/pcm" },
                            body: JSON.stringify({ text, ...(model ? { model } : {}), ...(voice ? { voice } : {}) }) });
                    }
                    catch (error) {
                        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
                            throw error;
                        throw new CallAudioProviderError("local_unreachable");
                    }
                    if (!res.ok) {
                        try {
                            void res.body?.cancel();
                        }
                        catch { }
                        throw new CallAudioProviderError("local_http_error");
                    }
                    const rate = localPcmFormat(res.headers);
                    if (rate === null) {
                        try {
                            void res.body?.cancel();
                        }
                        catch { }
                        throw new CallAudioProviderError("local_unexpected_payload");
                    }
                    if (!res.body)
                        throw new CallAudioProviderError("local_empty_body");
                    body = res.body;
                    resample = pcmResampler(rate);
                },
                receive: async function* () {
                    if (!body || !resample)
                        return;
                    const reader = body.getReader();
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) {
                                if (resample.unfinished())
                                    throw new CallAudioProviderError("local_truncated_sample");
                                return;
                            }
                            if (!value?.byteLength)
                                continue;
                            const out = resample(value instanceof Uint8Array ? value : new Uint8Array(value));
                            if (out.byteLength)
                                yield out;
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
export const TRIM_KEEP_MS = 60;
export const TRIM_LEAD_MS = 120;
export const TRIM_THRESHOLD = 64;
export const WHOLE_CHUNK_BYTES = 4800;
export const WHOLE_MAX_BYTES = CALL_AUDIO_RATE * 2 * 120;
export function trimSilence(pcm: Uint8Array, rate = CALL_AUDIO_RATE, keepMs = TRIM_KEEP_MS, threshold = TRIM_THRESHOLD, leadMs = TRIM_LEAD_MS): Uint8Array {
    const samples = Math.floor(pcm.byteLength / 2);
    if (!samples)
        return pcm;
    const view = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
    let first = -1, last = -1;
    for (let i = 0; i < samples; i++)
        if (Math.abs(view.getInt16(i * 2, true)) > threshold) {
            first = i;
            break;
        }
    if (first < 0)
        return pcm;
    for (let i = samples - 1; i >= first; i--)
        if (Math.abs(view.getInt16(i * 2, true)) > threshold) {
            last = i;
            break;
        }
    const keep = Math.round((rate * keepMs) / 1000), lead = Math.round((rate * leadMs) / 1000);
    const start = Math.max(0, first - lead), end = Math.min(samples, last + 1 + keep);
    return pcm.subarray(start * 2, end * 2);
}
export function wholeTrimmedProvider(inner: CallAudioProvider): CallAudioProvider {
    return {
        ...inner,
        open: async (options) => {
            const session = await inner.open(options);
            return {
                send: text => session.send(text),
                receive: async function* () {
                    const parts: Uint8Array[] = [];
                    let size = 0;
                    for await (const chunk of session.receive()) {
                        if (!chunk.byteLength)
                            continue;
                        size += chunk.byteLength;
                        if (size > WHOLE_MAX_BYTES)
                            throw new CallAudioProviderError("local_payload_too_large");
                        parts.push(chunk);
                    }
                    if (!size)
                        return;
                    const whole = new Uint8Array(size);
                    let at = 0;
                    for (const p of parts) {
                        whole.set(p, at);
                        at += p.byteLength;
                    }
                    const trimmed = trimSilence(whole);
                    for (let i = 0; i < trimmed.byteLength; i += WHOLE_CHUNK_BYTES)
                        yield trimmed.slice(i, Math.min(trimmed.byteLength, i + WHOLE_CHUNK_BYTES));
                },
                close: () => session.close(),
            };
        },
    };
}
