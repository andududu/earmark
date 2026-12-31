import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { TmuxRuntime } from "./tmux-runtime.js";
export function captureResidentComposer(directory: string, runtime: TmuxRuntime, pane: string, identity: Record<string, unknown>, reason: string): string {
    const position = runtime.run(["display-message", "-p", "-t", pane, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"]);
    const plain = runtime.screen(pane), ansi = runtime.run(["capture-pane", "-e", "-p", "-t", pane]);
    if (plain.length + ansi.length > 2000000)
        throw new Error("Capture exceeds bound");
    const after = runtime.run(["display-message", "-p", "-t", pane, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"]);
    const id = createHash("sha256").update(JSON.stringify({ identity, reason, position, plain, ansi })).digest("hex");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, id + ".json");
    if (!fs.existsSync(file)) {
        const temp = file + "." + randomUUID() + ".tmp", fd = fs.openSync(temp, "wx", 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify({ at: new Date().toISOString(), ...identity, pane, reason, position, position_after: after, stable: position === after, plain, ansi }));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, file);
        const directoryFd = fs.openSync(directory, "r");
        try {
            fs.fsyncSync(directoryFd);
        }
        finally {
            fs.closeSync(directoryFd);
        }
        const files = fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => ({ name, time: fs.statSync(path.join(directory, name)).mtimeMs })).sort((a, b) => b.time - a.time);
        for (const old of files.slice(100))
            fs.unlinkSync(path.join(directory, old.name));
    }
    return id;
}
const DRAFT_ROWS = 3, DRAFT_CHARS = 60;
export function composerDraft(plain: string, position: string): string | null {
    const [x, y] = position.trim().split("|").map(Number);
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x <= 2 || y < 0)
        return null;
    const lines = plain.split("\n"), prompt = /^[❯›][  ]/, wrapped = /^ {2}/;
    let top = y;
    while (top > y - (DRAFT_ROWS - 1) && top > 0 && !prompt.test(lines[top] ?? "") && wrapped.test(lines[top] ?? ""))
        top--;
    if (!prompt.test(lines[top] ?? ""))
        return null;
    const rows = [lines[top].slice(2)];
    for (let i = top + 1; i < lines.length && rows.length < DRAFT_ROWS; i++) {
        if (/^[─━]+$/.test(lines[i]) || !wrapped.test(lines[i]))
            break;
        rows.push(lines[i].slice(2));
    }
    const text = rows.map(r => r.replace(/[ \s]+/g, " ").trim()).filter(Boolean).join(" ");
    return text || null;
}
export function cutDraft(text: string): string {
    const chars = [...text];
    return chars.length > DRAFT_CHARS ? chars.slice(0, DRAFT_CHARS).join("") + "…" : text;
}
