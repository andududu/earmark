import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findBin } from "./bin.js";
import { REPOSITORY } from "./client-version.js";
import { porcelainPaths, type CheckoutFacts } from "./device-drift.js";
import { VERSION } from "./version.js";
const run = promisify(execFile);
export async function collectCheckoutFacts(repository = REPOSITORY, running = VERSION): Promise<CheckoutFacts> {
    const git = findBin("git");
    const read = async (...args: string[]): Promise<string | null> => {
        if (!git)
            return null;
        try {
            return (await run(git, ["--no-optional-locks", "-C", repository, ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
        }
        catch {
            return null;
        }
    };
    const raw = async (...args: string[]): Promise<string | null> => {
        if (!git)
            return null;
        try {
            return (await run(git, ["--no-optional-locks", "-C", repository, ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout;
        }
        catch {
            return null;
        }
    };
    const [head, branch, status, statusZ] = await Promise.all([
        read("rev-parse", "HEAD"), read("symbolic-ref", "--quiet", "--short", "HEAD"),
        read("status", "--porcelain", "--untracked-files=all"), raw("status", "--porcelain", "-z", "--untracked-files=all"),
    ]);
    const paths = statusZ ? porcelainPaths(statusZ) : [];
    return { running, head, branch: branch || null, dirty: status === null ? null : status.split("\n").filter(Boolean).length,
        ...(paths.length ? { dirty_paths: paths } : {}) };
}
