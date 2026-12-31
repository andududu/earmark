import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function antigravityTranscriptFile(uuid: string, home = os.homedir()): string | null {
    if (!UUID.test(uuid))
        return null;
    let at = home;
    for (const part of [".gemini", "antigravity-cli", "brain", uuid.toLowerCase(), ".system_generated", "logs"]) {
        at = path.join(at, part);
        try {
            if (!fs.lstatSync(at).isDirectory())
                return null;
        }
        catch {
            return null;
        }
    }
    const file = path.join(at, "transcript_full.jsonl");
    try {
        return fs.lstatSync(file).isFile() ? file : null;
    }
    catch {
        return null;
    }
}
export function antigravityRowIdle(o: any): boolean {
    if (!o || typeof o !== "object" || Array.isArray(o))
        return false;
    return o.type === "PLANNER_RESPONSE" && o.status === "DONE" &&
        (o.tool_calls === undefined || (Array.isArray(o.tool_calls) && o.tool_calls.length === 0));
}
export function antigravityUserText(o: any): string | null {
    if (!o || typeof o !== "object" || o.type !== "USER_INPUT" || o.source !== "USER_EXPLICIT" || typeof o.content !== "string")
        return null;
    const open = "<USER_REQUEST>\n", close = "\n</USER_REQUEST>";
    if (!o.content.startsWith(open))
        return null;
    const end = o.content.indexOf(close, open.length);
    return end < 0 ? null : o.content.slice(open.length, end);
}
export function isAntigravityWakeInput(o: any, prompt: string): boolean {
    const text = antigravityUserText(o);
    return text !== null && (text === prompt || text === "/plan " + prompt);
}
export function googleComposerMatch(text: string, expected: string): "complete" | "prefix" | null {
    if (!text)
        return null;
    let remaining = expected;
    for (const row of text.split("\n")) {
        if (!row || !remaining.startsWith(row))
            return null;
        remaining = remaining.slice(row.length);
        if (remaining.startsWith(" "))
            remaining = remaining.slice(1);
    }
    return !remaining ? "complete" : "prefix";
}
export function googleWorking(screen: string): boolean {
    const rows = screen.split("\n");
    return rows.some(row => /^[\u2801-\u28ff] {2}\S/.test(row)) ||
        rows.slice(-12).some(row => /↑\/↓ navigate|enter (?:select|confirm)|esc (?:to )?skip|\(y\/n\)/i.test(row));
}
const CANCEL_LINE = /^I(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{1,6}) +\d+ conversation_manager\.go:\d+\] Cancelling in-progress response for conversation ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*$/;
const LOG_NAME = /^cli-\d{8}_\d{6}\.log$/;
const CANCEL_LOG_FILES = 8, CANCEL_LOG_TAIL = 2 * 1024 * 1024;
export function antigravityCancelLineTime(line: string, uuid: string, now = Date.now()): number | null {
    const m = CANCEL_LINE.exec(line);
    if (!m || m[7] !== uuid.toLowerCase())
        return null;
    const [mo, d, h, mi, s] = m.slice(1, 6).map(Number), ms = Math.floor(Number(m[6].padEnd(6, "0")) / 1000);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59)
        return null;
    const year = new Date(now).getFullYear();
    let at = new Date(year, mo - 1, d, h, mi, s, ms).getTime();
    if (at > now + 86400000)
        at = new Date(year - 1, mo - 1, d, h, mi, s, ms).getTime();
    return Number.isFinite(at) ? at : null;
}
export function antigravityCancelledAt(uuid: string, sinceMs: number, home = os.homedir(), now = Date.now()): number | null {
    if (!UUID.test(uuid))
        return null;
    let dir = home;
    for (const part of [".gemini", "antigravity-cli", "log"]) {
        dir = path.join(dir, part);
        try {
            if (!fs.lstatSync(dir).isDirectory())
                return null;
        }
        catch {
            return null;
        }
    }
    let names: string[];
    try {
        names = fs.readdirSync(dir).filter(name => LOG_NAME.test(name));
    }
    catch {
        return null;
    }
    const files = names.flatMap(name => {
        try {
            const st = fs.lstatSync(path.join(dir, name));
            return st.isFile() && st.mtimeMs >= sinceMs ? [{ name, st }] : [];
        }
        catch {
            return [];
        }
    }).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs).slice(0, CANCEL_LOG_FILES);
    let latest: number | null = null;
    for (const { name, st } of files) {
        const at = cancelsIn(path.join(dir, name), st, now).get(uuid.toLowerCase());
        if (at !== undefined && at >= sinceMs && (latest === null || at > latest))
            latest = at;
    }
    return latest;
}
const cancelCache = new Map<string, {
    ino: number;
    size: number;
    cancels: Map<string, number>;
}>();
function cancelsIn(file: string, st: fs.Stats, now: number): Map<string, number> {
    let entry = cancelCache.get(file);
    if (!entry || entry.ino !== st.ino || st.size < entry.size)
        entry = { ino: st.ino, size: Math.max(0, st.size - CANCEL_LOG_TAIL), cancels: new Map() };
    if (st.size > entry.size) {
        let fd: number | null = null;
        try {
            fd = fs.openSync(file, "r");
            const length = Math.min(st.size - entry.size, CANCEL_LOG_TAIL), start = st.size - length, buffer = Buffer.alloc(length);
            const read = fs.readSync(fd, buffer, 0, length, start);
            const end = buffer.subarray(0, read).lastIndexOf(0x0a);
            for (const line of (end < 0 ? "" : buffer.subarray(0, end).toString("utf8")).split("\n")) {
                if (!line.includes("Cancelling in-progress response"))
                    continue;
                const id = /conversation ([0-9a-f-]{36})\s*$/.exec(line)?.[1];
                const at = id ? antigravityCancelLineTime(line, id, now) : null;
                if (id && at !== null && at > (entry.cancels.get(id) ?? -Infinity))
                    entry.cancels.set(id, at);
            }
            entry.size = start + end + 1;
        }
        catch { }
        finally {
            if (fd !== null)
                fs.closeSync(fd);
        }
    }
    cancelCache.delete(file);
    cancelCache.set(file, entry);
    if (cancelCache.size > 64)
        cancelCache.delete(cancelCache.keys().next().value!);
    return entry.cancels;
}
