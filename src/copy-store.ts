import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "./db.js";
const temporary = new WeakMap<DB, string>();
export function copyStoreDirectory(db: DB): string {
    if (db.name && db.name !== ":memory:")
        return path.resolve(db.name) + ".session-copies";
    let dir = temporary.get(db);
    if (!dir) {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "earmark-copy-store-"));
        temporary.set(db, dir);
    }
    return dir;
}
export function copyArchivePath(db: DB, id: number): string {
    if (!Number.isSafeInteger(id) || id < 1)
        throw new Error("Invalid copy ID.");
    return path.join(copyStoreDirectory(db), `${id}.gz`);
}
export function discardCopyArchive(db: DB, id: number) {
    if ((!db.name || db.name === ":memory:") && !temporary.has(db))
        return;
    const file = copyArchivePath(db, id), folder = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
    if (!folder)
        return;
    if (!folder.isDirectory() || folder.uid !== process.getuid?.()) {
        console.warn("[session-copy] discard preserved an unrecognized staging folder");
        return;
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat)
        return;
    if (!db.prepare("SELECT 1 FROM session_copies WHERE launch_id=?").get(id) || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
        console.warn("[session-copy] discard preserved an unrecognized artifact");
        return;
    }
    fs.unlinkSync(file);
}
export function pruneCopyArchives(db: DB) {
    if ((!db.name || db.name === ":memory:") && !temporary.has(db))
        return;
    const dir = copyStoreDirectory(db);
    const folder = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!folder)
        return;
    if (!folder.isDirectory() || folder.uid !== process.getuid?.()) {
        console.warn("[session-copy] cleanup preserved an unrecognized staging folder");
        return;
    }
    let preserved = 0;
    for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        const match = /^([1-9]\d*)\.gz(?:\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.upload)?$/.exec(name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat)
            continue;
        const row = match && Number.isSafeInteger(Number(match[1])) ? db.prepare(`SELECT c.state,l.status FROM session_copies c
      JOIN launches l ON l.id=c.launch_id WHERE c.launch_id=?`).get(Number(match[1])) as {
            state: string;
            status: string;
        } | undefined : undefined;
        if (!row || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
            preserved++;
            continue;
        }
        if (name.endsWith(".upload")) {
            if (Date.now() - stat.mtimeMs > 24 * 60 * 60000)
                fs.unlinkSync(file);
        }
        else if (row.state !== "ready" || !["pending", "claimed"].includes(row.status))
            fs.unlinkSync(file);
    }
    if (preserved)
        console.warn(`[session-copy] archive cleanup preserved ${preserved} unrecognized entries`);
}
