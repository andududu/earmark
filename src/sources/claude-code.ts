import { pushTail, TAIL_TEXT_MAX, type SessionMeta, type UsageEvent } from "../types.js";
import { redactConversationText } from "../conversation-normalize.js";
import { toolHint } from "./tool-hint.js";
const PROMPT_MAX = 1200;
const SAMPLE_MAX = 200;
const MAX_SAMPLES = 4;
const MAX_PROMPTS = 40;
const PROMPT_ENTRY_MAX = 300;
interface Iteration {
    model?: string;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_creation?: {
        ephemeral_5m_input_tokens?: number;
        ephemeral_1h_input_tokens?: number;
    };
    type?: string;
}
export interface ParseResult {
    events: UsageEvent[];
    sessions: Map<string, SessionMeta>;
}
export function parseClaudeCodeLines(lines: string[], existing?: Map<string, SessionMeta>): ParseResult {
    const events: UsageEvent[] = [];
    const sessions = existing ?? new Map<string, SessionMeta>();
    for (const line of lines) {
        if (!line.trim())
            continue;
        let obj: any;
        try {
            obj = JSON.parse(line);
        }
        catch {
            continue;
        }
        const type = obj?.type;
        const sid = obj?.sessionId;
        if (typeof sid === "string" && sid) {
            const sk = `claude-code:${sid}`;
            let s = sessions.get(sk);
            if (!s) {
                s = {
                    sessionKey: sk,
                    harness: "claude-code",
                    sessionUuid: sid,
                    cwd: null,
                    gitRemote: null,
                    gitBranch: null,
                    title: null,
                    firstPrompt: null,
                    promptSamples: [],
                    prompts: [],
                    tail: [],
                    startedAt: null,
                    lastAt: null,
                    modelMain: null,
                };
                sessions.set(sk, s);
            }
            if (typeof obj.cwd === "string" && obj.cwd)
                s.cwd = obj.cwd;
            if (typeof obj.gitBranch === "string" && obj.gitBranch)
                s.gitBranch = obj.gitBranch;
            const ts = typeof obj.timestamp === "string" ? obj.timestamp : null;
            if (ts) {
                if (!s.startedAt || ts < s.startedAt)
                    s.startedAt = ts;
                if (!s.lastAt || ts > s.lastAt)
                    s.lastAt = ts;
            }
            if (type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle) {
                s.title = redactConversationText(obj.aiTitle).text;
            }
            if (type === "user" && !obj.isMeta && !obj.isSidechain) {
                const raw = extractUserText(obj.message);
                const text = raw && !looksLikeToolNoise(raw) && !isToolResult(obj.message) ? redactConversationText(raw).text : null;
                if (text) {
                    if (!s.firstPrompt)
                        s.firstPrompt = text.slice(0, PROMPT_MAX);
                    else if (s.promptSamples.length < MAX_SAMPLES)
                        s.promptSamples.push(text.slice(0, SAMPLE_MAX));
                    if (ts) {
                        s.prompts.push({ ts, text: text.slice(0, PROMPT_ENTRY_MAX) });
                        if (s.prompts.length > MAX_PROMPTS)
                            s.prompts.shift();
                    }
                    if (ts)
                        pushTail((s.tail ??= []), { ts, role: "user", text: text.slice(0, TAIL_TEXT_MAX) });
                }
            }
            if (type === "assistant") {
                const msg = obj.message;
                if (ts && !obj.isSidechain && Array.isArray(msg?.content)) {
                    for (const b of msg.content) {
                        if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
                            pushTail((s.tail ??= []), { ts, role: "assistant", text: redactConversationText(b.text.trim()).text.slice(0, TAIL_TEXT_MAX) });
                        }
                        else if (b?.type === "tool_use" && typeof b.name === "string") {
                            const hint = toolHint(b.input);
                            pushTail((s.tail ??= []), { ts, role: "tool", text: `${b.name}${hint ? ` ${hint}` : ""}`.slice(0, TAIL_TEXT_MAX) });
                        }
                    }
                }
                const usage = msg?.usage;
                const model = msg?.model;
                if (usage && model && model !== "<synthetic>") {
                    if (!s.modelMain)
                        s.modelMain = model;
                    const rid = obj.requestId ?? "norid";
                    const mid = msg.id ?? obj.uuid ?? "nomid";
                    const baseKey = `claude-code:${rid}:${mid}`;
                    const iterations: Iteration[] = Array.isArray(usage.iterations) && usage.iterations.length > 0
                        ? usage.iterations
                        : [usageAsIteration(usage, model)];
                    iterations.forEach((it, i) => {
                        const cc = it.cache_creation ?? {};
                        const w5m = cc.ephemeral_5m_input_tokens ?? 0;
                        const w1h = cc.ephemeral_1h_input_tokens ?? 0;
                        const wTotal = it.cache_creation_input_tokens ?? 0;
                        events.push({
                            key: `${baseKey}#i${i}`,
                            sessionKey: sk,
                            ts: ts ?? new Date(0).toISOString(),
                            harness: "claude-code",
                            model: it.model ?? model,
                            inputTokens: it.input_tokens ?? 0,
                            outputTokens: it.output_tokens ?? 0,
                            cacheReadTokens: it.cache_read_input_tokens ?? 0,
                            cacheW5mTokens: w5m + (w5m + w1h === 0 ? wTotal : 0),
                            cacheW1hTokens: w1h,
                            cachedInputTokens: 0,
                            reasoningTokens: 0,
                            sidechain: !!obj.isSidechain,
                        });
                    });
                }
            }
        }
    }
    return { events, sessions };
}
function usageAsIteration(usage: any, model: string): Iteration {
    return {
        model,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_creation: usage.cache_creation,
    };
}
function isToolResult(message: any): boolean {
    const content = message?.content;
    return Array.isArray(content) && content.some((b: any) => b?.type === "tool_result");
}
function extractUserText(message: any): string | null {
    const content = message?.content;
    if (typeof content === "string")
        return cleanPrompt(content);
    if (Array.isArray(content)) {
        const texts = content
            .filter((b: any) => b?.type === "text" && typeof b.text === "string")
            .map((b: any) => b.text);
        if (texts.length)
            return cleanPrompt(texts.join("\n"));
    }
    return null;
}
function cleanPrompt(text: string): string | null {
    const t = text.trim();
    if (!t)
        return null;
    const cmd = t.match(/<command-name>([^<]{1,80})<\/command-name>/);
    if (cmd) {
        const args = t.match(/<command-args>([^<]{0,200})<\/command-args>/);
        return `${cmd[1]} ${args?.[1] ?? ""}`.trim();
    }
    return t;
}
function looksLikeToolNoise(text: string): boolean {
    return (text.startsWith("<local-command-stdout>") ||
        text.startsWith("[Request interrupted") ||
        text.startsWith("<system-reminder>") ||
        text.startsWith("Caveat: "));
}
