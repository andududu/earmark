import { runtimeExecFileSync as execFileSync } from "./hub-performance-runtime.js";
import fs from "node:fs";
import path from "node:path";
import { may, type OutboundConfig } from "./outbound.js";
const cache = new Map<string, string | null>();
let discovery: OutboundConfig = {};
export function configureToolDiscovery(cfg: OutboundConfig): void { discovery = cfg; cache.clear(); }
export function pathBin(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
    if (!/^[A-Za-z0-9._-]+$/.test(name))
        return null;
    const dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", ...(env.PATH ?? "").split(path.delimiter)];
    for (const dir of new Set(dirs))
        if (path.isAbsolute(dir)) {
            const file = path.join(dir, name);
            try {
                if (fs.statSync(file).isFile()) {
                    fs.accessSync(file, fs.constants.X_OK);
                    return file;
                }
            }
            catch { }
        }
    return null;
}
export function findBin(name: string): string | null {
    if (!/^[A-Za-z0-9._-]+$/.test(name))
        return null;
    const hit = cache.get(name);
    if (hit !== undefined)
        return hit;
    let found = pathBin(name);
    if (!found && may("login-shell", discovery)) {
        try {
            const p = execFileSync("zsh", ["-lc", `command -v ${name}`], {
                encoding: "utf8",
                timeout: 5000,
                stdio: ["ignore", "pipe", "ignore"],
            })
                .trim()
                .split("\n")
                .pop();
            if (p?.startsWith("/"))
                found = p;
        }
        catch {
        }
    }
    cache.set(name, found);
    return found;
}
export function inspectionEnvironment(file: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const clean = { ...env };
    for (const key of Object.keys(clean))
        if (/(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS)(?:_|$)|(?:BASE_URL|ENDPOINT)$/.test(key) || key === "AGY_ADC_AUTH")
            delete clean[key];
    return { ...clean, PATH: [path.dirname(file), clean.PATH].filter(Boolean).join(":") };
}
