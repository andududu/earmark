export const MESSAGE_MAX = 8192;
export const STATUS_MAX = 600;
export function lengthNote(length: number, max: number, attaches = false): string | null {
    if (length <= max * 0.9)
        return null;
    const count = `${length.toLocaleString("en-US")} / ${max.toLocaleString("en-US")} characters`;
    return length > max ? `${count} · ${attaches ? "sends as an attached .txt file" : "too long to send"}` : count;
}
