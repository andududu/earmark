import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { incognitoPath, withinFolder } from "./ignore.js";
import { deniedRelative, foldPath, safeDestName, sourcePathSyntax, SHA256, FILE_TRANSFER_MAX_BYTES } from "./file-transfer-policy.js";
import { profileLoginFile } from "./profile-login-files.js";
export class TransferRefusal extends Error {
}
const refuse = (message: string): never => { throw new TransferRefusal(message); };
export type OpenedSource = {
    fd: number;
    size: number;
    path: string;
};
export function openSourceFile(home: string, raw: unknown, ignoredFolders: string[], maxBytes = FILE_TRANSFER_MAX_BYTES): OpenedSource {
    let requested: string;
    try {
        requested = sourcePathSyntax(raw);
    }
    catch (e) {
        return refuse((e as Error).message);
    }
    const base = fs.realpathSync.native(home);
    const absolute = requested.startsWith("~/") ? path.join(home, requested.slice(2)) : requested;
    const rel = [home, base].map(h => absolute.startsWith(h + "/") ? absolute.slice(h.length + 1) : null).find(r => r !== null) ?? null;
    if (rel === null || !rel)
        return refuse("The file must be inside the device's home folder.");
    const folders = ignoredFolders.flatMap(folder => { try {
        return [folder, fs.realpathSync.native(folder)];
    }
    catch {
        return [folder];
    } });
    const policy = (relative: string, ...spellings: string[]) => {
        if (deniedRelative(relative))
            refuse("That path is on the fixed deny list (credentials, keys, harness transcripts, browser profiles, Earmark's own files).");
        let login: boolean;
        try {
            login = spellings.some(file => profileLoginFile(home, file));
        }
        catch {
            return refuse("Could not verify coding-tool profile locations; no sign-in file was opened.");
        }
        if (login)
            refuse("Sign-in files in coding-tool profiles cannot be transferred.");
        if (spellings.some(p => incognitoPath(p) || incognitoPath(foldPath(p)) || folders.some(folder => withinFolder(p, folder) || withinFolder(foldPath(p), foldPath(folder)))))
            refuse("That path is in a folder excluded from Earmark.");
    };
    const canonical = path.join(base, rel);
    policy(rel, absolute, canonical);
    const walk = () => {
        let current = base, last: fs.Stats | undefined;
        const segments = rel.split("/");
        segments.forEach((segment, i) => {
            current = path.join(current, segment);
            let st: fs.Stats;
            try {
                st = fs.lstatSync(current);
            }
            catch {
                return refuse("The file does not exist on this device.");
            }
            if (st.isSymbolicLink())
                return refuse("The path contains a symbolic link; send the real file's path.");
            if (i < segments.length - 1 && !st.isDirectory())
                return refuse("The file does not exist on this device.");
            last = st;
        });
        return last!;
    };
    const checked = walk();
    if (!checked.isFile())
        return refuse("Only a regular file can be transferred.");
    if (checked.nlink > 1)
        return refuse("The file has more than one hard link; copy it to a plain file first.");
    if (checked.size > maxBytes)
        return refuse(`The file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
    const fd = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const opened = fs.fstatSync(fd), again = walk();
        if (!opened.isFile() || opened.ino !== checked.ino || opened.dev !== checked.dev || again.ino !== opened.ino || again.dev !== opened.dev || opened.nlink > 1)
            return refuse("The file changed while it was being checked; try again.");
        if (opened.size > maxBytes)
            return refuse(`The file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
        const stored = fs.realpathSync.native(canonical);
        if (!stored.startsWith(base + "/"))
            refuse("The file must be inside the device's home folder.");
        const st = fs.statSync(stored);
        if (st.ino !== opened.ino || st.dev !== opened.dev)
            refuse("The file changed while it was being checked; try again.");
        policy(stored.slice(base.length + 1), stored);
        return { fd, size: opened.size, path: stored };
    }
    catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}
async function hashFd(fd: number, size: number): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream("", { fd, start: 0, end: Math.max(0, size - 1), autoClose: false }))
        if (size > 0)
            hash.update(chunk as Buffer);
    return hash.digest("hex");
}
function privateDir(dir: string) {
    try {
        fs.mkdirSync(dir, { mode: 0o700 });
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST")
            throw e;
    }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === "function" && st.uid !== process.getuid()))
        refuse("The destination inbox is not a private folder owned by this user.");
    fs.chmodSync(dir, 0o700);
}
export const inboxRoot = (home: string) => path.join(home, ".earmark-private", "inbox");
export function sweepInbox(home: string, olderThanMs = 2 * 3600000, nowMs = Date.now()) {
    const root = inboxRoot(home);
    const folder = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!folder?.isDirectory() || folder.uid !== process.getuid?.())
        return;
    let names: string[] = [];
    try {
        names = fs.readdirSync(root);
    }
    catch {
        return;
    }
    let preserved = 0;
    for (const name of names) {
        if (!/^[1-9]\d*$/.test(name)) {
            preserved++;
            continue;
        }
        const dir = path.join(root, name);
        try {
            const stat = fs.lstatSync(dir);
            if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
                preserved++;
                continue;
            }
            const entries = fs.readdirSync(dir), partial = `.${name}.partial`;
            if (entries.some(e => e !== partial))
                preserved++;
            if (!entries.includes(partial))
                continue;
            const file = path.join(dir, partial), child = fs.lstatSync(file);
            if (!child.isFile() || child.nlink !== 1 || child.uid !== process.getuid?.()) {
                preserved++;
                continue;
            }
            if (nowMs - child.mtimeMs > olderThanMs) {
                fs.unlinkSync(file);
                try {
                    fs.rmdirSync(dir);
                }
                catch { }
            }
        }
        catch { }
    }
    if (preserved)
        console.warn(`[file-transfer] inbox cleanup preserved ${preserved} unrecognized entries`);
}
type Options = {
    fetch?: typeof fetch;
    home?: string;
    log?: (line: string) => void;
};
let running = false;
export async function runFileTransferPass(hub: string, token: string, options: Options = {}): Promise<void> {
    if (running)
        return;
    running = true;
    const request = options.fetch ?? fetch, home = options.home ?? os.homedir(), log = options.log ?? ((l: string) => console.log(l));
    const headers = { authorization: `Bearer ${token}` };
    const report = (id: number, claim: string, error: string) => request(`${hub}/api/v1/ledger/file-transfers/${id}/error`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ claim, error }), signal: AbortSignal.timeout(30000)
    }).catch(() => undefined);
    try {
        const sourceRes = await request(`${hub}/api/v1/ledger/file-transfers/claims?role=source`, { headers, signal: AbortSignal.timeout(30000) });
        if (sourceRes.ok)
            for (const row of await sourceRes.json() as {
                id: number;
                claim: string;
                source_path: string;
                sha256: string | null;
                max_bytes?: number;
                ignored_folders: string[];
            }[]) {
                let opened: OpenedSource | undefined;
                try {
                    if (!Array.isArray(row.ignored_folders))
                        refuse("Could not check this device's excluded folders.");
                    opened = openSourceFile(home, row.source_path, row.ignored_folders, Math.min(row.max_bytes ?? FILE_TRANSFER_MAX_BYTES, FILE_TRANSFER_MAX_BYTES));
                    const digest = await hashFd(opened.fd, opened.size);
                    if (row.sha256 && row.sha256 !== digest)
                        refuse("The file's SHA-256 does not match the one requested.");
                    const body = fs.createReadStream("", { fd: opened.fd, start: 0, end: Math.max(0, opened.size - 1), autoClose: false });
                    const upload = opened.size === 0 ? Buffer.alloc(0) : Readable.toWeb(body) as ReadableStream;
                    const res = await request(`${hub}/api/v1/ledger/file-transfers/${row.id}/content`, { method: "PUT",
                        headers: { ...headers, "content-type": "application/octet-stream", "content-length": String(opened.size), "x-earmark-claim": row.claim, "x-earmark-sha256": digest },
                        body: upload, duplex: "half", signal: AbortSignal.timeout(30 * 60000) } as RequestInit);
                    body.destroy();
                    if (!res.ok)
                        throw new TransferRefusal(res.status === 507 ? "The hub ran out of disk space while staging this file." : "The hub rejected or interrupted the upload.");
                    log(`[file-transfer] #${row.id}: uploaded ${opened.size} bytes`);
                }
                catch (e) {
                    const error = e instanceof TransferRefusal ? e.message : (e as NodeJS.ErrnoException)?.code === "EACCES" ? "This device's daemon may not read that file." : "The source device could not read or upload the file.";
                    log(`[file-transfer] #${row.id}: ${error}`);
                    await report(row.id, row.claim, error);
                }
                finally {
                    if (opened)
                        try {
                            fs.closeSync(opened.fd);
                        }
                        catch { }
                }
            }
        sweepInbox(home);
        const destRes = await request(`${hub}/api/v1/ledger/file-transfers/claims?role=dest`, { headers, signal: AbortSignal.timeout(30000) });
        if (destRes.ok)
            for (const row of await destRes.json() as {
                id: number;
                claim: string;
                dest_name: string;
                size: number;
                sha256: string;
            }[]) {
                let dir: string | undefined, delivered = false;
                try {
                    const name = safeDestName(row.dest_name);
                    if (!Number.isSafeInteger(row.id) || row.id < 1 || !SHA256.test(row.sha256) || !Number.isSafeInteger(row.size) || row.size < 0 || row.size > FILE_TRANSFER_MAX_BYTES)
                        refuse("The hub offered an invalid transfer.");
                    privateDir(path.join(home, ".earmark-private"));
                    privateDir(inboxRoot(home));
                    dir = path.join(inboxRoot(home), String(row.id));
                    try {
                        fs.mkdirSync(dir, { mode: 0o700 });
                    }
                    catch {
                        dir = undefined;
                        refuse("This device already has an inbox folder for that transfer.");
                    }
                    fs.chmodSync(dir!, 0o700);
                    const partial = path.join(dir!, `.${row.id}.partial`), file = path.join(dir!, name);
                    const res = await request(`${hub}/api/v1/ledger/file-transfers/${row.id}/content`, { headers: { ...headers, "x-earmark-claim": row.claim }, signal: AbortSignal.timeout(30 * 60000) });
                    if (!res.ok || !res.body)
                        refuse("The staged file is no longer available on the hub.");
                    const hash = createHash("sha256");
                    let bytes = 0;
                    await pipeline(Readable.fromWeb(res.body as any), async function* (source: AsyncIterable<Buffer>) {
                        for await (const chunk of source) {
                            bytes += chunk.length;
                            if (bytes > row.size)
                                refuse("The download was larger than the staged file.");
                            hash.update(chunk);
                            yield chunk;
                        }
                    }, fs.createWriteStream(partial, { flags: "wx", mode: 0o600 }));
                    const digest = hash.digest("hex");
                    if (bytes !== row.size || digest !== row.sha256)
                        refuse("The downloaded copy did not match the staged SHA-256.");
                    fs.chmodSync(partial, 0o600);
                    fs.linkSync(partial, file);
                    fs.rmSync(partial);
                    const body = JSON.stringify({ claim: row.claim, path: file, sha256: digest, size: bytes });
                    let refused = false;
                    for (let attempt = 0; attempt < 3 && !delivered && !refused; attempt++) {
                        const ack = await request(`${hub}/api/v1/ledger/file-transfers/${row.id}/delivered`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body, signal: AbortSignal.timeout(30000) }).catch(() => null);
                        if (ack?.ok)
                            delivered = true;
                        else if (ack && ack.status < 500)
                            refused = true;
                    }
                    if (refused)
                        refuse("The hub refused the delivery report; the local copy was removed.");
                    if (!delivered) {
                        delivered = true;
                        log(`[file-transfer] #${row.id}: saved ${bytes} bytes to ${file}; the hub did not confirm, so the copy is kept`);
                        continue;
                    }
                    log(`[file-transfer] #${row.id}: saved ${bytes} bytes to ${file}`);
                }
                catch (e) {
                    if (dir && !delivered)
                        fs.rmSync(dir, { recursive: true, force: true });
                    const error = e instanceof TransferRefusal ? e.message : (e as NodeJS.ErrnoException)?.code === "ENOSPC" ? "The destination device ran out of disk space." : "The destination device could not save the file.";
                    log(`[file-transfer] #${row.id}: ${error}`);
                    await report(row.id, row.claim, error);
                }
            }
    }
    catch {
        console.error("[file-transfer] Could not reach the file transfer queue.");
    }
    finally {
        running = false;
    }
}
