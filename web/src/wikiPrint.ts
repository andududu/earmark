import { splitTitle } from "./wikiLiveSave";
export function printParts(body: string, fallbackTitle: string): {
    title: string;
    body: string;
} {
    const { head, rest } = splitTitle(body);
    const own = head.replace(/^# /, "").trim();
    return { title: own || fallbackTitle.trim() || "Untitled", body: rest.replace(/^\s*\n/, "") };
}
export function pdfFileTitle(title: string): string {
    const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
    return Array.from(clean || "Wiki page").slice(0, 120).join("").trim();
}
export type ExportReadiness = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
export function exportReadiness(flushed: boolean, liveStatus: string): ExportReadiness {
    if (!flushed || liveStatus === "unsaved" || liveStatus === "saving" || liveStatus === "error")
        return { ok: false, reason: "This page has changes that aren't saved yet. Export once it says Saved." };
    return { ok: true };
}
