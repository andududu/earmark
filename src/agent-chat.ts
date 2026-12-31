import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { harnessRoots } from "./tmux-runtime.js";

import { redactConversationText, codexAgentMessage, codexContextKinds, harnessContextText } from "./conversation-normalize.js";
import { hasChatText } from "./chat-text.js";
import { platformPrompt } from "./platform-prompts.js";
import { isCompactPrompt } from "./context-compact.js";
export type ChatEntry = {
    id: string;
    at: string | null;
    role: "user" | "assistant" | "tool";
    text: string;
    label?: string;
    clipped?: boolean;
    platform?: string;
    phase?: "commentary" | "final_answer";
};
export type ChatPage = {
    entries: ChatEntry[];
    before: number | null;
    revision: string;
    limited: boolean;
};
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const WINDOW = 2 * 1024 * 1024, TEXT = 12000, PAGE = 20;
const cached = new Map<string, string>();
const HARNESSES = ["codex", "claude-code", "antigravity"];
const UNSUPPORTED = "Chat supports recorded Codex, Claude and Antigravity sessions.";
function visibleFields(text: string, label?: string) {
    const safe = redactConversationText(text).text;
    return { text: safe.slice(0, TEXT), ...(safe.length > TEXT ? { clipped: true } : {}),
        ...(typeof label === "string" && label ? { label: redactConversationText(label).text } : {}) };
}
function toolArguments(input: unknown): string {
    let value = input;
    if (typeof input === "string") {
        try {
            value = JSON.parse(input);
        }
        catch {
            return input;
        }
    }
    let changed = false;
    try {
        const json = JSON.stringify(value, (_key, v) => {
            if (typeof v !== "string")
                return v;
            const safe = redactConversationText(v);
            if (safe.redacted)
                changed = true;
            return safe.text;
        }, typeof input === "string" ? undefined : 2);
        return typeof input === "string" && !changed ? input : json;
    }
    catch {
        return "[Tool arguments unavailable]";
    }
}
export function transcriptEntries(line: string, offset: number, harness: string, uuid: string): ChatEntry[] {
    if (harness === "antigravity")
        return antigravityStep(line, offset)?.entries ?? [];
    let o: any;
    try {
        o = JSON.parse(line);
    }
    catch {
        return [];
    }
    const at = typeof o.timestamp === "string" ? o.timestamp : null;
    const entry = (role: ChatEntry["role"], text: string, label?: string, n = 0): ChatEntry[] => text.trim() && (role !== "assistant" || hasChatText(text)) ? [{ id: `${offset}:${n}`, at, role, ...visibleFields(text, label) }] : [];
    const text = (content: any): string => typeof content === "string" ? content : Array.isArray(content) ? content.map(p => {
        if (["text", "input_text", "output_text"].includes(p?.type))
            return p.text ?? "";
        if (["image", "input_image", "image_url"].includes(p?.type))
            return "[Image attached]";
        return "";
    }).filter(Boolean).join("\n\n") : "";
    if (harness === "codex") {
        if (o.type !== "response_item")
            return [];
        const p = o.payload;
        if (p?.type === "message" && ["user", "assistant"].includes(p.role) && p.channel !== "analysis") {
            const body = text(p.content);
            if (p.role === "user" && (codexContextKinds(p.internal_chat_message_metadata_passthrough?.content_item_kinds) || harnessContextText(body)))
                return [];
            const rows = withPlatform(entry(p.role, body), p.role, body);
            if (rows[0] && p.role === "assistant" && (p.phase === "commentary" || p.phase === "final_answer"))
                rows[0].phase = p.phase;
            return rows;
        }
        if (p?.type === "agent_message") {
            const mail = codexAgentMessage(p);
            return entry("assistant", mail.body, mail.label);
        }
        if (["function_call", "custom_tool_call"].includes(p?.type))
            return entry("tool", toolArguments(p.arguments ?? p.input ?? ""), p.name || "Tool call");
        if (["function_call_output", "custom_tool_call_output"].includes(p?.type)) {
            let output = text(p.output);
            if (!output && typeof p.output === "string")
                output = p.output;
            return entry("tool", output || "Tool output", "Tool result");
        }
        return [];
    }
    if (harness !== "claude-code" || (o.sessionId && o.sessionId !== uuid) || !["user", "assistant"].includes(o.type))
        return [];
    if (o.isMeta)
        return [];
    const content = o.message?.content;
    const body = text(content);
    const result = o.type === "user" && harnessContextText(body) && !isCompactPrompt(body) ? [] : withPlatform(entry(o.type, body), o.type, body, claudeHarnessTurn(o, body));
    if (Array.isArray(content))
        content.forEach((p, n) => {
            if (p?.type === "tool_use")
                result.push(...entry("tool", toolArguments(p.input ?? {}), p.name || "Tool call", n + 1));
            if (p?.type === "tool_result")
                result.push(...entry("tool", text(p.content) || "Tool result", "Tool result", n + 1));
        });
    return result;
}
function withPlatform(entries: ChatEntry[], role: string, body: string, harness: string | null = null): ChatEntry[] {
    const platform = role === "user" ? platformPrompt(body) ?? harness : null;
    return platform ? entries.map(e => ({ ...e, platform })) : entries;
}
function claudeHarnessTurn(o: any, body: string): string | null {
    if (o.type !== "user")
        return null;
    if (o.isCompactSummary === true)
        return "Earlier conversation summarised to free context";
    const kind = typeof o.origin?.kind === "string" ? o.origin.kind : null;
    if (o.promptSource !== "system" && (!kind || kind === "human"))
        return null;
    if (kind === "task-notification") {
        const status = /<status>(completed|failed|stopped|killed)<\/status>/.exec(body)?.[1];
        return status ? `Background task ${status}` : "Background task update";
    }
    return "Claude Code notice";
}
function antigravityStep(line: string, offset: number): {
    step: number | null;
    entries: ChatEntry[];
} | null {
    let o: any;
    try {
        o = JSON.parse(line);
    }
    catch {
        return null;
    }
    if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.type !== "string")
        return null;
    const step = Number.isSafeInteger(o.step_index) && o.step_index >= 0 ? o.step_index as number : null;
    const at = typeof o.created_at === "string" ? o.created_at : null;
    const content = typeof o.content === "string" ? o.content : "";
    const entries: ChatEntry[] = [];
    const add = (role: ChatEntry["role"], text: string, label?: string) => {
        if (!text.trim() || (role === "assistant" && !hasChatText(text)))
            return;
        entries.push({ id: `${offset}:${entries.length}`, at, role, ...visibleFields(text, label) });
    };
    if (o.type === "USER_INPUT") {
        if (o.source !== "USER_EXPLICIT")
            return { step, entries };
        let body = content.trim();
        if (body.startsWith("<USER_REQUEST>")) {
            const end = body.lastIndexOf("</USER_REQUEST>");
            body = end < 0 ? "" : body.slice("<USER_REQUEST>".length, end).trim();
        }
        if (harnessContextText(body))
            return { step, entries };
        add("user", body);
        return { step, entries: withPlatform(entries, "user", body) };
    }
    if (o.type === "SYSTEM_MESSAGE")
        return { step, entries };
    if (o.type === "PLANNER_RESPONSE") {
        add("assistant", content);
        for (const call of Array.isArray(o.tool_calls) ? o.tool_calls : []) {
            if (!call || typeof call !== "object")
                continue;
            const args = call.args === undefined ? {} : call.args;
            add("tool", toolArguments(args), typeof call.name === "string" && call.name ? call.name : "Tool call");
        }
        return { step, entries };
    }
    add("tool", content || "Tool result", "Tool result");
    return { step, entries };
}
const antigravityRoot = (root: string) => join(root, ".gemini", "antigravity-cli");
export async function antigravityWorkspaces(uuid: string, root = homedir()): Promise<string[]> {
    if (!UUID.test(uuid))
        return [];
    const base = antigravityRoot(root), id = uuid.toLowerCase(), folders = new Set<string>();
    try {
        const map = JSON.parse(await readFile(join(base, "cache", "last_conversations.json"), "utf8"));
        if (map && typeof map === "object" && !Array.isArray(map))
            for (const [folder, value] of Object.entries(map))
                if (typeof value === "string" && value.toLowerCase() === id && folder.startsWith("/"))
                    folders.add(folder);
    }
    catch { }
    let file;
    try {
        file = await open(join(base, "conversations", `${id}.db`), constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = await file.stat(), stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`, key = `${base}:${id}`;
        const known = storedCache.get(key);
        if (known?.stamp === stamp)
            known.uris.forEach(uri => folders.add(uri));
        else if (stat.isFile() && stat.size >= 100 && stat.size <= 256 * 1024 * 1024) {
            const image = Buffer.alloc(stat.size);
            const { bytesRead } = await file.read(image, 0, image.length, 0);
            if (bytesRead === image.length) {
                image[18] = 1;
                image[19] = 1;
                const uris = storedWorkspaces(image);
                uris.forEach(uri => folders.add(uri));
                if (storedCache.size > 64)
                    storedCache.clear();
                storedCache.set(key, { stamp, uris });
            }
        }
    }
    catch { }
    finally {
        await file?.close();
    }
    return [...folders];
}
const storedCache = new Map<string, {
    stamp: string;
    uris: string[];
}>();
function storedWorkspaces(image: Buffer): string[] {
    let db: Database.Database | undefined;
    try {
        db = new Database(image, { readonly: true });
        const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get() as {
            data?: unknown;
        } | undefined;
        if (!Buffer.isBuffer(row?.data))
            return [];
        const uris: string[] = [];
        for (const [field, value] of protoFields(row.data)) {
            if (field === 7 && Buffer.isBuffer(value))
                uris.push(value.toString("utf8"));
            if (field === 1 && Buffer.isBuffer(value))
                for (const [inner, uri] of protoFields(value))
                    if (inner === 1 && Buffer.isBuffer(uri))
                        uris.push(uri.toString("utf8"));
        }
        return uris.flatMap(uri => { try {
            return uri.startsWith("file://") ? [fileURLToPath(uri)] : [];
        }
        catch {
            return [];
        } });
    }
    catch {
        return [];
    }
    finally {
        db?.close();
    }
}
function protoFields(data: Buffer): [
    number,
    number | Buffer
][] {
    const out: [
        number,
        number | Buffer
    ][] = [];
    let i = 0;
    const varint = () => { let value = 0, scale = 1; for (;;) {
        if (i >= data.length || scale > 2 ** 49)
            throw new Error("bad varint");
        const b = data[i++];
        value += (b & 0x7f) * scale;
        if (b < 0x80)
            return value;
        scale *= 128;
    } };
    while (i < data.length) {
        const key = varint(), field = Math.floor(key / 8), wire = key % 8;
        if (wire === 0)
            out.push([field, varint()]);
        else if (wire === 2) {
            const n = varint();
            if (i + n > data.length)
                throw new Error("truncated field");
            out.push([field, data.subarray(i, i + n)]);
            i += n;
        }
        else if (wire === 1)
            i += 8;
        else if (wire === 5)
            i += 4;
        else
            throw new Error("unsupported wire type");
    }
    return out;
}
async function antigravityTranscript(root: string, uuid: string): Promise<string> {
    const path = join(antigravityRoot(root), "brain", uuid.toLowerCase(), ".system_generated", "logs", "transcript_full.jsonl");
    try {
        await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).then(f => f.close());
    }
    catch {
        throw new Error("Native conversation file is not available on this device.");
    }
    return path;
}
const nativeBases = (harness: string, root: string): {
    dir: string;
    flat: boolean;
}[] => [...harnessRoots(harness, root).map(r => ({ dir: r.root, flat: r.flat })),
    ];
async function findTranscript(root: string, harness: string, uuid: string): Promise<string> {
    const key = `${root}:${harness}:${uuid}`;
    const old = cached.get(key);
    if (old) {
        if (harness !== "codex")
            return old;
        try {
            await lstat(old);
            return old;
        }
        catch (error: any) {
            if (error.code !== "ENOENT")
                throw error;
            cached.delete(key);
        }
    }
    const search = async (folder: string, depth: number): Promise<string | undefined> => {
        if (!depth)
            return;
        let entries;
        try {
            entries = await readdir(folder, { withFileTypes: true });
        }
        catch (error: any) {
            if (error?.code === "ENOENT")
                return;
            throw error;
        }
        for (const e of entries)
            if (e.isFile() && e.name.endsWith(".jsonl") && (harness === "codex" ? e.name.endsWith(`${uuid}.jsonl`) : e.name === `${uuid}.jsonl`))
                return join(folder, e.name);
        for (const e of entries)
            if (e.isDirectory() && e.name !== "subagents") {
                const found = await search(join(folder, e.name), depth - 1);
                if (found)
                    return found;
            }
    };
    let found: string | undefined;
    for (const base of nativeBases(harness, root))
        if ((found = await search(base.dir, base.flat ? 1 : harness === "codex" ? 5 : 2)))
            break;
    if (!found)
        throw new Error("Native conversation file is not available on this device.");
    cached.set(key, found);
    return found;
}
export async function transcriptFile(harness: string, uuid: string, root = homedir()): Promise<string> {
    if (!HARNESSES.includes(harness) || !UUID.test(uuid))
        throw new Error(UNSUPPORTED);
    return harness === "antigravity" ? antigravityTranscript(root, uuid) : findTranscript(root, harness, uuid);
}
export async function insideNativeFolder(harness: string, file: string, root = homedir()): Promise<boolean> {
    const parent = await realpath(join(file, ".."));
    if (harness === "antigravity") {
        const brain = await realpath(join(antigravityRoot(root), "brain")).catch(() => null);
        const rest = brain !== null && parent.startsWith(brain + sep) ? parent.slice(brain.length + 1).split(sep) : [];
        const asked = file.split(sep).at(-4)?.toLowerCase();
        return rest.length === 3 && UUID.test(rest[0]) && rest[0].toLowerCase() === asked && rest[1] === ".system_generated" && rest[2] === "logs";
    }
    const bases = await Promise.all(nativeBases(harness, root).map(async (base) => ({ ...base, real: await realpath(resolve(base.dir)).catch(() => null) })));
    return bases.some(base => base.real !== null && (base.flat ? parent === base.real : parent.startsWith(base.real + sep)));
}
export async function readAgentChat(harness: string, uuid: string, before?: number, root = homedir()): Promise<ChatPage> {
    if (!HARNESSES.includes(harness) || !UUID.test(uuid))
        throw new Error(UNSUPPORTED);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0))
        throw new Error("Invalid conversation cursor.");
    const path = await transcriptFile(harness, uuid, root);
    if (!await insideNativeFolder(harness, path, root))
        throw new Error("Conversation is outside the native session folder.");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const stat = await file.stat();
        if (!stat.isFile())
            throw new Error("Not a native conversation file.");
        const end = Math.min(before ?? stat.size, stat.size), start = Math.max(0, end - WINDOW);
        const buffer = Buffer.alloc(end - start);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
        const data = buffer.subarray(0, bytesRead);
        let position = start ? data.indexOf(10) + 1 : 0;
        if (start && position === 0)
            return { entries: [], before: start, revision: `${stat.ino}:${stat.size}:${stat.mtimeMs}`, limited: true };
        let entries: ChatEntry[] = [];
        let limited = false;
        const steps = new Map<number, number>();
        while (position < data.length) {
            const newline = data.indexOf(10, position);
            if (newline < 0)
                break;
            const line = data.subarray(position, newline).toString("utf8"), offset = start + position;
            if (harness === "antigravity") {
                const row = antigravityStep(line, offset);
                if (row) {
                    const earlier = row.step === null ? undefined : steps.get(row.step);
                    if (earlier !== undefined)
                        entries = entries.filter(e => !e.id.startsWith(`${earlier}:`));
                    if (row.step !== null)
                        steps.set(row.step, offset);
                    entries.push(...row.entries);
                }
            }
            else
                entries.push(...transcriptEntries(line, offset, harness, uuid));
            position = newline + 1;
        }
        let page = entries.slice(-PAGE);
        while (page.length > 1 && Buffer.byteLength(JSON.stringify(page)) > 140000)
            page.shift();
        const line = (e: ChatEntry) => e.id.split(":")[0];
        while (page.length > 1 && entries.length > page.length && line(entries[entries.length - page.length - 1]) === line(page[0]) && line(page[0]) !== line(page[page.length - 1]))
            page.shift();
        if (page.some(e => e.clipped))
            limited = true;
        return { entries: page, before: page.length ? (Number(page[0].id.split(":")[0]) || null) : start || null, revision: `${stat.ino}:${stat.size}:${stat.mtimeMs}`, limited };
    }
    finally {
        await file.close();
    }
}
