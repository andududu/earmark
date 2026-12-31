export function codexAgentEnvelope(text: string): {
    recipient: string;
    sender: string;
    body: string;
} | null {
    const match = /^Message Type: (?:MESSAGE|FINAL_ANSWER)\r?\nTask name: (\/root(?:\/[A-Za-z0-9_.-]+)*)\r?\nSender: (\/root(?:\/[A-Za-z0-9_.-]+)*)\r?\nPayload:(?:\r?\n|$)([\s\S]*)$/.exec(text);
    return match ? { recipient: match[1], sender: match[2], body: match[3].trim() } : null;
}
const helperLabel = (author: string) => `helper: ${author.split("/").filter(Boolean).at(-1) ?? "agent"}`;
export function codexAgentMessage(payload: any): {
    author: string;
    label: string;
    body: string;
} {
    const author = typeof payload?.author === "string" && /^[A-Za-z0-9_./-]{1,120}$/.test(payload.author) ? payload.author : "agent";
    const text = typeof payload?.content === "string" ? payload.content : Array.isArray(payload?.content) ? payload.content
        .filter((b: any) => ["text", "input_text", "output_text"].includes(b?.type) && typeof b.text === "string")
        .map((b: any) => b.text).join("\n") : "";
    const envelope = payload?.type === "agent_message" ? codexAgentEnvelope(text) : null;
    const body = envelope && envelope.recipient === payload.recipient && envelope.sender === payload.author ? envelope.body : text.trim();
    return { author, label: helperLabel(author), body };
}
export function codexHelperEntry<T extends {
    role: string;
    text: string;
    label?: string;
}>(entry: T): T | null {
    if (entry.role !== "user" || !entry.label?.startsWith("From /root"))
        return entry;
    const envelope = codexAgentEnvelope(entry.text);
    if (!envelope || entry.label !== `From ${envelope.sender}`)
        return entry;
    return envelope.body ? { ...entry, role: "assistant", text: envelope.body, label: helperLabel(envelope.sender) } : null;
}
export function codexHelperTail<T extends {
    ts?: string;
    role: string;
    text: string;
}>(entries: T[]): T[] {
    const seen = new Set<string>();
    return entries.flatMap(entry => {
        if (entry.role !== "user")
            return [entry];
        const prefix = /^(\/root(?:\/[A-Za-z0-9_.-]+)*): /.exec(entry.text);
        if (!prefix)
            return [entry];
        const envelope = codexAgentEnvelope(entry.text.slice(prefix[0].length));
        if (!envelope || envelope.sender !== prefix[1])
            return [entry];
        return envelope.body ? [{ ...entry, role: "assistant", text: `${helperLabel(envelope.sender)}\n${envelope.body}` }] : [];
    }).filter(entry => {
        if (entry.role !== "assistant" || !entry.text.startsWith("helper: "))
            return true;
        const key = JSON.stringify([entry.ts, entry.role, entry.text]);
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
}
