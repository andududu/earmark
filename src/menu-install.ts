import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
function executableOf(pid: number): string | null {
    try {
        const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { stdio: "pipe", timeout: 10000, encoding: "utf8" });
        return /^n(\/.*)$/m.exec(out)?.[1] ?? null;
    }
    catch {
        return null;
    }
}
export function menuProcesses(bin: string, list: () => string = () => execFileSync("ps", ["-axo", "pid=,comm="], { stdio: "pipe", timeout: 10000, encoding: "utf8" }), resolve: (pid: number) => string | null = executableOf): number[] {
    const real = (p: string) => { try {
        return fs.realpathSync(p);
    }
    catch {
        return p;
    } };
    const want = real(bin), name = path.basename(bin);
    return list().split("\n").flatMap(line => {
        const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
        if (!m)
            return [];
        const pid = Number(m[1]);
        const exe = m[2].startsWith("/") ? m[2] : path.basename(m[2]) === name ? resolve(pid) : null;
        return exe && real(exe) === want ? [pid] : [];
    });
}
type StrayControl = {
    bin: string;
    list?: () => string;
    resolve?: (pid: number) => string | null;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
};
export async function loadMenuAgent(domain: string, plist: string, run: (args: string[]) => string = args => execFileSync("launchctl", args, { stdio: "pipe", timeout: 10000, encoding: "utf8" }), sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)), stray?: StrayControl): Promise<void> {
    let disabled = false;
    try {
        disabled = /"dev\.earmark\.menubar"\s*=>\s*true/.test(run(["print-disabled", domain]));
    }
    catch { }
    try {
        await startMenuAgent(domain, plist, run, sleep, stray);
    }
    finally {
        if (disabled)
            run(["disable", `${domain}/dev.earmark.menubar`]);
    }
}
async function startMenuAgent(domain: string, plist: string, run: (args: string[]) => string, sleep: (ms: number) => Promise<void>, stray?: StrayControl): Promise<void> {
    const target = `${domain}/dev.earmark.menubar`;
    const launchdPid = () => {
        try {
            return Number(/\bpid = ([1-9]\d*)\b/.exec(run(["print", target]))?.[1] ?? 0);
        }
        catch {
            return 0;
        }
    };
    const previous = launchdPid();
    const running = async () => {
        for (let attempt = 0; attempt < 25; attempt++) {
            const pid = launchdPid();
            if (pid && pid !== previous)
                return pid;
            await sleep(200);
        }
        return 0;
    };
    try {
        run(["bootout", target]);
    }
    catch { }
    for (let attempt = 0; previous && attempt < 25 && launchdPid() === previous; attempt++)
        await sleep(200);
    run(["enable", target]);
    let pid = 0;
    try {
        run(["bootstrap", domain, plist]);
    }
    catch {
        pid = await running();
        if (!pid)
            run(["load", "-w", plist]);
    }
    if (!pid)
        pid = await running();
    if (!pid) {
        try {
            run(["kickstart", target]);
            pid = await running();
        }
        catch { }
    }
    if (!pid)
        throw new Error("The menu LaunchAgent did not confirm a running process.");
    if (!stray)
        return;
    const kill = stray.kill ?? ((p: number, signal: NodeJS.Signals) => process.kill(p, signal));
    const signalled = new Map<number, NodeJS.Signals>();
    for (let attempt = 0; attempt < 25; attempt++) {
        const current = launchdPid() || pid, left = menuProcesses(stray.bin, stray.list, stray.resolve);
        if (left.length === 1 && left[0] === current)
            return;
        if (left.includes(current))
            for (const p of left.filter(p => p !== current)) {
                const signal = attempt < 10 ? "SIGTERM" : "SIGKILL";
                if (signalled.get(p) === signal)
                    continue;
                signalled.set(p, signal);
                try {
                    kill(p, signal);
                }
                catch { }
            }
        await sleep(200);
    }
    const left = menuProcesses(stray.bin, stray.list, stray.resolve);
    throw new Error(`Expected exactly one menu (LaunchAgent pid ${launchdPid() || pid}); running: ${left.join(", ") || "none"}.`);
}
