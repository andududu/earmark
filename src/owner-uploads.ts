import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { safeAttachmentName } from "./guest-attachments.js";
import { GuestUploadError, looksExecutable, looksTar, MARKUP, OTHER_ARCHIVE_MAGIC, ZIP_MAGIC, type PreparedUpload } from "./guest-uploads.js";
import { ImageMetadataError, sniffImage, stripImageMetadata } from "./image-metadata.js";
import { sanitizeVideo, VideoMetadataError } from "./video-metadata.js";
export const OWNER_UPLOAD_LIMITS = { perMessage: 20, fileBytes: 100 * 1024 * 1024, diskFloorBytes: 5000000000 } as const;
export const OWNER_UPLOAD_TYPES = "images (PNG, JPEG, WebP, GIF, HEIC), PDF, Excel (.xlsx), text (.txt, .md, .csv, .json, .log), video (MP4, MOV), audio (M4A, MP3, WAV) or a .zip";
const TEXT_TYPES: Record<string, string> = { ".txt": "text/plain", ".log": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown",
    ".csv": "text/csv", ".json": "application/json" };
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "avif", "avis"]);
const startsWith = (b: Buffer, magic: string, at = 0) => b.toString("latin1", at, at + magic.length) === magic;
const refuse = (message: string, status: 400 | 415 = 415) => new GuestUploadError(message, status);
export function prepareOwnerUpload(name: string, raw: Buffer): PreparedUpload {
    if (!raw.length)
        throw refuse("The file is empty.", 400);
    if (looksExecutable(raw))
        throw refuse(`${name} looks like an executable; those are not accepted.`);
    if (OTHER_ARCHIVE_MAGIC.some(m => startsWith(raw, m)) || looksTar(raw))
        throw refuse(`${name} looks like an archive; send it as a .zip.`);
    const ext = path.extname(name).toLowerCase();
    if (ext === ".xlsx") {
        if (!looksLikeWorkbook(raw))
            throw refuse("This file does not look like a standard Excel workbook. Save it as .xlsx or send it inside a .zip.");
        return { filename: safeAttachmentName(name, ext), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: raw };
    }
    const image = sniffImage(raw);
    if (image) {
        let stripped;
        try {
            stripped = stripImageMetadata(raw, image);
        }
        catch (e) {
            throw refuse(e instanceof ImageMetadataError ? `${name}: ${e.message}` : `${name} could not be read.`);
        }
        const imageExt = image === "image/png" ? ".png" : image === "image/webp" ? ".webp" : name.toLowerCase().endsWith(".jpeg") ? ".jpeg" : ".jpg";
        return { filename: safeAttachmentName(name, imageExt), mime: image, bytes: stripped.bytes };
    }
    if (startsWith(raw, "GIF87a") || startsWith(raw, "GIF89a"))
        return { filename: safeAttachmentName(name, ".gif"), mime: "image/gif", bytes: cleanGif(raw, name) };
    if (raw.length >= 12 && startsWith(raw, "ftyp", 4)) {
        const brand = raw.toString("latin1", 8, 12);
        if (HEIF_BRANDS.has(brand)) {
            const avif = brand === "avif" || brand === "avis";
            return { filename: safeAttachmentName(name, avif ? ".avif" : name.toLowerCase().endsWith(".heif") ? ".heif" : ".heic"), mime: avif ? "image/avif" : "image/heic", bytes: raw };
        }
        try {
            const v = sanitizeVideo(raw, { anyCodec: true, audio: true, onlyMediaTracks: true });
            return { filename: safeAttachmentName(name, v.mime === "audio/mp4" ? ".m4a" : v.mime === "video/quicktime" ? ".mov" : ".mp4"), mime: v.mime, bytes: v.bytes };
        }
        catch (e) {
            throw refuse(e instanceof VideoMetadataError ? `${name}: ${e.message.replace(/ Send an MP4 or MOV with H\.264 video\.$/, "")}` : `${name} could not be read.`);
        }
    }
    if (startsWith(raw, "%PDF-"))
        return { filename: safeAttachmentName(name, ".pdf"), mime: "application/pdf", bytes: raw };
    if (ZIP_MAGIC.some(m => startsWith(raw, m))) {
        if (ext !== ".zip")
            throw refuse("This file uses an unsupported ZIP-based format. Compress the file and send the resulting .zip.");
        if (zipEnd(raw) < 0)
            throw refuse(`${name} is not a complete ZIP archive.`);
        return { filename: safeAttachmentName(name, ".zip"), mime: "application/zip", bytes: raw };
    }
    if (startsWith(raw, "RIFF") && startsWith(raw, "WAVE", 8))
        return { filename: safeAttachmentName(name, ".wav"), mime: "audio/wav", bytes: cleanWav(raw, name) };
    if (ext === ".mp3")
        return { filename: safeAttachmentName(name, ".mp3"), mime: "audio/mpeg", bytes: cleanMp3(raw, name) };
    if (TEXT_TYPES[ext]) {
        if (!isUtf8(raw))
            throw refuse(`${name} is not UTF-8 text.`);
        if (raw.includes(0))
            throw refuse(`${name} is not plain text.`);
        const head = new TextDecoder("utf-8").decode(raw.subarray(0, 1024));
        if (MARKUP.test(head))
            throw refuse(`${name} looks like HTML or XML; send plain text, Markdown, CSV or JSON.`);
        if (ext === ".json" && !/^﻿?\s*[[{]/.test(head))
            throw refuse(`${name} does not look like JSON.`);
        return { filename: safeAttachmentName(name, ext), mime: TEXT_TYPES[ext], bytes: raw };
    }
    throw refuse(`${name}: send ${OWNER_UPLOAD_TYPES}.`);
}
export function cleanGif(b: Buffer, name: string): Buffer {
    const damaged = () => refuse(`${name}: the GIF is damaged.`);
    if (b.length < 13)
        throw damaged();
    let at = 13;
    if (b[10] & 0x80)
        at += 3 * (1 << ((b[10] & 7) + 1));
    const out: Buffer[] = [b.subarray(0, at)];
    const subBlocks = (from: number) => {
        let p = from;
        for (;;) {
            if (p >= b.length)
                throw damaged();
            const size = b[p++];
            if (!size)
                return p;
            p += size;
        }
    };
    let images = 0;
    for (;;) {
        if (at >= b.length)
            throw damaged();
        const kind = b[at];
        if (kind === 0x3b) {
            out.push(b.subarray(at, at + 1));
            break;
        }
        if (kind === 0x2c) {
            if (at + 10 > b.length)
                throw damaged();
            let p = at + 10;
            if (b[at + 9] & 0x80)
                p += 3 * (1 << ((b[at + 9] & 7) + 1));
            const end = subBlocks(p + 1);
            out.push(b.subarray(at, end));
            at = end;
            images++;
            continue;
        }
        if (kind === 0x21) {
            if (at + 2 > b.length)
                throw damaged();
            const label = b[at + 1], end = subBlocks(at + 2);
            const app = label === 0xff && b[at + 2] === 11 ? b.toString("latin1", at + 3, at + 14) : "";
            if (label === 0xf9 || label === 0x01 || app === "NETSCAPE2.0" || app === "ANIMEXTS1.0")
                out.push(b.subarray(at, end));
            at = end;
            continue;
        }
        throw damaged();
    }
    if (!images)
        throw damaged();
    return Buffer.concat(out);
}
export function cleanMp3(b: Buffer, name: string): Buffer {
    const damaged = () => refuse(`${name} is not an MP3 audio file.`);
    const synchsafe = (at: number) => {
        const size = b.subarray(at, at + 4);
        if (size.some(x => x & 0x80))
            throw damaged();
        return (size[0] << 21) | (size[1] << 14) | (size[2] << 7) | size[3];
    };
    let start = 0, end = b.length;
    while (end - start >= 10 && startsWith(b, "ID3", start))
        start += 10 + synchsafe(start + 6) + (b[start + 5] & 0x10 ? 10 : 0);
    for (let cut = true; cut && end > start;) {
        cut = false;
        const before = end;
        if (end - start >= 128 && startsWith(b, "TAG", end - 128))
            end -= 128;
        else if (end - start >= 32 && startsWith(b, "APETAGEX", end - 32)) {
            const size = b.readUInt32LE(end - 20), header = b.readUInt32LE(end - 12) & 0x80000000 ? 32 : 0;
            if (size + header > end - start)
                throw damaged();
            end -= size + header;
        }
        else if (end - start >= 20 && startsWith(b, "3DI", end - 10)) {
            const size = synchsafe(end - 4) + 20;
            if (size > end - start || !startsWith(b, "ID3", end - size))
                throw damaged();
            end -= size;
        }
        else if (end - start >= 15 && startsWith(b, "LYRICS200", end - 9)) {
            const digits = b.toString("latin1", end - 15, end - 9);
            if (!/^\d{6}$/.test(digits))
                throw damaged();
            const size = Number(digits) + 15;
            if (size > end - start || !startsWith(b, "LYRICSBEGIN", end - size))
                throw damaged();
            end -= size;
        }
        else if (end - start >= 20 && startsWith(b, "LYRICSEND", end - 9)) {
            const from = Math.max(start, end - 9 - 5100 - 11), begin = b.lastIndexOf("LYRICSBEGIN", end - 9, "latin1");
            if (begin < from)
                throw damaged();
            end = begin;
        }
        cut = end !== before;
    }
    if (end - start < 4 || b[start] !== 0xff || (b[start + 1] & 0xe0) !== 0xe0)
        throw damaged();
    return Buffer.from(b.subarray(start, end));
}
export function cleanWav(b: Buffer, name: string): Buffer {
    const damaged = () => refuse(`${name}: the WAV file is damaged.`);
    const kept: Buffer[] = [];
    let at = 12, fmt = false, data = false;
    while (at < b.length) {
        if (b.length - at < 8)
            throw damaged();
        const id = b.toString("latin1", at, at + 4), size = b.readUInt32LE(at + 4), end = at + 8 + size + (size & 1);
        if (at + 8 + size > b.length)
            throw damaged();
        if (id === "fmt " || id === "data" || id === "fact") {
            kept.push(b.subarray(at, Math.min(end, b.length)));
            fmt ||= id === "fmt ";
            data ||= id === "data";
        }
        at = end;
    }
    if (!fmt || !data)
        throw damaged();
    const body = Buffer.concat(kept), header = Buffer.alloc(12);
    header.write("RIFF", 0, "latin1");
    header.writeUInt32LE(body.length + 4, 4);
    header.write("WAVE", 8, "latin1");
    return Buffer.concat([header, body]);
}
function zipEnd(b: Buffer): number {
    const from = Math.max(0, b.length - 22 - 0xffff);
    for (let at = b.length - 22; at >= from; at--)
        if (b[at] === 0x50 && startsWith(b, "PK\x05\x06", at) && at + 22 + b.readUInt16LE(at + 20) === b.length)
            return at;
    return -1;
}
function looksLikeWorkbook(b: Buffer): boolean {
    if (!startsWith(b, "PK\x03\x04"))
        return false;
    const end = zipEnd(b);
    if (end < 0 || b.readUInt32LE(end + 4) !== 0)
        return false;
    const count = b.readUInt16LE(end + 10), directory = b.readUInt32LE(end + 16);
    if (count > 10000 || count !== b.readUInt16LE(end + 8) || directory + b.readUInt32LE(end + 12) !== end)
        return false;
    const required = new Set(["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels"]);
    const seen = new Set<string>();
    let at = directory, sheet = false;
    for (let i = 0; i < count; i++) {
        if (at + 46 > end || b.readUInt32LE(at) !== 0x02014b50)
            return false;
        const flags = b.readUInt16LE(at + 8), method = b.readUInt16LE(at + 10);
        const size = b.readUInt32LE(at + 20), length = b.readUInt16LE(at + 28), local = b.readUInt32LE(at + 42);
        const next = at + 46 + length + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
        if (!length || length > 1024 || next > end || (flags & 1) || (method !== 0 && method !== 8) || b.readUInt16LE(at + 34))
            return false;
        if (local + 30 > directory || b.readUInt32LE(local) !== 0x04034b50 || b.readUInt16LE(local + 6) !== flags ||
            b.readUInt16LE(local + 8) !== method || b.readUInt16LE(local + 26) !== length ||
            local + 30 + length + b.readUInt16LE(local + 28) + size > directory)
            return false;
        const bytes = b.subarray(at + 46, at + 46 + length);
        if (!bytes.equals(b.subarray(local + 30, local + 30 + length)))
            return false;
        const name = bytes.toString("utf8");
        if (seen.has(name) || name.includes("\0") || /(?:^|\/)vbaProject\.bin$|^xl\/macrosheets\//i.test(name))
            return false;
        seen.add(name);
        if (size && b.readUInt32LE(at + 24)) {
            required.delete(name);
            if (/^xl\/(?:worksheets|chartsheets)\/[^/]+\.xml$/.test(name))
                sheet = true;
        }
        at = next;
    }
    return at === end && sheet && required.size === 0;
}
export async function readOwnerUploadBody(request: Request, max: number): Promise<Buffer | null> {
    const declared = request.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max))
        return null;
    if (!request.body)
        return Buffer.alloc(0);
    const reader = request.body.getReader();
    if (declared !== null) {
        const out = Buffer.allocUnsafe(Number(declared));
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (total + value.byteLength > out.length) {
                await reader.cancel().catch(() => { });
                return null;
            }
            out.set(value, total);
            total += value.byteLength;
        }
        return total === out.length ? out : out.subarray(0, total);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        total += value.byteLength;
        if (total > max) {
            await reader.cancel().catch(() => { });
            return null;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks, total);
}
export function freeDiskBytes(directory: string): number | null {
    for (let dir = path.resolve(directory);; dir = path.dirname(dir)) {
        try {
            const s = fs.statfsSync(dir);
            return Number(s.bavail) * Number(s.bsize);
        }
        catch {
            if (dir === path.dirname(dir))
                return null;
        }
    }
}
