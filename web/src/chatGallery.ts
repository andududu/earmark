import type { AgentFileNotice, LedgerMessage, ResidentChat } from "./api";
import { chatMessageHref } from "./homeRoute";
export interface GalleryItem {
    key: string;
    name: string;
    type: string;
    url: string;
    kind: "image" | "video" | "file";
    from: "agent" | "you";
    message: number;
    goto: string | null;
    at: string | null;
    size: number | null;
}
type FileLike = {
    name: string;
    type: string;
    url: string | null;
    image: boolean;
    video?: boolean;
    size?: number | null;
};
const kindOf = (f: FileLike): GalleryItem["kind"] => f.video || /^video\//i.test(f.type) ? "video" : f.image ? "image" : "file";
export function galleryItems({ handle, notices, mail, resident }: {
    handle: string;
    notices?: AgentFileNotice[] | null;
    mail?: LedgerMessage[] | null;
    resident?: ResidentChat | null;
}): GalleryItem[] {
    const out: GalleryItem[] = [], seen = new Set<string>();
    const add = (f: FileLike, from: GalleryItem["from"], message: number, at: string | null, order: number) => {
        if (!f.url || seen.has(f.url))
            return;
        seen.add(f.url);
        out.push({ key: `${message}:${order}:${f.url}`, name: f.name, type: f.type, url: f.url, kind: kindOf(f), from, message,
            goto: galleryMessageHref(handle, message), at, size: f.size ?? null });
    };
    for (const n of notices ?? [])
        if (n.from === handle)
            n.files.forEach((f, i) => add(f, "agent", n.ledger_message_id, n.created_at || null, i));
    for (const m of mail ?? [])
        if (m.from_handle === "human" && m.to_addr === handle)
            (m.owner_attachments ?? []).forEach((f, i) => add(f, "you", m.id, m.ts ?? null, i));
    for (const m of mail ?? [])
        if (m.from_handle === handle && m.to_addr === "human")
            (m.guest_files ?? []).forEach((f, i) => add(f, "agent", m.id, m.ts ?? null, i));
    if (resident && resident.handle === handle) {
        const replies = [...(resident.reply_files ?? []), ...resident.messages.flatMap(m => m.reply_files ?? [])];
        for (const r of replies)
            r.attachments.forEach(a => add(a, "agent", r.message_id, null, a.index));
        for (const m of resident.messages)
            m.attachments.forEach(a => add(a, "you", m.ledger_message_id, null, a.index));
    }
    return out.sort((a, b) => b.message - a.message || a.key.localeCompare(b.key));
}
export const galleryMessageHref = (handle: string, message: number): string | null => Number.isSafeInteger(message) && message > 0 ? chatMessageHref(handle, message) : null;
export const fileSize = (bytes: number | null) => bytes == null ? "" : bytes < 1024 ? `${bytes} B`
    : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
