import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sameBuild } from "./device-drift.js";
function workerDigest(repository: string): string {
    const root = path.join(repository, "dist");
    const hash = createHash("sha256");
    if (!fs.lstatSync(path.join(root, "cli.js")).isFile())
        throw Error("Missing worker entry point");
    function visit(directory: string) {
        for (const name of fs.readdirSync(directory).sort()) {
            const file = path.join(directory, name);
            const entry = fs.lstatSync(file);
            if (entry.isSymbolicLink())
                throw Error("Unexpected link in worker build");
            if (entry.isDirectory())
                visit(file);
            else if (name.endsWith(".js")) {
                if (!entry.isFile())
                    throw Error("Unexpected entry in worker build");
                hash.update(path.relative(root, file)).update("\0");
                hash.update(createHash("sha256").update(fs.readFileSync(file)).digest());
            }
        }
    }
    visit(root);
    return hash.digest("hex");
}
function record(directory: string, file: string, value: object) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dest = path.join(directory, file), tmp = dest + "." + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, dest);
}
function output(file: string, args: string[]): string {
    return execFileSync(file, args, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
}
function servicePid(): number {
    if (process.platform === "darwin") {
        const info = output("/bin/launchctl", ["print", `gui/${process.getuid!()}/dev.earmark.daemon`]);
        const pids = [...info.matchAll(/^\tpid = ([1-9][0-9]*)$/gm)];
        return pids.length === 1 && /^\tstate = running$/m.test(info) ? Number(pids[0][1]) : 0;
    }
    if (process.platform === "linux")
        return Number(output("/usr/bin/systemctl", ["--user", "show", "earmark.service", "-p", "MainPID", "--value"]));
    return 0;
}
const started = (pid: number) => output("/bin/ps", ["-p", String(pid), "-o", "lstart="]);
export function recordWorkerStart(repository: string, directory: string, version: string) {
    const pid = process.pid;
    record(directory, "running-build.json", { repository: fs.realpathSync(repository), version,
        pid, started: started(pid), digest: workerDigest(repository) });
}
export function recordWorkerInstall(repository: string, directory: string, commit: string) {
    record(directory, "installed-build.json", { repository: fs.realpathSync(repository), commit, digest: workerDigest(repository) });
}
export function workerBuildCurrent(repository: string, directory: string, release: {
    commit: string;
    version: string;
}, readPid = servicePid): boolean {
    try {
        const read = (file: string) => JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
        const installed = read("installed-build.json"), running = read("running-build.json");
        if (installed.commit !== release.commit || installed.repository !== fs.realpathSync(repository)
            || running.repository !== installed.repository || typeof running.version !== "string"
            || !sameBuild(running.version, release.version.split("+")[0] + "+" + release.commit) || running.digest !== installed.digest
            || installed.digest !== workerDigest(repository))
            return false;
        const pid = readPid();
        return Number.isSafeInteger(pid) && pid > 0 && pid === running.pid && !!running.started && running.started === started(pid);
    }
    catch {
        return false;
    }
}
