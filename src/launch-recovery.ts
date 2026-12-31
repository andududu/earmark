import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessRoots, transcriptFile } from "./tmux-runtime.js";
import { harnessProfileHome } from "./harness-profile.js";
export type UserTurn = {
    file: string;
    text: string | null;
};
const SKEW_MS = 2000;
const MAX_READ = 4 * 1024 * 1024;
const MAX_WINDOWS = 4;
export const claudeProjectDir = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");
function codexDays(root: string, since: number): string[] {
    const d = new Date(since - 24 * 3600000), floor = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const list = (dir: string) => {
        try {
            return fs.readdirSync(dir).filter(n => /^\d+$/.test(n));
        }
        catch (error) {
            if (dir === root && (error as NodeJS.ErrnoException).code === "ENOENT")
                return [];
            throw error;
        }
    };
    return list(root).flatMap(y => list(path.join(root, y)).flatMap(m => list(path.join(root, y, m))
        .filter(day => Number(y) * 10000 + Number(m) * 100 + Number(day) >= floor).map(day => path.join(root, y, m, day))));
}
function files(dir: string, since: number, depth: number): string[] {
    if (depth > 5)
        return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.flatMap(e => {
        const p = path.join(dir, e.name);
        if (e.isSymbolicLink() || e.name === "subagents")
            return [];
        if (e.isDirectory())
            return files(p, since, depth + 1);
        if (!e.isFile() || !e.name.endsWith(".jsonl"))
            return [];
        return fs.statSync(p).mtimeMs >= since - SKEW_MS ? [p] : [];
    });
}
function records(file: string): {
    rows: any[];
    complete: boolean;
} {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const { size, mtimeMs } = fs.fstatSync(fd);
        const bytes = Buffer.alloc(Math.min(size, MAX_READ)), rows = [];
        let offset = 0, complete = true, windowsLeft = MAX_WINDOWS;
        while (offset < size) {
            const tail = --windowsLeft === 0 && size - offset > bytes.length;
            if (tail) {
                offset = size - bytes.length;
                complete = false;
            }
            const length = Math.min(bytes.length, size - offset);
            if (fs.readSync(fd, bytes, 0, length, offset) !== length)
                throw new Error("Short transcript read");
            const end = offset + length === size ? length : bytes.lastIndexOf("\n") + 1;
            if (!end) {
                windowsLeft = 1;
                continue;
            }
            const start = tail ? bytes.indexOf("\n") + 1 : 0;
            if (tail && !start)
                break;
            for (const line of bytes.toString("utf8", start, end).split("\n")) {
                if (!line.trim())
                    continue;
                try {
                    const row = JSON.parse(line);
                    if (!rows.length || row?.type === "user" || row?.payload?.type === "user_message")
                        rows.push(row);
                }
                catch {
                    complete = false;
                }
            }
            offset += end;
        }
        const after = fs.fstatSync(fd);
        return { rows, complete: complete && rows.length > 0 && after.size === size && after.mtimeMs === mtimeMs };
    }
    finally {
        fs.closeSync(fd);
    }
}
const at = (o: any) => { const t = Date.parse(o?.timestamp ?? ""); return Number.isFinite(t) ? t : null; };
const textOf = (content: unknown): string | null => typeof content === "string" ? content
    : Array.isArray(content) ? content.filter((c: any) => c?.type === "text" || c?.type === "input_text").map((c: any) => c.text).join("\n") || null : null;
export function userTurnsSince(harness: string, folders: string[], since: number, home = os.homedir(), resume: string | null = null): UserTurn[] | null {
    const wanted = new Set(folders);
    const turns: UserTurn[] = [];
    const resumed = resume ? transcriptFile(harness, resume, home) : null;
    let complete = !resume || !!resumed;
    const withResumed = (list: string[]) => resumed && !list.includes(resumed) && fs.statSync(resumed).mtimeMs >= since - SKEW_MS
        ? [...list, resumed] : list;
    if (harness === "claude-code") {
        const projects = [...new Set(folders.map(claudeProjectDir))];
        const found = harnessRoots(harness, home).flatMap(({ root }) => {
            const dirs = projects.map(d => path.join(root, d)).filter(d => fs.existsSync(d));
            return dirs.length ? dirs.flatMap(d => files(d, since, 0)) : files(root, since, 0);
        });
        for (const file of withResumed(found)) {
            const scan = records(file);
            complete &&= scan.complete;
            for (const o of scan.rows) {
                if (o?.type !== "user" || o.isMeta || o.isSidechain || (o.cwd && !wanted.has(o.cwd) && file !== resumed))
                    continue;
                const t = at(o);
                if (t !== null && t < since - SKEW_MS)
                    continue;
                turns.push({ file, text: textOf(o.message?.content) });
            }
        }
    }
    else if (harness === "codex") {
        const root = path.join(harnessProfileHome("codex", home, home === os.homedir() ? process.env : {}), "sessions");
        const found = codexDays(root, since).flatMap(d => files(d, since, 0));
        for (const file of withResumed(found)) {
            const scan = records(file), meta = scan.rows[0];
            if (meta?.type !== "session_meta" || (file !== resumed && !meta.payload?.cwd)) {
                complete = false;
                continue;
            }
            if (file !== resumed && !wanted.has(meta.payload.cwd))
                continue;
            complete &&= scan.complete;
            const messages = scan.rows.filter(o => o?.type === "event_msg" && o.payload?.type === "user_message");
            if (!messages.length)
                turns.push({ file, text: null });
            for (const o of messages) {
                const t = at(o);
                if (t !== null && t < since - SKEW_MS)
                    continue;
                turns.push({ file, text: typeof o.payload.message === "string" ? o.payload.message : null });
            }
        }
    }
    return complete || turns.length ? turns : null;
}
const squash = (s: string) => s.replace(/\s+/g, "");
export const turnIsPrompt = (turn: UserTurn, prompt: string) => turn.text !== null && squash(turn.text) === squash(prompt);
