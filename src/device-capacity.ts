import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { promisify } from "node:util";
import type { DB } from "./db.js";
import { isOnline } from "./machine-liveness.js";
type Space = {
    total: number;
    available: number;
};
type Capacity = {
    cpu: number | null;
    cores: number;
    ram: Space;
    disks: Space[];
    gpu: number | null;
    gpuCores: number | null;
    temperature: number | null;
};
function integer(value: unknown, min: number, max: number) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}
function space(value: any): Space | null {
    const total = integer(value?.total, 1, Number.MAX_SAFE_INTEGER);
    const available = integer(value?.available, 0, total ?? 0);
    return total && available !== null ? { total, available } : null;
}
export function parseCapacity(raw: any): Capacity | null {
    const cores = integer(raw?.cores, 1, 4096), ram = space(raw?.ram);
    if (!cores || !ram)
        return null;
    const disks = Array.isArray(raw.disks) ? raw.disks.slice(0, 4).map(space).filter((s: Space | null) => s !== null) : [];
    return { cores, ram, disks, cpu: integer(raw.cpu, 0, 100), gpu: integer(raw.gpu, 0, 100),
        gpuCores: integer(raw.gpuCores, 1, 4096), temperature: integer(raw.temperature, -20, 140) };
}
const latest = new WeakMap<DB, Map<string, {
    at: number;
    value: Capacity;
}>>();
export function recordCapacity(db: DB, machine: string, raw: unknown, now = Date.now()) {
    const value = parseCapacity(raw);
    if (!value)
        return;
    let devices = latest.get(db);
    if (!devices)
        latest.set(db, devices = new Map());
    devices.set(machine, { at: now, value });
}
export function liveCapacity(db: DB, own: string[], fleet: {
    name: string;
    last_seen: string | null;
}[], now = Date.now()) {
    const devices = latest.get(db);
    return fleet.flatMap(({ name, last_seen }) => {
        const sample = devices?.get(name);
        if (!sample || now < sample.at || now - sample.at > 35000 || !own.includes(name) || !isOnline(last_seen, now))
            return [];
        return [{ name, ...sample.value }];
    }).sort((a, b) => a.name.localeCompare(b.name));
}
const exec = promisify(execFile);
async function command(path: string, args: string[]) {
    try {
        return (await exec(path, args, { timeout: 1200, maxBuffer: 512 * 1024, encoding: "utf8" })).stdout;
    }
    catch {
        return "";
    }
}
async function read(path: string) { return readFile(path, "utf8").catch(() => ""); }
export function macGpu(text: string) {
    const stats = text.match(/"PerformanceStatistics" = \{[^\n]*\}/)?.[0];
    return { gpu: Number(stats?.match(/"Device Utilization %"\s*=\s*(\d+)/)?.[1]),
        gpuCores: Number(text.match(/"gpu-core-count"\s*=\s*(\d+)/)?.[1]) };
}
export function macAvailable(text: string, total: number) {
    const size = Number(text.match(/page size of (\d+) bytes/)?.[1]);
    const count = (key: string) => Number(text.match(new RegExp("^" + key + ":\\s*(\\d+)", "m"))?.[1]);
    const used = count("Anonymous pages") + count("Pages wired down") + count("Pages occupied by compressor") - count("Pages purgeable");
    return integer(total - size * used, 0, total);
}
export function localVolumes(mounts: string) {
    return mounts.split("\n").flatMap(line => {
        const dir = line.match(/^\/dev\/disk\d+s\d+ on (\/Volumes\/[^/]+) \(apfs, local[,)]/)?.[1];
        return dir && !line.includes("nobrowse") && !line.includes("read-only") ? [dir] : [];
    }).slice(0, 3);
}
async function disk(dir: string) {
    const s = await statfs(dir);
    return { total: s.blocks * s.bsize, available: s.bavail * s.bsize };
}
async function linuxTemperature() {
    const zone = "/sys/class/thermal/thermal_zone0/";
    if (/^(x86_pkg_temp|cpu-thermal|cpu_thermal)$/.test((await read(zone + "type")).trim())) {
        const temp = (await read(zone + "temp")).trim();
        if (temp)
            return Math.round(Number(temp) / 1000);
    }
    return null;
}
function ticks() {
    const all = cpus();
    let total = 0, idle = 0;
    for (const { times } of all) {
        idle += times.idle;
        total += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    return { total, idle, cores: all.length };
}
export function cpuPercent(prev: ReturnType<typeof ticks>, next: ReturnType<typeof ticks>) {
    const delta = next.total - prev.total, idle = next.idle - prev.idle;
    if (prev.cores !== next.cores || delta <= 0 || idle < 0 || idle > delta)
        return null;
    return Math.round(100 * (1 - idle / delta));
}
export function capacityReporter() {
    let previous = ticks(), pending = false, sample: {
        at: number;
        value: Capacity;
    } | undefined;
    async function collect() {
        const at = Date.now(), next = ticks(), cpu = cpuPercent(previous, next);
        previous = next;
        const mac = process.platform === "darwin", total = totalmem();
        const [memory, gpu, mounts, temperature, home] = await Promise.all([
            mac ? command("/usr/bin/vm_stat", []) : read("/proc/meminfo"),
            mac ? command("/usr/sbin/ioreg", ["-r", "-c", "AGXAccelerator", "-d", "1", "-l"]) : "",
            mac ? command("/sbin/mount", ["-t", "apfs"]) : "",
            process.platform === "linux" ? linuxTemperature() : null, disk(homedir()).catch(() => null),
        ]);
        const available = mac ? macAvailable(memory, total) : integer(Number(memory.match(/^MemAvailable:\s+(\d+)/m)?.[1]) * 1024, 0, total);
        const disks = home ? [home, ...await Promise.all(localVolumes(mounts).map(dir => disk(dir).catch(() => null)))] : [];
        const value = parseCapacity({ cpu, cores: next.cores, ram: { total, available: available ?? freemem() },
            disks, ...macGpu(gpu), temperature });
        if (value)
            sample = { at, value };
    }
    return () => {
        const ready = sample;
        sample = undefined;
        if (!pending) {
            pending = true;
            void collect().catch(() => { }).finally(() => { pending = false; });
        }
        return ready && Date.now() - ready.at < 20000 ? ready.value : undefined;
    };
}
