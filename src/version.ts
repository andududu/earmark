import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const VERSION: string = (() => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    let v = "0.0.0";
    try {
        v = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? v;
    }
    catch {
    }
    let sha = "";
    try {
        sha = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], {
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    }
    catch {
    }
    return sha ? `${v}+${sha}` : v;
})();
