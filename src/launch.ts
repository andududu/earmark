import { RESIDENT_BIND_EXECUTOR, writeResidentBindClaim } from "./resident-bind-claim.js";
import { randomUUID } from "node:crypto";
import { answerCloudMemoryNotNow, cloudMemoryDialog, cloudMemoryPolicy, deviceCloudMemoryPolicy, type ClaudeCloudMemory } from "./claude-cloud-memory.js";
import { assertGoogleSubscriptionConfiguration, googleLaunchError, googleMode, googleQuota, googleTrustDialog, googleTrustFolders } from "./antigravity-launch.js";
import { prepareIncognito, incognitoArguments, incognitoCodexUuid, incognitoStatusUuid, verifyPrivateCodex, INCOGNITO_EXECUTOR } from "./incognito.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { TmuxRuntime, transcriptFile, harnessArguments, harnessRoots, CLAUDE_ANY_MODE } from "./tmux-runtime.js";
import { antigravityTranscriptFile } from "./antigravity-wake.js";
import { sessionProcesses } from "./session-process.js";
import { panePressureLine, type panePressure } from "./pane-pressure.js";
import type { PaneReuse } from "./pane-reuse.js";
import { Readable } from "node:stream";
import { savedCodexModel } from "./codex-history.js";
import { COPY_TIMEOUT } from "./copy-archive.js";
import { importCodex, importClaude, releaseClaudeCopy, sweepClaudeCopies } from "./session-copy.js";
import { withinLocalFolder as withinFolder } from "./ignore.js";
import { redactConversationText } from "./conversation-normalize.js";
import { parseCleanupTarget, clearInactivePanes, type CleanupOptions, type CleanupPolicy, type InactiveKill } from "./inactive-kills.js";
import { KILL_CLAIM_PROTOCOL } from "./kill-claims.js";
import { KillJournal, type KillEntry } from "./kill-journal.js";
import { LaunchJournal, type JournalEntry, type LaunchProgress } from "./launch-journal.js";
import { fileURLToPath } from "node:url";
import { HANDOVER_EXECUTOR, ANTIGRAVITY_EXECUTOR, GOOGLE_AUTO_EXECUTOR, GOOGLE_REVIVE_EXECUTOR, MODEL_SLUG, RESIDENT_MOVE_REQUESTER, SYSTEM_PROMPT_ARGV_MAX, SYSTEM_PROMPT_EXECUTOR, SYSTEM_PROMPT_FILE_EXECUTOR, SYSTEM_PROMPT_FILE_SCRIPT, pastedPrompt, systemPromptArguments, systemPromptFileLaunch, systemPromptError, updateCheckArguments, feedbackArguments } from "./launch-defaults.js";
import { CONFIG_PATH } from "./config.js";
import { agentApprovalPolicy, approvalPolicyLines } from "./launch-policy.js";
import { HARNESS_BIN as HARNESS_BINS, compareVersions, findLoginBin, harnessFact, launchLookupError, harnessLabel, harnessBlocked, harnessTooOld, quotaNoticeApplies, quotaNoticeFamily, requiredVersion, resolveLoginBin, versionRefusal, type HarnessFact } from "./harness-versions.js";
const HARNESS_BIN: Record<string, string> = HARNESS_BINS;
import { turnIsPrompt, userTurnsSince } from "./launch-recovery.js";
import { answerKeep, autocompactDefaultDialog } from "./autocompact-keep.js";
const PLACEHOLDER = "exec /bin/sleep 60";
interface Launch {
    executor_version?: number;
    handover?: {
        harness: string;
        session_uuid: string;
        file?: string | null;
    };
    incognito?: boolean;
    system_prompt?: string | null;
    id: number;
    harness: string;
    cwd: string | null;
    prompt: string;
    model: string | null;
    reasoning_effort?: string | null;
    launch_mode?: string | null;
    resume_uuid?: string | null;
    agent_name?: string | null;
    no_prompt?: number;
    force_revive?: number;
    reuse_pane_json?: string | null;
    copy_source_uuid?: string | null;
    requested_by?: string | null;
    room?: string | null;
    room_key?: string | null;
    claim_token?: string | null;
}
const resolveBin = resolveLoginBin;
const savedTranscript = (harness: string, uuid: string, home?: string) => harness === "antigravity" ? antigravityTranscriptFile(uuid, home) : transcriptFile(harness, uuid, home);
export function resumeHome(harness: string, file: string, home = os.homedir()): string | null {
    const root = harnessRoots(harness, home).find(r => file.startsWith(r.root + path.sep));
    return !root || path.normalize(root.home) === path.join(home, harness === "codex" ? ".codex" : ".claude") ? null : root.home;
}
type ExecutorOptions = CleanupOptions & {
    runtime?: TmuxRuntime;
    fetch?: typeof fetch;
    resolveBin?: typeof resolveBin;
    sleep?: (ms: number) => Promise<void>;
    importCodex?: typeof importCodex;
    onPoll?: () => void;
    importClaude?: typeof importClaude;
    panePressure?: typeof panePressure;
    copyHome?: string;
    harnessHome?: string;
    journalDir?: string;
    residentBindDir?: string;
    standingDir?: string;
    killJournalDir?: string;
    harnessFact?: (bin: string) => HarnessFact;
    trustRoots?: string[];
    configPath?: string;
    bypassToolApprovals?: boolean;
    claudeCloudMemory?: ClaudeCloudMemory;
    machine?: string;
    userTurnsSince?: typeof userTurnsSince;
    refusalWatchMs?: number;
    startupRecheckMs?: number;
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function codexUpdateMenu(screen: string): {
    heading: string;
    selected: number;
} | null {
    const lines = screen.split("\n");
    const heading = lines.find(line => /Update available\s*[·!:]?\s*v?\d+\.\d+\.\d+\s*(?:→|->)\s*v?\d+\.\d+\.\d+/.test(line));
    if (!heading || /trust this folder|approve|permission|allow once|sign in|log in|reconnecting|esc to interrupt|esc to cancel/i.test(screen))
        return null;
    const choices = lines.flatMap(line => {
        const match = line.match(/^\s*([❯›>])?\s*(\d+)\.\s*(.*?)\s*$/);
        return match ? [{ selected: !!match[1], number: Number(match[2]), label: match[3] }] : [];
    });
    const labels = [["Update now", "Update now (runs `brew upgrade --cask codex`)"], ["Skip"], ["Skip until next version"]];
    if (choices.length !== 3 || choices.some((choice, i) => choice.number !== i + 1 || !labels[i].includes(choice.label)))
        return null;
    const selected = choices.filter(choice => choice.selected);
    return selected.length === 1 ? { heading, selected: selected[0].number } : null;
}
const FOLDER_TRUST = /trust this folder|trust the contents|Yes, I trust/i;
const CONFIRM_CHOICE = /yes|accept|proceed|trust and continue/i;
const NEVER_TRUSTED = new Set(["Library", ".ssh", ".gnupg", ".Trash"]);
export function trustableFolder(cwd: string, roots: string[]): boolean {
    let real: string;
    try {
        real = fs.realpathSync(cwd);
    }
    catch {
        return false;
    }
    return roots.some(root => {
        let base: string;
        try {
            base = fs.realpathSync(root);
        }
        catch {
            return false;
        }
        const rel = path.relative(base, real);
        return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !NEVER_TRUSTED.has(rel.split(path.sep)[0]);
    });
}
const SYSTEM_TOPS = new Set(["system", "usr", "bin", "sbin", "etc", "private", "var", "tmp", "dev", "opt", "cores", "library", "applications", "users", "home", "root", "network"]);
type RealPath = (p: string) => string;
export function configuredTrustRoots(raw: unknown, log: (line: string) => void = console.log, real: RealPath = fs.realpathSync.native): string[] {
    if (raw === undefined || raw === null)
        return [];
    if (!Array.isArray(raw)) {
        log("[launch] config launch.trustRoots is not a list; ignored");
        return [];
    }
    const roots: string[] = [];
    for (const entry of raw) {
        let resolved: string | null = null;
        if (typeof entry === "string" && path.isAbsolute(entry)) {
            try {
                resolved = real(entry);
            }
            catch {
                resolved = null;
            }
        }
        const parts = resolved && path.isAbsolute(resolved) ? resolved.split(path.sep).filter(Boolean) : [];
        if (parts.length < 2 || parts.includes("..") || SYSTEM_TOPS.has(parts[0].toLowerCase())) {
            log(`[launch] config launch.trustRoots entry ${JSON.stringify(entry)} skipped: ${resolved === null ? "it is not an existing absolute folder" : `its real path ${JSON.stringify(resolved)} must be at least two levels deep, outside system and home top folders`}`);
            continue;
        }
        roots.push(path.join(path.sep, ...parts));
    }
    return roots;
}
export function deviceTrustRoots(configPath: string = CONFIG_PATH, log: (line: string) => void = console.log, real?: RealPath): string[] {
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(configPath, "utf8"))?.launch?.trustRoots;
    }
    catch {
        raw = undefined;
    }
    return [os.homedir(), ...configuredTrustRoots(raw, log, real)];
}
function longContextResume(l: Launch, configPath = CONFIG_PATH): boolean {
    if (l.harness !== "codex" || !l.resume_uuid || l.copy_source_uuid || l.incognito)
        return false;
    try {
        const sessions = JSON.parse(fs.readFileSync(configPath, "utf8"))?.launch?.codexLongContextSessions;
        return Array.isArray(sessions) && sessions.includes(l.resume_uuid);
    }
    catch {
        return false;
    }
}
const trustRootsFor = (options: ExecutorOptions) => options.trustRoots ?? deviceTrustRoots(options.configPath);
function machineName(options: ExecutorOptions): string {
    if (options.machine)
        return options.machine;
    try {
        const name = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))?.machineName;
        if (typeof name === "string" && name)
            return name;
    }
    catch { }
    return os.hostname().replace(/\.local$/, "");
}
const paneDead = (ctx: Ctx, name: string) => ctx.tmux(["display-message", "-p", "-t", name, "#{pane_dead}"]) === "1";
export function screenSummary(capture: string, rows = 6, limit = 300): string {
    const shown = redactConversationText(capture).text.split("\n").map((row) => row.trim().replace(/\s+/g, " "))
        .filter((row) => /[^\s─━]/.test(row)).slice(-rows).map((row) => row.length > 120 ? row.slice(0, 119) + "…" : row);
    const text = shown.join(" \u23ce ");
    return text.length > limit ? "…" + text.slice(text.length - limit + 1) : text;
}
const FRAME_RULE = /^[─━]{20,}\s*$/;
export const NO_FRAME = "(no dialog or composer frame recognised)";
const FOOTER_MODE = new RegExp(`^\\s*(${CLAUDE_ANY_MODE}|\\? for shortcuts)(?=\\s|$)`, "u");
const FOOTER_COUNTS = /\b\d+ (?:shells?|monitors?|agents?)\b/g;
const DEAD_ROW = /^(?:Pane is dead\b.*|\[exited\])$/;
const DIALOGS: Array<[
    RegExp,
    string
]> = [
    [/unknown option|unrecognized option/i, "unsupported-option error"],
    [/trust this folder|trust the contents|Yes, I trust|Trust and continue/i, "folder-trust dialog"],
    [/bypass permissions mode/i, "bypass-permissions warning"],
    [/at high effort by default/i, "effort dialog"],
    [/Autocompact now defaults to/i, "autocompact-default question"],
    [/Update available|Update now/i, "update dialog"],
    [/sign in|log in|not logged in|login required/i, "login dialog"],
    [/resume|continue from|where you left off/i, "resume dialog"],
    [/allow once|approve|Do you want to (?:proceed|allow)|needs? permission/i, "permission dialog"],
];
export function screenFrame(capture: string, whole = false): string {
    if (cloudMemoryDialog(capture))
        return "cloud-memory startup question";
    const rows = capture.split("\n").map((row) => row.trimEnd());
    while (rows.length && !rows.at(-1))
        rows.pop();
    const rules = rows.flatMap((row, i) => FRAME_RULE.test(row) ? [i] : []);
    const composer = rules.length >= 2 ? composerFrame(rows, rules.at(-2)!, rules.at(-1)!) : null;
    if (composer)
        return composer;
    const last = rows.filter((row) => row.trim()).slice(-14).join("\n");
    return DIALOGS.find(([pattern]) => pattern.test(last))?.[1] ?? NO_FRAME;
}
function composerFrame(rows: string[], top: number, bottom: number): string | null {
    const box = rows.slice(top + 1, bottom);
    if (!box.length || !/^[❯›>]/.test(box[0]))
        return null;
    const text = box.join(" ").replace(/^\s*[❯›>]/, "").trim();
    const footer = rows.slice(bottom + 1).filter((row) => row.trim());
    const dead = footer.length && DEAD_ROW.test(footer.at(-1)!.trim()) ? footer.pop()!.trim() : null;
    if (footer.length > 3)
        return null;
    const out = [text ? `❯ (composer holds ${[...text].length} chars)` : "❯ (composer empty)"];
    if (footer.length) {
        const mode = FOOTER_MODE.exec(footer.at(-1)!);
        if (!mode)
            return null;
        if (footer.length > 1)
            out.push(`(${footer.length - 1} status row${footer.length > 2 ? "s" : ""})`);
        out.push([mode[1], ...(footer.at(-1)!.match(FOOTER_COUNTS) ?? [])].join(" · "));
    }
    if (dead)
        out.push(dead.startsWith("Pane is dead") ? "pane is dead" : "exited");
    return out.join(" ⏎ ");
}
const lastScreen = (ctx: Ctx, name: string, whole = false) => {
    try {
        return screenFrame(ctx.tmux(["capture-pane", "-p", "-S", "-100", "-t", name]), whole);
    }
    catch {
        return "(unreadable)";
    }
};
const blankStart = (l: Launch) => l.harness !== "antigravity" && !l.resume_uuid && !l.copy_source_uuid && !l.incognito;
async function acceptGoogleTrust(name: string, l: Launch, cwd: string, ctx: Ctx): Promise<boolean> {
    const { runtime, tmux, sleep } = ctx, folders = googleTrustFolders(cwd);
    let dialog = googleTrustDialog(runtime.screen(name), folders);
    for (let moves = 0; dialog && dialog.selected !== dialog.yes; moves++) {
        if (moves >= 2) {
            console.log(`[launch] #${l.id}: Antigravity folder-trust walk stopped: selection did not reach Yes`);
            return false;
        }
        const step = dialog.yes < dialog.selected ? -1 : 1;
        tmux(["send-keys", "-t", name, step < 0 ? "Up" : "Down"]);
        await sleep(300);
        const moved = googleTrustDialog(runtime.screen(name), folders);
        if (!moved || moved.yes !== dialog.yes || moved.selected !== dialog.selected + step) {
            console.log(`[launch] #${l.id}: Antigravity folder-trust walk stopped: the dialog changed unexpectedly after ${step < 0 ? "Up" : "Down"}; held`);
            return false;
        }
        dialog = moved;
    }
    const screen = runtime.screen(name), chosen = googleTrustDialog(screen, folders);
    if (!chosen || chosen.selected !== chosen.yes || runtime.screen(name) !== screen) {
        console.log(`[launch] #${l.id}: Antigravity folder-trust dialog not confirmed: Yes was not steadily selected; held`);
        return false;
    }
    tmux(["send-keys", "-t", name, "Enter"]);
    console.log(`[launch] #${l.id}: Antigravity folder-trust dialog answered Yes for the launch folder (inside the trust roots)`);
    return true;
}
async function settleStartup(name: string, l: Launch, cwd: string, ctx: Ctx): Promise<{
    idle: boolean;
    untrusted: boolean;
    roots: string[];
    memoryHeld?: boolean;
}> {
    const { runtime, tmux, sleep } = ctx, roots = trustRootsFor(ctx.options);
    const idle = () => runtime.idle(name, l.harness === "antigravity" ? l.harness : undefined);
    let untrusted = false, googleTrustSent = false, keepTries = 0, memoryTried = false;
    for (let attempt = 0; attempt < 12 && !idle(); attempt++) {
        const screen = runtime.screen(name);
        if (l.harness === "claude-code" && cloudMemoryDialog(screen)) {
            if (cloudMemoryPolicy(ctx.options.claudeCloudMemory) !== "not_now" || memoryTried) {
                console.log(`[launch] #${l.id}: cloud-memory startup question left for the person`);
                return { idle: false, untrusted, roots, memoryHeld: true };
            }
            memoryTried = true;
            const format = "#{pane_id}|#{pane_pid}|#{@earmark_launch}";
            let identity: string;
            try {
                identity = tmux(["display-message", "-p", "-t", name, format]);
            }
            catch {
                return { idle: false, untrusted, roots, memoryHeld: true };
            }
            const [id, pid, launch] = identity.split("|");
            if (id !== name || !/^[1-9]\d*$/.test(pid ?? "") || launch !== String(l.id))
                return { idle: false, untrusted, roots, memoryHeld: true };
            const result = await answerCloudMemoryNotNow({ read: () => runtime.screen(name),
                key: key => tmux(["send-keys", "-t", name, key]), sleep,
                same: () => !paneDead(ctx, name) && tmux(["display-message", "-p", "-t", name, format]) === identity }, screen);
            console.log(`[launch] #${l.id}: cloud-memory startup question: ${result} (policy not_now)`);
            if (result !== "closed")
                return { idle: false, untrusted, roots, memoryHeld: true };
            await sleep(1000);
            continue;
        }
        const googleTrust = l.harness === "antigravity" ? googleTrustDialog(screen, googleTrustFolders(cwd)) : null;
        const update = l.harness === "codex" ? codexUpdateMenu(screen) : null;
        const permissions = FOLDER_TRUST.test(screen) || /bypass permissions mode/i.test(screen) || googleTrust !== null;
        if (permissions && ctx.options.bypassToolApprovals !== true) {
            untrusted = true;
        }
        else if (l.harness === "antigravity") {
            if (googleTrust && !trustableFolder(cwd, roots)) {
                if (!untrusted)
                    console.log(`[launch] #${l.id}: Antigravity folder-trust dialog held: the folder is outside the trust roots`);
                untrusted = true;
            }
            else if (googleTrust && !googleTrustSent)
                googleTrustSent = await acceptGoogleTrust(name, l, cwd, ctx);
            else if (googleTrust)
                console.log(`[launch] #${l.id}: Antigravity folder-trust dialog still shown after one confirmation; held`);
        }
        else if (update) {
            let menu = update;
            while (menu.selected < 3) {
                const current = codexUpdateMenu(runtime.screen(name));
                if (!current || current.heading !== update.heading || current.selected !== menu.selected)
                    break;
                tmux(["send-keys", "-t", name, "Down"]);
                await sleep(300);
                const moved = codexUpdateMenu(runtime.screen(name));
                if (!moved || moved.heading !== update.heading || moved.selected !== menu.selected + 1)
                    break;
                menu = moved;
            }
            const chosenScreen = runtime.screen(name), chosen = codexUpdateMenu(chosenScreen);
            if (chosen?.heading === update.heading && chosen.selected === 3 && runtime.screen(name) === chosenScreen)
                tmux(["send-keys", "-t", name, "Enter"]);
        }
        else if (l.harness === "claude-code" && keepTries < 2 && autocompactDefaultDialog(screen)) {
            keepTries++;
            const r = await answerKeep({ read: () => runtime.screen(name), key: (k) => tmux(["send-keys", "-t", name, k]), sleep, same: () => !paneDead(ctx, name) }, screen);
            console.log(`[launch] #${l.id}: autocompact-default question: ${r.outcome} (${r.reason})`);
        }
        else if (/Use .+ at high effort by default\?/.test(screen) && /❯ Keep xhigh/.test(screen)) {
            tmux(["send-keys", "-t", name, "Enter"]);
        }
        else if (FOLDER_TRUST.test(screen) && !trustableFolder(cwd, roots)) {
            untrusted = true;
        }
        else if (FOLDER_TRUST.test(screen) || /bypass permissions mode/i.test(screen)) {
            let confirmed = false;
            for (let i = 0; i < 4; i++) {
                const selected = runtime.screen(name).split("\n").find((line) => /[❯›]/.test(line));
                if (selected && CONFIRM_CHOICE.test(selected)) {
                    confirmed = true;
                    break;
                }
                tmux(["send-keys", "-t", name, "Down"]);
                await sleep(300);
            }
            if (confirmed)
                tmux(["send-keys", "-t", name, "Enter"]);
        }
        await sleep(1000);
        if (paneDead(ctx, name))
            throw new Error(`harness exited on start — last screen: ${lastScreen(ctx, name, blankStart(l))}`);
    }
    if (idle()) {
        console.log(`[launch] #${l.id}: startup ready: idle composer (standard check)`);
        return { idle: true, untrusted, roots };
    }
    if (!untrusted && l.harness === "claude-code" && !resumedClaude(l) && !l.incognito && !l.no_prompt) {
        let previousIdle = false;
        for (let n = 1; n <= 4; n++) {
            await sleep(1000);
            if (paneDead(ctx, name))
                throw new Error(`harness exited on start — last screen: ${lastScreen(ctx, name)}`);
            const ready = idle();
            if (ready && previousIdle) {
                console.log(`[launch] #${l.id}: startup ready after ${n} fresh Claude re-checks: two idle reads`);
                return { idle: true, untrusted, roots };
            }
            previousIdle = ready;
        }
    }
    if (untrusted || !resumedClaude(l) || typeof runtime.resumeStartupReady !== "function") {
        console.log(`[launch] #${l.id}: startup not ready: ${untrusted ? "folder-trust question left for Owner" : "the composer never read idle"}`);
        return { idle: false, untrusted, roots };
    }
    return { idle: await recheckResumed(name, l, ctx), untrusted, roots };
}
async function settleJobStartup(name: string, l: Launch, cwd: string, ctx: Ctx, retried = false) {
    const job = l.requested_by?.startsWith("job:") === true;
    const format = "#{pane_id}|#{pane_pid}|#{@earmark_launch}";
    let identity: string | null = null;
    if (job && !retried)
        try {
            identity = ctx.tmux(["display-message", "-p", "-t", name, format]);
        }
        catch { }
    const startup = await settleStartup(name, l, cwd, ctx);
    if (!job || retried || startup.idle || !startup.memoryHeld || startup.untrusted || !identity)
        return startup;
    const [id, pid, launch] = identity.split("|");
    if (id !== name || !/^[1-9]\d*$/.test(pid ?? "") || launch !== String(l.id))
        return startup;
    const same = () => { try {
        return !paneDead(ctx, name) && ctx.tmux(["display-message", "-p", "-t", name, format]) === identity;
    }
    catch {
        return false;
    } };
    if (!same() || (!cloudMemoryDialog(ctx.runtime.screen(name)) && !ctx.runtime.idle(name)))
        return startup;
    ctx.mark?.({ startup_retry: true });
    console.log(`[launch] #${l.id}: job startup question retry 1 of 1 in the same pane; no task has been pasted`);
    await ctx.sleep(2000);
    if (!same() || (!cloudMemoryDialog(ctx.runtime.screen(name)) && !ctx.runtime.idle(name)))
        return startup;
    return settleStartup(name, l, cwd, ctx);
}
const resumedClaude = (l: Launch) => l.harness === "claude-code" && !l.incognito && Boolean(l.resume_uuid || l.copy_source_uuid);
const RECHECK_EVERY_MS = 2000;
async function recheckResumed(name: string, l: Launch, ctx: Ctx): Promise<boolean> {
    const { runtime, sleep } = ctx, until = Math.max(0, ctx.options.startupRecheckMs ?? 30000);
    let previous: string | null = null, reason = "the composer never read idle", reads = 0;
    for (let waited = 0; waited <= until && until > 0; waited += RECHECK_EVERY_MS) {
        if (reads++)
            await sleep(RECHECK_EVERY_MS);
        if (paneDead(ctx, name))
            throw new Error(`harness exited on start — last screen: ${lastScreen(ctx, name)}`);
        if (runtime.idle(name)) {
            console.log(`[launch] #${l.id}: startup ready after ${reads} re-check(s): idle composer (standard check)`);
            return true;
        }
        const check = runtime.resumeStartupReady(name);
        if (!check.ready) {
            previous = null;
            reason = check.reason;
            continue;
        }
        let screen: string;
        try {
            screen = runtime.screen(name);
        }
        catch {
            previous = null;
            reason = "unreadable screen";
            continue;
        }
        if (previous !== null && screen === previous) {
            console.log(`[launch] #${l.id}: startup ready after ${reads} re-check(s) (resumed conversation): ${check.reason}; the screen held still across two reads ${RECHECK_EVERY_MS / 1000} s apart`);
            return true;
        }
        previous = screen;
        reason = "ready once; the screen must hold still across a second read";
    }
    console.log(`[launch] #${l.id}: startup not ready after ${reads} re-check(s) over ${Math.round(until / 1000)} s (resumed conversation): ${reason}`);
    return false;
}
const squash = (s: string) => s.replace(/\s+/g, "");
export function newScreenLines(before: string, screen: string): string[] {
    const seen = new Map<string, number>();
    for (const line of before.split("\n"))
        seen.set(line.trimEnd(), (seen.get(line.trimEnd()) ?? 0) + 1);
    return screen.split("\n").filter(line => {
        const key = line.trimEnd(), left = seen.get(key) ?? 0;
        if (left > 0) {
            seen.set(key, left - 1);
            return false;
        }
        return true;
    });
}
type Refusal = (NonNullable<ReturnType<typeof harnessTooOld>> & {
    blocked?: undefined;
}) | {
    blocked: NonNullable<ReturnType<typeof harnessBlocked>>;
};
async function watchRefusal(name: string, prompt: string, before: string, ctx: Ctx, harness?: string, model?: string | null): Promise<Refusal | null> {
    const brief = squash(prompt), until = ctx.options.refusalWatchMs ?? 5000, ignored = new Set<string>();
    const renderedText = (s: string) => squash(s.replace(/[~*`]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, ""));
    const rendered = harness === "codex" ? renderedText(prompt) : brief;
    for (let waited = 0; waited < until; waited += 1000) {
        await ctx.sleep(1000);
        let screen: string;
        try {
            screen = ctx.tmux(["capture-pane", "-p", "-J", "-t", name]);
        }
        catch {
            return null;
        }
        const own = newScreenLines(before, screen).filter(line => {
            const text = line.replace(/^\s*[❯›>]\s*/, "");
            const t = squash(text);
            if (!t || brief.includes(t))
                return false;
            return rendered === brief || /^\s*■/u.test(line) || !rendered.includes(renderedText(text));
        });
        const refused = harnessTooOld(own.join("\n"));
        if (refused)
            return refused;
        const current = harness !== "claude-code" ? own : own.filter(line => {
            if (harnessBlocked(line)?.kind !== "quota" || quotaNoticeApplies(line, model) !== false)
                return true;
            if (!ignored.has(line)) {
                ignored.add(line);
                console.error(`[launch] ${name}: ignoring a ${quotaNoticeFamily(line)} limit notice after the first message; the process runs ${model}`);
            }
            return false;
        });
        const blocked = harnessBlocked(current.join("\n")) ?? (harness === "antigravity" ? googleQuota(own.join("\n")) : null);
        if (blocked)
            return { blocked };
    }
    return null;
}
async function submitPrompt(name: string, l: Launch, ctx: Ctx, opts: {
    alreadyPasted?: boolean;
    installed?: string | null;
} = {}): Promise<Record<string, unknown>> {
    const { runtime, tmux, sleep } = ctx, prompt = pastedPrompt(l);
    const freshGoogle = l.harness === "antigravity" && !opts.alreadyPasted && !l.resume_uuid &&
        !l.reuse_pane_json && !l.copy_source_uuid && !l.handover;
    let restore: (() => void) | null = null;
    let clipped = false, countedPaste = false;
    const requireVisible = freshGoogle ? () => { clipped = true; } : undefined;
    let before = "";
    try {
        if (!opts.alreadyPasted) {
            const sent = runtime.paste(name, prompt, `earmark-launch-${l.id}`);
            let held = false;
            for (let attempt = 0; attempt < 8 && !held; attempt++) {
                await sleep(500);
                if (restore) {
                    held = runtime.googleExpandedPasteMatches(name, l.id, prompt);
                    continue;
                }
                held = runtime.composerHoldsPaste(name, sent, l.harness, requireVisible);
                if (clipped) {
                    if (sent !== prompt || !(restore = runtime.growGoogleLaunch(name, l.id)))
                        break;
                }
                else if (!held && freshGoogle && sent === prompt) {
                    countedPaste = runtime.googleFirstPasteMatches(name, l.id, sent);
                    held = countedPaste;
                }
            }
            if (!held) {
                return { ok: false, tmux_target: runtime.target(name), tmux_pane_id: name, error: "Could not verify the whole prompt in the composer. The pane is open; inspect it before retrying." };
            }
        }
        ctx.mark?.({ pane: name, submitting: true });
        try {
            before = tmux(["capture-pane", "-p", "-J", "-t", name]);
        }
        catch { }
        if (l.harness === "antigravity") {
            const unchanged = restore ? runtime.googleExpandedPasteMatches(name, l.id, prompt)
                : countedPaste ? runtime.googleFirstPasteMatches(name, l.id, prompt)
                    : runtime.composerHoldsPaste(name, prompt, l.harness, requireVisible);
            if (!unchanged)
                return { ok: false, tmux_target: runtime.target(name), tmux_pane_id: name, error: "Google composer changed before submission; nothing was submitted." };
        }
        tmux(["send-keys", "-t", name, "Enter"]);
    }
    finally {
        restore?.();
    }
    const target = tmux(["display-message", "-p", "-t", name, "#{session_name}:#{window_index}.#{pane_index}"]);
    const refused = await watchRefusal(name, prompt, before, ctx, l.harness, l.model);
    if (refused?.blocked) {
        const machine = machineName(ctx.options), { kind, line } = refused.blocked;
        console.error(`[launch] #${l.id}: ${kind} — "${line.slice(0, 160)}" after the first message`);
        return { ok: false, tmux_target: target, tmux_pane_id: name,
            error: kind === "quota"
                ? `${harnessLabel(l.harness)} on ${machine} is out of quota; the pane shows "${line.slice(0, 200)}". The pane is open. Check /api/v1/ledger/subscription-usage/runbook and pick another device or harness.`
                : `${harnessLabel(l.harness)} on ${machine} is signed out; the pane shows "${line.slice(0, 200)}". The pane is open. Tell Resident; Owner decides on sign-ins.` };
    }
    if (refused) {
        const machine = machineName(ctx.options), installed = refused.installed ?? opts.installed ?? null;
        console.error(`[launch] #${l.id}: "${refused.line.slice(0, 160)}" after the first message`);
        if (!refused.self)
            return { ok: false, tmux_target: target, tmux_pane_id: name,
                error: `The agent stopped after its first message; the pane shows "${refused.line.slice(0, 200)}". If that is ${harnessLabel(l.harness)} itself, queue a harness update for ${machine}. The pane is open.` };
        return { ok: false, tmux_target: target, tmux_pane_id: name,
            error: versionRefusal(machine, l.harness, l.model ?? "its default model", installed, refused.min, "The agent stopped on its first message; its pane is open with the error."),
            harness_requirement: { harness: l.harness, model: l.model, min_version: refused.min, installed } };
    }
    console.log(`[launch] #${l.id}: started ${l.harness} in tmux ${target}`);
    return { ok: true, tmux_target: target, tmux_pane_id: name };
}
export const PANE_RETRY_DELAYS_MS = [10000, 20000, 40000, 60000];
const tmuxStderr = (error: unknown) => {
    const stderr = (error as {
        stderr?: unknown;
    } | null)?.stderr;
    return typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
};
export function transientPaneError(error: unknown): boolean {
    return /fork failed/i.test(tmuxStderr(error));
}
const paneErrorLine = (error: unknown) => tmuxStderr(error).split(/[\r\n]/).find(line => /fork failed/i.test(line))?.trim().slice(0, 160) || "fork failed";
let launching = false;
export async function runLaunchPass(hubUrl: string, token: string, options: ExecutorOptions = {}): Promise<void> {
    options = { ...options, claudeCloudMemory: options.claudeCloudMemory === undefined
            ? deviceCloudMemoryPolicy(options.configPath ?? CONFIG_PATH) : cloudMemoryPolicy(options.claudeCloudMemory) };
    if (options.bypassToolApprovals === undefined) {
        const policy = agentApprovalPolicy(options.configPath, { initialize: true });
        if (!policy.ready) {
            for (const line of approvalPolicyLines(policy))
                console.error("[launch] " + line);
            return;
        }
        options = { ...options, bypassToolApprovals: policy.bypassToolApprovals };
    }
    if (launching)
        return;
    launching = true;
    try {
        await launchPass(hubUrl, token, options);
    }
    finally {
        launching = false;
    }
}
async function launchPass(hubUrl: string, token: string, options: ExecutorOptions): Promise<void> {
    const runtime = options.runtime ?? new TmuxRuntime();
    const tmux = (args: string[]) => runtime.run(args);
    const sleep = options.sleep ?? pause;
    const request: typeof fetch = (url, init = {}) => (options.fetch ?? fetch)(url, { ...init, signal: init.signal ?? AbortSignal.timeout(10000) });
    const ctx: Ctx = { hubUrl, token, options, runtime, tmux, sleep, request };
    for (const entry of new LaunchJournal(options.journalDir).entries(hubUrl))
        await advance(entry, ctx);
    try {
        sweepClaudeCopies(runtime, options.copyHome);
    }
    catch (error) {
        console.error(`[copy] staging sweep failed: ${error instanceof Error ? error.message : error}`);
    }
    let rows: Launch[] = [], checks: HandoverCheck[] = [], protocol11 = false;
    try {
        const pending = (executor: number) => request(`${hubUrl}/api/v1/ledger/launches/pending?executor=${executor}`, {
            headers: { authorization: `Bearer ${token}`, "x-earmark-resident-bind": "1" },
        });
        const offered = async (executor: number) => { const r = await pending(executor); return { res: r, answer: r.ok ? await r.json() as unknown : null }; };
        
        let { res, answer } = await offered(HANDOVER_EXECUTOR);
        
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(SYSTEM_PROMPT_FILE_EXECUTOR));
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(GOOGLE_REVIVE_EXECUTOR));
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(GOOGLE_AUTO_EXECUTOR));
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(ANTIGRAVITY_EXECUTOR));
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(INCOGNITO_EXECUTOR));
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(SYSTEM_PROMPT_EXECUTOR));
        if (!(answer && !Array.isArray(answer)) && (res.ok || res.status === 400 || res.status === 404))
            ({ res, answer } = await offered(11));
        if (answer && !Array.isArray(answer) && (answer as {
            protocol?: unknown;
        }).protocol === 11 && Array.isArray((answer as {
            launches?: unknown;
        }).launches)) {
            rows = (answer as {
                launches: Launch[];
            }).launches;
            protocol11 = true;
            const pendingChecks = (answer as {
                checks?: HandoverCheck[];
            }).checks;
            if (Array.isArray(pendingChecks))
                checks = pendingChecks;
        }
        else if (Array.isArray(answer) && answer.length)
            rows = answer as Launch[];
        else if (res.ok || res.status === 400 || res.status === 404) {
            res = await pending(10);
            rows = res.ok ? (await res.json()) as Launch[] : [];
            if ((res.ok && !rows.length) || res.status === 400 || res.status === 404) {
                res = await pending(9);
                if (!res.ok)
                    return;
                rows = (await res.json()) as Launch[];
            }
            else if (!res.ok)
                return;
        }
        else
            return;
    }
    catch {
        return;
    }
    options.onPoll?.();
    for (const l of rows) {
        if (protocol11) {
            await offered(l, ctx);
            continue;
        }
        const body = await executeLaunch(l, ctx);
        try {
            const res = await request(`${hubUrl}/api/v1/ledger/launches/${l.id}/result`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok)
                throw new Error("report failed");
        }
        catch {
            console.error(`[launch] #${l.id}: could not report result`);
        }
    }
    for (const check of checks)
        await checkHandover(check, ctx);
}
type HandoverCheck = {
    id: number;
    harness: string;
    session_uuid: string;
    cwd: string;
    target_harness: string;
    model: string;
};
async function checkFolder(cwd: string, ctx: Ctx) {
    if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory())
        throw new Error("Invalid handover folder.");
    const res = await ctx.request(ctx.hubUrl + "/api/v1/ledger/collection-policy", { headers: { authorization: "Bearer " + ctx.token } });
    const policy = res.ok ? await res.json() as {
        ignored_folders: string[];
    } : null;
    const real = fs.realpathSync(cwd);
    if (!Array.isArray(policy?.ignored_folders) || policy.ignored_folders.some(folder => withinFolder(cwd, folder) || withinFolder(real, folder)))
        throw new Error("Cannot confirm handover folder privacy.");
}
async function checkHandover(check: HandoverCheck, ctx: Ctx) {
    const { options } = ctx;
    let ok = false, reason = "app";
    try {
        await checkFolder(check.cwd, ctx);
        const h = check.target_harness;
        if (!Object.hasOwn(HARNESS_BIN, h))
            throw new Error();
        const bin = (options.resolveBin ?? resolveBin)(HARNESS_BIN[h]);
        if (!bin)
            throw new Error();
        const version = (options.harnessFact ?? harnessFact)(bin).version;
        const required = requiredVersion(h, check.model);
        if (required && version && compareVersions(version, required.min_version) < 0)
            throw new Error();
        if (h === "antigravity") {
            assertGoogleSubscriptionConfiguration(options.harnessHome);
            if (version !== "1.5.16")
                throw new Error();
        }
        reason = "file";
        ok = !!(options.transcriptFile ?? savedTranscript)(check.harness, check.session_uuid, options.harnessHome);
    }
    catch { }
    try {
        await ctx.request(ctx.hubUrl + "/api/v1/ledger/agents/switch-model/" + check.id + "/check", {
            method: "POST", headers: { authorization: "Bearer " + ctx.token, "content-type": "application/json" },
            body: JSON.stringify({ session: check.session_uuid, ok, reason })
        });
    }
    catch { }
}
type Ctx = {
    hubUrl: string;
    token: string;
    options: ExecutorOptions;
    runtime: TmuxRuntime;
    tmux: (args: string[]) => string;
    sleep: (ms: number) => Promise<void>;
    request: typeof fetch;
    mark?: (progress: LaunchProgress) => void;
};
async function offered(l: Launch, ctx: Ctx): Promise<void> {
    const journal = new LaunchJournal(ctx.options.journalDir);
    if (typeof l.claim_token !== "string") {
        console.error(`[launch] #${l.id}: an offer without a claim token was not acted on`);
        return;
    }
    const existing = journal.get(ctx.hubUrl, l.id);
    if (existing && existing.phase !== "received") {
        console.error(`[launch] #${l.id}: already in progress here; the new offer was not acted on`);
        return;
    }
    if (l.handover) {
        const h = l.handover;
        h.file = (ctx.options.transcriptFile ?? savedTranscript)(h.harness, h.session_uuid, ctx.options.harnessHome);
        if (h.file)
            l.prompt += "\n\nPrevious local transcript (look up missing details here): " + JSON.stringify(h.file);
    }
    let entry: JournalEntry;
    try {
        entry = journal.write({ hub: ctx.hubUrl, launchId: l.id, claimToken: l.claim_token, phase: "received", row: { ...l } });
    }
    catch (e) {
        console.error(`[launch] #${l.id}: could not journal the offer, so it was not acknowledged: ${e instanceof Error ? e.message.slice(0, 160) : e}`);
        return;
    }
    await advance(entry, ctx);
}
const base = (e: JournalEntry) => ({ hub: e.hub, launchId: e.launchId, claimToken: e.claimToken, row: e.row });
async function advance(entry: JournalEntry, ctx: Ctx): Promise<void> {
    const journal = new LaunchJournal(ctx.options.journalDir);
    const post = (url: string, body: unknown) => ctx.request(`${ctx.hubUrl}${url}`, { method: "POST",
        headers: { authorization: `Bearer ${ctx.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const id = entry.launchId;
    try {
        let e = entry;
        if (e.phase === "received") {
            let res: Response | null = null;
            try {
                res = await post(`/api/v1/ledger/launches/${id}/receipt`, { claim_token: e.claimToken });
            }
            catch { }
            if (!res)
                return;
            if ([400, 404, 409].includes(res.status)) {
                journal.remove(id);
                console.error(`[launch] #${id}: the hub withdrew this offer; nothing was done`);
                return;
            }
            if (!res.ok)
                return;
            e = journal.write({ ...base(e), phase: "acknowledged" });
        }
        if (e.phase === "acknowledged") {
            try {
                e = journal.write({ ...base(e), phase: "executing" });
            }
            catch (error) {
                return await finish(e, { ok: false, error: `Could not journal the launch before starting it; nothing was done. ${error instanceof Error ? error.message.slice(0, 200) : ""}`.trim() }, ctx);
            }
            const mark = (progress: LaunchProgress) => { e = journal.write({ ...base(e), phase: "executing", progress: { ...e.progress, ...progress } }); };
            return await finish(e, await executeLaunch(e.row as unknown as Launch, { ...ctx, mark }), ctx);
        }
        if (e.phase === "executing") {
            const mark = (progress: LaunchProgress) => { e = journal.write({ ...base(e), phase: "executing", progress: { ...e.progress, ...progress } }); };
            return await finish(e, await recovered(e, { ...ctx, mark }), ctx);
        }
        if (e.phase === "reporting" && e.report)
            return await finish(e, e.report, ctx);
    }
    catch (error) {
        console.error(`[launch] #${id}: journal step deferred: ${error instanceof Error ? error.message.slice(0, 160) : error}`);
    }
}
async function finish(e: JournalEntry, report: Record<string, unknown>, ctx: Ctx): Promise<void> {
    const journal = new LaunchJournal(ctx.options.journalDir);
    try {
        journal.write({ ...base(e), phase: "reporting", report });
    }
    catch { }
    let res: Response | null = null;
    try {
        res = await ctx.request(`${ctx.hubUrl}/api/v1/ledger/launches/${e.launchId}/result`, { method: "POST",
            headers: { authorization: `Bearer ${ctx.token}`, "content-type": "application/json" }, body: JSON.stringify({ ...report, claim_token: e.claimToken }) });
    }
    catch { }
    if (res && (res.ok || [400, 404, 409].includes(res.status))) {
        if (!res.ok)
            console.error(`[launch] #${e.launchId}: the hub refused this result (${res.status})`);
        journal.remove(e.launchId);
    }
    else
        console.error(`[launch] #${e.launchId}: could not report result; kept for the next pass`);
}
async function recovered(e: JournalEntry, ctx: Ctx): Promise<Record<string, unknown>> {
    let text = "";
    try {
        text = ctx.runtime.run(["list-panes", "-a", "-F", "#{pane_id}|#{@earmark_launch}|#{pane_dead}|#{pane_start_command}"]);
    }
    catch (error) {
        if (!/no server running|error connecting to .*No such file or directory/i.test(String(error)))
            throw new Error("Tmux inventory unavailable");
    }
    const pane = text.split("\n").map(line => line.split("|")).find(([id, launch]) => /^%\d+$/.test(id ?? "") && launch === String(e.launchId));
    const target = (id: string) => { try {
        return ctx.runtime.target(id);
    }
    catch {
        return id;
    } };
    if (pane && pane.slice(3).join("|").replace(/^"|"$/g, "") === PLACEHOLDER)
        return { ok: false, recovery: "interrupted", tmux_target: target(pane[0]), tmux_pane_id: pane[0],
            error: "The device restarted before the harness started in this pane; no agent was started and nothing was retried." };
    if (pane && pane[2] !== "1") {
        let delivered: Record<string, unknown> | null = null;
        try {
            delivered = await redeliver(e, pane[0], ctx);
        }
        catch (error) {
            console.error(`[launch] #${e.launchId}: recovery left the pane alone: ${error instanceof Error ? error.message.slice(0, 160) : error}`);
        }
        return delivered ?? { ok: true, recovery: "unconfirmed", tmux_target: target(pane[0]), tmux_pane_id: pane[0],
            error: "The device restarted during startup. This pane is tagged for the launch, but whether its harness started and its prompt was submitted is unconfirmed; inspect it before acting. Nothing was retyped." };
    }
    if (pane)
        return { ok: false, recovery: "interrupted", tmux_target: target(pane[0]), tmux_pane_id: pane[0],
            error: "The device restarted during startup and the harness has since exited; the pane is kept for inspection. Nothing was retried." };
    return { ok: false, recovery: "interrupted",
        error: "The device restarted during the launch and no pane for it exists; nothing was retried. A copied conversation's fork may already be saved on this device." };
}
async function redeliver(e: JournalEntry, id: string, ctx: Ctx): Promise<Record<string, unknown> | null> {
    const l = e.row as unknown as Launch, { runtime, sleep } = ctx;
    if (l.incognito || l.harness === "antigravity" || e.progress?.submitting)
        return null;
    const pane = runtime.panes(true).find(p => p.id === id && p.launch_id === e.launchId && !p.dead);
    if (!pane || !Number.isSafeInteger(pane.created_at) || pane.created_at <= 0)
        return null;
    const cwd = l.cwd?.replace(/^~(?=$|\/)/, os.homedir()) ?? os.homedir();
    let real = cwd;
    try {
        real = fs.realpathSync(cwd);
    }
    catch { }
    const turns = () => (ctx.options.userTurnsSince ?? userTurnsSince)(l.harness, [...new Set([cwd, real])], pane.created_at, undefined, l.resume_uuid ?? null);
    const launched = (how: string, result: Record<string, unknown> = { ok: true, tmux_target: runtime.target(id), tmux_pane_id: id }) => {
        try {
            runtime.closeOnExit(id);
        }
        catch { }
        console.log(`[launch] #${e.launchId}: after a restart, ${how}`);
        return { ...result, recovered_after_restart: how };
    };
    if (l.no_prompt)
        return (await settleStartup(id, l, cwd, ctx)).idle ? launched("started without a prompt") : null;
    const prompt = pastedPrompt(l);
    const before = turns();
    if (!before)
        return null;
    if (before.some(t => turnIsPrompt(t, prompt)))
        return launched("found the prompt already submitted");
    if (before.length)
        return null;
    if (e.progress?.startup_retry && cloudMemoryDialog(runtime.screen(id)))
        return null;
    const startup = await settleJobStartup(id, l, cwd, ctx, e.progress?.startup_retry === true);
    const pasted = !startup.idle && [prompt, prompt.replace(/\s*\n\s*/g, " ")].some(text => runtime.composerHoldsPaste(id, text));
    if (!startup.idle && !pasted)
        return null;
    if (startup.idle) {
        await sleep(1000);
        if (!runtime.idle(id) || !runtime.idle(id, l.harness))
            return null;
    }
    if (turns()?.length !== 0)
        return null;
    const result = await submitPrompt(id, l, ctx, { alreadyPasted: pasted });
    return result.ok ? launched(pasted ? "submitted the prompt the old process had pasted" : "delivered the prompt once", result) : result;
}
async function executeLaunch(l: Launch, ctx: Ctx): Promise<Record<string, unknown>> {
    const { hubUrl, token, options, runtime, tmux, sleep, request } = ctx;
    let paneId: string | null = null;
    let claudeFork: string | null = null;
    const copyHome = options.copyHome ?? os.homedir();
    try {
        if (l.executor_version === RESIDENT_BIND_EXECUTOR) {
            if (l.requested_by !== "resident:primary" || !l.claim_token)
                throw new Error("Invalid private resident launch.");
            writeResidentBindClaim(l.id, l.claim_token, hubUrl, options.residentBindDir);
        }
        if (l.model && !MODEL_SLUG.test(l.model))
            throw new Error("Invalid model name; no agent was launched.");
        if (l.system_prompt && systemPromptError(l.system_prompt))
            throw new Error("Invalid standing instructions; no agent was launched.");
        
        if (!Object.hasOwn(HARNESS_BIN, l.harness))
            throw new Error("Unsupported launch harness; no agent was launched.");
        if (l.harness === "antigravity") {
            const refusal = googleLaunchError(l);
            if (refusal)
                throw new Error(refusal);
            assertGoogleSubscriptionConfiguration(options.harnessHome);
        }
        const found = options.resolveBin ? { path: options.resolveBin(HARNESS_BIN[l.harness]) } : findLoginBin(HARNESS_BIN[l.harness]);
        if (found.spawnError)
            throw new Error(launchLookupError(HARNESS_BIN[l.harness], found.spawnError));
        const bin = found.path;
        if (!bin)
            throw new Error(`${HARNESS_BIN[l.harness]} not found on this machine's PATH`);
        if (l.harness === "antigravity" && (options.harnessFact ?? harnessFact)(bin).version !== "1.5.16")
            throw new Error("Google launches currently require verified Antigravity CLI 1.5.16; no agent was launched.");
        const required = requiredVersion(l.harness, l.model);
        const installed = required ? (options.harnessFact ?? ((b: string) => harnessFact(b)))(bin).version : null;
        if (required && installed && compareVersions(installed, required.min_version) < 0)
            return { ok: false, error: versionRefusal(machineName(options), l.harness, l.model!, installed, required.min_version),
                harness_requirement: { harness: l.harness, model: l.model, min_version: required.min_version, installed } };
        const cwd = l.cwd?.replace(/^~(?=$|\/)/, os.homedir()) ?? os.homedir();
        if (l.incognito)
            prepareIncognito(cwd);
        if (!fs.statSync(cwd).isDirectory())
            throw new Error("The recorded folder is not a directory");
        if (l.handover) {
            await checkFolder(cwd, ctx);
            const h = l.handover;
            if (!h.file || (options.transcriptFile ?? savedTranscript)(h.harness, h.session_uuid, options.harnessHome) !== h.file)
                throw new Error("Original transcript unavailable. No new agent started.");
            if (runtime.panes(true).some(p => !p.dead && p.session_uuid === h.session_uuid) ||
                (options.sessionProcesses ?? sessionProcesses)(h.harness, h.session_uuid, h.file).length)
                throw new Error("The original session is still running. No new agent started.");
        }
        if (l.copy_source_uuid) {
            const policyResponse = await request(`${hubUrl}/api/v1/ledger/collection-policy`, { headers: { authorization: `Bearer ${token}` } });
            if (!policyResponse.ok)
                throw new Error("Could not check the destination's excluded folders.");
            const policy = await policyResponse.json() as {
                ignored_folders: string[];
            };
            if (!Array.isArray(policy.ignored_folders) || policy.ignored_folders.some((folder) => withinFolder(cwd, folder) || withinFolder(fs.realpathSync(cwd), folder)))
                throw new Error("The destination folder is excluded from Earmark.");
            const res = await request(`${hubUrl}/api/v1/ledger/session-copies/${l.id}/history`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(COPY_TIMEOUT) });
            if (!res.ok || !res.body)
                throw new Error("The conversation snapshot is unavailable; no new agent was launched.");
            console.log(`[copy] #${l.id}: downloading and staging saved history`);
            if (l.harness === "claude-code") {
                const staged = await (options.importClaude ?? importClaude)(Readable.fromWeb(res.body as any), l.copy_source_uuid, cwd, bin, l.id, process.env, copyHome);
                claudeFork = staged.uuid;
                const imported = await request(`${hubUrl}/api/v1/ledger/session-copies/${l.id}/imported`, { method: "POST",
                    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ uuid: staged.uuid, event_count: staged.eventCount, history_until: staged.until }) });
                if (!imported.ok)
                    throw new Error("Could not register the copied conversation; no agent was launched.");
                console.log(`[copy] #${l.id}: saved history staged for a native fork with a new identity`);
            }
            else {
                const fork = await (options.importCodex ?? importCodex)(Readable.fromWeb(res.body as any), l.copy_source_uuid, l.agent_name!, cwd, bin);
                const imported = await request(`${hubUrl}/api/v1/ledger/session-copies/${l.id}/imported`, { method: "POST",
                    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ uuid: fork.uuid, event_count: fork.eventCount }) });
                if (!imported.ok)
                    throw new Error("Could not register the copied conversation. Its saved fork is on this device, but no agent was launched.");
                l.resume_uuid = fork.uuid;
                console.log(`[copy] #${l.id}: native fork saved with a new identity`);
            }
        }
        let configHome: string | null = null;
        let savedModel: string | null = null;
        if (l.resume_uuid && !claudeFork) {
            const file = (options.transcriptFile ?? savedTranscript)(l.harness, l.resume_uuid, options.harnessHome);
            if (!file)
                throw new Error("The saved harness session is missing on this device; no replacement conversation was created.");
            configHome = resumeHome(l.harness, file, options.harnessHome);
            if (l.harness === "codex" && l.model == null && !l.copy_source_uuid && !l.incognito) {
                const home = configHome ?? path.join(options.harnessHome ?? os.homedir(), ".codex");
                savedModel = savedCodexModel(home, l.resume_uuid, file);
            }
            if (!l.force_revive && runtime.panes().some((p) => p.harness === l.harness && p.session_uuid === l.resume_uuid && !p.dead))
                throw new Error("This agent already has a live Earmark pane.");
            if (!l.force_revive && (options.sessionProcesses ?? sessionProcesses)(l.harness, l.resume_uuid, file).length)
                throw new Error("The saved session is already running. Close it before reviving.");
        }
        const privateUuid = l.incognito && l.harness === "claude-code" ? randomUUID() : null;
        const privateSince = Date.now();
        if (l.incognito && l.harness === "codex")
            verifyPrivateCodex(bin);
        const longContext = longContextResume(l, options.configPath);
        const standing = standingInstructions(l, options.standingDir);
        let pane: ReturnType<TmuxRuntime["create"]>;
        const createPane = () => runtime.create({ id: l.id, name: l.agent_name || path.basename(cwd) || l.harness,
            cwd, harness: l.harness, google_mode: l.harness === "antigravity" ? googleMode(l.launch_mode) : undefined, session_uuid: privateUuid ?? claudeFork ?? l.resume_uuid, heartbeat: !l.no_prompt && l.requested_by !== "resident:primary" && l.requested_by !== RESIDENT_MOVE_REQUESTER, agent_name: l.agent_name,
            config_home: l.resume_uuid && !claudeFork ? configHome : undefined,
            resident: l.requested_by === "resident:primary",
            reuse: l.reuse_pane_json ? JSON.parse(l.reuse_pane_json) as PaneReuse : null,
            room: l.room || l.room_key ? { name: String(l.room ?? ""), key: String(l.room_key ?? "") } : null }, standing.argv([bin, ...harnessArguments(l.harness, claudeFork ? l.copy_source_uuid! : l.resume_uuid ?? null, l.model, l.reasoning_effort, claudeFork, l.launch_mode, longContext, savedModel, options.bypassToolApprovals)], [...updateCheckArguments(l.harness, l.requested_by === "resident:primary"), ...(!l.incognito ? feedbackArguments(l.harness) : []),
            ...(l.incognito ? incognitoArguments(l.harness, privateUuid ?? undefined) : [])]));
        for (let attempt = 0;; attempt++) {
            try {
                pane = createPane();
                break;
            }
            catch (error) {
                if (!transientPaneError(error)) {
                    standing.discard();
                    throw error;
                }
                const delay = PANE_RETRY_DELAYS_MS[attempt];
                const line = paneErrorLine(error);
                const pressure = panePressureLine(ctx.options.panePressure);
                if (delay == null || l.reuse_pane_json) {
                    standing.discard();
                    throw new Error(`tmux: ${line} (${await pressure})`);
                }
                await Promise.all([sleep(delay), pressure.then(counts => {
                        console.error(`[launch] #${l.id}: tmux could not start the pane (${line}; ${counts}); retry ${attempt + 1} of ${PANE_RETRY_DELAYS_MS.length} in ${delay / 1000}s`);
                    })]);
            }
        }
        paneId = pane.id;
        const name = pane.id;
        ctx.mark?.({ pane: name });
        await sleep(6000);
        if (paneDead(ctx, name))
            throw new Error(`harness exited on start — last screen: ${lastScreen(ctx, name, blankStart(l))}`);
        runtime.closeOnExit(name);
        if (l.no_prompt) {
            let incognitoTarget;
            if (l.incognito) {
                const startup = await settleStartup(name, l, cwd, ctx);
                if (!startup.idle)
                    throw Error("Private startup needs attention; nothing was typed.");
                let uuid: string | null = privateUuid;
                if (!uuid)
                    uuid = incognitoCodexUuid(cwd, privateSince);
                if (!uuid && l.harness === "codex") {
                    if (!runtime.idle(name, "codex"))
                        throw Error("Private Codex startup needs attention.");
                    runtime.paste(name, "/status", `earmark-private-status-${l.id}`);
                    await sleep(500);
                    if (!runtime.composerHoldsPaste(name, "/status"))
                        throw Error("Private native status command was not ready.");
                    tmux(["send-keys", "-t", name, "Enter"]);
                    for (let attempt = 0; !uuid && attempt < 16; attempt++) {
                        await sleep(500);
                        uuid = incognitoStatusUuid(runtime.screen(name), cwd);
                    }
                }
                if (!uuid)
                    throw Error("Private native session identity could not be established.");
                runtime.run(["set-option", "-p", "-t", name, "@earmark_uuid", uuid]);
                const p = runtime.panes(true).find(p => p.id === name && p.session_uuid === uuid);
                if (!p)
                    throw Error("Private native pane changed during startup.");
                incognitoTarget = { pane: p.id, session: p.session, window: p.window, session_uuid: uuid, harness: p.harness, pid: p.pid, cwd };
            }
            return { ok: true, tmux_target: runtime.target(name), tmux_pane_id: name, ...(incognitoTarget ? { incognito_target: incognitoTarget } : {}) };
        }
        const startup = await settleJobStartup(name, l, cwd, ctx);
        if (!startup.idle) {
            return { ok: false, tmux_target: runtime.target(name), tmux_pane_id: name, error: startup.memoryHeld
                    ? "The harness needs attention before it can accept a prompt. The pane is open; attach to decide the cloud-memory startup question. Nothing was pasted."
                    : startup.untrusted
                        ? options.bypassToolApprovals !== true
                            ? "The harness asks for a trust or permission decision. Attach to decide; nothing was typed. Tool approval bypass is off."
                            : `The harness asks whether to trust ${cwd}, which is outside the folders Earmark answers for (inside ${startup.roots.join(", ")}). Attach to decide; nothing was typed. A folder the device's config lists under launch.trustRoots is answered for.`
                        : `The harness needs attention before it can accept a prompt. The pane is open; attach to finish startup. Last screen: ${lastScreen(ctx, name)}` };
        }
        return await submitPrompt(name, l, ctx, { installed });
    }
    catch (e) {
        try {
            if (paneId && !l.reuse_pane_json)
                runtime.kill(paneId);
        }
        catch {
        }
        if (claudeFork)
            try {
                releaseClaudeCopy(copyHome, l.id);
            }
            catch (error) {
                console.error(`[copy] #${l.id}: could not remove the placed transcript: ${error instanceof Error ? error.message : error}`);
            }
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[launch] #${l.id} failed: ${msg}`);
        return { ok: false, error: msg.slice(0, 500) };
    }
}
interface Kill {
    id: number;
    session_uuid: string;
    tmux_target: string | null;
    cwd: string | null;
    harness: string;
    tmux_pane_id?: string | null;
    cleanup_request_id?: string | null;
    cleanup_target_json?: string | null;
    claim_token?: string | null;
}
type KillContext = {
    hubUrl: string;
    options: ExecutorOptions;
    runtime: TmuxRuntime;
    request: typeof fetch;
    headers: Record<string, string>;
};
let killing = false;
export async function runKillPass(hubUrl: string, token: string, options: ExecutorOptions = {}): Promise<void> {
    if (killing)
        return;
    killing = true;
    const runtime = options.runtime ?? new TmuxRuntime();
    const request: typeof fetch = (url, init = {}) => (options.fetch ?? fetch)(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30000) });
    const headers = { "x-earmark-resident-retirement": "1", authorization: `Bearer ${token}`, "content-type": "application/json" };
    const ctx: KillContext = { hubUrl, options, runtime, request, headers };
    const journal = new KillJournal(options.killJournalDir);
    try {
        for (const entry of journal.entries(hubUrl))
            await advanceKill(entry, ctx);
        let jobs: Kill[] = [], offers = false;
        for (const executor of [KILL_CLAIM_PROTOCOL, 4, 3, 2]) {
            const res = await request(`${hubUrl}/api/v1/ledger/kills/pending?modes=completed&executor=${executor}`, {
                headers, signal: AbortSignal.timeout(60000),
            });
            if (!res.ok) {
                if (res.status === 400 || res.status === 404)
                    continue;
                return;
            }
            const answer: unknown = await res.json();
            if (executor === KILL_CLAIM_PROTOCOL) {
                if (answer && typeof answer === "object" && !Array.isArray(answer) &&
                    (answer as {
                        protocol?: unknown;
                    }).protocol === KILL_CLAIM_PROTOCOL && Array.isArray((answer as {
                    kills?: unknown;
                }).kills)) {
                    jobs = (answer as {
                        kills: Kill[];
                    }).kills;
                    offers = true;
                    break;
                }
                if (Array.isArray(answer) && answer.length === 0)
                    continue;
                return;
            }
            if (!Array.isArray(answer))
                return;
            jobs = answer as Kill[];
            if (jobs.length)
                break;
        }
        for (const k of jobs) {
            if (offers) {
                if (!Number.isSafeInteger(k?.id) || k.id <= 0 || typeof k.claim_token !== "string" || !/^[0-9a-f]{32}$/.test(k.claim_token)) {
                    console.error("[kill] malformed offer; nothing was done");
                    continue;
                }
                const existing = journal.entries(hubUrl).find(e => e.killId === k.id);
                if (existing && existing.phase !== "received")
                    continue;
                try {
                    const entry = journal.write({ hub: hubUrl, killId: k.id, claimToken: k.claim_token, phase: "received", row: { ...k } });
                    await advanceKill(entry, ctx);
                }
                catch (e) {
                    console.error(`[kill] #${k.id}: could not journal offer; nothing was acknowledged`);
                }
            }
            else {
                if (k.claim_token)
                    continue;
                const result = await executeKill(k, ctx, false);
                const report = await request(`${hubUrl}/api/v1/ledger/kills/${k.id}/result`, { method: "POST", headers, body: JSON.stringify(result) });
                if (!report.ok)
                    console.error(`[kill] #${k.id}: could not report result`);
            }
        }
    }
    catch (e) {
        console.error("[kill]", e instanceof Error ? e.message.slice(0, 180) : "device unavailable");
    }
    finally {
        killing = false;
    }
}
async function executeKill(k: Kill, ctx: KillContext, offered: boolean): Promise<Record<string, unknown>> {
    const { runtime, request, hubUrl, headers, options } = ctx;
    try {
        if (k.cleanup_request_id) {
            const cleanup = parseCleanupTarget(k.cleanup_target_json);
            const retirementQuery = cleanup && cleanup !== "invalid" && cleanup.resident_move_id ? `?cleanup_id=${k.id}` : "";
            const policyUrl = (k as unknown as InactiveKill).cleanup_mode === "completed"
                ? `${hubUrl}/api/v1/ledger/kills/${k.id}/completed-policy` : `${hubUrl}/api/v1/ledger/collection-policy${retirementQuery}`;
            return { ...await clearInactivePanes(runtime, k as unknown as InactiveKill, async () => {
                    const policy = await request(policyUrl, { headers });
                    if (!policy.ok)
                        throw new Error("Cleanup policy unavailable");
                    return await policy.json() as CleanupPolicy;
                }, options) };
        }
        const panes = runtime.panes(offered).filter((p) => p.session_uuid === k.session_uuid && p.harness === k.harness);
        const pane = k.tmux_pane_id ? panes.find((p) => p.id === k.tmux_pane_id) : panes.length === 1 ? panes[0] : undefined;
        if (pane) {
            if (offered) {
                const current = runtime.panes(true).find(p => p.id === pane.id);
                if (!current || current.session_uuid !== k.session_uuid || current.harness !== k.harness || current.pid !== pane.pid || current.dead !== pane.dead)
                    throw new Error("The original pane identity changed; no stop was executed.");
            }
            runtime.kill(pane.id);
        }
        else {
            if (offered && k.tmux_pane_id)
                throw new Error("The original pane no longer matches this session; no stop was executed.");
            const file = (options.transcriptFile ?? transcriptFile)(k.harness, k.session_uuid);
            const processes = options.sessionProcesses ?? sessionProcesses;
            const pids = processes(k.harness, k.session_uuid, file);
            if (pids.length !== 1)
                throw new Error("Could not identify one live agent for this saved session. Attach and exit manually.");
            if (offered) {
                const current = processes(k.harness, k.session_uuid, file);
                if (current.length !== 1 || current[0] !== pids[0])
                    throw new Error("The original session process changed; no stop was executed.");
            }
            process.kill(pids[0], "SIGTERM");
        }
        return { ok: true };
    }
    catch (e) {
        return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) };
    }
}
const killBase = (e: KillEntry) => ({ hub: e.hub, killId: e.killId, claimToken: e.claimToken, row: e.row });
async function advanceKill(entry: KillEntry, ctx: KillContext): Promise<void> {
    const journal = new KillJournal(ctx.options.killJournalDir);
    const post = (route: string, body: unknown) => ctx.request(`${ctx.hubUrl}/api/v1/ledger/kills/${entry.killId}/${route}`, {
        method: "POST", headers: ctx.headers, body: JSON.stringify({ ...body as object, claim_token: entry.claimToken }),
    });
    try {
        let e = entry;
        if (e.phase === "received" || e.phase === "acknowledged") {
            const res = await post("receipt", {});
            if ([400, 404, 409].includes(res.status)) {
                journal.remove(e.hub, e.killId);
                return;
            }
            if (!res.ok)
                return;
            e = journal.write({ ...killBase(e), phase: "acknowledged" });
            e = journal.write({ ...killBase(e), phase: "executing" });
            if (!journal.beginExecution(e))
                return;
            const report = await executeKill(e.row as unknown as Kill, ctx, true);
            e = journal.write({ ...killBase(e), phase: "reporting", report });
        }
        else if (e.phase === "executing") {
            e = journal.write({ ...killBase(e), phase: "reporting", report: { ok: false, recovery: "interrupted",
                    error: "The device restarted during this stop. Its outcome is unknown; no stop was repeated." } });
        }
        if (e.phase === "reporting" && e.report) {
            const res = await post("result", e.report);
            if (res.ok || [400, 404, 409].includes(res.status))
                journal.remove(e.hub, e.killId);
        }
    }
    catch (error) {
        console.error(`[kill] #${entry.killId}: delivery deferred: ${error instanceof Error ? error.message.slice(0, 160) : error}`);
    }
}
export function standingInstructions(l: {
    id: number;
    harness: string;
    system_prompt?: string | null;
}, dir = path.join(os.homedir(), ".earmark-private", "launch-instructions"), now = Date.now(), nonce: string = randomUUID()): {
    argv: (head: string[], tail: string[]) => string[];
    file: string | null;
    discard: () => void;
} {
    const text = l.system_prompt;
    if (!text || text.length <= SYSTEM_PROMPT_ARGV_MAX)
        return { argv: (head, tail) => [...head, ...systemPromptArguments(l.harness, text), ...tail], file: null, discard: () => { } };
    const { flag, token } = systemPromptFileLaunch(l.harness, text);
    if (Buffer.byteLength(token, "utf8") > 120000)
        throw new Error("Standing instructions are too large for one harness argument; no agent was launched.");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const folder = fs.lstatSync(dir);
    if (!folder.isDirectory() || (process.getuid && folder.uid !== process.getuid()))
        throw new Error("The standing-instructions folder is not a private folder of this user; no agent was launched.");
    fs.chmodSync(dir, 0o700);
    let preserved = 0;
    for (const name of fs.readdirSync(dir)) {
        const stale = path.join(dir, name);
        try {
            const stat = fs.lstatSync(stale);
            if (!/^[1-9]\d*-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.txt$/.test(name) ||
                !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
                preserved++;
                continue;
            }
            if (now - stat.mtimeMs > 3600000)
                fs.unlinkSync(stale);
        }
        catch { }
    }
    if (preserved)
        console.warn(`[launch] instruction cleanup preserved ${preserved} unrecognized entries`);
    const file = path.join(dir, `${l.id}-${nonce}.txt`);
    fs.writeFileSync(file, token, { flag: "wx", mode: 0o600 });
    console.log(`[launch] #${l.id}: standing instructions (${text.length} characters) go to the harness from a private file, not the pane command`);
    return { argv: (head, tail) => ["/bin/sh", "-c", SYSTEM_PROMPT_FILE_SCRIPT, "earmark-standing", file, ...head, ...tail, ...flag], file,
        discard: () => { try {
            fs.rmSync(file, { force: true });
        }
        catch { } } };
}
