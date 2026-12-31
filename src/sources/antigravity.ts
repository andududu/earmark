import fs from "node:fs";
import path from "node:path";
import { redactConversationText, harnessContextText } from "../conversation-normalize.js";
import { pushTail, TAIL_TEXT_MAX, type SessionMeta, type UsageEvent } from "../types.js";
import { toolHint } from "./tool-hint.js";
export type AntigravitySession = SessionMeta & {
    harness: "antigravity";
};
export interface AntigravityUsageObservation {
    key: string;
    sessionKey: string;
    stepIndex: number;
    ts: string;
    model: string;
    status: "DONE" | "RUNNING" | "ERROR" | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    inputIncludesCache: false;
    thinkingTokens: null;
    billableOutputTokens: number | null;
}
export interface AntigravityParseResult {
    events: UsageEvent[];
    usage: AntigravityUsageObservation[];
    session: AntigravitySession | null;
}
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const PROMPT_MAX = 1200, SAMPLE_MAX = 200, MAX_SAMPLES = 4, MAX_PROMPTS = 40;
type RecordValue = Record<string, unknown>;
type Step = {
    row: RecordValue;
    key: string;
    index: number;
    ts: string;
};
const object = (v: unknown): v is RecordValue => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const TOOL_NAMES = new Set(["read_file", "view_file", "run_command", "write_to_file", "replace_file_content",
    "multi_replace_file_content", "list_dir", "find_by_name", "grep_search", "search_web", "read_url_content",
    "ask_question", "invoke_subagent", "send_message", "manage_subagents", "manage_task",
    "edit_file", "write_file", "update_steps", "schedule"]);
function stepKey(sessionUuid: string, index: unknown, createdAt: unknown): {
    key: string;
    ts: string;
} | null {
    if (!count(index) || typeof createdAt !== "string" || createdAt.length > 40 ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(createdAt))
        return null;
    const ms = Date.parse(createdAt);
    if (!Number.isFinite(ms))
        return null;
    const day = new Date(`${createdAt.slice(0, 10)}T00:00:00Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== createdAt.slice(0, 10) ||
        Number(createdAt.slice(11, 13)) >= 24)
        return null;
    return { key: `antigravity:${sessionUuid}:${index}:${createdAt}`, ts: new Date(ms).toISOString() };
}
function apiModel(v: unknown): string {
    if (typeof v !== "string")
        return "unknown";
    const model = v.replace(/-(?:low|medium|high|xhigh)$/, "");
    if (/^gemini-4-(?:neon|hydrogen|carbon|argon)$/.test(model))
        return model;
    const ordinary = v.replace(/-(?:low|medium|high)$/, "");
    return /^(?:gemini-3\.8-flash|claude-(?:opus|sonnet)-5-5|gpt-oss-120b)$/.test(ordinary) ? ordinary : "unknown";
}
export function parseAntigravityLines(lines: readonly string[], context: {
    sessionUuid: string;
}): AntigravityParseResult {
    const empty = (): AntigravityParseResult => ({ events: [], usage: [], session: null });
    if (typeof context.sessionUuid !== "string" || !UUID.test(context.sessionUuid))
        return empty();
    const sid = context.sessionUuid.toLowerCase(), sessionKey = `antigravity:${sid}`;
    const steps = new Map<string, Step>();
    for (const line of lines) {
        let row: unknown;
        try {
            row = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (!object(row) || !(row.type === "USER_INPUT" && row.source === "USER_EXPLICIT" ||
            row.type === "PLANNER_RESPONSE" && row.source === "MODEL" ||
            row.type === "CHECKPOINT" && row.source === "SYSTEM" && count(row.input_tokens) && count(row.output_tokens)))
            continue;
        const id = stepKey(sid, row.step_index, row.created_at);
        if (!id)
            continue;
        steps.set(id.key, { row, key: id.key, index: row.step_index as number, ts: id.ts });
    }
    if (!steps.size)
        return empty();
    const session: AntigravitySession = {
        sessionKey, harness: "antigravity", sessionUuid: sid, cwd: null,
        gitRemote: null, gitBranch: null, title: null, firstPrompt: null,
        promptSamples: [], prompts: [], tail: [], startedAt: null, lastAt: null, modelMain: null,
    };
    const usage: AntigravityUsageObservation[] = [], events: UsageEvent[] = [];
    for (const { row, key, ts, index } of [...steps.values()].sort((a, b) => a.ts.localeCompare(b.ts) || a.index - b.index)) {
        session.startedAt ??= ts;
        session.lastAt = ts;
        if (row.type === "USER_INPUT") {
            const text = userText(row.content);
            if (!text)
                continue;
            if (!session.firstPrompt)
                session.firstPrompt = text.slice(0, PROMPT_MAX);
            else if (session.promptSamples.length < MAX_SAMPLES)
                session.promptSamples.push(text.slice(0, SAMPLE_MAX));
            session.prompts.push({ ts, text: text.slice(0, 300) });
            if (session.prompts.length > MAX_PROMPTS)
                session.prompts.shift();
            pushTail(session.tail!, { ts, role: "user", text: text.slice(0, TAIL_TEXT_MAX) });
            continue;
        }
        const checkpoint = row.type === "CHECKPOINT";
        const model = checkpoint ? "unknown" : apiModel(row.model);
        if (!checkpoint)
            session.modelMain = model === "unknown" ? null : model;
        const observed: AntigravityUsageObservation = { key, sessionKey, stepIndex: index, ts, model,
            status: row.status === "DONE" || row.status === "RUNNING" || row.status === "ERROR" ? row.status : null,
            inputTokens: count(row.input_tokens) ? row.input_tokens : null,
            outputTokens: count(row.output_tokens) ? row.output_tokens : null,
            cacheReadTokens: count(row.cache_read_tokens) ? row.cache_read_tokens : null,
            inputIncludesCache: false, thinkingTokens: null,
            billableOutputTokens: count(row.output_tokens) ? row.output_tokens : null };
        usage.push(observed);
        const { inputTokens, outputTokens, cacheReadTokens } = observed;
        if (inputTokens !== null && outputTokens !== null && cacheReadTokens !== null && inputTokens + outputTokens + cacheReadTokens > 0)
            events.push({ key, sessionKey, ts, harness: "antigravity", model, inputTokens, outputTokens, cacheReadTokens,
                cacheW5mTokens: 0, cacheW1hTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, sidechain: false });
        if (checkpoint)
            continue;
        if (row.status === "ERROR")
            continue;
        if (typeof row.content === "string") {
            const text = redactConversationText(row.content.trim()).text;
            pushTail(session.tail!, { ts, role: "assistant", text: text.slice(0, TAIL_TEXT_MAX) });
        }
        for (const call of Array.isArray(row.tool_calls) ? row.tool_calls.slice(0, 20) : []) {
            if (!object(call) || typeof call.name !== "string")
                continue;
            const name = TOOL_NAMES.has(call.name) ? call.name : "tool";
            const args = object(call.args) ? call.args : {};
            const hint = toolHint({ command: args.CommandLine ?? args.command ?? args.cmd,
                path: args.AbsolutePath ?? args.TargetFile ?? args.SearchDirectory ?? args.SearchPath ?? args.Path ?? args.path,
                query: args.query ?? args.Query, pattern: args.pattern, url: args.url });
            pushTail(session.tail!, { ts, role: "tool", text: `${name}${hint ? ` ${hint}` : ""}`.slice(0, TAIL_TEXT_MAX) });
        }
    }
    return { events, usage, session };
}
function userText(v: unknown): string | null {
    if (typeof v !== "string")
        return null;
    let text = v.trim();
    if (text.startsWith("<USER_REQUEST>")) {
        const end = text.indexOf("</USER_REQUEST>", "<USER_REQUEST>".length);
        if (end < 0)
            return null;
        text = text.slice("<USER_REQUEST>".length, end).trim();
    }
    text = text.replace(/^\/plan(?:\s+|$)/, "").trim();
    return text && !harnessContextText(text) ? redactConversationText(text).text : null;
}
