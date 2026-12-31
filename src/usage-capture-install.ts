import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const WRAPPER_NAME = "statusline-with-usage.sh";
const CHAIN_MARK = "# earmark-chain: ";
const CAPTURE = "subscription-statusline.mjs";
type Settings = Record<string, unknown> & {
    statusLine?: {
        type?: string;
        command?: string;
        [k: string]: unknown;
    };
};
export const shellQuote = (s: string) => /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
export function chainedFrom(wrapper: string): string | null {
    const mark = wrapper.split("\n").find(line => line.startsWith(CHAIN_MARK));
    if (mark !== undefined) {
        const value = mark.slice(CHAIN_MARK.length).trim();
        return value ? Buffer.from(value, "base64").toString("utf8") : null;
    }
    for (const line of wrapper.split("\n")) {
        const m = /^\s*printf\s+'%s'\s+"\$input"\s*\|\s*(.+?)\s*$/.exec(line);
        if (m && !m[1].includes(CAPTURE))
            return m[1];
    }
    return null;
}
export function wrapperScript(o: {
    chain: string | null;
    quiet: boolean;
    node: string;
    script: string;
}): string {
    return [
        "#!/bin/bash",
        "# Claude Code status line with Earmark's usage capture.",
        "# Written by `earmark usage-capture install`; re-run it to refresh, `remove` to undo.",
        "# The capture prints nothing: an extra footer row breaks wake and steer.",
        `${CHAIN_MARK}${o.chain ? Buffer.from(o.chain, "utf8").toString("base64") : ""}`,
        "input=$(cat)",
        ...(o.chain && !o.quiet ? [`printf '%s' "$input" | ${o.chain}`] : []),
        `printf '%s' "$input" | ${shellQuote(o.node)} ${shellQuote(o.script)} >/dev/null 2>&1 &`,
        "exit 0",
        "",
    ].join("\n");
}
export interface CapturePlan {
    settings: Settings;
    wrapper: string;
    chain: string | null;
    repoint: boolean;
}
export function planInstall(o: {
    settings: Settings;
    wrapperPath: string;
    existingWrapper: string | null;
    node: string;
    script: string;
    quiet: boolean;
}): CapturePlan {
    const current = typeof o.settings.statusLine?.command === "string" ? o.settings.statusLine.command.trim() : "";
    const ours = current === o.wrapperPath || current === shellQuote(o.wrapperPath);
    const chain = ours ? (o.existingWrapper === null ? null : chainedFrom(o.existingWrapper)) : current || null;
    const statusLine = { ...(o.settings.statusLine ?? {}), type: "command", command: shellQuote(o.wrapperPath) };
    return { settings: ours ? o.settings : { ...o.settings, statusLine }, repoint: !ours, chain,
        wrapper: wrapperScript({ chain, quiet: o.quiet, node: o.node, script: o.script }) };
}
export function planRemove(o: {
    settings: Settings;
    wrapperPath: string;
    existingWrapper: string | null;
}): Settings | null {
    const current = o.settings.statusLine?.command?.trim() ?? "";
    if (current !== o.wrapperPath && current !== shellQuote(o.wrapperPath))
        return null;
    const chain = o.existingWrapper === null ? null : chainedFrom(o.existingWrapper);
    const { statusLine, ...rest } = o.settings;
    return chain ? { ...rest, statusLine: { ...statusLine, command: chain } } : rest;
}
function readSettings(file: string): Settings {
    if (!fs.existsSync(file))
        return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error(`${file} is not a JSON object`);
    return parsed as Settings;
}
const modeOf = (file: string) => fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
function writeAtomic(file: string, body: string, mode: number): void {
    const tmp = `${file}.earmark-${process.pid}`;
    fs.writeFileSync(tmp, body, { mode });
    fs.renameSync(tmp, file);
}
export interface CaptureEnv {
    home?: string;
    node?: string;
    script?: string;
    log?: (line: string) => void;
}
export function usageCapture(args: string[], env: CaptureEnv = {}): void {
    const home = env.home ?? os.homedir();
    const log = env.log ?? console.log;
    const flagAt = args.indexOf("--config-dir");
    const configArg = flagAt > 0 ? args[flagAt + 1] : undefined;
    if (flagAt > 0 && (!configArg || configArg.startsWith("--")))
        throw new Error("--config-dir needs a directory");
    if (flagAt > 0)
        args = [...args.slice(0, flagAt), ...args.slice(flagAt + 2)];
    const defaultDir = path.join(home, ".claude");
    const configDir = configArg ? path.resolve(configArg.replace(/^~(?=\/|$)/, home)) : defaultDir;
    const settingsPath = path.join(configDir, "settings.json");
    const suffix = configDir === defaultDir ? "" : "-" + path.basename(configDir).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "")
        + "-" + createHash("sha256").update(configDir).digest("hex").slice(0, 12);
    const wrapperPath = path.join(home, ".earmark", suffix ? WRAPPER_NAME.replace(/\.sh$/, `${suffix}.sh`) : WRAPPER_NAME);
    const script = env.script ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", CAPTURE);
    const node = env.node ?? process.execPath;
    const [action, ...flags] = args;
    const dryRun = flags.includes("--dry-run"), quiet = flags.includes("--quiet");
    const unknown = flags.filter(f => f !== "--dry-run" && f !== "--quiet");
    if (unknown.length)
        throw new Error(`unknown option ${unknown[0]}`);
    const settings = readSettings(settingsPath);
    const existingWrapper = fs.existsSync(wrapperPath) ? fs.readFileSync(wrapperPath, "utf8") : null;
    if (action === "status") {
        const current = settings.statusLine?.command ?? null;
        const ours = current === wrapperPath || current === shellQuote(wrapperPath);
        log(ours ? `installed: ${wrapperPath}` : current ? `not installed; status line is: ${current}` : "not installed; no status line");
        if (ours && existingWrapper)
            log(`chains: ${chainedFrom(existingWrapper) ?? "nothing (silent)"}`);
        return;
    }
    if (action === "install") {
        if (!fs.existsSync(script))
            throw new Error(`capture script missing: ${script}`);
        const plan = planInstall({ settings, wrapperPath, existingWrapper, node, script, quiet });
        log(`wrapper: ${wrapperPath}`);
        log(`chains: ${plan.chain ? `${plan.chain}${quiet ? " (muted by --quiet)" : ""}` : "nothing; prints nothing"}`);
        log(plan.repoint ? `settings: statusLine.command → ${wrapperPath}` : "settings: already points at the wrapper");
        if (dryRun) {
            log("dry run: nothing written");
            return;
        }
        fs.mkdirSync(path.dirname(wrapperPath), { recursive: true, mode: 0o700 });
        writeAtomic(wrapperPath, plan.wrapper, 0o700);
        if (plan.repoint) {
            fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
            if (fs.existsSync(settingsPath))
                fs.copyFileSync(settingsPath, `${settingsPath}.bak`);
            writeAtomic(settingsPath, JSON.stringify(plan.settings, null, 2) + "\n", modeOf(settingsPath));
        }
        log("installed. Claude usage shows on the Subscriptions page after this device's next Claude reply.");
        return;
    }
    if (action === "remove") {
        const next = planRemove({ settings, wrapperPath, existingWrapper });
        if (!next) {
            log("not installed: the status line does not point at the wrapper; nothing changed");
            return;
        }
        log(`settings: statusLine ${next.statusLine ? `→ ${next.statusLine.command}` : "removed (there was none before)"}`);
        if (dryRun) {
            log("dry run: nothing written");
            return;
        }
        fs.copyFileSync(settingsPath, `${settingsPath}.bak`);
        writeAtomic(settingsPath, JSON.stringify(next, null, 2) + "\n", modeOf(settingsPath));
        fs.rmSync(wrapperPath, { force: true });
        log("removed.");
        return;
    }
    throw new Error("usage: earmark usage-capture install [--quiet] [--dry-run] | remove [--dry-run] | status");
}
