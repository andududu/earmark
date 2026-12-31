const OPERATIONS = ["getMe", "getWebhookInfo", "getUpdates", "sendMessage", "sendDocument", "sendPhoto", "sendMediaGroup", "sendChatAction", "getFile", "downloadFile"] as const;
const CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "ECONNRESET", "EPIPE",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_ABORTED",
    "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", "UND_ERR_REQ_CONTENT_LENGTH_MISMATCH", "ERR_STREAM_PREMATURE_CLOSE",
    "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SSL_WRONG_VERSION_NUMBER", "ABORT_ERR"]);
const NAMES = new Set(["Error", "TypeError", "AggregateError", "DOMException", "AbortError", "TimeoutError", "SystemError"]);
const SYSCALLS = new Set(["getaddrinfo", "connect", "read", "write"]);
export type TelegramOperation = typeof OPERATIONS[number];
export type TelegramFailureDiagnostic = {
    operation: TelegramOperation;
    phase: "fetch" | "response";
    elapsed_ms: number;
    response_received: boolean;
    send_outcome: "unknown" | "rejected" | "not_applicable";
    cause_codes: string[];
    error_names: string[];
    syscalls: string[];
    truncated: boolean;
};
const field = (o: unknown, key: string): unknown => { try {
    return o && typeof o === "object" ? (o as Record<string, unknown>)[key] : undefined;
}
catch {
    return undefined;
} };
const items = (value: unknown): unknown[] => {
    try {
        if (!Array.isArray(value))
            return [];
        const length = field(value, "length");
        if (typeof length !== "number" || !Number.isSafeInteger(length))
            return [];
        return Array.from({ length: Math.min(8, length) }, (_, i) => field(value, String(i)));
    }
    catch {
        return [];
    }
};
const strings = (value: unknown, allowed: Set<string>): string[] => [...new Set(items(value).filter((s): s is string => typeof s === "string" && allowed.has(s)))];
export function safeTelegramDiagnostic(value: unknown): TelegramFailureDiagnostic | null {
    const operation = field(value, "operation"), phase = field(value, "phase"), elapsed = field(value, "elapsed_ms"), outcome = field(value, "send_outcome");
    if (!OPERATIONS.includes(operation as TelegramOperation) || !["fetch", "response"].includes(phase as string) ||
        !["unknown", "rejected", "not_applicable"].includes(outcome as string) || typeof elapsed !== "number" || !Number.isFinite(elapsed))
        return null;
    return { operation: operation as TelegramOperation, phase: phase as "fetch" | "response", elapsed_ms: Math.min(3600000, Math.max(0, Math.floor(elapsed))),
        response_received: field(value, "response_received") === true, send_outcome: outcome as TelegramFailureDiagnostic["send_outcome"],
        cause_codes: strings(field(value, "cause_codes"), CODES), error_names: strings(field(value, "error_names"), NAMES),
        syscalls: strings(field(value, "syscalls"), SYSCALLS), truncated: field(value, "truncated") === true };
}
export function telegramFailureDiagnostic(error: unknown, context: Omit<TelegramFailureDiagnostic, "cause_codes" | "error_names" | "syscalls" | "truncated">): TelegramFailureDiagnostic {
    const codes: string[] = [], names: string[] = [], syscalls: string[] = [], seen = new Set<unknown>();
    let truncated = false;
    const visit = (node: unknown, depth: number) => {
        if (!node || typeof node !== "object" || seen.has(node))
            return;
        if (depth > 4 || seen.size >= 8) {
            truncated = true;
            return;
        }
        seen.add(node);
        const code = field(node, "code"), name = field(node, "name"), syscall = field(node, "syscall");
        if (typeof code === "string" && CODES.has(code))
            codes.push(code);
        if (typeof name === "string" && NAMES.has(name))
            names.push(name);
        if (typeof syscall === "string" && SYSCALLS.has(syscall))
            syscalls.push(syscall);
        visit(field(node, "cause"), depth + 1);
        const errors = field(node, "errors");
        if (typeof field(errors, "length") === "number" && Number(field(errors, "length")) > 8)
            truncated = true;
        for (const e of items(errors))
            visit(e, depth + 1);
    };
    visit(error, 0);
    return safeTelegramDiagnostic({ ...context, cause_codes: codes, error_names: names, syscalls, truncated })!;
}
