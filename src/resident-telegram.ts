import { constants } from "node:fs";
import { request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { mkdir, lstat, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { telegramFailureDiagnostic, safeTelegramDiagnostic, type TelegramFailureDiagnostic, type TelegramOperation } from "./resident-telegram-diagnostics.js";
export const TELEGRAM_UPLOAD_LIMIT = 50000000;
export const TELEGRAM_DOWNLOAD_LIMIT = 20000000;
const API_RESPONSE_LIMIT = 4000000;
const REQUEST_TIMEOUT_MS = 30000;
const FILE_TIMEOUT_MS = 60000;
type ErrorCode = "invalid_token" | "invalid_input" | "invalid_response" | "transport_error" | "aborted" | "timeout" | "file_too_large" | "file_io" | "unsafe_file_path" | `telegram_${number}` | `http_${number}`;
const ERROR_MESSAGES: Record<string, string> = {
    invalid_token: "Telegram token configuration is invalid.",
    invalid_input: "Telegram request parameters are invalid.",
    invalid_response: "Telegram returned an invalid response.",
    transport_error: "Telegram transport was interrupted.",
    aborted: "Telegram request was cancelled.",
    timeout: "Telegram request timed out.",
    file_too_large: "The file exceeds the Telegram transport size limit.",
    file_io: "The local Telegram attachment could not be read or written.",
    unsafe_file_path: "Telegram attachment path is unsafe.",
};
export class TelegramError extends Error {
    readonly code: ErrorCode;
    readonly uncertain: boolean;
    readonly retryAfterSeconds?: number;
    readonly diagnostic?: TelegramFailureDiagnostic;
    constructor(code: ErrorCode, options: {
        uncertain?: boolean;
        retryAfterSeconds?: number;
        diagnostic?: TelegramFailureDiagnostic;
    } = {}) {
        const safeCode = ERROR_MESSAGES[code] || /^(?:telegram|http)_\d{3}$/.test(code) ? code : "invalid_response";
        super(ERROR_MESSAGES[safeCode] ?? `Telegram rejected the request (${safeCode.split("_")[1]}).`);
        this.name = "TelegramError";
        this.code = safeCode;
        this.uncertain = options.uncertain ?? false;
        const diagnostic = safeTelegramDiagnostic(options.diagnostic);
        if (diagnostic)
            this.diagnostic = diagnostic;
        if (Number.isSafeInteger(options.retryAfterSeconds) && options.retryAfterSeconds! >= 0) {
            this.retryAfterSeconds = options.retryAfterSeconds;
        }
    }
}
export interface TelegramAttachment {
    fileId: string;
    fileUniqueId?: string;
    fileName?: string;
    mimeType?: string;
    kind: "document" | "photo" | "voice" | "audio";
    size?: number;
}
export interface TelegramIncomingMessage {
    updateId: number;
    chatId: string;
    senderId: string;
    messageId: number;
    text: string;
    edited: boolean;
    attachments: TelegramAttachment[];
}
export interface TelegramUpdate {
    update_id: number;
    [key: string]: unknown;
}
export interface TelegramBot {
    id: string;
    username?: string;
    firstName: string;
}
export interface TelegramWebhookInfo {
    url: string;
    pendingUpdateCount: number;
}
export interface TelegramDelivery {
    messageId: number;
    chatId: string;
}
export interface TelegramDownloadedFile {
    path: string;
    fileName: string;
    size: number;
    fileId: string;
}
function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function integer(value: unknown, minimum = 0): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}
function telegramId(value: unknown): string | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value !== 0 ? String(value) : null;
}
function nonempty(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function attachment(value: unknown, kind: TelegramAttachment["kind"]): TelegramAttachment | null {
    const item = record(value);
    if (!item || !nonempty(item.file_id))
        return null;
    return {
        kind, fileId: item.file_id,
        ...(nonempty(item.file_unique_id) ? { fileUniqueId: item.file_unique_id } : {}),
        ...(nonempty(item.file_name) ? { fileName: item.file_name } : {}),
        ...(nonempty(item.mime_type) ? { mimeType: item.mime_type } : {}),
        ...(integer(item.file_size) ? { size: item.file_size } : {}),
    };
}
export function normalizeTelegramUpdate(value: unknown): TelegramIncomingMessage | null {
    const update = record(value);
    if (!update || !integer(update.update_id))
        return null;
    if (update.message && update.edited_message)
        return null;
    const edited = !!update.edited_message;
    const message = record(edited ? update.edited_message : update.message);
    const chat = record(message?.chat), sender = record(message?.from);
    if (!message || chat?.type !== "private" || sender?.is_bot !== false || !integer(message.message_id, 1))
        return null;
    const chatId = telegramId(chat.id), senderId = telegramId(sender.id);
    if (!chatId || !senderId || !integer(chat.id, 1) || !integer(sender.id, 1))
        return null;
    const attachments: TelegramAttachment[] = [];
    for (const kind of ["document", "voice", "audio"] as const) {
        const item = attachment(message[kind], kind);
        if (item)
            attachments.push(item);
    }
    if (Array.isArray(message.photo)) {
        const photos = message.photo.map(record).filter((p): p is Record<string, unknown> => !!p
            && nonempty(p.file_id) && integer(p.width, 1) && integer(p.height, 1));
        photos.sort((a, b) => Number(b.width) * Number(b.height) - Number(a.width) * Number(a.height)
            || Number(b.file_size ?? 0) - Number(a.file_size ?? 0));
        const photo = attachment(photos[0], "photo");
        if (photo)
            attachments.push(photo);
    }
    const text = [message.text, message.caption].filter((s): s is string => typeof s === "string" && s.length > 0).join("\n");
    if (!text && attachments.length === 0)
        return null;
    return { updateId: update.update_id, chatId, senderId, messageId: message.message_id, text, edited, attachments };
}
function validateChatAndReply(chatId: string, reply?: number): void {
    if (typeof chatId !== "string" || !/^-?[1-9]\d{0,15}$/.test(chatId) || !Number.isSafeInteger(Number(chatId))
        || (reply !== undefined && !integer(reply, 1)))
        throw new TelegramError("invalid_input");
}
function safeName(value: string | undefined): string {
    const leaf = (value ?? "attachment").replace(/\\/g, "/").split("/").pop() ?? "attachment";
    return leaf.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 120) || "attachment";
}
const validCaption = (caption: unknown) => caption === undefined || (typeof caption === "string" && [...caption].length <= 1024);
async function readUpload(filePath: string, expected?: {
    sha256: string;
    size: number;
}): Promise<Uint8Array> {
    let bytes: Uint8Array;
    try {
        const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile())
                throw new TelegramError("file_io");
            if (stat.size > TELEGRAM_UPLOAD_LIMIT)
                throw new TelegramError("file_too_large");
            const chunks: Buffer[] = [];
            let size = 0;
            while (true) {
                const chunk = Buffer.alloc(Math.min(64 * 1024, TELEGRAM_UPLOAD_LIMIT - size + 1));
                const { bytesRead } = await handle.read(chunk);
                if (!bytesRead)
                    break;
                size += bytesRead;
                if (size > TELEGRAM_UPLOAD_LIMIT)
                    throw new TelegramError("file_too_large");
                chunks.push(chunk.subarray(0, bytesRead));
            }
            bytes = new Uint8Array(Buffer.concat(chunks, size));
        }
        finally {
            await handle.close();
        }
    }
    catch (error) {
        if (error instanceof TelegramError)
            throw error;
        throw new TelegramError("file_io");
    }
    if (expected && (!/^[a-f0-9]{64}$/.test(expected.sha256) || bytes.length !== expected.size ||
        createHash("sha256").update(bytes).digest("hex") !== expected.sha256))
        throw new TelegramError("file_io");
    return bytes;
}
function safeRemotePath(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 512
        && value.split("/").every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== "..");
}
async function readBody(response: Response, limit: number, file: boolean): Promise<Uint8Array> {
    const oversized = () => new TelegramError(file ? "file_too_large" : "invalid_response");
    const declared = response.headers.get("content-length");
    if (declared && Number(declared) > limit) {
        await response.body?.cancel().catch(() => { });
        throw oversized();
    }
    if (!response.body)
        return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const part = await reader.read();
            if (part.done)
                break;
            size += part.value.byteLength;
            if (size > limit)
                throw oversized();
            chunks.push(part.value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return bytes;
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
}
export function telegramTransport(options: {
    lookup?: LookupFunction;
} = {}): typeof fetch {
    const agent = new HttpsAgent({ keepAlive: true });
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        if (request.signal.aborted)
            throw request.signal.reason;
        const url = new URL(request.url);
        const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
        const headers: Record<string, string> = Object.fromEntries(request.headers);
        if (body)
            headers["content-length"] = String(body.length);
        return await new Promise<Response>((resolve, reject) => {
            const failed = (cause: unknown) => reject(request.signal.aborted ? request.signal.reason : new TypeError("fetch failed", { cause }));
            const send = url.protocol === "http:" ? httpRequest : httpsRequest;
            const req = send(url, { method: request.method, headers, family: 4, signal: request.signal,
                ...(url.protocol === "https:" ? { agent } : {}), ...(options.lookup ? { lookup: options.lookup } : {}) }, res => {
                const status = res.statusCode ?? 0;
                if (status < 200 || status > 599 || (request.redirect === "error" && status >= 300 && status < 400)) {
                    res.destroy();
                    failed(new Error("unexpected status"));
                    return;
                }
                const out = new Headers();
                for (const [name, value] of Object.entries(res.headers))
                    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
                        out.append(name, item);
                const empty = [204, 205, 304].includes(status) || request.method === "HEAD";
                resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream, { status, statusText: res.statusMessage, headers: out }));
            });
            req.on("error", failed);
            req.end(body);
        });
    }) as typeof fetch;
}
export class TelegramClient {
    #token: string;
    #fetch: typeof fetch;
    constructor(options: {
        token: string;
        fetchImpl?: typeof fetch;
    }) {
        if (typeof options.token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(options.token) || options.token.length > 256) {
            throw new TelegramError("invalid_token");
        }
        this.#token = options.token;
        this.#fetch = options.fetchImpl ?? telegramTransport();
    }
    #scrub(value: string): string {
        return value.split(this.#token).join("[redacted]")
            .split(encodeURIComponent(this.#token)).join("[redacted]")
            .split(encodeURIComponent(this.#token).replace(/%3A/g, "%3a")).join("[redacted]");
    }
    async #request<T>(method: TelegramOperation, body: Record<string, unknown> | FormData, parse: (result: unknown) => T, options: {
        sending?: boolean;
        signal?: AbortSignal;
        timeout?: number;
    } = {}): Promise<T> {
        return this.#network(`https://api.telegram.org/bot${this.#token}/${method}`, {
            method: "POST",
            ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
        }, async (response) => {
            const bytes = await readBody(response, API_RESPONSE_LIMIT, false);
            let envelope: Record<string, unknown> | null;
            try {
                envelope = record(JSON.parse(new TextDecoder().decode(bytes)));
            }
            catch {
                throw new TelegramError("invalid_response", { uncertain: options.sending });
            }
            if (envelope?.ok === false && integer(envelope.error_code, 100) && envelope.error_code <= 599) {
                const parameters = record(envelope.parameters);
                throw new TelegramError(`telegram_${envelope.error_code}`, {
                    retryAfterSeconds: envelope.error_code === 429 && integer(parameters?.retry_after) ? parameters.retry_after : undefined,
                });
            }
            if (!response.ok)
                throw new TelegramError(`http_${response.status}`, { uncertain: options.sending });
            if (envelope?.ok !== true || !("result" in envelope))
                throw new TelegramError("invalid_response", { uncertain: options.sending });
            return parse(envelope.result);
        }, { ...options, operation: method });
    }
    async #network<T>(url: string, init: RequestInit, consume: (response: Response) => Promise<T>, options: {
        sending?: boolean;
        signal?: AbortSignal;
        timeout?: number;
        operation: TelegramOperation;
    }): Promise<T> {
        if (options.signal?.aborted)
            throw new TelegramError("aborted");
        const controller = new AbortController();
        const cancel = () => controller.abort();
        options.signal?.addEventListener("abort", cancel, { once: true });
        let timedOut = false;
        const started = performance.now();
        let responseReceived = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeout ?? REQUEST_TIMEOUT_MS);
        timer.unref();
        try {
            const response = await this.#fetch(url, { ...init, signal: controller.signal, redirect: "error" });
            responseReceived = true;
            return await consume(response);
        }
        catch (error) {
            const rejected = error instanceof TelegramError && error.code.startsWith("telegram_");
            const diagnostic = telegramFailureDiagnostic(error, { operation: options.operation,
                phase: responseReceived ? "response" : "fetch", elapsed_ms: performance.now() - started,
                response_received: responseReceived, send_outcome: options.sending ? rejected ? "rejected" : "unknown" : "not_applicable" });
            if (error instanceof TelegramError) {
                if (options.sending && !error.code.startsWith("telegram_")) {
                    throw new TelegramError(error.code, { uncertain: true, retryAfterSeconds: error.retryAfterSeconds, diagnostic });
                }
                throw new TelegramError(error.code, { uncertain: error.uncertain, retryAfterSeconds: error.retryAfterSeconds, diagnostic });
            }
            throw new TelegramError(timedOut ? "timeout" : controller.signal.aborted ? "aborted" : "transport_error", {
                uncertain: options.sending,
                diagnostic,
            });
        }
        finally {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", cancel);
        }
    }
    async getMe(): Promise<TelegramBot> {
        return this.#request("getMe", {}, value => {
            const bot = record(value), id = telegramId(bot?.id);
            if (!bot || !id || !integer(bot.id, 1) || bot.is_bot !== true || typeof bot.first_name !== "string") {
                throw new TelegramError("invalid_response");
            }
            return { id, firstName: this.#scrub(bot.first_name), ...(typeof bot.username === "string" ? { username: this.#scrub(bot.username) } : {}) };
        });
    }
    async getWebhookInfo(): Promise<TelegramWebhookInfo> {
        return this.#request("getWebhookInfo", {}, value => {
            const info = record(value);
            if (!info || typeof info.url !== "string" || !integer(info.pending_update_count))
                throw new TelegramError("invalid_response");
            return { url: this.#scrub(info.url), pendingUpdateCount: info.pending_update_count };
        });
    }
    async getUpdates(offset: number | null, signal?: AbortSignal): Promise<TelegramUpdate[]> {
        if (offset !== null && !integer(offset))
            throw new TelegramError("invalid_input");
        return this.#request("getUpdates", {
            ...(offset === null ? {} : { offset }), timeout: 20, limit: 100, allowed_updates: ["message", "edited_message"],
        }, value => {
            if (!Array.isArray(value) || value.some(v => !integer(record(v)?.update_id)))
                throw new TelegramError("invalid_response");
            return value as TelegramUpdate[];
        }, { signal });
    }
    #delivery(value: unknown, expectedChatId: string): TelegramDelivery {
        const message = record(value), chatId = telegramId(record(message?.chat)?.id);
        if (!message || !integer(message.message_id, 1) || chatId !== expectedChatId)
            throw new TelegramError("invalid_response", { uncertain: true });
        return { messageId: message.message_id, chatId };
    }
    async sendTyping(chatId: string, signal?: AbortSignal): Promise<void> {
        validateChatAndReply(chatId);
        return this.#request("sendChatAction", { chat_id: chatId, action: "typing" }, value => {
            if (value !== true)
                throw new TelegramError("invalid_response");
        }, { signal, timeout: 4000 });
    }
    async sendText(chatId: string, text: string, replyToMessageId?: number): Promise<TelegramDelivery> {
        validateChatAndReply(chatId, replyToMessageId);
        if (typeof text !== "string" || !text.length || [...text].length > 4096)
            throw new TelegramError("invalid_input");
        return this.#request("sendMessage", { chat_id: chatId, text,
            ...(replyToMessageId === undefined ? {} : { reply_parameters: { message_id: replyToMessageId } }),
        }, value => this.#delivery(value, chatId), { sending: true });
    }
    async sendFile(chatId: string, filePath: string, caption?: string, replyToMessageId?: number, expected?: {
        sha256: string;
        size: number;
    }): Promise<TelegramDelivery> {
        validateChatAndReply(chatId, replyToMessageId);
        if (typeof filePath !== "string" || !filePath || !validCaption(caption))
            throw new TelegramError("invalid_input");
        const bytes = await readUpload(filePath, expected);
        const form = new FormData();
        form.set("chat_id", chatId);
        form.set("document", new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }), safeName(filePath));
        if (caption !== undefined)
            form.set("caption", caption);
        if (replyToMessageId !== undefined)
            form.set("reply_parameters", JSON.stringify({ message_id: replyToMessageId }));
        return this.#request("sendDocument", form, value => this.#delivery(value, chatId), { sending: true, timeout: FILE_TIMEOUT_MS });
    }
    async sendPhoto(chatId: string, filePath: string, caption?: string, expected?: {
        sha256: string;
        size: number;
    }): Promise<TelegramDelivery> {
        validateChatAndReply(chatId);
        if (typeof filePath !== "string" || !filePath || !validCaption(caption))
            throw new TelegramError("invalid_input");
        const bytes = await readUpload(filePath, expected);
        const form = new FormData();
        form.set("chat_id", chatId);
        form.set("photo", new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }), safeName(filePath));
        if (caption !== undefined)
            form.set("caption", caption);
        return this.#request("sendPhoto", form, value => this.#delivery(value, chatId), { sending: true, timeout: FILE_TIMEOUT_MS });
    }
    async sendMediaGroup(chatId: string, photos: Array<{
        filePath: string;
        caption?: string;
        expected?: {
            sha256: string;
            size: number;
        };
    }>): Promise<TelegramDelivery[]> {
        validateChatAndReply(chatId);
        if (!Array.isArray(photos) || photos.length < 2 || photos.length > 10 ||
            photos.some(p => typeof p?.filePath !== "string" || !p.filePath || !validCaption(p.caption)))
            throw new TelegramError("invalid_input");
        const form = new FormData(), media: Array<Record<string, string>> = [];
        form.set("chat_id", chatId);
        for (const [i, photo] of photos.entries()) {
            const bytes = await readUpload(photo.filePath, photo.expected);
            form.set(`photo${i}`, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }), safeName(photo.filePath));
            media.push({ type: "photo", media: `attach://photo${i}`, ...(photo.caption !== undefined ? { caption: photo.caption } : {}) });
        }
        form.set("media", JSON.stringify(media));
        return this.#request("sendMediaGroup", form, value => {
            if (!Array.isArray(value) || value.length !== photos.length)
                throw new TelegramError("invalid_response", { uncertain: true });
            return value.map(message => this.#delivery(message, chatId));
        }, { sending: true, timeout: FILE_TIMEOUT_MS });
    }
    async downloadFile(fileId: string, destinationDir: string, suggestedName?: string): Promise<TelegramDownloadedFile> {
        if (!nonempty(fileId) || fileId.length > 2048 || !nonempty(destinationDir)
            || (suggestedName !== undefined && typeof suggestedName !== "string"))
            throw new TelegramError("invalid_input");
        const info = await this.#request("getFile", { file_id: fileId }, value => {
            const file = record(value);
            if (!file || !nonempty(file.file_id))
                throw new TelegramError("invalid_response");
            if (!safeRemotePath(file.file_path))
                throw new TelegramError("unsafe_file_path");
            if (file.file_size !== undefined && !integer(file.file_size))
                throw new TelegramError("invalid_response");
            if (integer(file.file_size) && file.file_size > TELEGRAM_DOWNLOAD_LIMIT)
                throw new TelegramError("file_too_large");
            return { remotePath: file.file_path, declaredSize: file.file_size };
        });
        const bytes = await this.#network(`https://api.telegram.org/file/bot${this.#token}/${info.remotePath}`, { method: "GET" }, async (response) => {
            if (!response.ok) {
                await response.body?.cancel().catch(() => { });
                throw new TelegramError(`http_${response.status}`);
            }
            const data = await readBody(response, TELEGRAM_DOWNLOAD_LIMIT, true);
            if (info.declaredSize !== undefined && data.byteLength !== info.declaredSize)
                throw new TelegramError("invalid_response");
            return data;
        }, { timeout: FILE_TIMEOUT_MS, operation: "downloadFile" });
        let target: string | undefined;
        let created = false;
        try {
            const directory = path.resolve(destinationDir);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            if ((await lstat(directory)).isSymbolicLink())
                throw new TelegramError("unsafe_file_path");
            const root = await realpath(directory);
            const name = `${randomUUID()}-${safeName(suggestedName ?? info.remotePath)}`;
            target = path.join(root, name);
            if (path.dirname(target) !== root)
                throw new TelegramError("unsafe_file_path");
            const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            created = true;
            try {
                await handle.writeFile(bytes);
            }
            finally {
                await handle.close();
            }
            return { path: target, fileName: name, size: bytes.byteLength, fileId };
        }
        catch (error) {
            if (created && target)
                await unlink(target).catch(() => { });
            if (error instanceof TelegramError)
                throw error;
            throw new TelegramError("file_io");
        }
    }
}
