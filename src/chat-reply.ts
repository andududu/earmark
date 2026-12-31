export const REPLY_QUOTE_MAX = 600;
export interface ChatReply {
    author: string;
    time: string;
    quote: string;
}
const HEADER = /^\[Replying to ([^\]\n]{1,60}) ([01]\d|2[0-3]):([0-5]\d)\]$/;
const AUTHOR = /^[^\]\n]{1,60}$/;
export function replyQuote(text: string): string {
    const own = parseReply(text)?.body ?? text;
    const trimmed = own.trim();
    const points = Array.from(trimmed);
    return points.length > REPLY_QUOTE_MAX ? points.slice(0, REPLY_QUOTE_MAX - 1).join("").trimEnd() + "…" : trimmed;
}
export function withReply(reply: ChatReply | null, body: string): string {
    if (!reply)
        return body;
    const author = reply.author.replace(/[\]\r\n]+/g, " ").trim().slice(0, 60) || "message";
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(reply.time) || !reply.quote.trim() || !body.trim())
        return body;
    const lines = reply.quote.replace(/\r\n?/g, "\n").split("\n").map(line => line ? `> ${line}` : ">");
    return `[Replying to ${author} ${reply.time}]\n${lines.join("\n")}\n\n${body}`;
}
export function parseReply(text: string): (ChatReply & {
    body: string;
}) | null {
    if (!text.startsWith("[Replying to "))
        return null;
    const lines = text.split("\n");
    const head = HEADER.exec(lines[0]);
    if (!head || !AUTHOR.test(head[1]))
        return null;
    let i = 1;
    const quoted: string[] = [];
    for (; i < lines.length && (lines[i] === ">" || lines[i].startsWith("> ")); i++)
        quoted.push(lines[i] === ">" ? "" : lines[i].slice(2));
    if (!quoted.length || lines[i] !== "" || i + 1 >= lines.length)
        return null;
    const quote = quoted.join("\n"), body = lines.slice(i + 1).join("\n");
    if (!quote.trim() || !body.trim() || Array.from(quote).length > REPLY_QUOTE_MAX)
        return null;
    return { author: head[1], time: `${head[2]}:${head[3]}`, quote, body };
}
export const replyBody = (text: string): string => parseReply(text)?.body ?? text;
