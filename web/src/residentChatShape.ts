import type { ResidentChat } from "./api";
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown) => Number.isSafeInteger(value);
const text = (value: unknown) => typeof value === "string";
const textOrNull = (value: unknown) => value === null || value === undefined || typeof value === "string";
const attachment = (value: unknown) => object(value) && text(value.name) && text(value.type) && textOrNull(value.url);
const relay = (value: unknown) => value === undefined || (object(value) && id(value.for_you) && text(value.asker) && text(value.asker_name) && text(value.answer));
const replyFiles = (value: unknown) => value === undefined || (Array.isArray(value) && value.every(f => object(f) && id(f.message_id) && Array.isArray(f.attachments) && f.attachments.every(attachment)));
export function parseResidentChat(value: unknown): ResidentChat {
    if (!object(value) || typeof value.handle !== "string" || !replyFiles(value.reply_files))
        throw new Error("Unexpected chat state from the hub.");
    const state = value.state;
    if (!object(state) || !text(state.kind) || !text(state.label) || !textOrNull(state.detail))
        throw new Error("Unexpected chat state from the hub.");
    if (!Array.isArray(value.messages) || !value.messages.every(m => object(m) && id(m.ledger_message_id) && typeof m.receipt === "string"
        && Array.isArray(m.reply_ids) && m.reply_ids.every(id) && Array.isArray(m.attachments) && m.attachments.every(attachment) && relay(m.relay) && replyFiles(m.reply_files)))
        throw new Error("Unexpected chat state from the hub.");
    if (value.csrf_token !== undefined && value.csrf_token !== null && typeof value.csrf_token !== "string")
        throw new Error("Unexpected chat state from the hub.");
    return value as unknown as ResidentChat;
}
