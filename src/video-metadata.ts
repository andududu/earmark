export type VideoType = "video/mp4" | "video/quicktime";
export type SanitizedVideo = {
    bytes: Buffer;
    mime: VideoType | "audio/mp4";
    width: number;
    height: number;
};
export type SanitizeVideoOptions = {
    anyCodec?: boolean;
    audio?: boolean;
    onlyMediaTracks?: boolean;
    strictBoxes?: boolean;
};
const STRICT_TOP = new Set(["ftyp", "moov", "mdat"]);
const STRICT_CHILDREN: Record<string, Set<string>> = {
    moov: new Set(["mvhd", "trak", "iods"]),
    edts: new Set(["elst"]),
    tref: new Set(["hint", "cdsc", "font", "hind", "vdep", "vplx", "subt", "chap", "sync", "tmcd", "forc", "scpt", "ipir", "mpod", "clcp", "folw", "thmb", "auxl"]),
    trak: new Set(["tkhd", "edts", "tref", "mdia", "tapt"]),
    mdia: new Set(["mdhd", "hdlr", "minf"]),
    minf: new Set(["vmhd", "smhd", "gmhd", "nmhd", "hmhd", "sthd", "hdlr", "dinf", "stbl"]),
    stbl: new Set(["stsd", "stts", "ctts", "cslg", "stss", "stps", "stsc", "stsz", "stz2", "stco", "co64", "sdtp", "sbgp", "sgpd", "subs", "saiz", "saio"]),
};
function cleanDataReferences(b: Buffer, dinf: Box, count: {
    n: number;
}): void {
    for (const child of boxesIn(b, dinf.start + dinf.header, dinf.end, count)) {
        if (child.type !== "dref") {
            blank(b, child);
            continue;
        }
        const at = child.start + child.header;
        if (at + 8 > child.end)
            throw bad("a data reference is truncated");
        for (const entry of boxesIn(b, at + 8, child.end, count)) {
            const flagsAt = entry.start + entry.header;
            if (flagsAt + 4 > entry.end)
                throw bad("a data reference is truncated");
            if (!(b.readUInt32BE(flagsAt) & 1))
                throw bad("its media is stored in another file");
            b.fill(0, flagsAt + 4, entry.end);
        }
    }
}
const MEDIA_TRACKS = new Set(["vide", "soun", "tmcd"]);
export const DATA_TRACK_MESSAGE = "This video has a location or data track. Export it without location, or send a screen recording.";
type Track = {
    v: boolean;
    kind: string;
    codes: string[];
    descriptions: string;
};
const newTrack = (): Track => ({ v: false, kind: "", codes: [], descriptions: "" });
export class VideoMetadataError extends Error {
}
const bad = (why: string) => new VideoMetadataError(`The video could not be accepted: ${why}. Send an MP4 or MOV with H.264 video.`);
const MP4_BRANDS = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "M4A ", "dash", "msnv", "f4v "]);
const MAX_DEPTH = 8, MAX_BOXES = 20000;
type Box = {
    type: string;
    start: number;
    header: number;
    end: number;
};
function boxesIn(b: Buffer, from: number, to: number, count: {
    n: number;
}): Box[] {
    const out: Box[] = [];
    let at = from;
    while (at < to) {
        if (to - at < 8 || ++count.n > MAX_BOXES)
            throw bad("the box structure is damaged");
        let size = b.readUInt32BE(at), header = 8;
        const type = b.toString("latin1", at + 4, at + 8);
        if (size === 1) {
            if (to - at < 16)
                throw bad("the box structure is damaged");
            const big = b.readBigUInt64BE(at + 8);
            if (big > BigInt(to - at))
                throw bad("the box structure is damaged");
            size = Number(big);
            header = 16;
        }
        else if (size === 0)
            size = to - at;
        if (size < header || at + size > to)
            throw bad("the box structure is damaged");
        out.push({ type, start: at, header, end: at + size });
        at += size;
    }
    return out;
}
function blank(b: Buffer, box: Box): void {
    if (box.header === 16) {
        b.writeUInt32BE(1, box.start);
        b.write("free", box.start + 4, "latin1");
        b.fill(0, box.start + 16, box.end);
        return;
    }
    b.write("free", box.start + 4, "latin1");
    b.fill(0, box.start + 8, box.end);
}
function zeroTimes(b: Buffer, box: Box): void {
    const at = box.start + box.header;
    if (at + 4 > box.end)
        throw bad("a header is truncated");
    const wide = b[at] === 1, need = wide ? 20 : 12;
    if (at + need > box.end)
        throw bad("a header is truncated");
    b.fill(0, at + 4, at + 4 + (wide ? 16 : 8));
}
const STRIP = new Set(["udta", "meta", "uuid", "XMP_", "©xyz", "cprt", "free", "skip"]);
export function sanitizeVideo(input: Buffer, options: SanitizeVideoOptions = {}): SanitizedVideo {
    if (input.length < 16 || input.toString("latin1", 4, 8) !== "ftyp")
        throw bad("it is not an MP4 or MOV");
    const bytes = Buffer.from(input);
    const count = { n: 0 };
    const top = boxesIn(bytes, 0, bytes.length, count);
    const ftyp = top[0];
    const brand = bytes.toString("latin1", ftyp.start + ftyp.header, ftyp.start + ftyp.header + 4);
    const mime: VideoType = brand === "qt  " ? "video/quicktime" : MP4_BRANDS.has(brand) ? "video/mp4" : (() => { throw bad(`the file type "${brand.trim()}" is not supported`); })();
    const moov = top.filter(t => t.type === "moov");
    if (moov.length !== 1)
        throw bad("it has no single movie header");
    if (!top.some(t => t.type === "mdat"))
        throw bad("it has no media data");
    let width = 0, height = 0, avc = false, otherVideo = false, sound = false;
    const checkTrack = (track: Track) => {
        if (MEDIA_TRACKS.has(track.kind))
            return;
        if (track.kind === "meta" && track.codes.length && track.codes.every(code => code === "mebx") && !/location|gps|iso6709/i.test(track.descriptions))
            return;
        throw new VideoMetadataError(DATA_TRACK_MESSAGE);
    };
    const walk = (parent: Box, depth: number, trackIsVideo: Track) => {
        if (depth > MAX_DEPTH)
            throw bad("the box structure is too deep");
        for (const box of boxesIn(bytes, parent.start + parent.header, parent.end, count)) {
            if (options.strictBoxes && (box.type === "free" || box.type === "skip")) {
                blank(bytes, box);
                continue;
            }
            if (options.strictBoxes && parent.type === "moov" && box.type === "cmov")
                throw bad("its movie header is compressed");
            if (options.strictBoxes && STRICT_CHILDREN[parent.type] && !STRICT_CHILDREN[parent.type].has(box.type)) {
                blank(bytes, box);
                continue;
            }
            if (options.strictBoxes && box.type === "dinf") {
                cleanDataReferences(bytes, box, count);
                continue;
            }
            if (parent.type === "moov" || parent.type === "trak" || parent.type === "mdia")
                if (STRIP.has(box.type) && (options.strictBoxes || (box.type !== "free" && box.type !== "skip"))) {
                    blank(bytes, box);
                    continue;
                }
            if (box.type === "mvhd" || box.type === "mdhd")
                zeroTimes(bytes, box);
            if (box.type === "tkhd") {
                zeroTimes(bytes, box);
                const at = box.start + box.header, wide = bytes[at] === 1, w = at + (wide ? 88 : 76);
                if (w + 8 <= box.end) {
                    const rw = bytes.readUInt32BE(w) / 65536, rh = bytes.readUInt32BE(w + 4) / 65536;
                    if (rw && rh && !width) {
                        width = Math.round(rw);
                        height = Math.round(rh);
                    }
                }
            }
            if (box.type === "hdlr") {
                const at = box.start + box.header + 8;
                if (parent.type === "mdia" && at + 4 <= box.end) {
                    const kind = bytes.toString("latin1", at, at + 4);
                    trackIsVideo.v = kind === "vide";
                    trackIsVideo.kind = kind;
                    if (kind === "soun")
                        sound = true;
                }
                if (at + 16 < box.end)
                    bytes.fill(0, at + 16, box.end);
            }
            if (box.type === "stsd") {
                const at = box.start + box.header;
                if (at + 16 > box.end)
                    throw bad("a sample description is truncated");
                const code = bytes.toString("latin1", at + 12, at + 16);
                if (trackIsVideo.v) {
                    if (code === "avc1" || code === "avc3")
                        avc = true;
                    else
                        otherVideo = true;
                }
                if (options.onlyMediaTracks) {
                    for (const entry of boxesIn(bytes, at + 8, box.end, count))
                        trackIsVideo.codes.push(entry.type);
                    trackIsVideo.descriptions += bytes.toString("latin1", at + 8, box.end);
                }
            }
            if (box.type === "trak") {
                const track = newTrack();
                walk(box, depth + 1, track);
                if (options.onlyMediaTracks)
                    checkTrack(track);
            }
            else if (["mdia", "minf", "stbl"].includes(box.type) || (options.strictBoxes && (box.type === "edts" || box.type === "tref")))
                walk(box, depth + 1, trackIsVideo);
        }
    };
    if (options.strictBoxes && (top.some(t => t.type === "moof") || boxesIn(bytes, moov[0].start + moov[0].header, moov[0].end, count).some(b => b.type === "mvex")))
        throw bad("it is a fragmented (streaming) file; export it as a regular MP4 or MOV");
    walk(moov[0], 0, newTrack());
    const cleanTop = () => { for (const t of top)
        if (options.strictBoxes ? !STRICT_TOP.has(t.type) : ["uuid", "meta", "udta", "XMP_"].includes(t.type))
            blank(bytes, t); };
    if (options.audio && !avc && !otherVideo) {
        if (!sound)
            throw bad("it has no sound or picture track");
        cleanTop();
        return { bytes, mime: "audio/mp4", width: 0, height: 0 };
    }
    if (options.anyCodec ? !avc && !otherVideo : !avc || otherVideo)
        throw bad("the video is not H.264");
    cleanTop();
    if (!width || !height)
        throw bad("it has no picture size");
    return { bytes, mime, width, height };
}
