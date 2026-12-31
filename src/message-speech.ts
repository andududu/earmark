import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ELEVEN_HOST, elevenAccountCheck, elevenFailure } from "./resident-call-audio-eleven.js";
import { CALL_AUDIO_MODEL } from "./resident-call-audio.js";
import { dictationLimiter, type DictationKey } from "./dictation.js";
import type { CallAudioProvider } from "./resident-call-audio.js";
import type { LocalVoiceConfig } from "./resident-call-audio-local.js";
import { localSelection } from "./call-voice-choice.js";
import { wavHeader } from "./call-recorder.js";
export const SPEECH_API = "/api/v1/ledger/resident/speech";
export const SPEECH_SETTINGS_API = `${SPEECH_API}/settings`;
export const SPEECH_VOICES_API = `${SPEECH_API}/voices`;
// Public George catalogue voice from the ElevenLabs quickstart:
// https://elevenlabs.io/docs/eleven-api/quickstart/
export const SPEECH_FALLBACK_VOICE = "JBFqnCBsd6RMkjVDRZzb";
export const SPEECH_FORMAT = "mp3_44100_128";
export const SPEECH_MAX_INPUT = 100000, SPEECH_MAX_SPOKEN = 12000;
export const SPEECH_FIRST_PART = 400, SPEECH_PART = 2500;
export const SPEECH_CALLS_PER_WINDOW = 120, SPEECH_WINDOW_MS = 10 * 60000;
export const SPEECH_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const TIMEOUT_MS = 30000, MAX_AUDIO_BYTES = 12 * 1024 * 1024, CONTEXT_CHARS = 300;
export const SPEECH_TICKET_MS = 15 * 60000, SPEECH_TICKETS_MAX = 64;
const TICKET = /^[A-Za-z0-9_-]{24}$/;
const VOICES_TTL_MS = 10 * 60000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const VOICE_KEY = "speech_voice_id";
export class SpeechError extends Error {
    constructor(readonly reason: string) { super(reason); this.name = "SpeechError"; }
}
export const speechMessage = (reason: string) => ({
    catalog_disabled: "The cloud voice catalogue is off. Enable its use in the hub settings file.",
    not_configured: "Reading aloud needs the ElevenLabs key in Settings.",
    key_unavailable: "The ElevenLabs key could not be opened on this machine.",
    eleven_unauthorized: "ElevenLabs refused the saved key.",
    eleven_quota: "The ElevenLabs account is out of credits.",
    eleven_voice_not_found: "That voice is not available. Pick another in Settings.",
    eleven_rate_limited: "ElevenLabs is busy. Try again shortly.",
    local_rate_limited: "Too much read aloud just now. Try again in a few minutes.",
    eleven_timeout: "ElevenLabs took too long to answer.",
    local_unavailable: "The selected local voice could not read this, and cloud fallback is unavailable.",
    local_not_configured: "The selected local voice has no configured address. Restore its address, or ask your assistant to switch the call voice to ElevenLabs.",
    voice_unavailable: "The saved voice settings could not be read. Check them before playing audio.",
    nothing_to_say: "Nothing to read aloud in this message.",
} as Record<string, string>)[reason] ?? "Reading aloud is unavailable right now.";
export function speakableText(markdown: string): string {
    let t = String(markdown ?? "").replace(/\r\n?/g, "\n");
    t = t.replace(/(^|\n)\s*(```|~~~)[\s\S]*?(?:\n\s*\2[^\n]*|$)/g, "$1\nCode block.\n");
    t = t.replace(/<[^>\n]{1,200}>/g, m => /^<https?:/i.test(m) ? "link" : " ");
    t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    t = t.replace(/\bhttps?:\/\/[^\s)]*[^\s).,;:!?'"]/gi, "link");
    t = t.replace(/`([^`\n]*)`/g, "$1");
    t = t.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, "");
    t = t.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*(?::?-{3,}:?)?[ \t]*$\n?/gm, "");
    t = t.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
    t = t.replace(/^[ \t]*>[ \t]?/gm, "");
    t = t.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");
    t = t.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_m, row: string) => row.split("|").map(c => c.trim()).filter(Boolean).join(", ") + ".");
    t = t.replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, "$2");
    t = t.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1$2");
    t = t.replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2");
    const paragraphs = t.split(/\n\s*\n/).map(p => p.split("\n").map(l => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n"))
        .filter(p => /[\p{L}\p{N}]/u.test(p));
    let spoken = paragraphs.join("\n\n");
    if (spoken.length > SPEECH_MAX_SPOKEN) {
        const at = /[\uD800-\uDBFF]/.test(spoken[SPEECH_MAX_SPOKEN - 1]) ? SPEECH_MAX_SPOKEN - 1 : SPEECH_MAX_SPOKEN;
        const cut = spoken.slice(0, at);
        const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
        spoken = (end > SPEECH_MAX_SPOKEN / 2 ? cut.slice(0, end + 1) : cut).trim();
    }
    return spoken;
}
export function speechParts(text: string, first = SPEECH_FIRST_PART, rest = SPEECH_PART): string[] {
    const units: string[] = [];
    for (const paragraph of text.split(/\n{2,}/)) {
        const sentences = paragraph.match(/[^.!?。！？\n]+(?:[.!?。！？]+["'’”」』)\]]*|\n|$)\s*/g) ?? [paragraph];
        sentences.forEach((s, i) => units.push(i === sentences.length - 1 ? s.trimEnd() + "\n\n" : s));
    }
    const parts: string[] = [];
    let current = "";
    const limit = () => (parts.length ? rest : first);
    const flush = () => { if (current.trim())
        parts.push(current.trim()); current = ""; };
    const cut = (word: string) => {
        let left = Array.from(word);
        while (left.length) {
            let piece = "", taken = 0;
            while (taken < left.length && (current + piece + left[taken]).trim().length <= limit())
                piece += left[taken++];
            if (!taken) {
                if (current.trim()) {
                    flush();
                    continue;
                }
                piece = left[0];
                taken = 1;
            }
            current += piece;
            left = left.slice(taken);
            if (left.length)
                flush();
        }
    };
    for (const unit of units) {
        if ((current + unit).trim().length <= limit()) {
            current += unit;
            continue;
        }
        flush();
        if (unit.trim().length <= limit()) {
            current = unit;
            continue;
        }
        for (const word of unit.split(/(\s+)/)) {
            if (!word)
                continue;
            if ((current + word).trim().length <= limit()) {
                if (current || word.trim())
                    current += word;
                continue;
            }
            if (!word.trim()) {
                flush();
                continue;
            }
            flush();
            cut(word);
        }
    }
    flush();
    return parts;
}
type SpeechInput = {
    key: string;
    voiceId: string;
    model: string;
    text: string;
    previousText?: string;
    nextText?: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
};
export async function streamSpeech(input: SpeechInput, onChunk: (chunk: Uint8Array) => void): Promise<void> {
    if (!ID.test(input.voiceId))
        throw new SpeechError("eleven_voice_not_found");
    if (!ID.test(input.model))
        throw new SpeechError("unusable_model_id");
    const call = input.fetch ?? fetch;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), input.timeoutMs ?? TIMEOUT_MS);
    try {
        let response: Response;
        try {
            response = await call(`${ELEVEN_HOST}/v1/text-to-speech/${input.voiceId}/stream?output_format=${SPEECH_FORMAT}`, {
                method: "POST", redirect: "error", signal: controller.signal,
                headers: { "xi-api-key": input.key, "content-type": "application/json", accept: "audio/mpeg" },
                body: JSON.stringify({ text: input.text, model_id: input.model,
                    ...(input.previousText ? { previous_text: input.previousText.slice(-CONTEXT_CHARS) } : {}),
                    ...(input.nextText ? { next_text: input.nextText.slice(0, CONTEXT_CHARS) } : {}) }),
            });
        }
        catch (e) {
            throw new SpeechError(e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError") ? "eleven_timeout" : "eleven_unreachable");
        }
        if (!response.ok) {
            void response.body?.cancel().catch(() => { });
            throw new SpeechError(elevenFailure(response.status));
        }
        const type = (response.headers.get("content-type") ?? "").toLowerCase().split(";")[0].trim();
        if (type && type !== "audio/mpeg" && type !== "audio/mp3") {
            void response.body?.cancel().catch(() => { });
            throw new SpeechError("eleven_unexpected_payload");
        }
        const reader = response.body?.getReader();
        if (!reader)
            throw new SpeechError("eleven_empty_body");
        let size = 0;
        for (;;) {
            let next: Awaited<ReturnType<typeof reader.read>>;
            try {
                next = await reader.read();
            }
            catch (e) {
                throw new SpeechError(e instanceof Error && e.name === "AbortError" ? "eleven_timeout" : "eleven_unreachable");
            }
            if (next.done)
                break;
            if (!next.value.byteLength)
                continue;
            size += next.value.byteLength;
            if (size > MAX_AUDIO_BYTES) {
                void reader.cancel().catch(() => { });
                throw new SpeechError("eleven_payload_too_large");
            }
            onChunk(next.value);
        }
        if (!size)
            throw new SpeechError("eleven_empty_body");
    }
    finally {
        clearTimeout(timer);
    }
}
class SpeechJob {
    readonly chunks: Uint8Array[] = [];
    done = false;
    error: SpeechError | null = null;
    private readonly listeners = new Set<() => void>();
    finished!: Promise<Buffer>;
    format: SpeechFormat | null;
    hash: string;
    private settle!: () => void;
    readonly started = new Promise<void>(resolve => { this.settle = resolve; });
    constructor(hash: string, format: SpeechFormat | null) { this.hash = hash; this.format = format; }
    push(chunk: Uint8Array) { this.chunks.push(chunk); this.settle(); this.notify(); }
    end(error: SpeechError | null) { this.done = true; this.error = error; this.settle(); this.notify(); }
    private notify() { for (const l of [...this.listeners])
        l(); }
    stream(): ReadableStream<Uint8Array> {
        let next = 0, listener: (() => void) | null = null;
        const stop = () => { if (listener)
            this.listeners.delete(listener); listener = null; };
        return new ReadableStream<Uint8Array>({
            pull: controller => new Promise<void>(resolve => {
                const step = () => {
                    if (next < this.chunks.length) {
                        stop();
                        controller.enqueue(this.chunks[next++]);
                        resolve();
                        return;
                    }
                    if (this.done) {
                        stop();
                        if (this.error)
                            controller.error(this.error);
                        else
                            controller.close();
                        resolve();
                        return;
                    }
                    if (!listener) {
                        listener = step;
                        this.listeners.add(step);
                    }
                };
                step();
            }),
            cancel: () => stop(),
        });
    }
}
export type SpeechFormat = "mp3" | "wav";
export const SPEECH_CONTENT_TYPE: Record<SpeechFormat, string> = { mp3: "audio/mpeg", wav: "audio/wav" };
export class SpeechCache {
    constructor(readonly dir: string, readonly maxBytes = SPEECH_CACHE_MAX_BYTES) { }
    private file(hash: string, format: SpeechFormat) { return path.join(this.dir, `${hash}.${format}`); }
    get(hash: string, format: SpeechFormat = "mp3"): Buffer | null {
        try {
            const bytes = fs.readFileSync(this.file(hash, format));
            const now = new Date();
            try {
                fs.utimesSync(this.file(hash, format), now, now);
            }
            catch { }
            return bytes.length ? bytes : null;
        }
        catch {
            return null;
        }
    }
    put(hash: string, bytes: Buffer, format: SpeechFormat = "mp3"): void {
        try {
            fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
            const temp = path.join(this.dir, `.${hash}.${randomBytes(4).toString("hex")}.tmp`);
            fs.writeFileSync(temp, bytes, { mode: 0o600 });
            fs.renameSync(temp, this.file(hash, format));
            this.prune();
        }
        catch { }
    }
    prune(): void {
        const files = fs.readdirSync(this.dir).filter(name => /^[a-f0-9]{64}\.(mp3|wav)$/.test(name)).flatMap(name => {
            const stat = fs.lstatSync(path.join(this.dir, name));
            return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() ? [{ name, size: stat.size, at: stat.mtimeMs }] : [];
        }).sort((a, b) => a.at - b.at);
        let total = files.reduce((sum, f) => sum + f.size, 0);
        for (const file of files) {
            if (total <= this.maxBytes)
                break;
            try {
                fs.rmSync(path.join(this.dir, file.name));
                total -= file.size;
            }
            catch { }
        }
    }
}
export interface MessageSpeechOptions {
    key?: DictationKey;
    defaultVoice: () => string | null;
    model: () => string | null;
    cacheDir: string;
    fetch?: typeof fetch;
    catalogFetch?: typeof fetch;
    catalogAllowed?: () => boolean;
    allowed?: () => boolean;
    fallbackAllowed?: () => boolean;
    now?: () => number;
    voiceChoice?: () => string;
    local?: {
        provider: CallAudioProvider;
        config: () => LocalVoiceConfig | null;
    };
    log?: (message: string) => void;
}
export interface SpeechSettings {
    available: boolean;
    reason: string | null;
    voice_id: string;
    source: "setting" | "call" | "default";
    default_voice_id: string;
    model: string;
    provider: string;
    fallback_available: boolean;
}
export const SPEECH_LOCAL_FIRST_AUDIO_MS = 2000;
export function messageSpeech(db: DB, options: MessageSpeechOptions) {
    db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
    const cache = new SpeechCache(options.cacheDir);
    const allowed = options.allowed ?? dictationLimiter(options.now, SPEECH_CALLS_PER_WINDOW, SPEECH_WINDOW_MS);
    const inflight = new Map<string, SpeechJob>();
    const tickets = new Map<string, {
        hash: string;
        format: SpeechFormat;
        job: SpeechJob | null;
        expires: number;
    }>();
    let voices: {
        at: number;
        value: {
            voices: {
                id: string;
                name: string;
                category: string | null;
            }[];
            truncated: boolean;
        };
    } | null = null;
    const now = options.now ?? Date.now;
    const model = () => { const m = options.model(); return m && ID.test(m) ? m : CALL_AUDIO_MODEL; };
    const fallback = () => { const v = options.defaultVoice(); return v && ID.test(v) ? v : SPEECH_FALLBACK_VOICE; };
    const saved = () => {
        const row = db.prepare("SELECT v FROM meta WHERE k=?").get(VOICE_KEY) as {
            v: string | null;
        } | undefined;
        return row?.v && ID.test(row.v) ? row.v : null;
    };
    const localVoice = (): {
        provider: string;
        model: string;
        voice: string;
        config: LocalVoiceConfig | null;
    } | null => {
        try {
            const choice = options.voiceChoice?.() ?? "elevenlabs", sel = localSelection(choice);
            if (!sel)
                return null;
            const config = options.local?.config() ?? null;
            return { provider: choice, model: sel.model ?? "", voice: sel.voice ?? config?.voice ?? "", config };
        }
        catch {
            throw new SpeechError("voice_unavailable");
        }
    };
    const elevenReady = () => !!options.key && options.key.ready().available;
    const ready = () => {
        const local = localVoice();
        if (local)
            return { available: !!local.config, reason: local.config ? null : speechMessage("local_not_configured") };
        if (!options.key)
            return { available: false, reason: speechMessage("not_configured") };
        const r = options.key.ready();
        return r.available ? r : { available: false, reason: speechMessage("not_configured") };
    };
    const openKey = async () => {
        if (!options.key || !elevenReady())
            throw new SpeechError("not_configured");
        try {
            return await options.key.open();
        }
        catch {
            throw new SpeechError("key_unavailable");
        }
    };
    return {
        settings(): SpeechSettings {
            const chosen = saved(), configured = options.defaultVoice();
            const r = ready();
            return { available: r.available, reason: r.reason, voice_id: chosen ?? fallback(),
                source: chosen ? "setting" : configured && ID.test(configured) ? "call" : "default",
                default_voice_id: fallback(), model: model(), provider: localVoice()?.provider ?? "elevenlabs", fallback_available: options.fallbackAllowed?.() === true && elevenReady() };
        },
        setVoice(voice: string | null): void {
            if (voice === null)
                db.prepare("DELETE FROM meta WHERE k=?").run(VOICE_KEY);
            else {
                if (!ID.test(voice))
                    throw new SpeechError("unusable_voice_id");
                db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(VOICE_KEY, voice);
            }
        },
        async voices() {
            if (options.catalogAllowed && !options.catalogAllowed())
                throw new SpeechError("catalog_disabled");
            if (voices && now() - voices.at < VOICES_TTL_MS)
                return voices.value;
            const key = await openKey();
            const check = await elevenAccountCheck({ key, model: model(), voiceId: null, fetch: options.catalogFetch ?? options.fetch, maxPages: 3 });
            if (!check.voices.length)
                throw new SpeechError(check.reason && /^eleven_[a-z_]+$/.test(check.reason) ? check.reason : "eleven_unavailable");
            const value = { voices: check.voices, truncated: check.truncated };
            voices = { at: now(), value };
            return value;
        },
        async speak(text: string, part: number): Promise<{
            audio: Buffer;
            part: number;
            parts: number;
            cached: boolean;
            format: SpeechFormat;
        }> {
            const p = prepare(text, part);
            if (p.hit)
                return { audio: p.hit.bytes, part, parts: p.parts, cached: true, format: p.hit.format };
            const audio = await p.job!.finished;
            return { audio, part, parts: p.parts, cached: false, format: p.job!.format ?? "mp3" };
        },
        start(text: string, part: number): {
            ticket: string;
            part: number;
            parts: number;
            cached: boolean;
        } {
            const p = prepare(text, part), at = now();
            for (const [t, v] of tickets)
                if (v.expires <= at)
                    tickets.delete(t);
            while (tickets.size >= SPEECH_TICKETS_MAX)
                tickets.delete(tickets.keys().next().value!);
            const ticket = randomBytes(18).toString("base64url");
            tickets.set(ticket, { hash: p.hit?.hash ?? p.hash, format: p.hit?.format ?? "mp3", job: p.job, expires: at + SPEECH_TICKET_MS });
            return { ticket, part, parts: p.parts, cached: Boolean(p.hit) };
        },
        async audio(ticket: string): Promise<{
            bytes: Buffer;
            format: SpeechFormat;
        } | {
            stream: ReadableStream<Uint8Array>;
            format: SpeechFormat;
        } | {
            failed: string;
        } | null> {
            if (!TICKET.test(ticket))
                return null;
            const t = tickets.get(ticket);
            if (!t || t.expires <= now()) {
                tickets.delete(ticket);
                return null;
            }
            const job = t.job;
            if (job && job.format === null)
                await job.started;
            if (!job || (job.done && !job.error)) {
                const format = job?.format ?? t.format, hash = job?.hash ?? t.hash;
                const bytes = cache.get(hash, format) ?? (job ? Buffer.concat(job.chunks) : null);
                return bytes?.length ? { bytes, format } : { failed: "eleven_unavailable" };
            }
            if (job.done && job.error)
                return { failed: job.error.reason };
            return { stream: job.stream(), format: job.format ?? "mp3" };
        },
    };
    function prepare(text: string, part: number): {
        hash: string;
        parts: number;
        hit: {
            bytes: Buffer;
            hash: string;
            format: SpeechFormat;
        } | null;
        job: SpeechJob | null;
    } {
        const spoken = speakableText(text);
        const parts = speechParts(spoken);
        if (!parts.length)
            throw new SpeechError("nothing_to_say");
        if (!Number.isSafeInteger(part) || part < 0 || part >= parts.length)
            throw new SpeechError("no_such_part");
        const voice = saved() ?? fallback(), m = model();
        const elevenHash = createHash("sha256").update(JSON.stringify(["v1", voice, m, SPEECH_FORMAT, spoken, part])).digest("hex");
        const local = localVoice();
        if (local && !local.config)
            throw new SpeechError("local_not_configured");
        const localHash = local ? createHash("sha256").update(JSON.stringify(["local-v1", local.provider, local.model, local.voice, "pcm24k-wav", spoken, part])).digest("hex") : null;
        const hash = localHash ?? elevenHash;
        if (localHash) {
            const bytes = cache.get(localHash, "wav");
            if (bytes)
                return { hash, parts: parts.length, hit: { bytes, hash: localHash, format: "wav" }, job: null };
        }
        let job = inflight.get(hash);
        if (job)
            return { hash, parts: parts.length, hit: null, job };
        const elevenHit = !local ? cache.get(elevenHash, "mp3") : null;
        if (elevenHit)
            return { hash, parts: parts.length, hit: { bytes: elevenHit, hash: elevenHash, format: "mp3" }, job: null };
        if (!ready().available)
            throw new SpeechError("not_configured");
        if (!allowed())
            throw new SpeechError("local_rate_limited");
        const made = job = new SpeechJob(hash, local ? null : "mp3");
        const eleven = async (): Promise<Buffer> => {
            made.format = "mp3";
            made.hash = elevenHash;
            const cached = cache.get(elevenHash, "mp3");
            if (cached) {
                made.push(cached);
                return cached;
            }
            const key = await openKey();
            await streamSpeech({ key, voiceId: voice, model: m, text: parts[part],
                previousText: parts[part - 1], nextText: parts[part + 1], fetch: options.fetch }, chunk => made.push(chunk));
            const audio = Buffer.concat(made.chunks);
            cache.put(elevenHash, audio, "mp3");
            return audio;
        };
        made.finished = (async () => {
            try {
                let audio: Buffer;
                if (local) {
                    let wav: Buffer | null = null;
                    try {
                        wav = await localPart(local, parts[part]);
                    }
                    catch (e) {
                        const reason = e instanceof SpeechError ? e.reason : "local_failed";
                        try {
                            options.log?.(`read aloud: ${local.provider} ${reason}; ElevenLabs made the part`);
                        }
                        catch { }
                        if (options.fallbackAllowed?.() !== true || !elevenReady())
                            throw new SpeechError("local_unavailable");
                    }
                    if (wav) {
                        made.format = "wav";
                        made.push(wav);
                        cache.put(localHash!, wav, "wav");
                        audio = wav;
                    }
                    else
                        audio = await eleven();
                }
                else
                    audio = await eleven();
                made.end(null);
                return audio;
            }
            catch (e) {
                const error = e instanceof SpeechError ? e : new SpeechError("eleven_unavailable");
                made.end(error);
                throw error;
            }
            finally {
                inflight.delete(hash);
            }
        })();
        made.finished.catch(() => { });
        inflight.set(hash, made);
        return { hash, parts: parts.length, hit: null, job };
    }
    async function localPart(local: NonNullable<ReturnType<typeof localVoice>>, text: string): Promise<Buffer> {
        const config = local.config;
        if (!config)
            throw new SpeechError("local_not_configured");
        const abort = new AbortController();
        const first = setTimeout(() => abort.abort(), Math.max(config.firstAudioMs, SPEECH_LOCAL_FIRST_AUDIO_MS));
        const total = setTimeout(() => abort.abort(), TIMEOUT_MS);
        const chunks: Uint8Array[] = [];
        let size = 0, session: Awaited<ReturnType<CallAudioProvider["open"]>> | null = null;
        const timedOut = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new SpeechError("local_timeout")), { once: true }));
        timedOut.catch(() => { });
        const owned = <T>(p: Promise<T>): Promise<T> => Promise.race([p, timedOut]);
        let iterator: AsyncIterator<Uint8Array> | null = null;
        try {
            const opening = options.local!.provider.open({ key: "", voiceId: local.voice, model: local.model, mime: "", signal: abort.signal });
            opening.then(s => { if (abort.signal.aborted) {
                try {
                    s.close();
                }
                catch { }
            } }, () => { });
            session = await owned(opening);
            await owned(session.send(text));
            iterator = session.receive()[Symbol.asyncIterator]();
            for (;;) {
                const next = await owned(iterator.next());
                if (next.done)
                    break;
                const chunk = next.value;
                if (!chunk.byteLength)
                    continue;
                if (!size)
                    clearTimeout(first);
                size += chunk.byteLength;
                if (size > MAX_AUDIO_BYTES)
                    throw new SpeechError("local_payload_too_large");
                chunks.push(chunk);
            }
            if (abort.signal.aborted)
                throw new SpeechError("local_timeout");
            if (!size || size % 2)
                throw new SpeechError(size ? "local_truncated_sample" : "local_empty_body");
            const pcm = Buffer.concat(chunks);
            return Buffer.concat([wavHeader(pcm.byteLength, 24000), pcm]);
        }
        catch (e) {
            if (e instanceof SpeechError)
                throw e;
            const reason = (e as {
                reason?: unknown;
            })?.reason;
            throw new SpeechError(abort.signal.aborted ? "local_timeout" : typeof reason === "string" && /^local_[a-z_]+$/.test(reason) ? reason : "local_failed");
        }
        finally {
            clearTimeout(first);
            clearTimeout(total);
            if (!abort.signal.aborted)
                abort.abort();
            try {
                void iterator?.return?.()?.catch?.(() => { });
            }
            catch { }
            try {
                session?.close();
            }
            catch { }
        }
    }
}
export type MessageSpeech = ReturnType<typeof messageSpeech>;
const STATUS: Record<string, number> = {
    catalog_disabled: 503, not_configured: 503, local_not_configured: 503, voice_unavailable: 503, key_unavailable: 503, local_rate_limited: 429, nothing_to_say: 422, no_such_part: 400, unusable_voice_id: 400,
};
function byteRange(header: string | undefined, size: number): [
    number,
    number
] | null {
    const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
    if (!m || (!m[1] && !m[2]))
        return null;
    let start: number, end: number;
    if (!m[1]) {
        const n = Number(m[2]);
        if (!n)
            return null;
        start = Math.max(0, size - n);
        end = size - 1;
    }
    else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    }
    return start <= end && start < size ? [start, end] : null;
}
export function mountMessageSpeech(app: Hono, speech: MessageSpeech, gates: {
    owner: (c: any) => boolean;
    ownerWrite: (c: any) => boolean;
    csrfFor: (c: any) => string | null;
}): void {
    const fail = (c: any, e: unknown) => {
        const reason = e instanceof SpeechError ? e.reason : "eleven_unavailable";
        return c.json({ error: speechMessage(reason), reason }, (STATUS[reason] ?? 502) as any);
    };
    app.get(SPEECH_SETTINGS_API, c => {
        if (!gates.owner(c))
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "no-store");
        try {
            return c.json({ ...speech.settings(), csrf_token: gates.csrfFor(c) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.put(SPEECH_SETTINGS_API, async (c) => {
        if (!gates.ownerWrite(c))
            return c.json({ error: "Change the voice from the signed-in dashboard." }, 403);
        c.header("Cache-Control", "no-store");
        const b = await c.req.json().catch(() => null) as {
            voice_id?: unknown;
        } | null;
        if (!b || (b.voice_id !== null && typeof b.voice_id !== "string"))
            return c.json({ error: "Supply voice_id, or null for the default." }, 400);
        try {
            speech.setVoice(b.voice_id === null ? null : b.voice_id.trim());
        }
        catch (e) {
            return fail(c, e);
        }
        try {
            return c.json({ ...speech.settings(), csrf_token: gates.csrfFor(c) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(SPEECH_VOICES_API, async (c) => {
        if (!gates.owner(c))
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "no-store");
        try {
            return c.json(await speech.voices());
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(SPEECH_API, async (c) => {
        if (!gates.ownerWrite(c))
            return c.json({ error: "Play messages from the signed-in dashboard." }, 403);
        c.header("Cache-Control", "no-store");
        const b = await c.req.json().catch(() => null) as {
            text?: unknown;
            part?: unknown;
            stream?: unknown;
        } | null;
        if (!b || typeof b.text !== "string" || !b.text.trim() || b.text.length > SPEECH_MAX_INPUT)
            return c.json({ error: "Supply the message text.", reason: "bad_request" }, 400);
        const part = b.part === undefined ? 0 : b.part;
        if (typeof part !== "number" || !Number.isSafeInteger(part))
            return c.json({ error: "part must be a whole number.", reason: "bad_request" }, 400);
        if (b.stream === true) {
            try {
                const out = speech.start(b.text, part);
                return c.json({ url: `${SPEECH_API}/audio/${out.ticket}`, part: out.part, parts: out.parts, cached: out.cached });
            }
            catch (e) {
                return fail(c, e);
            }
        }
        try {
            const out = await speech.speak(b.text, part);
            return new Response(new Uint8Array(out.audio), { status: 200, headers: {
                    "content-type": SPEECH_CONTENT_TYPE[out.format], "content-length": String(out.audio.length), "cache-control": "no-store",
                    "x-speech-part": String(out.part), "x-speech-parts": String(out.parts), "x-speech-cache": out.cached ? "hit" : "miss",
                } });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(`${SPEECH_API}/audio/:ticket`, async (c) => {
        if (!gates.owner(c))
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "no-store");
        const out = await speech.audio(c.req.param("ticket") ?? "");
        if (!out)
            return c.json({ error: "This audio has expired. Tap the speaker again.", reason: "expired" }, 404);
        if ("failed" in out)
            return fail(c, new SpeechError(out.failed));
        if (c.req.query("why") === "1")
            return c.json({ ok: true });
        if ("stream" in out)
            return new Response(out.stream, { status: 200, headers: { "content-type": SPEECH_CONTENT_TYPE[out.format], "cache-control": "no-store" } });
        const size = out.bytes.length, range = c.req.header("range") ? byteRange(c.req.header("range"), size) : null;
        if (c.req.header("range") && !range)
            return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "cache-control": "no-store" } });
        const [start, end] = range ?? [0, size - 1];
        return new Response(new Uint8Array(out.bytes.subarray(start, end + 1)), { status: range ? 206 : 200, headers: {
                "content-type": SPEECH_CONTENT_TYPE[out.format], "content-length": String(end - start + 1), "accept-ranges": "bytes", "cache-control": "no-store",
                ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {})
            } });
    });
}
