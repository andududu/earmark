export const MESSAGE_KINDS = ["note", "question", "answer", "instruction"] as const;
export const MESSAGE_TOPICS = ["message", "status", "ownership", "overlap"] as const;
export const MESSAGE_PRIORITIES = ["normal", "attention"] as const;
export const MESSAGE_BODY_MAX = 8192;
export const STATUS_BODY_MAX = 600;
export type MessageShapeError = {
    error: string;
    field: string;
    allowed?: readonly string[];
};
const oneOf = (field: string, allowed: readonly string[]): MessageShapeError => ({ error: `${field} must be one of ${allowed.join(", ")}.`, field, allowed });
export function messageShapeError(b: {
    body: unknown;
    kind: unknown;
    topic: unknown;
    priority?: unknown;
    reply_to?: unknown;
}): MessageShapeError | null {
    const body = b.body;
    if (typeof body !== "string")
        return { error: "body is required and must be a string.", field: "body" };
    if (!body.trim() || body.length > MESSAGE_BODY_MAX)
        return { error: `body must be 1-${MESSAGE_BODY_MAX} characters, not blank (got ${body.trim() ? body.length : 0}).`, field: "body" };
    if (!(MESSAGE_KINDS as readonly unknown[]).includes(b.kind))
        return oneOf("kind", MESSAGE_KINDS);
    if (!(MESSAGE_TOPICS as readonly unknown[]).includes(b.topic))
        return oneOf("topic", MESSAGE_TOPICS);
    if (b.priority !== undefined && !(MESSAGE_PRIORITIES as readonly unknown[]).includes(b.priority))
        return oneOf("priority", MESSAGE_PRIORITIES);
    if (b.topic === "status") {
        if (body.length > STATUS_BODY_MAX)
            return { error: `A status body must be at most ${STATUS_BODY_MAX} characters (got ${body.length}). Send longer updates as messages.`, field: "body" };
        if (b.kind !== "note")
            return { error: "A status must have kind note. Send questions and replies as messages.", field: "kind", allowed: ["note"] };
        if (b.reply_to != null)
            return { error: "A status cannot reply_to a message. Send replies as messages.", field: "reply_to" };
    }
    return null;
}
