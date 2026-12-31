export type ImageType = "image/jpeg" | "image/png" | "image/webp";
export type StrippedImage = {
    bytes: Buffer;
    width: number;
    height: number;
};
export class ImageMetadataError extends Error {
}
const bad = (what: string) => new ImageMetadataError(`The ${what} image could not be read; send a standard file.`);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function sniffImage(bytes: Buffer): ImageType | null {
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
        return "image/jpeg";
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE))
        return "image/png";
    if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
        return "image/webp";
    return null;
}
export function stripImageMetadata(bytes: Buffer, type: ImageType): StrippedImage {
    if (type === "image/jpeg")
        return stripJpeg(bytes);
    if (type === "image/png")
        return stripPng(bytes);
    return stripWebp(bytes);
}
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
function exifOrientation(segment: Buffer): number | null {
    if (segment.length < 14 || segment.toString("latin1", 0, 6) !== "Exif\0\0")
        return null;
    const tiff = segment.subarray(6), order = tiff.toString("latin1", 0, 2);
    if (order !== "II" && order !== "MM")
        return null;
    const le = order === "II";
    const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
    const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
    try {
        const ifd = u32(4), count = u16(ifd);
        for (let i = 0; i < count; i++) {
            const entry = ifd + 2 + i * 12;
            if (u16(entry) === 0x0112 && u16(entry + 2) === 3) {
                const value = u16(entry + 8);
                return value >= 1 && value <= 8 ? value : null;
            }
        }
    }
    catch { }
    return null;
}
function orientationSegment(value: number): Buffer {
    const body = Buffer.alloc(32);
    body.write("Exif\0\0", 0, "latin1");
    body.write("MM", 6, "latin1");
    body.writeUInt16BE(42, 8);
    body.writeUInt32BE(8, 10);
    body.writeUInt16BE(1, 14);
    body.writeUInt16BE(0x0112, 16);
    body.writeUInt16BE(3, 18);
    body.writeUInt32BE(1, 20);
    body.writeUInt16BE(value, 24);
    body.writeUInt32BE(0, 28);
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
}
function keepApp(marker: number, data: Buffer): boolean {
    if (marker === 0xe0)
        return data.toString("latin1", 0, 5) === "JFIF\0";
    if (marker === 0xe2)
        return data.toString("latin1", 0, 12) === "ICC_PROFILE\0";
    if (marker === 0xee)
        return data.toString("latin1", 0, 5) === "Adobe";
    return false;
}
function stripJpeg(bytes: Buffer): StrippedImage {
    const out: Buffer[] = [Buffer.from([0xff, 0xd8])];
    let p = 2, width = 0, height = 0, orientation: number | null = null, inScan = false, ended = false;
    const segment = (marker: number) => {
        if (p + 4 > bytes.length)
            throw bad("JPEG");
        const length = bytes.readUInt16BE(p + 2);
        if (length < 2 || p + 2 + length > bytes.length)
            throw bad("JPEG");
        const data = bytes.subarray(p + 4, p + 2 + length), whole = bytes.subarray(p, p + 2 + length);
        p += 2 + length;
        return { data, whole, marker };
    };
    while (p < bytes.length && !ended) {
        if (inScan) {
            const start = p;
            while (p < bytes.length) {
                if (bytes[p] === 0xff && p + 1 < bytes.length) {
                    const next = bytes[p + 1];
                    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
                        p += next === 0xff ? 1 : 2;
                        continue;
                    }
                    break;
                }
                p++;
            }
            if (p >= bytes.length)
                throw bad("JPEG");
            out.push(bytes.subarray(start, p));
            inScan = false;
            continue;
        }
        if (bytes[p] !== 0xff)
            throw bad("JPEG");
        while (p + 1 < bytes.length && bytes[p + 1] === 0xff)
            p++;
        if (p + 1 >= bytes.length)
            throw bad("JPEG");
        const marker = bytes[p + 1];
        if (marker === 0xd9) {
            out.push(Buffer.from([0xff, 0xd9]));
            ended = true;
            break;
        }
        if (marker >= 0xd0 && marker <= 0xd7) {
            out.push(bytes.subarray(p, p + 2));
            p += 2;
            continue;
        }
        if (marker === 0x01 || marker === 0xd8)
            throw bad("JPEG");
        const s = segment(marker);
        if (marker >= 0xe0 && marker <= 0xef) {
            if (marker === 0xe1 && orientation === null)
                orientation = exifOrientation(s.data);
            if (keepApp(marker, s.data))
                out.push(s.whole);
            continue;
        }
        if (marker === 0xfe)
            continue;
        if (SOF.has(marker)) {
            if (s.data.length < 6)
                throw bad("JPEG");
            height = s.data.readUInt16BE(1);
            width = s.data.readUInt16BE(3);
        }
        out.push(s.whole);
        if (marker === 0xda)
            inScan = true;
    }
    if (!ended || !width || !height)
        throw bad("JPEG");
    if (orientation && orientation !== 1) {
        const jfif = out[1] && out[1][1] === 0xe0 ? 2 : 1;
        out.splice(jfif, 0, orientationSegment(orientation));
    }
    return { bytes: Buffer.concat(out), width, height };
}
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI",
    "bKGD", "hIST", "pHYs", "sPLT", "acTL", "fcTL", "fdAT"]);
function stripPng(bytes: Buffer): StrippedImage {
    const out: Buffer[] = [PNG_SIGNATURE];
    let p = 8, width = 0, height = 0, ended = false;
    while (p + 12 <= bytes.length) {
        const length = bytes.readUInt32BE(p), type = bytes.toString("latin1", p + 4, p + 8);
        if (!/^[A-Za-z]{4}$/.test(type) || p + 12 + length > bytes.length)
            throw bad("PNG");
        const whole = bytes.subarray(p, p + 12 + length);
        if (type === "IHDR") {
            if (length < 8 || p !== 8)
                throw bad("PNG");
            width = bytes.readUInt32BE(p + 8);
            height = bytes.readUInt32BE(p + 12);
        }
        p += 12 + length;
        if (PNG_KEEP.has(type))
            out.push(whole);
        else if (type[0] === type[0].toUpperCase())
            throw bad("PNG");
        if (type === "IEND") {
            ended = true;
            break;
        }
    }
    if (!ended || !width || !height)
        throw bad("PNG");
    return { bytes: Buffer.concat(out), width, height };
}
const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
function stripWebp(bytes: Buffer): StrippedImage {
    const declared = bytes.readUInt32LE(4);
    if (declared + 8 > bytes.length || declared < 4)
        throw bad("WebP");
    const end = 8 + declared, chunks: Buffer[] = [];
    let p = 12, width = 0, height = 0;
    while (p + 8 <= end) {
        const fourcc = bytes.toString("latin1", p, p + 4), size = bytes.readUInt32LE(p + 4), padded = size + (size & 1);
        if (p + 8 + size > end)
            throw bad("WebP");
        const data = bytes.subarray(p + 8, p + 8 + size);
        if (fourcc === "VP8X") {
            if (size < 10)
                throw bad("WebP");
            const copy = Buffer.from(bytes.subarray(p, p + 8 + padded));
            copy[8] &= ~(0x08 | 0x04);
            width = data.readUIntLE(4, 3) + 1;
            height = data.readUIntLE(7, 3) + 1;
            chunks.push(copy);
        }
        else if (WEBP_KEEP.has(fourcc)) {
            if (!width && fourcc === "VP8 " && size >= 10 && data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a) {
                width = data.readUInt16LE(6) & 0x3fff;
                height = data.readUInt16LE(8) & 0x3fff;
            }
            if (!width && fourcc === "VP8L" && size >= 5 && data[0] === 0x2f) {
                const bits = data.readUInt32LE(1);
                width = (bits & 0x3fff) + 1;
                height = ((bits >>> 14) & 0x3fff) + 1;
            }
            chunks.push(bytes.subarray(p, Math.min(p + 8 + padded, end)));
        }
        p += 8 + padded;
    }
    if (!width || !height || !chunks.length)
        throw bad("WebP");
    const body = Buffer.concat(chunks), head = Buffer.alloc(12);
    head.write("RIFF", 0, "latin1");
    head.writeUInt32LE(4 + body.length, 4);
    head.write("WEBP", 8, "latin1");
    return { bytes: Buffer.concat([head, body]), width, height };
}
