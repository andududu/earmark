import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "./db.js";
import { ResidentStore } from "./resident-store.js";
export const RESIDENT_BIND_EXECUTOR = 20;
export const residentBindDir = () => path.join(os.homedir(), ".earmark", "resident-bind");
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const origin = (hub: string) => new URL(hub).origin;
export function residentBindNonce(id: number, claimToken: string): string {
    if (!validId(id) || !/^[a-f0-9]{32}$/.test(claimToken))
        throw new Error("Invalid private resident launch claim.");
    return createHash("sha256").update(`earmark-resident-bind\0${id}\0${claimToken}`).digest("hex");
}
export function pinResidentBindClaim(db: DB, row: {
    id: number;
    machine: string;
    requested_by?: string | null;
    executor_version?: number;
}, claim: string | null): boolean {
    if (row.executor_version !== RESIDENT_BIND_EXECUTOR)
        return true;
    const store = new ResidentStore(db), p = store.getProfile();
    if (!claim || row.requested_by !== "resident:primary" || !p.enabled || p.launch_id !== row.id || p.machine !== row.machine || !p.launch_bind_nonce_hash)
        return false;
    store.patchProfile({ launch_bind_nonce_hash: createHash("sha256").update(residentBindNonce(row.id, claim)).digest("hex") });
    return true;
}
function privateDirectory(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
        throw new Error("Unsafe private resident binding directory.");
}
export function writeResidentBindClaim(id: number, claim: string, hub: string, dir = residentBindDir()): void {
    const nonce = residentBindNonce(id, claim);
    privateDirectory(dir);
    const target = path.join(dir, `${id}.json`), temp = path.join(dir, `.${id}-${randomUUID()}.tmp`);
    try {
        const fd = fs.openSync(temp, "wx", 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify({ launch_id: id, hub: origin(hub), nonce }));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, target);
        const directory = fs.openSync(dir, "r");
        try {
            fs.fsyncSync(directory);
        }
        finally {
            fs.closeSync(directory);
        }
    }
    finally {
        fs.rmSync(temp, { force: true });
    }
}
export function readResidentBindClaim(id: number, hub: string, dir = residentBindDir()): string {
    if (!validId(id))
        throw new Error("Give the resident launch ID.");
    try {
        privateDirectory(dir);
        const fd = fs.openSync(path.join(dir, `${id}.json`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 4096 || (process.getuid && stat.uid !== process.getuid()))
                throw new Error();
            const saved = JSON.parse(fs.readFileSync(fd, "utf8"));
            if (saved.launch_id !== id || saved.hub !== origin(hub) || typeof saved.nonce !== "string" || !/^[a-f0-9]{64}$/.test(saved.nonce))
                throw new Error();
            return saved.nonce;
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        throw new Error("The private resident launch proof is unavailable or invalid.");
    }
}
export function removeResidentBindClaim(id: number, dir = residentBindDir()): void {
    if (!validId(id))
        throw new Error("Give the resident launch ID.");
    fs.rmSync(path.join(dir, `${id}.json`), { force: true });
}
