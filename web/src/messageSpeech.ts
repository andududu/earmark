import { useSyncExternalStore } from "react";
export const SPEECH_API = "/api/v1/ledger/resident/speech";
export type SpeechPhase = "idle" | "loading" | "playing";
export interface SpeechState {
    id: string | null;
    phase: SpeechPhase;
    error: {
        id: string;
        message: string;
    } | null;
}
interface Part {
    url: string;
    parts: number;
    streamed: boolean;
}
class PlaybackError extends Error {
}
type Fetcher = typeof fetch;
export function silentWav(ms = 40, rate = 8000): string {
    const samples = Math.round((rate * ms) / 1000), bytes = new Uint8Array(44 + samples * 2), view = new DataView(bytes.buffer);
    const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++)
        bytes[at + i] = s.charCodeAt(i); };
    text(0, "RIFF");
    view.setUint32(4, 36 + samples * 2, true);
    text(8, "WAVE");
    text(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, "data");
    view.setUint32(40, samples * 2, true);
    let binary = "";
    for (const b of bytes)
        binary += String.fromCharCode(b);
    return `data:audio/wav;base64,${btoa(binary)}`;
}
export class SpeechPlayer {
    private state: SpeechState = { id: null, phase: "idle", error: null };
    private listeners = new Set<() => void>();
    private audio: HTMLAudioElement | null = null;
    private run: {
        id: string;
        stop: AbortController;
        urls: string[];
    } | null = null;
    private silence: string | null = null;
    constructor(private readonly options: {
        fetch?: Fetcher;
        createAudio?: () => HTMLAudioElement;
    } = {}) { }
    subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
    snapshot = () => this.state;
    private set(next: Partial<SpeechState>) { this.state = { ...this.state, ...next }; for (const l of this.listeners)
        l(); }
    toggle(id: string, text: string, csrf: string | null): void {
        if (this.run?.id === id) {
            this.stop();
            return;
        }
        this.stop();
        const audio = this.element();
        try {
            audio.src = this.silence ??= silentWav();
            const p = audio.play();
            if (p)
                p.catch(() => { });
        }
        catch { }
        const run = { id, stop: new AbortController(), urls: [] as string[] };
        this.run = run;
        this.set({ id, phase: "loading", error: this.state.error?.id === id ? null : this.state.error });
        void this.play(run, text, csrf).catch(error => {
            if (this.run !== run)
                return;
            this.finish(run);
            if ((error as Error)?.name !== "AbortError")
                this.set({ error: { id, message: (error as Error)?.message || "Could not play this message." } });
        });
    }
    stop(): void {
        const run = this.run;
        if (!run)
            return;
        run.stop.abort();
        this.finish(run);
    }
    private finish(run: NonNullable<SpeechPlayer["run"]>) {
        if (this.run !== run)
            return;
        run.stop.abort();
        this.run = null;
        const audio = this.audio;
        if (audio) {
            try {
                audio.pause();
                audio.removeAttribute("src");
                audio.load();
            }
            catch { }
        }
        for (const url of run.urls)
            URL.revokeObjectURL(url);
        this.set({ id: null, phase: "idle" });
    }
    private element(): HTMLAudioElement {
        if (!this.audio) {
            this.audio = this.options.createAudio?.() ?? new Audio();
            this.audio.preload = "auto";
            this.audio.setAttribute("playsinline", "");
        }
        return this.audio;
    }
    private async fetchPart(run: NonNullable<SpeechPlayer["run"]>, text: string, part: number, csrf: string | null, stream = true): Promise<Part> {
        const r = await (this.options.fetch ?? fetch)(SPEECH_API, {
            method: "POST", credentials: "same-origin", signal: run.stop.signal,
            headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) },
            body: JSON.stringify(stream ? { text, part, stream: true } : { text, part }),
        });
        if (!r.ok) {
            let message = "Could not play this message.";
            try {
                message = (await r.json()).error || message;
            }
            catch { }
            throw new Error(message);
        }
        if ((r.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
            const started = await r.json() as {
                url?: unknown;
                parts?: unknown;
            };
            if (run.stop.signal.aborted || this.run !== run)
                throw new DOMException("Stopped", "AbortError");
            if (typeof started.url !== "string" || !started.url.startsWith(`${SPEECH_API}/audio/`))
                throw new Error("Could not play this message.");
            return { url: started.url, parts: Math.max(1, Number(started.parts) || 1), streamed: true };
        }
        const blob = await r.blob();
        if (run.stop.signal.aborted || this.run !== run)
            throw new DOMException("Stopped", "AbortError");
        const url = URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: "audio/mpeg" }));
        run.urls.push(url);
        return { url, parts: Math.max(1, Number(r.headers.get("x-speech-parts")) || 1), streamed: false };
    }
    private async reason(run: NonNullable<SpeechPlayer["run"]>, url: string): Promise<void> {
        const r = await (this.options.fetch ?? fetch)(`${url}?why=1`, { credentials: "same-origin", signal: run.stop.signal });
        if (r.ok)
            return;
        let message = "Could not play this message.";
        try {
            message = (await r.json()).error || message;
        }
        catch { }
        throw new Error(message);
    }
    private playUrl(run: NonNullable<SpeechPlayer["run"]>, url: string, onPlaying: () => void): Promise<void> {
        const audio = this.element();
        audio.src = url;
        return new Promise<void>((resolve, reject) => {
            const done = () => { clean(); resolve(); };
            const fail = () => { clean(); reject(new PlaybackError("This browser could not play the audio.")); };
            const abort = () => { clean(); reject(new DOMException("Stopped", "AbortError")); };
            const clean = () => { audio.removeEventListener("ended", done); audio.removeEventListener("error", fail); run.stop.signal.removeEventListener("abort", abort); };
            audio.addEventListener("ended", done);
            audio.addEventListener("error", fail);
            run.stop.signal.addEventListener("abort", abort, { once: true });
            audio.play().then(() => { if (this.run === run) {
                this.set({ phase: "playing" });
                onPlaying();
            } }, error => {
                clean();
                reject((error as Error)?.name === "NotAllowedError" ? new Error("Tap the speaker again to play.")
                    : (error as Error)?.name === "NotSupportedError" ? new PlaybackError("This browser could not play the audio.") : error);
            });
        });
    }
    private async play(run: NonNullable<SpeechPlayer["run"]>, text: string, csrf: string | null) {
        let next: Promise<Part> | null = this.fetchPart(run, text, 0, csrf);
        let index = 0;
        while (next) {
            const current: Part = await next;
            if (this.run !== run)
                return;
            const part = index;
            next = null;
            const prefetch = () => {
                if (next || part + 1 >= current.parts || this.run !== run)
                    return;
                next = this.fetchPart(run, text, part + 1, csrf);
                next.catch(() => { });
            };
            try {
                await this.playUrl(run, current.url, prefetch);
            }
            catch (error) {
                if (!(error instanceof PlaybackError) || !current.streamed || this.run !== run)
                    throw error;
                await this.reason(run, current.url);
                if (this.run !== run)
                    return;
                const whole = await this.fetchPart(run, text, part, csrf, false);
                if (this.run !== run)
                    return;
                await this.playUrl(run, whole.url, prefetch);
            }
            if (this.run !== run)
                return;
            prefetch();
            if (next)
                this.set({ phase: "loading" });
            index++;
        }
        this.finish(run);
    }
}
export const speechPlayer = new SpeechPlayer();
export function useMessageSpeech(id: string) {
    const state = useSyncExternalStore(speechPlayer.subscribe, speechPlayer.snapshot, speechPlayer.snapshot);
    return {
        phase: state.id === id ? state.phase : "idle" as SpeechPhase,
        error: state.error?.id === id ? state.error.message : null,
    };
}
export function localVoiceName(provider: string): string {
    const [, model, voice] = provider.split(":");
    return model ? [model[0]!.toUpperCase() + model.slice(1), voice].filter(Boolean).join(" ") : "the local voice";
}
