import fs from "node:fs";
import path from "node:path";
import type { TmuxRuntime } from "./tmux-runtime.js";
export const STALE_DRAFT_MINUTES = 10;
const MAX_GAP_MS = 120000;
export function staleDraftMinutes(config: {
    enabled?: unknown;
    clearAfterMinutes?: unknown;
} | undefined): number | null {
    if (config?.enabled === false)
        return null;
    const minutes = config?.clearAfterMinutes;
    return Number.isInteger(minutes) && (minutes as number) >= 1 && (minutes as number) <= 1440 ? minutes as number : STALE_DRAFT_MINUTES;
}
export type StaleDraftStep = {
    action: "watching" | "unrecoverable" | "none" | "ready";
} | {
    action: "cleared" | "interrupted";
    file: string;
    lines: number;
    chars: number;
    heldMinutes: number;
};
type Seen = {
    identity: string;
    text: string;
    since: number;
    last: number;
};
export class StaleDraftClearer {
    private seen = new Map<string, Seen>();
    constructor(private directory: string, private now = Date.now) { }
    observe(runtime: TmuxRuntime, pane: string, options: {
        identity: string;
        minutes: number;
        idleFor: (ms: number) => boolean;
    }): StaleDraftStep {
        const draft = runtime.composerDraftText(pane);
        if (!draft) {
            this.seen.delete(pane);
            return { action: "none" };
        }
        if (draft.hidden) {
            this.seen.delete(pane);
            return { action: "unrecoverable" };
        }
        const previous = this.seen.get(pane), now = this.now();
        if (!previous || previous.identity !== options.identity || previous.text !== draft.text || now - previous.last > MAX_GAP_MS) {
            this.seen.set(pane, { identity: options.identity, text: draft.text, since: now, last: now });
            return { action: "watching" };
        }
        previous.last = now;
        const ms = options.minutes * 60000;
        return { action: now - previous.since >= ms && options.idleFor(ms) ? "ready" : "watching" };
    }
    check(runtime: TmuxRuntime, pane: string, identity: string): void {
        const previous = this.seen.get(pane);
        if (!previous)
            return;
        let draft: ReturnType<TmuxRuntime["composerDraftText"]> = null;
        try {
            draft = runtime.composerDraftText(pane);
        }
        catch { }
        if (!draft || draft.hidden || draft.text !== previous.text || previous.identity !== identity)
            this.seen.delete(pane);
    }
    retain(panes: Set<string>): void {
        for (const pane of this.seen.keys())
            if (!panes.has(pane))
                this.seen.delete(pane);
    }
    async clear(runtime: TmuxRuntime, pane: string, options: {
        identity: string;
        handle: string;
        minutes: number;
        idleFor: (ms: number) => boolean;
        unchanged: () => boolean;
        authorized: () => Promise<boolean>;
        sleep?: (ms: number) => Promise<void>;
    }): Promise<StaleDraftStep> {
        const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
        const previous = this.seen.get(pane), ms = options.minutes * 60000;
        if (!previous || previous.identity !== options.identity || this.now() - previous.since < ms)
            return { action: "watching" };
        const owned = () => options.unchanged() && options.idleFor(ms);
        const same = () => {
            if (!owned())
                return false;
            const draft = runtime.composerDraftText(pane);
            return !!draft && !draft.hidden && draft.text === previous.text;
        };
        if (!same()) {
            this.seen.delete(pane);
            return { action: "watching" };
        }
        await sleep(800);
        if (!same()) {
            this.seen.delete(pane);
            return { action: "watching" };
        }
        if (!await options.authorized())
            return { action: "none" };
        if (!same()) {
            this.seen.delete(pane);
            return { action: "watching" };
        }
        const file = this.save(options.handle, previous.text);
        if (!file)
            return { action: "watching" };
        this.seen.delete(pane);
        const text = previous.text;
        const saved = { file, lines: text.split("\n").length, chars: [...text].length, heldMinutes: Math.floor((this.now() - previous.since) / 60000) };
        for (let press = 0; press < 2 * saved.lines + 2; press++) {
            if (!owned() || !await options.authorized() || !owned())
                return { action: "interrupted", ...saved };
            runtime.run(["send-keys", "-t", pane, "C-u"]);
            await sleep(150);
            const rest = runtime.composerDraftText(pane);
            if (!rest)
                return { action: "cleared", ...saved };
            if (rest.hidden || !text.startsWith(rest.text.trimEnd()))
                return { action: "interrupted", ...saved };
        }
        return { action: "interrupted", ...saved };
    }
    private save(handle: string, text: string): string | null {
        fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
        const name = `${handle.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "agent"}-${stamp}.txt`;
        const file = path.join(this.directory, name);
        let fd: number;
        try {
            fd = fs.openSync(file, "wx", 0o600);
        }
        catch {
            return null;
        }
        try {
            fs.writeFileSync(fd, text + "\n");
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        return file;
    }
}
