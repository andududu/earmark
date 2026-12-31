import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { CODEX_MODEL_FOOTER, CODEX_STATUS_FOOTER, codexBlockedRows, type TmuxRuntime } from "./tmux-runtime.js";
type Draft = {
    text: string;
    screen: string;
    position: string;
};
export function idleCodexDraft(runtime: TmuxRuntime, pane: string): Draft | null {
    if (!runtime.alive(pane))
        return null;
    const position = () => runtime.run(["display-message", "-p", "-t", pane, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}"]);
    const before = position(), [x, y, mode] = before.split("|").map(Number);
    if (mode !== 0 || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x <= 2 || x > 514 || y < 0)
        return null;
    const screen = runtime.screen(pane), lines = screen.split("\n"), line = lines[y] ?? "";
    if (!line.startsWith("› ") || line.length > x || /[^\x20-\x7e]/.test(line.slice(2)))
        return null;
    const text = line.slice(2).padEnd(x - 2, " ");
    if (/\[Pasted (?:Content|text)/i.test(text) || !text.length)
        return null;
    const below = lines.slice(y + 1);
    if (below.length < 2 || below.length > 3 || below[0].trim() || !CODEX_MODEL_FOOTER.test(below[1].trim()) ||
        (below[2] && !CODEX_STATUS_FOOTER.test(below[2].trim())) ||
        codexBlockedRows(lines.slice(Math.max(0, y - 12), y)))
        return null;
    return position() === before ? { text, screen, position: before } : null;
}
type Candidate = {
    key: string;
    observedAt: number;
    draft: Draft;
};
export class DraftRecovery {
    private candidates = new Map<string, Candidate>();
    constructor(private directory: string, private now = Date.now) { }
    async clearStale(runtime: TmuxRuntime, pane: string, key: string, identity: Record<string, unknown>, unchanged: () => boolean, sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)), authorized: () => Promise<boolean> = async () => true): Promise<boolean> {
        const draft = idleCodexDraft(runtime, pane);
        if (!draft || !unchanged()) {
            this.candidates.delete(pane);
            return false;
        }
        const previous = this.candidates.get(pane);
        if (!previous || previous.key !== key || JSON.stringify(previous.draft) !== JSON.stringify(draft)) {
            this.candidates.set(pane, { key, observedAt: this.now(), draft });
            return false;
        }
        if (this.now() - previous.observedAt < 60000)
            return false;
        await sleep(800);
        const same = () => unchanged() && JSON.stringify(idleCodexDraft(runtime, pane)) === JSON.stringify(draft);
        if (!await authorized() || !same()) {
            this.candidates.delete(pane);
            return false;
        }
        fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const file = path.join(this.directory, createHash("sha256").update(key).digest("hex") + ".json");
        let fd: number;
        try {
            fd = fs.openSync(file, "wx", 0o600);
        }
        catch {
            return false;
        }
        try {
            fs.writeFileSync(fd, JSON.stringify({ ...identity, pane, key, text: draft.text, savedAt: new Date(this.now()).toISOString() }));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        if (!same())
            return false;
        runtime.run(["send-keys", "-t", pane, "C-u"]);
        await sleep(250);
        this.candidates.delete(pane);
        return unchanged() && runtime.idle(pane);
    }
}
