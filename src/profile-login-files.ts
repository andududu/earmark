import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessHomes } from "./tmux-runtime.js";
import { foldPath } from "./file-transfer-policy.js";
const LOGIN_FILE = /^(?:auth\.json|\.credentials\.json|\.claude\.json)(?:[.-].*)?$/;
function metadata(file: string): Record<string, any> {
    let fd: number | undefined;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024)
            throw new Error();
        const value = JSON.parse(fs.readFileSync(fd, "utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error();
        return value;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return {};
        throw new Error("Could not verify coding-tool profile locations.");
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
export function profileLoginFile(home: string, file: string): boolean {
    if (!LOGIN_FILE.test(foldPath(path.basename(file))))
        return false;
    const cfg = metadata(path.join(home, ".earmark", "config.json"));
    const registry = metadata(path.join(home, ".earmark", "subs-switch", "accounts.json"));
    const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
    const roots: unknown[] = [
        ...harnessHomes("codex", home), ...harnessHomes("claude-code", home),
        ...list(cfg.transcriptRoots?.codex), ...list(cfg.transcriptRoots?.claude),
        cfg.subsSwitch?.codex?.activeHome, cfg.subsSwitch?.claude?.activeDir,
        ...list(registry.accounts).flatMap((account: any) => account?.provider === "codex" ? [account.codex_home]
            : account?.provider === "claude" ? [account.config_dir] : []),
        ...(home === os.homedir() ? [process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR] : []),
    ];
    const known = roots.filter((root): root is string => typeof root === "string" && !!root && !/[\x00-\x1f\x7f]/.test(root))
        .flatMap(root => {
        const expanded = path.resolve(root === "~" ? home : root.startsWith("~/") ? path.join(home, root.slice(2)) : root);
        try {
            return [expanded, fs.realpathSync.native(expanded)];
        }
        catch {
            return [expanded];
        }
    }).map(foldPath);
    const candidate = foldPath(path.resolve(file));
    return known.some(root => candidate.startsWith(root + path.sep));
}
