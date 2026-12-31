export type ConversationHarness = "codex" | "claude-code";
export type ConversationOrigin = "native_user_unverified" | "native_assistant" | "subagent" | "automation" | "harness_context" | "unknown";
export interface ConversationMessage {
    schemaVersion: 1;
    key: string;
    revision: string;
    sessionKey: string;
    sessionUuid: string;
    harness: ConversationHarness;
    nativeId: string | null;
    parentId: string | null;
    turnId: string | null;
    parentSessionUuid: string | null;
    subagentId: string | null;
    ts: string | null;
    role: "user" | "assistant" | "tool";
    kind: "message" | "tool_call" | "tool_result" | "context" | "gap";
    text: string | null;
    contentHash: string;
    contentBytes: number;
    bodyStatus: "complete" | "redacted" | "source_reference" | "unavailable";
    origin: ConversationOrigin;
    authority: "archive_only";
    provenance: {
        sourceId: string;
        generation: string;
        start: number;
        end: number;
        recordSha256: string;
        representation: "canonical" | "legacy" | "claude" | "gap";
        retained: boolean;
        coverage: string;
    };
}
export const CONVERSATION_SCHEMA_VERSION = 1;
export const CONVERSATION_MAX_TEXT_BYTES = 4 * 1024 * 1024;
export const CONVERSATION_MAX_BATCH = 256;
