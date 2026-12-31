import type { IconName } from "./components/Icon";
export const SHORTCUT_TONES = 8;
export type ShortcutTile = {
    kind: "route" | "monogram";
    icon: IconName | null;
    letter: string;
    tone: number;
};
const ROUTE_ICONS: Array<[
    RegExp,
    IconName
]> = [
    [/^#(chats?|terminal|resident)\b/i, "chat"],
    [/^#(wiki|knowledge)\b/i, "doc"],
    [/^#(channels|messages)\b/i, "inbox"],
    [/^#(map|home)\b/i, "network"],
    [/^#stats\b/i, "chart"],
    [/^#(operations|settings)\b/i, "sliders"],
];
export type ShortcutPreview = {
    url: string;
    revision: string;
    captured_at: string;
};
export function shortcutPreviewUrl(id: number, preview?: ShortcutPreview | null): string | null {
    if (!Number.isSafeInteger(id) || id <= 0 || !preview || typeof preview.url !== "string" ||
        typeof preview.revision !== "string" || !/^[a-f0-9]{64}$/.test(preview.revision))
        return null;
    const expected = `/api/v1/ledger/shortcuts/${id}/preview?v=${preview.revision}`;
    return preview.url === expected ? expected : null;
}
export function shortcutHostKey(url: string): string {
    if (typeof url !== "string" || url.startsWith("#"))
        return "";
    try {
        return new URL(url).host.toLowerCase();
    }
    catch {
        return "";
    }
}
export function shortcutLetter(title: string, host: string): string {
    for (const text of [title, host]) {
        const match = typeof text === "string" ? text.normalize("NFC").match(/[\p{L}\p{N}]/u) : null;
        if (match)
            return match[0].toLocaleUpperCase();
    }
    return "#";
}
export function shortcutTone(key: string): number {
    let hash = 0x811c9dc5;
    for (const ch of String(key)) {
        hash ^= ch.codePointAt(0)!;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return (hash % SHORTCUT_TONES) + 1;
}
export function shortcutTile(url: string, title: string): ShortcutTile {
    const host = shortcutHostKey(url);
    const letter = shortcutLetter(title, host);
    const tone = shortcutTone(host || String(title ?? "").trim().toLowerCase());
    if (typeof url === "string" && url.startsWith("#")) {
        const icon = ROUTE_ICONS.find(([pattern]) => pattern.test(url))?.[1] ?? "tag";
        return { kind: "route", icon, letter, tone };
    }
    return { kind: "monogram", icon: null, letter, tone };
}
