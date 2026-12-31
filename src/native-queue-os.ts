import type fs from "node:fs";
export interface QueueFilePin {
    dev: string;
    ino: string;
    uid: number;
    mode: number;
    size: string;
    mtimeNs: string;
    ctimeNs: string;
}
export const queueFilePin = (s: fs.BigIntStats): QueueFilePin => ({ dev: String(s.dev), ino: String(s.ino), uid: Number(s.uid), mode: Number(s.mode), size: String(s.size), mtimeNs: String(s.mtimeNs), ctimeNs: String(s.ctimeNs) });
export interface QueueProcessGrant {
    pid: number;
    uid: number;
    startedAtUtc: string;
    argvSha256: string;
    executable: {
        realpath: string;
        sha256: string;
        size: number;
        pin: QueueFilePin;
    };
}
export const queueLsofArgs = (args: string[]) => ['-nP', '-F0pftadniD', ...args];
export interface QueueLsofRow {
    pid: number;
    fd: string;
    type?: string;
    access?: string;
    device?: string;
    devno?: string;
    inode?: string;
    name?: string;
}
export function queueLsofRows(raw: string): QueueLsofRow[] {
    let pid = 0, row: QueueLsofRow | undefined;
    const rows: QueueLsofRow[] = [];
    for (const field of raw.split("\0")) {
        const s = field.replace(/^\n+/, ""), k = s[0], v = s.slice(1);
        if (k === "p") {
            pid = Number(v);
            row = undefined;
        }
        else if (k === "f") {
            row = { pid, fd: v };
            rows.push(row);
        }
        else if (row) {
            if (k === "t")
                row.type = v;
            if (k === "a")
                row.access = v;
            if (k === "d")
                row.device = v;
            if (k === "D")
                row.devno = v;
            if (k === "i")
                row.inode = v;
            if (k === "n")
                row.name = v;
        }
    }
    return rows;
}
export function queuePeerMatches(rows: QueueLsofRow[], clientPid: number, fd: number, serverPid: number, socket: string): boolean {
    const found = rows.filter(r => r.pid === clientPid && r.fd === String(fd) && r.type === "unix");
    if (found.length !== 1)
        return false;
    const peer = found[0].name?.match(/^->(0x[0-9a-f]+)$/i)?.[1];
    if (!peer)
        return false;
    const target = rows.filter(r => r.type === "unix" && r.device?.toLowerCase() === peer.toLowerCase());
    return target.length === 1 && target[0].pid === serverPid && target[0].name === socket;
}
