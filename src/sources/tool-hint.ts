import { redactConversationText } from "../conversation-normalize.js";
const HINT_MAX = 120;
const FIELDS = ["file_path", "command", "cmd", "pattern", "query", "url", "path", "prompt", "message", "task_name", "target", "description"];
export function toolHint(input: unknown): string {
    let value = input;
    if (typeof value === "string") {
        const raw = value.trim();
        if (!raw)
            return "";
        try {
            value = JSON.parse(raw);
        }
        catch {
            return clip(rawHint(raw));
        }
        if (!value || typeof value !== "object")
            return clip(raw);
    }
    if (!value || typeof value !== "object")
        return "";
    for (const k of FIELDS) {
        const v = (value as Record<string, unknown>)[k];
        if (typeof v === "string" && v.trim())
            return clip(v);
        if (Array.isArray(v) && v.length && v.every(part => typeof part === "string"))
            return clip(v.join(" "));
    }
    return "";
}
function rawHint(raw: string): string {
    const cmd = raw.match(/\bcmd\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/);
    if (cmd?.[2].trim())
        return cmd[2].replace(/\\n/g, " ").replace(/\\(["'`\\])/g, "$1");
    const file = raw.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/m);
    if (file)
        return file[1];
    const tool = raw.match(/\btools\.([A-Za-z0-9_]+)\s*\(/);
    if (tool)
        return tool[1];
    return raw.split("\n").map(line => line.trim()).find(line => line && !line.startsWith("//")) ?? "";
}
const clip = (text: string) => redactConversationText(text.replace(/\s+/g, " ").trim()).text.slice(0, HINT_MAX);
