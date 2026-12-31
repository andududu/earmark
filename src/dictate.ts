import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DictationKey } from "./dictation.js";
import { ELEVEN_HOST } from "./resident-call-audio-eleven.js";
import { MeetingSttError, meetingSttMessage } from "./meetings.js";
import type { DictationCleaner, DictationCleanupConfig } from "./owner-dictation.js";
export interface DictateConfig {
    enabled: boolean;
    maxSeconds: number;
    sttModel: string;
    cleanup: boolean;
    cleanupTimeoutMs: number;
}
export const DICTATE_DEFAULTS: DictateConfig = { enabled: false, maxSeconds: 120, sttModel: "scribe_v2", cleanup: true, cleanupTimeoutMs: 2500 };
const MODEL = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export function dictateConfig(raw: unknown): DictateConfig {
    const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const seconds = Number(r.maxSeconds), wait = Number(r.cleanupTimeoutMs);
    return {
        cleanup: r.cleanup !== false,
        cleanupTimeoutMs: Number.isFinite(wait) && r.cleanupTimeoutMs != null ? Math.min(5000, Math.max(500, Math.round(wait))) : DICTATE_DEFAULTS.cleanupTimeoutMs,
        enabled: r.enabled === true,
        maxSeconds: Number.isFinite(seconds) ? Math.min(120, Math.max(5, Math.round(seconds))) : DICTATE_DEFAULTS.maxSeconds,
        sttModel: typeof r.sttModel === "string" && MODEL.test(r.sttModel) ? r.sttModel : DICTATE_DEFAULTS.sttModel,
    };
}
export const DICTATE_BYTES_PER_SECOND = 32000;
const MIN_SECONDS = 0.3;
const HARD_MAX_BYTES = DICTATE_BYTES_PER_SECOND * 121;
const STT_TIMEOUT_MS = 25000, STT_MAX_RESPONSE = 1024 * 1024, TEXT_MAX = 8000;
const WINDOW_MS = 10 * 60000, WINDOW_MAX = 120;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|\udb40[\udc00-\udc7f]/g;
export type ClipFormat = "pcm" | "aac";
export type ClipTranscriber = (clip: Buffer, model: string, format: ClipFormat) => Promise<string>;
export function adtsSeconds(clip: Buffer): number | null {
    let at = 0, frames = 0;
    while (at < clip.length) {
        if (clip.length - at < 8 || clip[at] !== 0xff || clip[at + 1] !== 0xf1 || (clip[at + 2] & 0xfd) !== 0x60 || (clip[at + 3] & 0xc0) !== 0x40)
            return null;
        if (clip[at + 6] & 3)
            return null;
        const size = (clip[at + 3] & 3) << 11 | clip[at + 4] << 3 | clip[at + 5] >> 5;
        if (size < 8 || size > clip.length - at)
            return null;
        at += size;
        frames++;
    }
    return frames ? frames * 1024 / 16000 : null;
}
export function elevenClipTranscriber(key: DictationKey, fetcher: typeof fetch = fetch): ClipTranscriber {
    return async (clip, model, format) => {
        let secret: string;
        try {
            secret = (await key.open()).trim();
        }
        catch {
            throw new MeetingSttError("eleven_key_unavailable");
        }
        if (!secret)
            throw new MeetingSttError("eleven_key_unavailable");
        const form = new FormData();
        form.set("model_id", model);
        if (format === "pcm")
            form.set("file_format", "pcm_s16le_16");
        form.set("tag_audio_events", "false");
        form.set("file", new Blob([new Uint8Array(clip)], { type: format === "aac" ? "audio/aac" : "application/octet-stream" }), `clip.${format}`);
        let response: Response;
        try {
            response = await fetcher(`${ELEVEN_HOST}/v1/speech-to-text`, { method: "POST", redirect: "error", body: form,
                signal: AbortSignal.timeout(STT_TIMEOUT_MS), headers: { "xi-api-key": secret, accept: "application/json" } });
        }
        catch {
            throw new MeetingSttError("eleven_unreachable");
        }
        if (response.status === 401 || response.status === 403)
            throw new MeetingSttError("eleven_unauthorized");
        if (response.status === 429)
            throw new MeetingSttError("eleven_rate_limited");
        if (response.status === 402)
            throw new MeetingSttError("eleven_quota");
        if (!response.ok)
            throw new MeetingSttError(`eleven_http_${response.status}`);
        let text: string;
        try {
            text = await response.text();
        }
        catch {
            throw new MeetingSttError("eleven_unreachable");
        }
        if (text.length > STT_MAX_RESPONSE)
            throw new MeetingSttError("eleven_response_too_large");
        let body: any;
        try {
            body = JSON.parse(text);
        }
        catch {
            throw new MeetingSttError("eleven_bad_response");
        }
        if (!body || typeof body.text !== "string")
            throw new MeetingSttError("eleven_bad_response");
        return body.text;
    };
}
export const dictatedText = (raw: string): string => Array.from(raw.replace(/[\t\n\r\u2028\u2029]+/g, " ").replace(UNSAFE, "").replace(/ {2,}/g, " ").trim()).slice(0, TEXT_MAX).join("");
export type ClipCleaner = (text: string, signal: AbortSignal) => Promise<string | null>;
export function cleanupPieces(text: string, max = 1500): string[] {
    const pieces: string[] = [];
    let rest = text.trim();
    while (rest.length > max) {
        const head = rest.slice(0, max);
        const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
        const cut = stop >= max / 2 ? stop + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : max;
        pieces.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest)
        pieces.push(rest);
    return pieces;
}
export function clipCleaner(cleaner: () => DictationCleaner | null, config: () => DictationCleanupConfig): ClipCleaner {
    return async (text, signal) => {
        const clean = cleaner();
        if (!clean)
            return null;
        const out = await clean(cleanupPieces(text), { kind: "hold_to_dictate", messageId: 0, signal, config: config(), meta: {} });
        return out ? out.join(" ") : null;
    };
}
export function silentPcm(pcm: Buffer): boolean {
    for (let i = 0; i < pcm.length; i++)
        if (pcm[i] !== 0)
            return false;
    return true;
}
export interface DictateMountOptions {
    config: () => DictateConfig;
    ownDevices: () => string[];
    hubMachine: string;
    transcriber: ClipTranscriber | null;
    cleaner?: ClipCleaner | null;
    log?: (line: string) => void;
    now?: () => number;
}
export const DICTATE_ROUTE = "/api/v1/ledger/dictate/transcribe";
export function mountDictate(app: Hono, authMachine: (c: any) => {
    ok: boolean;
    machine: string | null;
}, options: DictateMountOptions): void {
    const now = options.now ?? Date.now;
    const recent = new Map<string, number[]>();
    const device = (c: any): string | null => {
        if (!/^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim()))
            return null;
        const a = authMachine(c);
        return a.ok && a.machine && a.machine !== options.hubMachine && options.ownDevices().includes(a.machine) ? a.machine : null;
    };
    const refused = (c: any) => c.json({ error: "One of Owner's Macs must send this with its own machine token." }, 401);
    app.post(DICTATE_ROUTE, async (c, next) => device(c) ? next() : refused(c), bodyLimit({ maxSize: HARD_MAX_BYTES, onError: c => c.json({ error: "A clip is at most 120 seconds." }, 413) }), async (c) => {
        const machine = device(c);
        if (!machine)
            return refused(c);
        const cfg = options.config();
        if (!cfg.enabled)
            return c.json({ error: "Dictation is off on the hub (dictate.enabled)." }, 404);
        if (!options.transcriber)
            return c.json({ error: meetingSttMessage("eleven_key_unavailable"), reason: "eleven_key_unavailable" }, 503);
        const at = now();
        const times = (recent.get(machine) ?? []).filter(t => at - t < WINDOW_MS);
        if (times.length >= WINDOW_MAX) {
            recent.set(machine, times);
            return c.json({ error: "Too many dictations in ten minutes." }, 429);
        }
        times.push(at);
        recent.set(machine, times);
        const clip = Buffer.from(await c.req.arrayBuffer());
        const uploadMs = now() - at;
        const format: ClipFormat = c.req.header("content-type")?.split(";")[0].trim().toLowerCase() === "audio/aac" ? "aac" : "pcm";
        const seconds = format === "aac" ? adtsSeconds(clip) : clip.length % 2 ? null : clip.length / DICTATE_BYTES_PER_SECOND;
        if (seconds === null || seconds < MIN_SECONDS)
            return c.json({ error: "A clip is 16 kHz mono, 16-bit PCM or AAC in ADTS frames, of at least 0.3 seconds." }, 400);
        if (seconds > cfg.maxSeconds + 1)
            return c.json({ error: `A clip is at most ${cfg.maxSeconds} seconds.` }, 413);
        if (format === "pcm" && silentPcm(clip))
            return c.json({ text: "", silent: true });
        try {
            const raw = dictatedText(await options.transcriber(clip, cfg.sttModel, format));
            const sttMs = now() - at - uploadMs;
            let text = raw, cleanup = !cfg.cleanup ? "off" : !options.cleaner ? "unavailable" : !raw ? "nothing" : "";
            const began = now();
            if (!cleanup) {
                const stop = new AbortController();
                const timer = setTimeout(() => stop.abort(), cfg.cleanupTimeoutMs);
                try {
                    const late = new Promise<null>(done => stop.signal.addEventListener("abort", () => done(null), { once: true }));
                    const out = await Promise.race([options.cleaner!(raw, stop.signal), late]);
                    const cleaned = typeof out === "string" ? dictatedText(out) : "";
                    cleanup = cleaned ? (cleaned === raw ? "unchanged" : "cleaned") : stop.signal.aborted ? "timeout" : "failed";
                    if (cleaned)
                        text = cleaned;
                }
                catch {
                    cleanup = "failed";
                }
                finally {
                    clearTimeout(timer);
                }
            }
            options.log?.(`dictate: ${machine} ${clip.length} bytes ${format} (${seconds.toFixed(1)} s), upload ${uploadMs} ms, stt ${sttMs} ms, cleanup ${cleanup} ${now() - began} ms, ${raw.length} -> ${text.length} characters, ${now() - at} ms in all`);
            return c.json({ text, cleanup });
        }
        catch (e) {
            const reason = e instanceof MeetingSttError ? e.reason : "eleven_failed";
            options.log?.(`dictate: ${machine} failed (${reason})`);
            return c.json({ error: meetingSttMessage(reason), reason }, reason === "eleven_rate_limited" ? 429 : 502);
        }
    });
}
