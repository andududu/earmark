import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
export const recoveryRuntimeBuild = (() => {
    const directory = path.dirname(fileURLToPath(import.meta.url)), repository = path.dirname(directory);
    let commit: string | null = null, source_clean = false;
    try {
        commit = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
        source_clean = execFileSync("git", ["-C", repository, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim() === "";
    }
    catch { }
    const modules: Record<string, string | null> = {};
    for (const name of ["resident-turn-observer.js", "resident-guard-sentinel.js", "resident-reliability.js", "resident-recovery-report.js", "resident-api.js", "resident-runtime.js", "resident-dispatch.js", "resident-recovery-build.js"]) {
        try {
            modules[name] = createHash("sha256").update(fs.readFileSync(path.join(directory, name))).digest("hex");
        }
        catch {
            modules[name] = null;
        }
    }
    let guard_script_sha256: string | null = null;
    try {
        guard_script_sha256 = createHash("sha256").update(fs.readFileSync(path.join(repository, "scripts/resident-health-guard.py"))).digest("hex");
    }
    catch { }
    return { commit, source_clean, modules, guard_script_sha256, loaded_at: Date.now(), daemon_pid: process.pid };
})();
