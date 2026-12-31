import type { CallAudioKeySource } from "./resident-call-audio.js";
import { ELEVEN_HOST } from "./resident-call-audio-eleven.js";
export const DICTATION_TOKEN_URL = `${ELEVEN_HOST}/v1/single-use-token/realtime_scribe`;
export const DICTATION_SOCKET = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
export const DICTATION_MODEL = "scribe_v2_realtime";
export const DICTATION_AUDIO_FORMAT = "pcm_16000";
export const DICTATION_SAMPLE_RATE = 16000;
const TIMEOUT_MS = 10000, MAX_BYTES = 8 * 1024;
export const DICTATION_TOKENS_PER_WINDOW = 30, DICTATION_WINDOW_MS = 10 * 60000;
const TOKEN = /^[A-Za-z0-9_.-]{8,1024}$/;
export interface DictationKey {
    ready(): {
        available: boolean;
        reason: string | null;
    };
    open(): Promise<string>;
}
export function dictationKey(source: () => CallAudioKeySource, keyFile: () => string | null, readFile: (file: string) => string): DictationKey {
    return {
        ready() {
            const s = source();
            if (s.kind === "vault")
                return s.usable === "unusable"
                    ? { available: false, reason: "The ElevenLabs key is saved but cannot be opened on this machine." }
                    : { available: true, reason: null };
            const file = keyFile();
            if (!file)
                return { available: false, reason: "Dictation needs the ElevenLabs key in Settings." };
            try {
                readFile(file);
                return { available: true, reason: null };
            }
            catch {
                return { available: false, reason: "The ElevenLabs key file is unavailable." };
            }
        },
        async open() {
            const s = source();
            if (s.kind === "vault")
                return s.open();
            const file = keyFile();
            if (!file)
                throw new DictationError("not_configured");
            return readFile(file);
        },
    };
}
export class DictationError extends Error {
    constructor(readonly reason: string) { super(reason); this.name = "DictationError"; }
}
export async function mintDictationToken(key: string, fetcher: typeof fetch = fetch): Promise<string> {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        let response: Response;
        try {
            response = await fetcher(DICTATION_TOKEN_URL, { method: "POST", redirect: "error", signal: controller.signal,
                headers: { "xi-api-key": key, accept: "application/json" } });
        }
        catch {
            throw new DictationError("eleven_unreachable");
        }
        if (response.status === 401 || response.status === 403)
            throw new DictationError("eleven_unauthorized");
        if (response.status === 429)
            throw new DictationError("eleven_rate_limited");
        if (!response.ok)
            throw new DictationError("eleven_unavailable");
        const reader = response.body?.getReader();
        if (!reader)
            throw new DictationError("eleven_unavailable");
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
            let next: Awaited<ReturnType<typeof reader.read>>;
            try {
                next = await reader.read();
            }
            catch {
                throw new DictationError("eleven_unreachable");
            }
            if (next.done)
                break;
            size += next.value.byteLength;
            if (size > MAX_BYTES) {
                void reader.cancel().catch(() => { });
                throw new DictationError("eleven_unavailable");
            }
            chunks.push(next.value);
        }
        let token: unknown;
        try {
            token = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.token;
        }
        catch {
            token = null;
        }
        if (typeof token !== "string" || !TOKEN.test(token))
            throw new DictationError("eleven_unavailable");
        return token;
    }
    finally {
        clearTimeout(timer);
    }
}
export function dictationLimiter(now: () => number = Date.now, max = DICTATION_TOKENS_PER_WINDOW, windowMs = DICTATION_WINDOW_MS) {
    const minted: number[] = [];
    return () => {
        const t = now();
        while (minted.length && minted[0] <= t - windowMs)
            minted.shift();
        if (minted.length >= max)
            return false;
        minted.push(t);
        return true;
    };
}
export const dictationMessage = (reason: string) => ({
    eleven_unauthorized: "ElevenLabs refused the saved key.",
    eleven_rate_limited: "ElevenLabs is rate limiting dictation. Try again shortly.",
    not_configured: "Dictation needs the ElevenLabs key in Settings.",
    key_unavailable: "The ElevenLabs key could not be opened on this machine.",
} as Record<string, string>)[reason] ?? "Dictation is unavailable right now.";
