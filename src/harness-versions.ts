import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { findBin, inspectionEnvironment } from "./bin.js";
import os from "node:os";
import path from "node:path";
export const HARNESSES = ["claude-code", "codex"] as const;
export type Harness = typeof HARNESSES[number];
export type Install = "native" | "brew" | "brew-formula" | "npm" | "unknown";
export type HarnessFact = {
    version: string | null;
    path: string | null;
    install: Install;
};
export type Requirement = {
    harness: string;
    model: string;
    min_version: string;
    source: string;
};
const SEMVER = /(\d+)\.(\d+)\.(\d+)/;
export function parseVersion(text: string | null | undefined): string | null {
    const m = SEMVER.exec(text ?? "");
    return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : null;
}
export function compareVersions(a: string, b: string): number {
    const x = SEMVER.exec(a), y = SEMVER.exec(b);
    if (!x || !y)
        return 0;
    for (let i = 1; i <= 3; i++)
        if (Number(x[i]) !== Number(y[i]))
            return Number(x[i]) - Number(y[i]);
    return 0;
}
export const baseModel = (model: string) => model.replace(/\[[^\]]*\]$/, "").trim().toLowerCase();
export const KNOWN_REQUIREMENTS: readonly Requirement[] = [
    { harness: "claude-code", model: "claude-opus-5-6", min_version: "2.1.354",
        source: "First supported release https://github.com/anthropics/claude-code/releases/tag/v2.1.354" },
    { harness: "claude-code", model: "claude-opus-5-5", min_version: "2.1.280",
        source: "Configured compatibility requirement for this build" },
];
export function requiredVersion(harness: string, model: string | null | undefined, extra: readonly Requirement[] = []): Requirement | null {
    if (!model)
        return null;
    const wanted = baseModel(model);
    let best: Requirement | null = null;
    for (const r of [...KNOWN_REQUIREMENTS, ...extra])
        if (r.harness === harness && baseModel(r.model) === wanted && parseVersion(r.min_version) &&
            (!best || compareVersions(r.min_version, best.min_version) > 0))
            best = r;
    return best;
}
const LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity CLI" };
export const harnessLabel = (harness: string) => LABEL[harness] ?? harness;
export function versionRefusal(machine: string, harness: string, model: string, installed: string | null, min: string, outcome = "No agent was started."): string {
    return `${harnessLabel(harness)}${installed ? ` ${installed}` : ""} on ${machine} is too old for ${model}; it needs ${min} or newer. ` +
        `Queue a harness update for ${machine} (device task "harness-update", harness ${harness}), then launch again. ${outcome}`;
}
export function harnessTooOld(screen: string): {
    installed: string | null;
    min: string;
    self: boolean;
    line: string;
} | null {
    const claude = /Claude Code (\S+) does not support this model; version (\S+) or newer is required/.exec(screen);
    if (claude && parseVersion(claude[2]))
        return { installed: parseVersion(claude[1]), min: parseVersion(claude[2])!, self: true, line: claude[0] };
    const generic = /[^\n]{0,120}\bversion v?(\d+\.\d+\.\d+)\S* or newer is required\b/i.exec(screen);
    return generic ? { installed: null, min: parseVersion(generic[1])!, self: false, line: generic[0].trim().replace(/^[^\p{L}\p{N}]+/u, "") } : null;
}
export function harnessBlocked(screen: string): {
    kind: "quota" | "login";
    line: string;
} | null {
    const tidy = (l: string) => l.trim().replace(/^[^\p{L}\p{N}]+/u, "").slice(0, 240);
    for (const line of screen.split("\n")) {
        if (/\bYou[’']ve hit your (?:(?:usage|weekly|session|5-hour|Fable|Opus|Sonnet|Haiku) )?limit\b|\busage limit reached\b|\b(?:5-hour|weekly|session|Opus|Fable|Sonnet|Haiku) limit reached\b|\brate limit reached\b/i.test(line))
            return { kind: "quota", line: tidy(line) };
        if (/Please run \/login\b|\bNot logged in\b|\bnot signed in\b|\bPlease (?:(?:log|sign) out and )?(?:sign|log) ?in again\b/i.test(line))
            return { kind: "login", line: tidy(line) };
    }
    return null;
}
export function installMethod(real: string): {
    install: Install;
    name: string | null;
} {
    if (/\/\.local\/share\/claude\/versions\/[^/]+$/.test(real))
        return { install: "native", name: null };
    const cask = /\/Caskroom\/([^/]+)\//.exec(real);
    if (cask)
        return { install: "brew", name: cask[1] };
    const formula = /\/Cellar\/([^/]+)\//.exec(real);
    if (formula)
        return { install: "brew-formula", name: formula[1] };
    const npm = /\/node_modules\/(@anthropic-ai\/claude-code|@openai\/codex)\//.exec(real);
    if (npm)
        return { install: "npm", name: npm[1] };
    return { install: "unknown", name: null };
}
const factCache = new Map<string, {
    at: number;
    key: string;
    fact: HarnessFact;
}>();
const FACT_TTL_MS = 10 * 60000;
export function harnessFact(bin: string | null, run: (bin: string) => string = defaultVersion, now = Date.now()): HarnessFact {
    if (!bin)
        return { version: null, path: null, install: "unknown" };
    let real = bin, key = bin;
    try {
        real = fs.realpathSync(bin);
        key = `${real}:${fs.statSync(real).mtimeMs}`;
    }
    catch { }
    const cached = factCache.get(bin);
    if (cached && cached.key === key && now - cached.at < FACT_TTL_MS)
        return cached.fact;
    let version: string | null = null;
    try {
        version = parseVersion(run(bin));
    }
    catch {
        version = null;
    }
    const fact = { version, path: real, install: installMethod(real).install };
    factCache.set(bin, { at: now, key, fact });
    return fact;
}
export const TRANSIENT_SPAWN_CODES = new Set(["EAGAIN", "ENOMEM", "EMFILE", "ENFILE"]);
export const SPAWN_RETRY_DELAYS_MS = [500, 1000, 2000];
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function findLoginBin(name: string, run: typeof execFileSync = execFileSync, wait: (ms: number) => void = pause, delays: readonly number[] = SPAWN_RETRY_DELAYS_MS): {
    path: string | null;
    spawnError?: string;
} {
    for (let attempt = 0;; attempt++) {
        try {
            const p = String(run("zsh", ["-lc", `command -v ${name}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))
                .trim().split("\n").pop();
            return { path: p && p.startsWith("/") ? p : null };
        }
        catch (error) {
            const e = error as NodeJS.ErrnoException & {
                syscall?: string;
            };
            const spawnFailed = typeof e.syscall === "string" && e.syscall.startsWith("spawn") && !!e.code;
            if (!spawnFailed)
                return { path: null };
            if (TRANSIENT_SPAWN_CODES.has(e.code!) && attempt < delays.length) {
                wait(delays[attempt]);
                continue;
            }
            return { path: null, spawnError: e.code! };
        }
    }
}
export function launchLookupError(bin: string, code: string): string {
    return TRANSIENT_SPAWN_CODES.has(code)
        ? `Could not start a login shell to find ${bin} (${code}); this machine may be out of processes or memory. No agent was launched.`
        : `Could not start a login shell to find ${bin} (${code}). No agent was launched.`;
}
export function resolveLoginBin(name: string): string | null {
    return findLoginBin(name, execFileSync, pause, []).path;
}
export const HARNESS_BIN: Record<Harness | "antigravity", string> = { "claude-code": "claude", codex: "codex", antigravity: "agy" };
let reported: {
    at: number;
    permission: string;
    facts: Record<string, HarnessFact>;
} | null = null;
export function localHarnessFacts(now = Date.now(), resolve: (name: string) => string | null = findBin, allowed: (h: Harness) => boolean = () => false): Record<string, HarnessFact> {
    const permission = HARNESSES.map(h => allowed(h)).join(",");
    if (reported && reported.permission === permission && now - reported.at < FACT_TTL_MS)
        return reported.facts;
    const facts = Object.fromEntries(HARNESSES.map(h => {
        const bin = resolve(HARNESS_BIN[h]);
        return [h, allowed(h) ? harnessFact(bin, undefined, now) : { version: null, path: bin, install: "unknown" as Install }];
    }));
    reported = { at: now, permission, facts };
    return facts;
}
export const forgetLocalHarnessFacts = () => { reported = null; };
function defaultVersion(bin: string): string {
    return execFileSync(bin, ["--version"], { cwd: os.tmpdir(), env: inspectionEnvironment(bin), encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
}
export function harnessUpdateCommand(harness: string, bin: string, real: string, find: (name: string) => string | null): string[] | null {
    const how = installMethod(real);
    if (how.install === "native" && harness === "claude-code")
        return [bin, "update"];
    if (how.install === "brew" || how.install === "brew-formula") {
        const prefix = real.slice(0, real.search(/\/(?:Caskroom|Cellar)\//));
        const brew = fs.existsSync(path.join(prefix, "bin", "brew")) ? path.join(prefix, "bin", "brew") : find("brew");
        if (!brew || !how.name)
            return null;
        return how.install === "brew" ? [brew, "upgrade", "--cask", how.name] : [brew, "upgrade", how.name];
    }
    if (how.install === "npm") {
        const npm = find("npm");
        return npm && how.name ? [npm, "install", "-g", `${how.name}@latest`] : null;
    }
    return null;
}
const MODEL_FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;
export type ModelFamily = typeof MODEL_FAMILIES[number];
const isFamily = (word: string): word is ModelFamily => (MODEL_FAMILIES as readonly string[]).includes(word.toLowerCase());
export function quotaNoticeFamily(notice: string): ModelFamily | null {
    const word = /\bYou[’']ve hit your ([A-Za-z]+) limit\b/i.exec(notice)?.[1] ?? /\b([A-Za-z]+) limit reached\b/i.exec(notice)?.[1];
    return word && isFamily(word) ? word.toLowerCase() as ModelFamily : null;
}
export function modelFamily(model: string | null | undefined): ModelFamily | null {
    if (!model)
        return null;
    const m = /^claude-(?:\d+(?:[-.]\d+)*-)?([a-z]+)(?:-[A-Za-z0-9._-]*)?(?:\[1m\])?$/i.exec(model.trim()) ?? /^([a-z]+)(?:\[1m\])?$/i.exec(model.trim());
    return m && isFamily(m[1]) ? m[1].toLowerCase() as ModelFamily : null;
}
export function quotaNoticeApplies(notice: string, model: string | null | undefined): boolean | "unknown" {
    const scoped = quotaNoticeFamily(notice);
    if (!scoped)
        return true;
    const running = modelFamily(model);
    if (!running)
        return "unknown";
    return running === scoped;
}
export function claudeModelArg(args: string | string[]): string | null {
    const argv = Array.isArray(args) ? args : args.trim().split(/\s+/);
    const prompt = argv.findIndex(a => /^--(?:append-)?system-prompt(?:-file)?(?:=|$)/.test(a));
    const at = argv.flatMap((a, i) => a === "--model" || a.startsWith("--model=") ? [i] : []);
    if (at.length !== 1 || (prompt >= 0 && prompt < at[0]))
        return null;
    const value = argv[at[0]] === "--model" ? argv[at[0] + 1] : argv[at[0]].slice("--model=".length);
    return value && /^[A-Za-z0-9._:/-]+(?:\[1m\])?$/.test(value) ? value : null;
}
const staleLogged = new Map<string, string>();
export function runningModelFor(screen: string, pane: string, read: () => string | null | undefined): string | null | undefined {
    const quota = currentHarnessQuota(screen), scoped = quota ? quotaNoticeFamily(quota) : null;
    if (!quota || !scoped) {
        staleLogged.delete(pane);
        return undefined;
    }
    let running: string | null;
    try {
        running = read() ?? null;
    }
    catch {
        running = null;
    }
    const applies = quotaNoticeApplies(quota, running);
    if (applies !== false) {
        if (applies === "unknown" && staleLogged.get(pane) !== `unknown|${quota}`) {
            staleLogged.set(pane, `unknown|${quota}`);
            console.error(`earmark: provider limit ${pane}: a ${scoped} limit notice holds the pane; its process's model is ${running ? `"${running}" (family unknown)` : "unreadable or not set (no --model)"}, so it is treated as current`);
        }
        else if (applies === true)
            staleLogged.delete(pane);
        return running;
    }
    const key = `stale|${quota}|${running}`;
    if (staleLogged.get(pane) !== key) {
        if (staleLogged.size > 500)
            staleLogged.clear();
        staleLogged.set(pane, key);
        console.error(`earmark: provider limit ${pane}: ignoring a ${scoped} limit notice; the pane's process runs ${running} ` +
            `(${modelFamily(running)} family), so the notice is history and does not hold input ("${quota.slice(0, 160)}")`);
    }
    return running;
}
export function currentModelLimitDialog(screen: string): {
    notice: string;
    family: ModelFamily;
} | null {
    const rows = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(-40);
    let last = -1;
    for (let i = 0; i < rows.length; i++)
        if (/^\s*(?:[■⎿]\s*)?You[’']ve hit your [A-Za-z]+ limit\b/i.test(rows[i]))
            last = i;
    if (last < 0)
        return null;
    const family = quotaNoticeFamily(rows[last]);
    if (!family)
        return null;
    const after = rows.slice(last + 1);
    const question = after.findIndex(r => /^\s*What do you want to do\?\s*$/i.test(r));
    if (question < 0 || after.slice(0, question).some(r => r.trim()))
        return null;
    if (!after.slice(question + 1).some(r => /^\s*❯\s*\d+\.\s+\S/.test(r)))
        return null;
    if (after.slice(question + 1).some(r => r.trim() && !/^\s*(?:❯\s*)?\d+\.\s+\S|^\s*(?:Enter to confirm|Esc to cancel)/i.test(r)))
        return null;
    return { notice: rows[last].trim().replace(/^[■⎿]\s*/, ""), family };
}
export function currentCodexSignInLost(screen: string): string | null {
    const rows = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(-40);
    let last = -1;
    for (let i = 0; i < rows.length; i++)
        if (/^\s*■\s*Your access token could not be refreshed\b/.test(rows[i]))
            last = i;
    if (last < 0)
        return null;
    const after = rows.slice(last + 1);
    if (/esc to interrupt|enter select|enter confirm|esc to cancel|allow once|approval required|trust this folder/i.test(after.join("\n")))
        return null;
    let box = -1;
    for (let i = after.length - 1; i >= 0; i--)
        if (/^\s*[›❯](?:\s|$)/.test(after[i])) {
            box = i;
            break;
        }
    if (after.slice(0, box < 0 ? after.length : box).some(r => /^\s*[›❯•⏺■]\s/.test(r)))
        return null;
    const end = after.findIndex(r => !r.trim() || /^\s*[›❯•⏺■]/.test(r));
    const text = [rows[last], ...after.slice(0, end < 0 ? after.length : end)]
        .slice(0, 6).map(r => r.trim()).join(" ").replace(/^■\s*/, "").replace(/\s+/g, " ");
    return /signed in to another account|logged out/.test(text) ? text.slice(0, 240) : null;
}
export function currentHarnessQuota(screen: string, model?: string | null): string | null {
    const rows = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(-40);
    let last = -1;
    for (let i = 0; i < rows.length; i++) {
        if (/^\s*(?:[■⎿]\s*)?(?:API Error:\s*)?(?:You[’']ve hit your |Claude usage limit reached|(?:Usage|Rate|Weekly|Session|Opus|Fable|Sonnet|Haiku|5-hour) limit reached)/i.test(rows[i]) && harnessBlocked(rows[i])?.kind === "quota")
            last = i;
    }
    if (last < 0)
        return null;
    if (model !== undefined && quotaNoticeApplies(rows[last], model) === false)
        return null;
    if (/Approaching rate limits|enter select|enter confirm|esc to interrupt|esc to cancel|usage credits|extra usage|allow once|approval required|trust this folder|Please run \/login|not logged in|reconnecting/i.test(rows.slice(last).join("\n")))
        return null;
    const after = rows.slice(last + 1);
    let box = -1;
    for (let i = after.length - 1; i >= 0; i--)
        if (/^\s*[›❯](?:\s|$)/.test(after[i])) {
            box = i;
            break;
        }
    if (after.slice(0, box < 0 ? after.length : box).some(r => /^\s*[›❯•⏺]\s|Heads up,|^[✻✶✽✢·] .+ for /i.test(r)))
        return null;
    return [rows[last].trim(), ...after.slice(0, 3).filter(r => /^\s*(?:resets|try again at|try again in|\d{1,2}:\d{2})\b/i.test(r)).map(r => r.trim())].join(" ");
}
