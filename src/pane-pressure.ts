import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
const run = promisify(execFile);
const bounds = { timeout: 500, killSignal: "SIGKILL" as const, maxBuffer: 256 * 1024, encoding: "utf8" as const };
export function macPtyCount(names: string[]): number {
    return new Set(names.filter(name => /^ttys[0-9]{3,}$/.test(name))).size;
}
export async function panePressure() {
    const processes = run("/bin/ps", ["-A", "-o", "pid="], bounds).then(({ stdout }) => {
        const ids = stdout.trim().split(/\s+/);
        return ids.every(id => /^\d+$/.test(id)) ? ids.length : undefined;
    }).catch(() => undefined);
    const mac = process.platform === "darwin";
    const readCount = (text: string) => /^\d+$/.test(text.trim()) ? Number(text) : undefined;
    const ptys = mac
        ? readdir("/dev").then(macPtyCount)
        : readFile("/proc/sys/kernel/pty/nr", "utf8").then(readCount);
    const maximum = mac
        ? run("/usr/sbin/sysctl", ["-n", "kern.tty.ptmx_max"], bounds).then(({ stdout }) => readCount(stdout))
        : readFile("/proc/sys/kernel/pty/max", "utf8").then(readCount);
    const [used, limit, count] = await Promise.all([ptys.catch(() => undefined), maximum.catch(() => undefined), processes]);
    return { used, limit, count };
}
export async function panePressureLine(read = panePressure): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const number = (n: number | undefined, min: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= min ? String(n) : "?";
    try {
        const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 750); });
        const sample = await Promise.race([read(), timeout]);
        return `PTYs ${number(sample?.used, 0)}/${number(sample?.limit, 1)}, processes ${number(sample?.count, 1)}`;
    }
    catch {
        return "PTYs ?/?, processes ?";
    }
    finally {
        clearTimeout(timer);
    }
}
