import fs from "node:fs";
import path from "node:path";
import { EARMARK_DIR } from "./config.js";
export const GUEST_AVATAR_DIR = path.join(EARMARK_DIR, "guest-avatars");
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif"] as const;
export type GuestAvatar = {
    bytes: Buffer;
    type: string;
    mtimeMs: number;
    file: string;
};
export type GuestAvatarMiss = {
    reason: "bad_handle" | "missing" | "not_a_file" | "too_large" | "not_an_image" | "unreadable";
    file?: string;
};
export function sniffImage(bytes: Uint8Array): string | null {
    const at = (offset: number, ...values: number[]) => values.every((v, i) => bytes[offset + i] === v);
    if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
        return "image/png";
    if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff))
        return "image/jpeg";
    if (bytes.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61)))
        return "image/gif";
    if (bytes.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50))
        return "image/webp";
    return null;
}
function locate(handle: string, dir: string): {
    file: string;
    stat: fs.Stats;
} | null {
    for (const ext of EXTENSIONS) {
        const file = path.join(dir, `${handle}.${ext}`);
        try {
            return { file, stat: fs.lstatSync(file) };
        }
        catch { }
    }
    return null;
}
export function readGuestAvatar(handle: string, dir: string = GUEST_AVATAR_DIR): GuestAvatar | GuestAvatarMiss {
    if (!HANDLE.test(handle))
        return { reason: "bad_handle" };
    const found = locate(handle, dir);
    if (!found)
        return { reason: "missing" };
    const { file, stat } = found;
    if (!stat.isFile())
        return { reason: "not_a_file", file };
    if (stat.size > AVATAR_MAX_BYTES)
        return { reason: "too_large", file };
    let bytes: Buffer;
    try {
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
            const size = fs.fstatSync(fd).size;
            if (size > AVATAR_MAX_BYTES)
                return { reason: "too_large", file };
            bytes = Buffer.alloc(size);
            let read = 0;
            while (read < size) {
                const n = fs.readSync(fd, bytes, read, size - read, read);
                if (!n)
                    break;
                read += n;
            }
            bytes = bytes.subarray(0, read);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return { reason: "unreadable", file };
    }
    const type = sniffImage(bytes);
    if (!type)
        return { reason: "not_an_image", file };
    return { bytes, type, mtimeMs: stat.mtimeMs, file };
}
export function guestAvatarVersion(handle: string, dir: string = GUEST_AVATAR_DIR): string | null {
    const avatar = readGuestAvatar(handle, dir);
    return "bytes" in avatar ? `${Math.round(avatar.mtimeMs)}-${avatar.bytes.length}` : null;
}
