import { codexHelperTail } from "../codex-agent-message.js";
import { pushTail, TAIL_TEXT_MAX, type SessionMeta, type UsageEvent } from "../types.js";
import { readFileSync, statSync } from "node:fs";
import { codexAgentMessage, codexContextKinds, conversationHash, harnessContextText, redactConversationText } from "../conversation-normalize.js";
import { toolHint } from "./tool-hint.js";
const PROMPT_MAX = 1200;
const SAMPLE_MAX = 200;
const MAX_SAMPLES = 4;
const MAX_PROMPTS = 40;
const PROMPT_ENTRY_MAX = 300;
interface Totals {
    input_tokens: number;
    cached_input_tokens: number;
    cache_write_input_tokens: number;
    output_tokens: number;
    reasoning_output_tokens: number;
    total_tokens: number;
}
const ZERO: Totals = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
};
export interface CodexFileState {
    prevTotals: Totals;
    seq: number;
    model: string | null;
    session: SessionMeta | null;
    ownUuid?: string;
    rateLimits?: [
        string,
        any
    ] | null;
    nativeMessages?: Array<{
        role: string;
        format: string;
        hash: string;
        ts: number;
        id: string | null;
        paired: boolean;
    }>;
}
export function initialCodexState(): CodexFileState {
    return { prevTotals: { ...ZERO }, seq: 0, model: null, session: null, rateLimits: null };
}
export interface CodexParseResult {
    events: UsageEvent[];
    session: SessionMeta | null;
    state: CodexFileState;
}
export function parseCodexLines(lines: string[], state: CodexFileState): CodexParseResult {
    const events: UsageEvent[] = [];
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
        const sub = state.ownUuid !== undefined;
        const ts: string | null = typeof obj?.timestamp === "string" ? obj.timestamp : null;
        const type = obj?.type;
        const payload = obj?.payload;
        if (type === "session_meta" && payload) {
            if (state.session)
                continue;
            const uuid = payload.id ?? payload.session_id ?? "unknown";
            const parent = subagentParent(payload.source);
            if (parent)
                state.ownUuid = String(uuid);
            const owner = parent ?? String(uuid);
            state.session = {
                sessionKey: `codex:${owner}`,
                harness: "codex",
                sessionUuid: owner,
                cwd: parent ? null : typeof payload.cwd === "string" ? payload.cwd : null,
                ...(parent ? { ownCwd: typeof payload.cwd === "string" ? payload.cwd : null } : {}),
                gitRemote: !parent && typeof payload.git?.repository_url === "string" ? payload.git.repository_url : null,
                gitBranch: !parent && typeof payload.git?.branch === "string" ? payload.git.branch : null,
                title: null,
                firstPrompt: null,
                promptSamples: [],
                prompts: [],
                tail: [],
                startedAt: ts ?? (typeof payload.timestamp === "string" ? payload.timestamp : null),
                lastAt: ts,
                modelMain: null,
            };
            continue;
        }
        const s = state.session;
        if (!s)
            continue;
        if (ts && (!s.lastAt || ts > s.lastAt))
            s.lastAt = ts;
        if (type === "turn_context" && typeof payload?.model === "string") {
            state.model = payload.model;
            if (!s.modelMain && !sub)
                s.modelMain = payload.model;
            continue;
        }
        if (sub && !(type === "event_msg" && payload?.type === "token_count"))
            continue;
        const canonical = type === "response_item" && payload?.type === "message" && ["user", "assistant"].includes(payload.role);
        const legacyMessage = type === "event_msg" && ["user_message", "agent_message"].includes(payload?.type);
        if (canonical || legacyMessage) {
            const role = canonical ? payload.role : payload.type === "user_message" ? "user" : "assistant";
            const kinds = payload?.internal_chat_message_metadata_passthrough?.content_item_kinds;
            const isContext = role === "user" && codexContextKinds(kinds);
            const hasToolResult = canonical && Array.isArray(payload.content) && payload.content.some((block: any) => block?.type === "tool_result");
            const raw = canonical ? extractText({ content: Array.isArray(payload.content) ? payload.content.filter((block: any) => ["text", "input_text", "output_text"].includes(block?.type)) : [] }) : extractText(payload);
            const text = raw && !isContext && !hasToolResult && !harnessContextText(raw) ? redactConversationText(raw).text : null;
            const id = canonical ? obj.metadata?.retained_source?.id?.message_id ?? payload.id ?? null : payload.id ?? null;
            const seen = state.nativeMessages ??= [];
            const hash = text ? conversationHash(text) : "";
            const at = ts && Number.isFinite(Date.parse(ts)) ? Date.parse(ts) : NaN;
            const format = canonical ? "canonical" : "legacy";
            const exact = typeof id === "string" && seen.some(row => row.id === id && row.hash === hash && row.role === role);
            const other = seen.find(row => !row.paired && row.format !== format && row.role === role && row.hash === hash && Math.abs(row.ts - at) <= 2000);
            if (other) {
                other.paired = true;
                if (typeof id === "string")
                    seen.push({ role, format, hash, ts: at, id, paired: true });
            }
            if (text && !exact && !other) {
                seen.push({ role, format, hash, ts: at, id: typeof id === "string" ? id : null, paired: false });
            }
            if (seen.length > 128)
                seen.splice(0, seen.length - 128);
            if (text && !exact && !other && role === "user") {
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
            if (text && !exact && !other && role === "assistant" && ts)
                pushTail((s.tail ??= []), { ts, role: "assistant", text: text.slice(0, TAIL_TEXT_MAX) });
            continue;
        }
        if (ts && type === "response_item" && payload?.type === "agent_message") {
            const text = codexAgentMessageText(payload);
            if (text)
                pushTail((s.tail ??= []), { ts, role: "assistant", text: text.slice(0, TAIL_TEXT_MAX) });
            continue;
        }
        if (ts && type === "response_item" && ["function_call", "custom_tool_call"].includes(payload?.type) && typeof payload.name === "string") {
            const hint = toolHint(payload.arguments ?? payload.input);
            pushTail((s.tail ??= []), { ts, role: "tool", text: `${payload.name}${hint ? ` ${hint}` : ""}`.slice(0, TAIL_TEXT_MAX) });
        }
        if (type === "event_msg" && payload?.type === "token_count" && payload.rate_limits && ts) {
            if (!state.rateLimits || ts > state.rateLimits[0])
                state.rateLimits = [ts, payload.rate_limits];
        }
        if (type === "event_msg" && payload?.type === "token_count" && payload.info?.total_token_usage) {
            const t: Totals = { ...ZERO, ...payload.info.total_token_usage };
            const prev = state.prevTotals;
            const reset = t.total_tokens < prev.total_tokens;
            const d = (k: keyof Totals) => Math.max(0, reset ? t[k] : t[k] - prev[k]);
            const delta: Totals = {
                input_tokens: d("input_tokens"),
                cached_input_tokens: d("cached_input_tokens"),
                cache_write_input_tokens: d("cache_write_input_tokens"),
                output_tokens: d("output_tokens"),
                reasoning_output_tokens: d("reasoning_output_tokens"),
                total_tokens: d("total_tokens"),
            };
            state.prevTotals = t;
            if (delta.total_tokens === 0 && delta.input_tokens === 0 && delta.output_tokens === 0)
                continue;
            state.seq += 1;
            events.push({
                key: `codex:${state.ownUuid ?? s.sessionUuid}:${state.seq}`,
                sessionKey: s.sessionKey,
                ts: ts ?? s.lastAt ?? new Date(0).toISOString(),
                harness: "codex",
                model: state.model ?? s.modelMain ?? "unknown",
                inputTokens: delta.input_tokens,
                outputTokens: delta.output_tokens,
                cacheReadTokens: 0,
                cacheW5mTokens: 0,
                cacheW1hTokens: 0,
                cachedInputTokens: delta.cached_input_tokens,
                reasoningTokens: delta.reasoning_output_tokens,
                sidechain: sub,
            });
        }
    }
    if (state.session?.tail)
        state.session.tail = codexHelperTail(state.session.tail);
    const session = state.session && state.ownUuid ? { ...state.session, subagentUuid: state.ownUuid } : state.session;
    return { events, session, state };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function subagentParent(source: any): string | null {
    const id = source?.subagent?.thread_spawn?.parent_thread_id;
    return typeof id === "string" && UUID.test(id) ? id : null;
}
function extractText(payload: any): string | null {
    const candidates = [payload.message, payload.text, payload.content];
    for (const c of candidates) {
        if (typeof c === "string" && c.trim())
            return c.trim();
        if (Array.isArray(c)) {
            const parts = c
                .filter((b: any) => typeof b?.text === "string")
                .map((b: any) => b.text)
                .join("\n")
                .trim();
            if (parts)
                return parts;
        }
    }
    return null;
}
export function codexAgentMessageText(payload: any): string | null {
    const { label, body } = codexAgentMessage(payload);
    return body ? `${label}\n${redactConversationText(body).text}` : null;
}
const TITLE_MAX = 200;
const INDEX_MAX_BYTES = 8 * 1024 * 1024;
let indexCache: {
    file: string;
    stamp: string;
    names: Map<string, string>;
} | null = null;
export function codexThreadName(indexFile: string, uuid: string): string | null {
    try {
        const st = statSync(indexFile);
        if (!st.isFile() || st.size > INDEX_MAX_BYTES)
            return null;
        const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
        if (indexCache?.file !== indexFile || indexCache.stamp !== stamp) {
            const names = new Map<string, string>();
            for (const line of readFileSync(indexFile, "utf8").split("\n")) {
                if (!line.trim())
                    continue;
                try {
                    const row = JSON.parse(line);
                    if (typeof row?.id !== "string" || typeof row.thread_name !== "string")
                        continue;
                    const name = row.thread_name.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
                    if (name)
                        names.set(row.id, redactConversationText(name).text.slice(0, TITLE_MAX));
                }
                catch { }
            }
            indexCache = { file: indexFile, stamp, names };
        }
        return indexCache.names.get(uuid) ?? null;
    }
    catch {
        return null;
    }
}
