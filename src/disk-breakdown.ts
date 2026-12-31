import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const BREAKDOWN_MAX_AGE_MS = 24 * 60 * 60000;
const LOCK_STALE_MS = 60 * 60000;
const DU_TIMEOUT_MS = 30 * 60000;
export const DU_FLAGS = ["-xsk"] as const;
export const refreshEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: "/usr/bin:/bin", HOME: home });
export const MAC_PROTECTED = [".Trash", "Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"];
const MAC_LIBRARY_SAFE = ["Library/Caches", "Library/Developer"];
export type Breakdown = {
    at: number;
    top: {
        path: string;
        bytes: number;
    }[];
    skipped: string[];
};
export const cachePath = (home: string) => path.join(home, ".earmark", "disk-usage.json");
const lockPath = (home: string) => path.join(home, ".earmark", "disk-usage.lock");
export function readBreakdown(home: string): Breakdown | null {
    try {
        const b = JSON.parse(fs.readFileSync(cachePath(home), "utf8"));
        if (!Number.isFinite(b?.at) || !Array.isArray(b.top) || !Array.isArray(b.skipped))
            return null;
        if (!b.top.every((e: any) => typeof e?.path === "string" && Number.isFinite(e?.bytes)))
            return null;
        return { at: b.at, top: b.top.slice(0, 5), skipped: b.skipped.filter((s: unknown) => typeof s === "string") };
    }
    catch {
        return null;
    }
}
export function measureTargets(home: string, platform: NodeJS.Platform = process.platform, deviceOf: (p: string) => number = p => fs.lstatSync(p).dev): {
    targets: string[];
    skipped: string[];
} {
    const skipped: string[] = [], targets: string[] = [], homeDevice = deviceOf(home);
    const sameDevice = (rel: string) => { try {
        return deviceOf(path.join(home, rel)) === homeDevice;
    }
    catch {
        return false;
    } };
    for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        if (platform === "darwin" && MAC_PROTECTED.includes(entry.name)) {
            skipped.push(entry.name);
            continue;
        }
        if (!sameDevice(entry.name)) {
            skipped.push(`${entry.name} (other filesystem)`);
            continue;
        }
        targets.push(entry.name);
    }
    if (platform === "darwin")
        for (const sub of MAC_LIBRARY_SAFE) {
            try {
                if (fs.lstatSync(path.join(home, sub)).isDirectory() && sameDevice(sub))
                    targets.push(sub);
            }
            catch { }
        }
    return { targets: targets.sort(), skipped: skipped.sort() };
}
export function topFromDu(output: string, home: string, limit = 5): {
    path: string;
    bytes: number;
}[] {
    const rows: {
        path: string;
        bytes: number;
    }[] = [];
    for (const line of output.split("\n")) {
        const m = /^(\d+)\s+(.+)$/.exec(line.trim());
        if (!m)
            continue;
        const full = m[2], rel = path.relative(home, full);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel))
            continue;
        rows.push({ path: rel, bytes: Number(m[1]) * 1024 });
    }
    return rows.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)).slice(0, limit);
}
export function measure(home: string, platform: NodeJS.Platform = process.platform, now = Date.now()): Breakdown {
    const { targets, skipped } = measureTargets(home, platform);
    let top: Breakdown["top"] = [];
    if (targets.length) {
        const r = spawnSync("/usr/bin/du", [...DU_FLAGS, ...targets.map(t => path.join(home, t))], { encoding: "utf8", timeout: DU_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
        if (r.error || r.signal)
            throw new Error("du did not finish");
        top = topFromDu(r.stdout, home);
    }
    return { at: now, top, skipped };
}
function writeCache(home: string, b: Breakdown): void {
    const file = cachePath(home), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(b), { mode: 0o600 });
    fs.renameSync(tmp, file);
}
export function startRefresh(home: string, now = Date.now()): boolean {
    const lock = lockPath(home);
    try {
        const st = fs.statSync(lock);
        if (now - st.mtimeMs < LOCK_STALE_MS)
            return false;
        fs.unlinkSync(lock);
    }
    catch { }
    try {
        fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    }
    catch {
        return false;
    }
    try {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--refresh", home], { detached: true, stdio: "ignore", env: refreshEnv(home) });
        child.unref();
        return true;
    }
    catch {
        try {
            fs.unlinkSync(lock);
        }
        catch { }
        return false;
    }
}
const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
const age = (ms: number) => ms < 3600000 ? `${Math.max(1, Math.round(ms / 60000))} min ago` : `${Math.round(ms / 3600000)} h ago`;
export function breakdownText(home: string, now = Date.now(), refresh: (home: string) => boolean = startRefresh): string {
    const b = readBreakdown(home);
    if (!b || now - b.at > BREAKDOWN_MAX_AGE_MS)
        refresh(home);
    if (!b)
        return "largest folders in ~: measuring now, the next check names them";
    const top = b.top.length ? b.top.map(e => `~/${e.path} ${size(e.bytes)}`).join(", ") : "none measured";
    const skipped = b.skipped.length ? `; not measured (macOS privacy or another filesystem): ${b.skipped.map(s => "~/" + s).join(", ")}` : "";
    return `largest folders in ~ (${age(now - b.at)}${now - b.at > BREAKDOWN_MAX_AGE_MS ? ", refreshing" : ""}): ${top}${skipped}`;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) && process.argv[2] === "--refresh") {
    const home = process.argv[3] || os.homedir();
    try {
        os.setPriority(19);
    }
    catch { }
    try {
        writeCache(home, measure(home));
    }
    catch { }
    finally {
        try {
            fs.unlinkSync(lockPath(home));
        }
        catch { }
    }
}
