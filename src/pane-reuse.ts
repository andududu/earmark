import { execFileSync } from "node:child_process";
import path from "node:path";
export type PaneReuse = {
    id: string;
    pid: number;
    launcher_pid: number;
    nonce: string;
    socket: string;
    expires_at: number;
};
export function validPaneReuse(value: unknown): value is PaneReuse {
    if (!value || typeof value !== "object")
        return false;
    const r = value as PaneReuse;
    return /^%\d+$/.test(r.id) && Number.isSafeInteger(r.pid) && r.pid > 1 &&
        Number.isSafeInteger(r.launcher_pid) && r.launcher_pid > 1 && /^[a-f0-9-]{36}$/.test(r.nonce) &&
        typeof r.socket === "string" && r.socket.startsWith("/") && r.socket.length < 1024 &&
        Number.isSafeInteger(r.expires_at);
}
export function foregroundLauncher(panePid: number, launcherPid: number): boolean {
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,comm="], {
        encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
    const processes = new Map<number, {
        parent: number;
        group: number;
        foreground: number;
        binary: string;
    }>();
    for (const row of rows.split("\n")) {
        const m = row.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.+)$/);
        if (m)
            processes.set(Number(m[1]), { parent: Number(m[2]), group: Number(m[3]), foreground: Number(m[4]), binary: m[5] });
    }
    const launcher = processes.get(launcherPid);
    if (!launcher || launcher.group <= 0 || launcher.group !== launcher.foreground)
        return false;
    let pid = launcherPid;
    for (let depth = 0; depth < 30; depth++) {
        const proc = processes.get(pid);
        if (!proc || (pid !== launcherPid && !["sh", "bash", "zsh", "fish", "dash", "ksh"].includes(path.basename(proc.binary).replace(/^-/, ""))))
            return false;
        if (pid === panePid)
            return true;
        if (proc.parent <= 1 || proc.parent === pid)
            return false;
        pid = proc.parent;
    }
    return false;
}
