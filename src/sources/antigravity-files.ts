import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export const ANTIGRAVITY_ROOT = path.join(os.homedir(), ".gemini", "antigravity-cli");
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HISTORY_MAX = 32 * 1024 * 1024, LOG_MAX = 16 * 1024 * 1024, ANNOTATION_MAX = 64 * 1024, TITLE_MAX = 200;
const realDir = (p: string) => { try {
    return fs.lstatSync(p).isDirectory();
}
catch {
    return false;
} };
export function discoverAntigravityTranscripts(root: string): string[] {
    const brain = path.join(root, "brain");
    if (!realDir(root) || !realDir(brain))
        return [];
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(brain, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !UUID.test(entry.name))
            continue;
        const system = path.join(brain, entry.name, ".system_generated"), logs = path.join(system, "logs");
        if (!realDir(system) || !realDir(logs))
            continue;
        const file = path.join(logs, "transcript_full.jsonl");
        try {
            if (fs.lstatSync(file).isFile())
                out.push(file);
        }
        catch { }
    }
    return out.sort();
}
export function antigravityConversation(root: string, file: string): string | null {
    const rel = path.relative(root, file).split(path.sep);
    return rel.length === 5 && rel[0] === "brain" && UUID.test(rel[1]) && rel[2] === ".system_generated" &&
        rel[3] === "logs" && rel[4] === "transcript_full.jsonl" ? rel[1] : null;
}
function readRegular(file: string, max: number): {
    text: string;
    key: string;
} | null {
    let fd: number;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    }
    catch {
        return null;
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile())
            return null;
        const length = Math.min(st.size, max), start = st.size - length, bytes = Buffer.alloc(length);
        const read = fs.readSync(fd, bytes, 0, length, start);
        let text = bytes.subarray(0, read).toString("utf8");
        if (start > 0)
            text = text.slice(text.indexOf("\n") + 1);
        return { text, key: fileKey(st) };
    }
    catch {
        return null;
    }
    finally {
        fs.closeSync(fd);
    }
}
export interface AntigravityWorkspace {
    cwd: string;
    other: string | null;
}
type FileCache = {
    key: string;
    links: [
        string,
        string
    ][];
};
export interface AntigravityWorkspaceCache {
    history: FileCache | null;
    logs: Map<string, FileCache>;
}
const fileKey = (st: fs.Stats) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
const folder = (cwd: unknown): cwd is string => typeof cwd === "string" && path.isAbsolute(cwd) && cwd.length <= 4096 && !cwd.includes("\0");
function historyLinks(text: string): [
    string,
    string
][] {
    const links: [
        string,
        string
    ][] = [];
    for (const line of text.split("\n")) {
        if (!line.includes("conversationId"))
            continue;
        let row: any;
        try {
            row = JSON.parse(line);
        }
        catch {
            continue;
        }
        const id = typeof row?.conversationId === "string" ? row.conversationId.toLowerCase() : null;
        if (id && UUID.test(id) && folder(row.workspace))
            links.push([id, row.workspace]);
    }
    return links;
}
function logLinks(text: string): [
    string,
    string
][] {
    const dirs = new Set([...text.matchAll(/Creating CLI server backend: [^\n]*?workspaceDirs=\[([^\]\n]*)\]/g)].map(m => m[1]));
    if (dirs.size !== 1)
        return [];
    const dir = [...dirs][0];
    if (!folder(dir) || dir.includes(" /"))
        return [];
    const ids = new Set([...text.matchAll(/Sending user message to conversation ([0-9a-fA-F-]{36})\b/g)].map(m => m[1].toLowerCase()));
    return [...ids].filter(id => UUID.test(id)).map(id => [id, dir]);
}
function cachedLinks(file: string, cached: FileCache | null | undefined, max: number, parse: (text: string) => [
    string,
    string
][]): FileCache | null {
    let st: fs.Stats;
    try {
        st = fs.lstatSync(file);
    }
    catch {
        return null;
    }
    if (!st.isFile())
        return null;
    if (cached && cached.key === fileKey(st))
        return cached;
    const read = readRegular(file, max);
    return read ? { key: read.key, links: parse(read.text) } : null;
}
export function antigravityWorkspaces(root: string, cache: AntigravityWorkspaceCache = { history: null, logs: new Map() }): Map<string, AntigravityWorkspace> {
    const seen = new Map<string, string[]>();
    const add = (links: [
        string,
        string
    ][]) => {
        for (const [id, cwd] of links) {
            const list = seen.get(id) ?? [];
            if (!list.includes(cwd))
                list.push(cwd);
            seen.set(id, list);
        }
    };
    if (!realDir(root)) {
        cache.history = null;
        cache.logs.clear();
        return new Map();
    }
    cache.history = cachedLinks(path.join(root, "history.jsonl"), cache.history, HISTORY_MAX, historyLinks);
    add(cache.history?.links ?? []);
    const logDir = path.join(root, "log"), present = new Set<string>();
    let entries: fs.Dirent[] = [];
    if (realDir(logDir))
        try {
            entries = fs.readdirSync(logDir, { withFileTypes: true });
        }
        catch {
            entries = [];
        }
    for (const entry of entries) {
        if (!entry.isFile() || !/^cli-[\w.-]{1,64}\.log$/.test(entry.name))
            continue;
        const file = path.join(logDir, entry.name), links = cachedLinks(file, cache.logs.get(file), LOG_MAX, logLinks);
        if (!links)
            continue;
        present.add(file);
        cache.logs.set(file, links);
        add(links.links);
    }
    for (const file of cache.logs.keys())
        if (!present.has(file))
            cache.logs.delete(file);
    const map = new Map<string, AntigravityWorkspace>();
    for (const [id, list] of seen)
        if (list.length <= 2)
            map.set(id, { cwd: list[0], other: list[1] ?? null });
    return map;
}
export function antigravityTitle(root: string, uuid: string): string | null {
    if (!UUID.test(uuid))
        return null;
    const dir = path.join(root, "annotations");
    if (!realDir(root) || !realDir(dir))
        return null;
    const read = readRegular(path.join(dir, `${uuid}.pbtxt`), ANNOTATION_MAX);
    const match = read?.text.match(/^title:\s*"((?:[^"\\\n]|\\.)*)"/m);
    if (!match)
        return null;
    const bytes: number[] = [], raw = match[1];
    const named: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "'": 39, "\\": 92 };
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] !== "\\") {
            bytes.push(...Buffer.from(raw[i], "utf8"));
            continue;
        }
        const octal = raw.slice(i + 1).match(/^[0-7]{1,3}/);
        if (octal) {
            bytes.push(parseInt(octal[0], 8) & 0xff);
            i += octal[0].length;
            continue;
        }
        const hex = raw.slice(i + 1).match(/^x([0-9a-fA-F]{1,2})/);
        if (hex) {
            bytes.push(parseInt(hex[1], 16));
            i += hex[0].length;
            continue;
        }
        const c = raw[++i];
        if (c === undefined)
            break;
        bytes.push(named[c] ?? c.charCodeAt(0) & 0xff);
    }
    const title = Buffer.from(bytes).toString("utf8").replace(/\s+/g, " ").trim();
    return title ? title.slice(0, TITLE_MAX) : null;
}
