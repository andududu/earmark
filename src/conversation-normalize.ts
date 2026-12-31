import { createHash } from "node:crypto";
import { codexAgentMessage } from "./codex-agent-message.js";
export { codexAgentMessage } from "./codex-agent-message.js";
import type { ConversationHarness, ConversationMessage, ConversationOrigin } from "./conversation-types.js";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const conversationHash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export interface ConversationContext {
    harness: ConversationHarness;
    sessionUuid: string | null;
    cwd: string | null;
    parentSessionUuid: string | null;
    subagentId: string | null;
    subagent: boolean;
    metadataSeen: boolean;
    createdAt?: string | null;
    identityInvalid?: boolean;
    initialCwd?: string | null;
    expectedSessionUuid?: string | null;
    forkHistory?: boolean;
    inheritedSection?: boolean;
}
export interface ConversationSource {
    sourceId: string;
    generation: string;
    start: number;
    end: number;
    sha256: string;
    coverage: string;
}
export const initialConversationContext = (harness: ConversationHarness): ConversationContext => ({
    harness, sessionUuid: null, cwd: null, parentSessionUuid: null, subagentId: null,
    subagent: false, metadataSeen: false,
});
const identifier = (value: unknown): string | null => typeof value === "string" &&
    value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
const uuid = (value: unknown): string | null => typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
const timestamp = (value: unknown): string | null => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
export function redactConversationText(text: string): {
    text: string;
    redacted: boolean;
} {
    let safe = text
        .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[REDACTED_PRIVATE_KEY]")
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{16,}=*/gi, "Bearer [REDACTED]")
        .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]")
        .replace(/\bAIza[A-Za-z0-9_-]{25,}\b/g, "[REDACTED_API_KEY]")
        .replace(/\b(?:ghp|github_pat|ops|op_service_account|em_autonomy)_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]")
        .replace(/(?<![0-9a-f])[0-9a-f]{48}(?![0-9a-f])/gi, "[REDACTED_TOKEN]")
        .replace(/(["'](?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token|secret)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, (_all, prefix: string, value: string) => `${prefix}${value[0]}[REDACTED]${value[0]}`)
        .replace(/\b((?:(?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PASSWORD|TOKEN))\s*=\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;]+)/gi, "$1[REDACTED]");
    return { text: safe, redacted: safe !== text };
}
function contentText(value: unknown): {
    text: string;
    image: boolean;
    toolResult: boolean;
} {
    if (typeof value === "string")
        return { text: value, image: false, toolResult: false };
    if (!Array.isArray(value))
        return { text: "", image: false, toolResult: false };
    const blocks = value.filter(v => v && typeof v === "object");
    return {
        text: blocks.filter(v => ["text", "input_text", "output_text"].includes(v.type) && typeof v.text === "string").map(v => v.text).join("\n"),
        image: blocks.some(v => ["image", "image_url", "input_image", "output_image", "input_file"].includes(v.type)),
        toolResult: blocks.some(v => v.type === "tool_result"),
    };
}
const LOCAL_COMMAND_TAGS = new Set(["local-command-caveat", "local-command-stdout", "local-command-stderr", "command-name",
    "command-message", "command-args", "bash-input", "bash-stdout", "bash-stderr", "user_shell_command"]);
function localCommandOnly(text: string): boolean {
    let at = 0, blocks = 0;
    for (;;) {
        while (at < text.length && /\s/.test(text[at]))
            at++;
        if (at === text.length)
            return blocks > 0;
        const open = /^<([a-z_-]{1,32})>/.exec(text.slice(at, at + 40));
        if (!open || !LOCAL_COMMAND_TAGS.has(open[1]))
            return false;
        const close = text.indexOf(`</${open[1]}>`, at + open[0].length);
        if (close < 0)
            return false;
        at = close + open[1].length + 3;
        blocks++;
    }
}
export function harnessContextText(text: string): boolean {
    const t = text.trimStart();
    return t.startsWith("# AGENTS.md instructions") || t.startsWith("<environment_context>") ||
        /^<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(t) || localCommandOnly(t);
}
export const codexContextKinds = (kinds: unknown): boolean => Array.isArray(kinds) && kinds.length > 0 &&
    !kinds.some(v => typeof v === "string" && v.startsWith("user."));
export function normalizeConversationRecord(record: Record<string, any> | null, context: ConversationContext, source: ConversationSource): ConversationMessage[] {
    if (record && context.harness === "codex" && record.type === "session_meta") {
        if (context.metadataSeen) {
            const p = record.payload ?? {};
            const parentCreated = timestamp(p.timestamp ?? record.timestamp);
            if (uuid(p.id ?? p.session_id) === context.parentSessionUuid && context.createdAt &&
                parentCreated && parentCreated < context.createdAt) {
                context.inheritedSection = true;
                return [];
            }
            if (uuid(p.id ?? p.session_id) !== context.sessionUuid ||
                typeof p.cwd === "string" && p.cwd !== (context.initialCwd ?? context.cwd))
                context.identityInvalid = true;
            return [];
        }
        if (!context.metadataSeen) {
            const p = record.payload ?? {}, id = uuid(p.id ?? p.session_id);
            if (context.expectedSessionUuid && id !== context.expectedSessionUuid) {
                context.metadataSeen = true;
                context.identityInvalid = true;
                return [];
            }
            if (id) {
                context.sessionUuid = id;
                context.cwd = typeof p.cwd === "string" ? p.cwd : null;
                context.initialCwd = context.cwd;
                context.createdAt = timestamp(p.timestamp ?? record.timestamp);
                const origin = p.source ?? p.thread_source;
                const spawn = origin && typeof origin === "object" ? origin.subagent?.thread_spawn ?? origin.thread_spawn ?? origin.subagent : null;
                context.parentSessionUuid = uuid(spawn?.parent_thread_id) ?? uuid(p.forked_from_id);
                context.forkHistory = Boolean(uuid(p.forked_from_id));
                if (context.forkHistory && !context.createdAt)
                    context.identityInvalid = true;
                context.subagentId = identifier(spawn?.agent_path);
                context.subagent = Boolean(spawn) || p.thread_source === "subagent";
                context.metadataSeen = true;
            }
        }
        return [];
    }
    if (context.identityInvalid)
        return [];
    const envelopeTs = timestamp(record?.timestamp);
    if (context.harness === "codex" && context.createdAt && envelopeTs && envelopeTs < context.createdAt)
        return [];
    if (context.inheritedSection) {
        if (!envelopeTs || !context.createdAt)
            return [];
        context.inheritedSection = false;
    }
    if (record && context.harness === "codex" && record.type === "turn_context" && typeof record.payload?.cwd === "string") {
        context.cwd = record.payload.cwd;
        return [];
    }
    if (record && context.harness === "claude-code") {
        const id = uuid(record.sessionId);
        if (["user", "assistant"].includes(record.type) && !id) {
            context.identityInvalid = true;
            return [];
        }
        if (id) {
            if (context.sessionUuid && context.sessionUuid !== id) {
                context.identityInvalid = true;
                return [];
            }
            context.sessionUuid = id;
            context.metadataSeen = true;
        }
        if (typeof record.cwd === "string")
            context.cwd = record.cwd;
        context.subagent = record.isSidechain === true;
        if (!context.subagent) {
            context.parentSessionUuid = null;
            context.subagentId = null;
        }
        if (context.subagent) {
            context.parentSessionUuid = context.sessionUuid;
            context.subagentId = identifier(record.agentId) ?? context.subagentId;
        }
    }
    if (!context.metadataSeen || !context.sessionUuid)
        return [];
    let role: ConversationMessage["role"] = "user", kind: ConversationMessage["kind"] = "message";
    let text = "", nativeId: string | null = null, parentId: string | null = null, turnId: string | null = null;
    let representation: ConversationMessage["provenance"]["representation"] = "gap";
    let retained = false, image = false, ts = timestamp(record?.timestamp);
    let kinds: unknown[] = [], unavailable = source.coverage !== "complete", agentMail = false;
    let toolUses: any[] = [];
    if (!record || unavailable)
        kind = "gap";
    else if (context.harness === "codex") {
        const p = record.payload ?? {};
        if (record.type === "response_item" && p.type === "message" && ["user", "assistant"].includes(p.role)) {
            role = p.role;
            const content = contentText(p.content);
            text = content.text;
            image = content.image;
            if (content.toolResult) {
                role = "tool";
                kind = "tool_result";
                text = "";
            }
            nativeId = identifier(record.metadata?.retained_source?.id?.message_id) ?? identifier(p.id);
            retained = Boolean(record.metadata?.retained_source);
            parentId = identifier(p.parent_id);
            turnId = identifier(p.internal_chat_message_metadata_passthrough?.turn_id) ?? identifier(p.turn_id);
            const created = p.internal_chat_message_metadata_passthrough?.create_time;
            if (typeof created === "number" && Number.isFinite(created) && created > 0 && created < 1e11)
                ts = timestamp(new Date(created * 1000).toISOString()) ?? ts;
            kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds ?? [];
            representation = "canonical";
        }
        else if (record.type === "event_msg" && ["user_message", "agent_message"].includes(p.type)) {
            role = p.type === "user_message" ? "user" : "assistant";
            text = typeof p.message === "string" ? p.message : typeof p.text === "string" ? p.text : contentText(p.content).text;
            nativeId = identifier(p.id ?? p.message_id);
            turnId = identifier(p.turn_id);
            representation = "legacy";
        }
        else if (record.type === "response_item" && p.type === "agent_message") {
            const mail = codexAgentMessage(p);
            text = mail.body ? `${mail.label}\n${mail.body}` : "";
            role = "assistant";
            nativeId = identifier(p.id);
            turnId = identifier(p.internal_chat_message_metadata_passthrough?.turn_id);
            const created = p.internal_chat_message_metadata_passthrough?.create_time;
            if (typeof created === "number" && Number.isFinite(created) && created > 0 && created < 1e11)
                ts = timestamp(new Date(created * 1000).toISOString()) ?? ts;
            representation = "canonical";
            agentMail = true;
        }
        else if (record.type === "response_item" && ["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"].includes(p.type)) {
            role = "tool";
            kind = p.type.endsWith("output") ? "tool_result" : "tool_call";
            nativeId = identifier(p.id ?? p.call_id);
            turnId = identifier(p.turn_id);
            representation = "canonical";
        }
        else
            return [];
    }
    else {
        if (!["user", "assistant"].includes(record.type))
            return [];
        role = record.type;
        const content = contentText(record.message?.content);
        text = content.text;
        image = content.image;
        nativeId = identifier(record.uuid) ?? identifier(record.message?.id);
        parentId = identifier(record.parentUuid);
        representation = "claude";
        if (content.toolResult) {
            role = "tool";
            kind = "tool_result";
            text = "";
        }
        if (record.isMeta)
            kind = "context";
        if (record.type === "assistant" && Array.isArray(record.message?.content)) {
            toolUses = record.message.content.filter((b: any) => b && typeof b === "object" && b.type === "tool_use");
        }
    }
    if (kind === "message" && role === "user" && !agentMail && (codexContextKinds(kinds) || harnessContextText(text)))
        kind = "context";
    const messages: ConversationMessage[] = [];
    if (!(kind === "message" && !text && !image)) {
        const message = finish({ context, source, role, kind, text, image, nativeId, parentId, turnId, ts, representation, retained, unavailable });
        if (message) {
            if (agentMail)
                message.origin = "subagent";
            messages.push(message);
        }
    }
    toolUses.forEach((block, n) => {
        const message = finish({ context, source, role: "tool", kind: "tool_call", text: "", image: false,
            nativeId: identifier(block.id) ?? (nativeId ? `${nativeId}:tool:${n}` : null), parentId: nativeId, turnId,
            ts, representation, retained, unavailable, part: n });
        if (message)
            messages.push(message);
    });
    return messages;
}
interface Draft {
    context: ConversationContext;
    source: ConversationSource;
    role: ConversationMessage["role"];
    kind: ConversationMessage["kind"];
    text: string;
    image: boolean;
    nativeId: string | null;
    parentId: string | null;
    turnId: string | null;
    ts: string | null;
    representation: ConversationMessage["provenance"]["representation"];
    retained: boolean;
    unavailable: boolean;
    part?: number;
}
function finish({ context, source, role, kind, text, image, nativeId, parentId, turnId, ts, representation, retained, unavailable, part }: Draft): ConversationMessage | null {
    const sessionUuid = context.sessionUuid!;
    const bodyHash = conversationHash(kind === "tool_call" || kind === "tool_result" || kind === "gap" || !text ? source.sha256 : text);
    const semantic = JSON.stringify([role, kind, bodyHash]);
    const key = conversationHash(JSON.stringify([context.harness, sessionUuid,
        nativeId ?? (part === undefined ? [source.sourceId, source.start, ts, bodyHash] : [source.sourceId, source.start, ts, bodyHash, part])]));
    const redacted = redactConversationText(text);
    const bodyStatus: ConversationMessage["bodyStatus"] = unavailable ? "unavailable" :
        kind === "tool_call" || kind === "tool_result" || kind === "context" || (!text && image) ? "source_reference" :
            redacted.redacted ? "redacted" : "complete";
    let origin: ConversationOrigin = context.subagent ? "subagent" : role === "assistant" ? "native_assistant" : "native_user_unverified";
    if (kind === "context")
        origin = "harness_context";
    if (context.harness === "codex" && context.createdAt && ts && ts < context.createdAt && kind === "message") {
        return null;
    }
    if (context.forkHistory && kind === "message" && !ts)
        return null;
    if (role === "tool" || kind === "gap")
        origin = "unknown";
    if (/^(?:Earmark (?:heartbeat|addressed wake):|Resident: [Pp]ending requests|Scheduled )/.test(text))
        origin = "automation";
    return {
        schemaVersion: 1, key, revision: conversationHash(semantic),
        sessionKey: `${context.harness}:${sessionUuid}`, sessionUuid,
        harness: context.harness, nativeId, parentId, turnId,
        parentSessionUuid: context.parentSessionUuid, subagentId: context.subagentId,
        ts, role, kind,
        text: bodyStatus === "complete" || bodyStatus === "redacted" ? redacted.text : null,
        contentHash: bodyHash,
        contentBytes: text ? Buffer.byteLength(text, "utf8") : source.end - source.start,
        bodyStatus, origin, authority: "archive_only",
        provenance: { sourceId: source.sourceId, generation: source.generation,
            start: source.start, end: source.end, recordSha256: source.sha256,
            representation, retained, coverage: source.coverage },
    };
}
