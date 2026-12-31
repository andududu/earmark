import os from "node:os";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { execFileSync } from "node:child_process";
import type { EarmarkConfig } from "./types.js";
import { EARMARK_DIR } from "./config.js";
type Observation = {
    state: "ready" | "sharing_off" | "unverified" | "unsupported";
    smb_url: string | null;
    account: string;
    home_marker?: string;
    server_url?: string | null;
    server_confirmed?: true;
    confirmed_home?: true;
    home_path?: string;
    share_path?: string;
    owner_home?: string;
    explicit_names?: string[];
};
export function homeShareObservation(input: {
    platform: string;
    listening: boolean;
    home: string;
    account: string;
    shares: string;
    addresses: string[];
}): Observation {
    const blocks = input.shares.split(/\n(?=name:)/);
    const base: Observation = { state: "unverified", smb_url: null, account: input.account, owner_home: input.home,
        explicit_names: blocks.flatMap(block => {
            const smb = /\bsmb:\s*\{([\s\S]*?)\}/.exec(block)?.[1] ?? "";
            const name = /^\s+name:\s*(.+)$/m.exec(smb)?.[1]?.trim();
            return name ? [name] : [];
        }) };
    if (input.platform !== "darwin")
        return { ...base, state: "unsupported" };
    if (!input.listening)
        return { ...base, state: "sharing_off" };
    const host = input.addresses.find(a => { const pieces = a.split(".").map(Number); return pieces.length === 4 && pieces[0] === 100 && pieces[1] >= 64 && pieces[1] <= 127 && pieces.every(n => Number.isInteger(n) && n >= 0 && n <= 255); });
    if (!host)
        return base;
    base.server_url = `smb://${host}/`;
    base.server_confirmed = true;
    for (const block of blocks) {
        const exported = /^path:\s*(.+)$/m.exec(block)?.[1]?.trim();
        const smb = /\bsmb:\s*\{([\s\S]*?)\}/.exec(block)?.[1] ?? "";
        const name = /^\s+name:\s*(.+)$/m.exec(smb)?.[1]?.trim();
        if (exported === input.home && name && !/[\/\\~\x00-\x1f\x7f]/.test(name) &&
            /^\s+shared:\s*1\s*$/m.test(smb) && /^\s+guest access:\s*0\s*$/m.test(smb))
            return { ...base, state: "ready", smb_url: `smb://${host}/${encodeURIComponent(name)}`, confirmed_home: true, home_path: input.home, share_path: exported };
    }
    return base;
}
export function homeShareMarker(directory = EARMARK_DIR): string {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const markerFile = path.join(directory, "home-share-id");
    try {
        fs.writeFileSync(markerFile, randomUUID() + "\n", { flag: "wx", mode: 0o600 });
    }
    catch (e: any) {
        if (e.code !== "EEXIST")
            throw e;
    }
    const fd = fs.openSync(markerFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let home_marker: string;
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 80)
            throw new Error("The home-share identity file needs inspection.");
        home_marker = fs.readFileSync(fd, "utf8").trim();
    }
    finally {
        fs.closeSync(fd);
    }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(home_marker))
        throw new Error("The home-share identity file needs inspection.");
    return home_marker;
}
export async function observeLocalHomeShare(): Promise<Observation> {
    const account = os.userInfo().username, home = os.homedir();
    const home_marker = homeShareMarker();
    let shares = "", listening = false;
    if (process.platform === "darwin") {
        listening = await new Promise<boolean>(resolve => {
            const socket = net.createConnection({ host: "127.0.0.1", port: 445 });
            let done = false;
            const finish = (up: boolean) => { if (!done) {
                done = true;
                socket.destroy();
                resolve(up);
            } };
            socket.once("connect", () => finish(true));
            socket.once("error", () => finish(false));
            socket.setTimeout(1000, () => finish(false));
        });
        if (listening)
            try {
                shares = execFileSync("/usr/sbin/sharing", ["-l"], { encoding: "utf8", timeout: 3000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "ignore"] });
            }
            catch { }
    }
    const addresses = Object.values(os.networkInterfaces()).flatMap(rows => (rows ?? []).filter(r => !r.internal && r.family === "IPv4").map(r => r.address));
    return { ...homeShareObservation({ platform: process.platform, listening, home, account, shares, addresses }), home_marker };
}
async function sameServer(a: string, b: string): Promise<boolean> {
    try {
        const left = new URL(a), right = new URL(b);
        if ([left, right].some(u => u.protocol !== "smb:" || u.username || u.password || u.port || u.search || u.hash))
            return false;
        if (left.hostname === right.hostname)
            return true;
        let timer: NodeJS.Timeout | undefined;
        try {
            const addresses = await Promise.race([lookup(left.hostname, { all: true }),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("DNS timeout")), 1500); })]);
            return addresses.some(row => row.address === right.hostname);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
    }
    catch {
        return false;
    }
}
export async function refreshHomeShare(config: EarmarkConfig, options: {
    observe?: typeof observeLocalHomeShare;
    fetch?: typeof fetch;
    sameServer?: typeof sameServer;
} = {}) {
    if (!config.hub.token)
        throw new Error("A device credential is required to report home sharing.");
    const hub = config.role === "hub" ? `http://127.0.0.1:${config.hub.port || 4747}` : config.hub.url;
    const origin = new URL(hub);
    if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password)
        throw new Error("Use the configured HTTP(S) hub without URL credentials.");
    const headers = { authorization: `Bearer ${config.hub.token}`, "content-type": "application/json" };
    const request = options.fetch ?? fetch;
    const fleet = await request(new URL("/api/v1/ledger/fleet", hub), { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!fleet.ok)
        throw new Error(`Home-sharing identity check failed (${fleet.status}).`);
    const identity = await fleet.json() as {
        machine_id: number;
        devices?: {
            id: number;
            home_share?: Partial<Observation>;
        }[];
    };
    if (!Number.isSafeInteger(identity.machine_id) || identity.machine_id < 1)
        throw new Error("The hub did not confirm this device's identity.");
    const observation = await (options.observe ?? observeLocalHomeShare)();
    const prior = identity.devices?.find(d => d.id === identity.machine_id)?.home_share;
    const { owner_home, explicit_names, ...report } = observation;
    let priorShare = "";
    try {
        priorShare = decodeURIComponent(new URL(prior?.smb_url ?? "").pathname).replace(/^\//, "").replace(/\/$/, "");
    }
    catch { }
    if (report.state === "unverified" && report.server_confirmed && report.server_url && owner_home && prior?.state === "ready" &&
        prior.smb_url && prior.account === report.account && (!prior.home_marker || prior.home_marker === report.home_marker) &&
        priorShare && !explicit_names?.some(n => n.normalize("NFC").toLowerCase() === priorShare.normalize("NFC").toLowerCase()) &&
        await (options.sameServer ?? sameServer)(prior.smb_url, report.server_url)) {
        Object.assign(report, { state: "ready", smb_url: prior.smb_url, server_url: new URL("/", prior.smb_url).href,
            confirmed_home: true, home_path: owner_home, share_path: owner_home });
    }
    const response = await request(new URL(`/api/v1/ledger/machines/${identity.machine_id}/home-share`, hub), {
        method: "PUT", headers, body: JSON.stringify(report), redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
        throw new Error(`Home-sharing report failed (${response.status}).`);
    const { home_path, share_path, confirmed_home, server_confirmed, ...safe } = report;
    return { machine_id: identity.machine_id, home_share: safe };
}
