export const PASTE_FILE_MIN = 4000;
export const SUMMARY_HEAD = 300;
const SIGNATURE = /^(?:\uFEFF?\s*#!|MZ|Rar!|BZh|xar!|MSCF)/;
const MARKUP = /^(?:﻿)?\s*<(?:!doctype\s+html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--|\?xml|svg)[\s>/]/i;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export function textFileProblem(text: string): string | null {
    if (!text)
        return "empty";
    if (LONE_SURROGATE.test(text))
        return "not well-formed text";
    if (text.includes("\0"))
        return "contains a NUL character";
    if (MARKUP.test(text.slice(0, 1024)))
        return "looks like HTML or XML";
    if (SIGNATURE.test(text.slice(0, 64)))
        return "opens like a script or a program";
    if (new TextDecoder().decode(new TextEncoder().encode(text.slice(0, 300)).subarray(257, 262)) === "ustar")
        return "looks like a tar archive";
    return null;
}
export function pasteGoesToFile(pasted: string, after: number, max: number): boolean {
    return (pasted.length > PASTE_FILE_MIN || after > max) && !textFileProblem(pasted);
}
export const looksLikeMarkdown = (text: string) => /^(#{1,6} \S|```)/m.test(text);
export const clockStamp = (at: Date) => `${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}`;
export function attachmentName(prefix: string, ext: string, at: Date, taken: readonly string[] = []): string {
    const base = `${prefix}-${clockStamp(at)}`;
    const used = new Set(taken);
    if (!used.has(`${base}${ext}`))
        return `${base}${ext}`;
    let n = 2;
    while (used.has(`${base}-${n}${ext}`))
        n++;
    return `${base}-${n}${ext}`;
}
export function attachedSummary(text: string, name: string): {
    body: string;
    head: string;
} {
    const points = Array.from(text.trim());
    const head = points.length > SUMMARY_HEAD ? points.slice(0, SUMMARY_HEAD).join("").trimEnd() : points.join("");
    return { head, body: `${head}… (full text attached as ${name}, ${text.length.toLocaleString("en-US")} characters)` };
}
export type GeneratedKind = "paste" | "message";
const generated = new WeakMap<File, {
    kind: GeneratedKind;
    text: string;
}>();
export function textAttachment(kind: GeneratedKind, text: string, name: string): File {
    const file = new File([text], name, { type: name.endsWith(".md") ? "text/markdown" : "text/plain" });
    generated.set(file, { kind, text });
    return file;
}
export const generatedText = (file: File) => generated.get(file) ?? null;
export function restoredWords(words: string, files: readonly File[] = []): {
    words: string;
    files: File[];
} {
    const message = files.map(generatedText).find(meta => meta?.kind === "message");
    const pastes = files.map(generatedText).filter(meta => meta?.kind === "paste").map(meta => meta!.text);
    return { words: [message ? message.text : words, ...pastes].filter(Boolean).join("\n\n"), files: files.filter(file => !generatedText(file)) };
}
export function savePasted(key: string, files: readonly File[]) {
    const kept = files.flatMap(file => { const meta = generatedText(file); return meta?.kind === "paste" ? [{ name: file.name, text: meta.text }] : []; });
    try {
        if (kept.length)
            localStorage.setItem(key, JSON.stringify(kept));
        else
            localStorage.removeItem(key);
    }
    catch { }
}
export function loadPasted(key: string): File[] {
    try {
        const list = JSON.parse(localStorage.getItem(key) || "[]");
        return Array.isArray(list) ? list.filter(item => typeof item?.name === "string" && typeof item?.text === "string" && item.text)
            .map(item => textAttachment("paste", item.text, item.name)) : [];
    }
    catch {
        return [];
    }
}
