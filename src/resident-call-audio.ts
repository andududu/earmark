import fs from "node:fs";
export const CALL_AUDIO_MODEL = "eleven_flash_v2_5";
export const CALL_AUDIO_RATE = 24000, CALL_AUDIO_CHANNELS = 1, CALL_AUDIO_FORMAT = "s16le";
export const CALL_AUDIO_MIME = `audio/pcm;rate=${CALL_AUDIO_RATE};channels=${CALL_AUDIO_CHANNELS};format=${CALL_AUDIO_FORMAT}`;
const FIRST_BYTE_MS = 6000, TOTAL_MS = 120000, MAX_BYTES = 8 * 1024 * 1024, MAX_TEXT = 8000;
export interface CallAudioConfig {
    apiKeyFile?: string | null;
    voiceId?: string | null;
    model?: string | null;
    mime?: string | null;
}
export interface CallAudioReadiness {
    configured: boolean;
    voice: string | null;
    model: string;
    mime: string;
    reason: string | null;
}
export function readCallAudioKey(filename: string): string {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
            stat.size < 8 || stat.size > 1024)
            throw new Error();
        const key = fs.readFileSync(fd, "utf8").trim();
        if (!/^[\x21-\x7e]{8,512}$/.test(key))
            throw new Error();
        return key;
    }
    catch {
        throw new Error("The call audio key file is unavailable or needs owner-only permissions.");
    }
    finally {
        if (fd !== undefined)
            try {
                fs.closeSync(fd);
            }
            catch { }
    }
}
export type CallAudioKeySource = {
    kind: "file";
} | {
    kind: "vault";
    saved: boolean;
    usable: "last_observed_ready" | "unknown" | "unusable";
    open: () => Promise<string>;
};
export function callAudioReadiness(config: CallAudioConfig | null | undefined, read: (file: string) => string = readCallAudioKey, source: CallAudioKeySource = { kind: "file" }): CallAudioReadiness {
    const model = config?.model || CALL_AUDIO_MODEL, mime = config?.mime || CALL_AUDIO_MIME;
    const voice = typeof config?.voiceId === "string" && config.voiceId ? config.voiceId : null;
    const base = { configured: false, voice, model, mime };
    if (!config)
        return { ...base, reason: "Call audio is not configured on this machine yet." };
    if (source.kind === "vault") {
        if (!source.saved)
            return { ...base, reason: "No encrypted call audio key is saved on this machine yet." };
        if (source.usable === "unusable")
            return { ...base, reason: "An encrypted call audio key is saved here, but this machine's encryption key is unavailable, so it cannot be used." };
    }
    else {
        if (!config.apiKeyFile)
            return { ...base, reason: "No call audio key file is configured yet." };
        try {
            read(config.apiKeyFile);
        }
        catch {
            return { ...base, reason: "The call audio key file is unavailable or needs owner-only permissions." };
        }
    }
    if (!voice)
        return { ...base, reason: "No voice has been chosen yet; pick one from the account's available voices." };
    return { configured: true, voice, model, mime, reason: null };
}
export type CallAudioStop = "barge" | "mute" | "generation" | "stop";
export interface CallAudioChunk {
    (bytes: Uint8Array): void;
}
export interface CallAudioMarks {
    requestedAt: number;
    firstByteAt: number | null;
    completedAt: number | null;
    bytes: number;
}
export type CallAudioOutcome = {
    state: "complete";
    marks: CallAudioMarks;
} | {
    state: "cancelled";
    reason: CallAudioStop;
    marks: CallAudioMarks;
} | {
    state: "failed";
    reason: string;
    marks: CallAudioMarks;
};
export interface CallAudioSession {
    send(text: string): Promise<void>;
    receive(): AsyncIterable<Uint8Array>;
    close(): void;
}
export class CallAudioProviderError extends Error {
    constructor(readonly reason: string) { super(reason); this.name = "CallAudioProviderError"; }
}
const DERIVED_REASON = /^[a-z0-9_]{1,40}$/;
export interface CallAudioProvider {
    open(options: {
        key: string;
        voiceId: string;
        model: string;
        mime: string;
        signal: AbortSignal;
    }): Promise<CallAudioSession>;
    warm?(): void;
}
export interface CallAudioRequest {
    text: string;
    config: CallAudioConfig;
    provider: CallAudioProvider;
    onChunk: CallAudioChunk;
    signal?: AbortSignal;
    cancelled: () => CallAudioStop | null;
    now?: () => number;
    readKey?: (file: string) => string;
    keySource?: CallAudioKeySource;
    firstByteMs?: number;
    totalMs?: number;
    keyless?: {
        voice: string;
        model: string;
    };
}
export async function streamCallAudio(request: CallAudioRequest): Promise<CallAudioOutcome> {
    const now = request.now ?? Date.now;
    const marks: CallAudioMarks = { requestedAt: now(), firstByteAt: null, completedAt: null, bytes: 0 };
    const text = typeof request.text === "string" ? request.text.trim() : "";
    if (!text || text.length > MAX_TEXT)
        return { state: "failed", reason: "unusable_text", marks };
    const source = request.keySource ?? { kind: "file" };
    const ready: CallAudioReadiness = request.keyless
        ? { configured: true, voice: request.keyless.voice, model: request.keyless.model, mime: CALL_AUDIO_MIME, reason: null }
        : callAudioReadiness(request.config, request.readKey ?? readCallAudioKey, source);
    if (!ready.configured)
        return { state: "failed", reason: "not_configured", marks };
    const firstByteMs = request.firstByteMs ?? FIRST_BYTE_MS, totalMs = request.totalMs ?? TOTAL_MS;
    const STOPPED = Symbol("stopped");
    let outcome: {
        kind: "cancelled";
        reason: CallAudioStop;
    } | {
        kind: "failed";
        reason: string;
    } | null = null;
    let release: () => void = () => { };
    const gate = new Promise<typeof STOPPED>(resolve => { release = () => resolve(STOPPED); });
    const halt = (value: NonNullable<typeof outcome>) => { if (!outcome) {
        outcome = value;
        release();
    } };
    const reported = request.cancelled();
    if (reported)
        return { state: "cancelled", reason: reported, marks };
    if (request.signal?.aborted)
        return { state: "cancelled", reason: request.cancelled() ?? "stop", marks };
    const onAbort = () => halt({ kind: "cancelled", reason: request.cancelled() ?? "barge" });
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const firstByteTimer = setTimeout(() => halt({ kind: "failed", reason: "first_byte_timeout" }), firstByteMs);
    const totalTimer = setTimeout(() => halt({ kind: "failed", reason: "total_timeout" }), totalMs);
    const timers = [firstByteTimer, totalTimer];
    const abandon = (iterator: {
        return?: () => unknown;
    } | null) => {
        try {
            void Promise.resolve(iterator?.return?.()).catch(() => { });
        }
        catch { }
    };
    const raced = async <T>(work: Promise<T>): Promise<T | typeof STOPPED> => Promise.race([work, gate]);
    const settle = (): CallAudioOutcome | null => {
        if (!outcome)
            return null;
        return outcome.kind === "cancelled"
            ? { state: "cancelled", reason: outcome.reason, marks }
            : { state: "failed", reason: outcome.reason, marks };
    };
    const controller = new AbortController();
    let session: CallAudioSession | undefined;
    try {
        let key: string;
        if (request.keyless)
            key = "";
        else if (source.kind === "vault") {
            let fetched: string | typeof STOPPED;
            try {
                fetched = await raced(source.open());
            }
            catch {
                return { state: "failed", reason: "key_unavailable", marks };
            }
            if (fetched === STOPPED)
                return settle() ?? { state: "failed", reason: "key_unavailable", marks };
            key = fetched;
        }
        else {
            try {
                key = (request.readKey ?? readCallAudioKey)(request.config.apiKeyFile!);
            }
            catch {
                return { state: "failed", reason: "key_unavailable", marks };
            }
        }
        const opening = request.provider.open({ key, voiceId: ready.voice!, model: ready.model,
            mime: ready.mime, signal: controller.signal });
        const opened = await raced(opening);
        key = "";
        if (opened === STOPPED) {
            controller.abort();
            void opening.then(late => { try {
                late?.close();
            }
            catch { } }).catch(() => { });
            return settle()!;
        }
        session = opened;
        const afterOpen = request.cancelled();
        if (afterOpen)
            halt({ kind: "cancelled", reason: afterOpen });
        if (outcome) {
            controller.abort();
            return settle()!;
        }
        if (await raced(session.send(text)) === STOPPED) {
            controller.abort();
            return settle()!;
        }
        const iterator = session.receive()[Symbol.asyncIterator]();
        for (;;) {
            const next = await raced(iterator.next());
            if (next === STOPPED) {
                controller.abort();
                abandon(iterator);
                return settle()!;
            }
            if (next.done)
                break;
            const chunk = next.value;
            const beforeChunk = request.cancelled();
            if (beforeChunk) {
                halt({ kind: "cancelled", reason: beforeChunk });
                controller.abort();
                abandon(iterator);
                return settle()!;
            }
            if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0)
                continue;
            if (marks.firstByteAt === null) {
                marks.firstByteAt = now();
                clearTimeout(firstByteTimer);
            }
            marks.bytes += chunk.byteLength;
            if (marks.bytes > MAX_BYTES) {
                halt({ kind: "failed", reason: "oversized" });
                controller.abort();
                abandon(iterator);
                return settle()!;
            }
            request.onChunk(chunk);
            const reportedNow = request.cancelled();
            if (reportedNow)
                halt({ kind: "cancelled", reason: reportedNow });
            if (outcome) {
                controller.abort();
                abandon(iterator);
                return settle()!;
            }
        }
        if (outcome)
            return settle()!;
        if (marks.firstByteAt === null || marks.bytes === 0)
            return { state: "failed", reason: "no_audio", marks };
        if (marks.bytes % 2 !== 0)
            return { state: "failed", reason: "frame_misaligned", marks };
        marks.completedAt = now();
        return { state: "complete", marks };
    }
    catch (error) {
        controller.abort();
        if (outcome)
            return settle()!;
        const late = request.cancelled();
        if (late)
            return { state: "cancelled", reason: late, marks };
        if (error instanceof CallAudioProviderError && DERIVED_REASON.test(error.reason))
            return { state: "failed", reason: error.reason, marks };
        return { state: "failed", reason: "provider_error", marks };
    }
    finally {
        timers.forEach(clearTimeout);
        request.signal?.removeEventListener("abort", onAbort);
        release();
        try {
            session?.close();
        }
        catch { }
    }
}
export function callAudioConfigFromSettings(audio: {
    keyFile?: string | null;
    voiceId?: string | null;
    model?: string | null;
} | null | undefined): CallAudioConfig | null {
    if (!audio?.keyFile)
        return null;
    return { apiKeyFile: audio.keyFile, voiceId: audio.voiceId ?? null, model: audio.model ?? null };
}
