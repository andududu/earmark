import { harnessProfileHome } from "./harness-profile.js";
import { execFile, spawn } from "node:child_process";
import { may } from "./outbound.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBin, inspectionEnvironment } from "./bin.js";
import type { NoteCode, Provider, SubscriptionReport, ReportWindow } from "./subscription-usage.js";
import { claudeLoginFacts, codexLoginFacts, codexPeriodEndFor, type LoginFiles } from "./login-facts.js";
import { providerReset } from "./provider-limit.js";
import { GOOGLE_SUBSCRIPTION_SETTINGS, googleSubscriptionEnvironment } from "./antigravity-launch.js";
const EXEC_TIMEOUT_MS = 6000;
const EXEC_MAX_BYTES = 64 * 1024;
const IDENTITY_TTL_MS = 10 * 60000;
const ROLLOUT_WINDOW_MS = 2 * 86400000;
const ROLLOUT_FILES = 6;
const ROLLOUT_TAIL_BYTES = 256 * 1024;
const COLLECT_DEADLINE_MS = 20000;
const POST_DEADLINE_MS = 15000;
const HELPER_DEADLINE_MS = 10000;
const HELPER_LINE_MAX = 256 * 1024;
export const HELPER_METHODS = ["initialize", "initialized", "account/read", "account/rateLimits/read"] as const;
const CAPTURE_MAX_AGE_MS = 7 * 86400000;
export type LaneEpochs = Partial<Record<Provider, number>>;
const UNSTAMPED = { declared_epoch: null } as const;
export type EpochRead = {
    sentAt: number;
    receivedAt: number;
    epochs: LaneEpochs;
};
export const EPOCH_READS_KEPT = 1100;
const CLOCK_STEP_TOLERANCE_MS = 1000;
export type EpochMemory = {
    reads: Array<EpochRead & {
        sentMono: number;
    }>;
    ambiguousThrough: number;
};
export function rememberEpochRead(memory: EpochMemory, read: EpochRead & {
    sentMono: number;
}): void {
    const last = memory.reads[memory.reads.length - 1];
    if (last && (read.sentMono - last.sentMono) - (read.sentAt - last.sentAt) > CLOCK_STEP_TOLERANCE_MS) {
        memory.ambiguousThrough = Math.max(memory.ambiguousThrough, last.sentAt + (read.sentMono - last.sentMono));
        memory.reads.length = 0;
    }
    memory.reads.push(read);
    if (memory.reads.length > EPOCH_READS_KEPT)
        memory.reads.splice(0, memory.reads.length - EPOCH_READS_KEPT);
}
export function bracketedEpoch(reads: readonly EpochRead[], provider: Provider, measuredAt: number, ambiguousThrough = -Infinity): number | undefined {
    if (!Number.isFinite(measuredAt) || measuredAt <= ambiguousThrough)
        return undefined;
    let before: EpochRead | undefined, after: EpochRead | undefined;
    for (const r of reads) {
        if (r.receivedAt <= measuredAt && (!before || r.receivedAt > before.receivedAt))
            before = r;
        if (r.sentAt >= measuredAt && (!after || r.sentAt < after.sentAt))
            after = r;
    }
    const e = before?.epochs[provider];
    return e !== undefined && after?.epochs[provider] === e ? e : undefined;
}
export interface ObserverEnv {
    antigravityUsage?: boolean;
    claudeStatus?: boolean;
    codexStatus?: boolean;
    now: () => number;
    run: (file: string, args: string[]) => Promise<{
        code: number;
        stdout: string;
        stderr: string;
    }>;
    readText: (file: string) => string | undefined;
    codexTails: () => string[];
    claudeCaptureFile: string | null;
    claudeConfigDir?: string;
    laneEpochs: LaneEpochs;
    epochReads?: readonly EpochRead[];
    epochAmbiguousThrough?: number;
    monotonic?: () => number;
    findBinImpl: (name: string) => string | null;
    startHelper: ((file: string, args: string[]) => HelperProcess | null) | null;
    fetchImpl: typeof fetch;
    loginFiles?: LoginFiles | null;
    accountLabels?: ((r: SubscriptionReport) => Pick<SubscriptionReport, "account_label" | "agent_account_label" | "agent_account_alias">) | null;
}
export function cliEnv(file: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return inspectionEnvironment(file, env);
}
export function realExec(file: string, args: string[]): Promise<{
    code: number;
    stdout: string;
    stderr: string;
}> {
    return new Promise((resolve) => {
        const child = execFile(file, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BYTES, killSignal: "SIGKILL", encoding: "utf8",
            windowsHide: true, env: cliEnv(file) }, (err, stdout, stderr) => {
            resolve({
                code: err ? (!err.killed && !err.signal && typeof err.code === "number" && err.code > 0 ? err.code : -1) : 0,
                stdout: String(stdout ?? ""),
                stderr: String(stderr ?? ""),
            });
        });
        child.stdin?.end();
    });
}
function realCodexTails(codexHome: string, now: number): string[] {
    const root = path.join(codexHome, "sessions");
    const found: Array<{
        file: string;
        at: number;
    }> = [];
    const list = (dir: string) => {
        try {
            return fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return [];
        }
    };
    for (const year of list(root))
        if (year.isDirectory())
            for (const month of list(path.join(root, year.name)))
                if (month.isDirectory())
                    for (const day of list(path.join(root, year.name, month.name)))
                        if (day.isDirectory()) {
                            const dir = path.join(root, year.name, month.name, day.name);
                            for (const f of list(dir)) {
                                if (!f.isFile() || !f.name.endsWith(".jsonl"))
                                    continue;
                                try {
                                    const st = fs.statSync(path.join(dir, f.name));
                                    if (now - st.mtimeMs <= ROLLOUT_WINDOW_MS)
                                        found.push({ file: path.join(dir, f.name), at: st.mtimeMs });
                                }
                                catch {
                                }
                            }
                        }
    found.sort((a, b) => b.at - a.at);
    const tails: string[] = [];
    for (const { file } of found.slice(0, ROLLOUT_FILES)) {
        try {
            const fd = fs.openSync(file, "r");
            try {
                const size = fs.statSync(file).size;
                const length = Math.min(size, ROLLOUT_TAIL_BYTES);
                const buf = Buffer.alloc(length);
                fs.readSync(fd, buf, 0, length, size - length);
                tails.push(buf.toString("utf8"));
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
        }
    }
    return tails;
}
export interface HelperProcess {
    write(line: string): void;
    onLine(handler: (line: string) => void): void;
    kill(): void;
}
function realHelper(file: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): HelperProcess | null {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...cliEnv(file), ...extraEnv } });
    child.on("error", () => undefined);
    child.stdin.on("error", () => undefined);
    let killed = false;
    let buffer = "";
    return {
        write(line) {
            try {
                child.stdin.write(line + "\n");
            }
            catch {
            }
        },
        onLine(handler) {
            child.stdout.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => {
                buffer += chunk;
                if (buffer.length > HELPER_LINE_MAX) {
                    buffer = "";
                    return;
                }
                for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
                    const line = buffer.slice(0, end);
                    buffer = buffer.slice(end + 1);
                    handler(line);
                }
            });
        },
        kill() {
            if (killed)
                return;
            killed = true;
            try {
                child.stdin.end();
            }
            catch {
            }
            try {
                child.kill("SIGKILL");
            }
            catch {
            }
        },
    };
}
export function codexHelperForHome(codexHome: string): (file: string, args: string[]) => HelperProcess | null {
    return (file, args) => realHelper(file, args, { CODEX_HOME: codexHome });
}
export function defaultEnv(overrides: Partial<ObserverEnv> = {}, options: {
    skipCodexTails?: boolean;
} = {}): ObserverEnv {
    const codexHome = harnessProfileHome("codex");
    const capture = process.env.EARMARK_CLAUDE_USAGE_FILE
        ?? (overrides.claudeCaptureFile === undefined ? path.join(os.homedir(), ".earmark", "claude-usage.json") : overrides.claudeCaptureFile);
    return {
        antigravityUsage: false,
        claudeStatus: false, codexStatus: false,
        now: () => Date.now(),
        run: realExec,
        readText: (file) => {
            try {
                const st = fs.statSync(file);
                if (!st.isFile() || st.size > EXEC_MAX_BYTES)
                    return undefined;
                return fs.readFileSync(file, "utf8");
            }
            catch {
                return undefined;
            }
        },
        codexTails: () => options.skipCodexTails ? [] : realCodexTails(codexHome, Date.now()),
        claudeCaptureFile: capture,
        claudeConfigDir: harnessProfileHome("claude-code"),
        laneEpochs: {},
        findBinImpl: findBin,
        startHelper: process.env.EARMARK_CODEX_ACCOUNT_HELPER === "1" ? realHelper : null,
        fetchImpl: fetch,
        ...overrides,
    };
}
const identityCache = new Map<Provider, {
    at: number;
    value: CodexIdentity;
}>();
let claudeCache: {
    at: number;
    profile: string | undefined;
    epoch: number | undefined;
    facts: boolean;
    negative: boolean;
    value: ClaudeIdentity;
} | undefined;
interface ClaudeIdentity {
    login_expires_at?: string | null;
    auth_mode: SubscriptionReport["auth_mode"];
    alias: string | null;
    scope: string | null;
    plan: string | null;
    note_code: NoteCode | null;
}
const alias = (v: unknown): string | null => typeof v === "string" && v.trim() !== "" && v.length <= 320 && !/[\r\n\t]/.test(v) ? v.trim() : null;
function unknownClaude(note_code: NoteCode): ClaudeIdentity {
    return { auth_mode: "unknown", alias: null, scope: null, plan: null, note_code };
}
function claudeExpiry(value: unknown): string | null {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))
        return null;
    const at = Date.parse(value);
    if (!Number.isFinite(at))
        return null;
    const iso = new Date(at).toISOString();
    return iso === value || iso === value.replace("Z", ".000Z") ? iso : null;
}
export function parseClaudeAuthStatus(code: number, stdout: string, profile?: string, facts = false): ClaudeIdentity {
    if (code !== 0 && code !== 1)
        return unknownClaude(code === 127 ? "cli_unavailable" : "cli_rejected");
    let j: any;
    try {
        j = JSON.parse(stdout);
    }
    catch {
        return unknownClaude(code === 1 ? "cli_rejected" : "parse_failed");
    }
    if (!j || typeof j !== "object" || Array.isArray(j) || typeof j.loggedIn !== "boolean")
        return unknownClaude("parse_failed");
    if (j.error != null || (code === 1 && (j.loggedIn || !profile)))
        return unknownClaude("cli_rejected");
    if (profile !== undefined && (!path.isAbsolute(profile) || typeof j.configDirectory !== "string"
        || !path.isAbsolute(j.configDirectory) || path.resolve(j.configDirectory) !== path.resolve(profile)))
        return unknownClaude("identity_changed");
    if (j.loggedIn === false)
        return { auth_mode: "logged-out", alias: null, scope: null, plan: null, note_code: "logged_out" };
    const provider = typeof j.apiProvider === "string" ? j.apiProvider : "";
    const method = typeof j.authMethod === "string" ? j.authMethod : "";
    const auth_mode: SubscriptionReport["auth_mode"] = provider && provider !== "firstParty" ? "third-party"
        : method === "claude.ai" ? "subscription"
            : /key|token/i.test(method) ? "api-key"
                : "unknown";
    return {
        auth_mode,
        alias: auth_mode === "subscription" ? alias(j.email) : null,
        scope: auth_mode === "subscription" ? alias(j.orgName) : null,
        plan: alias(j.subscriptionType),
        ...(facts && profile && auth_mode === "subscription" && "loginExpiresAt" in j
            ? { login_expires_at: claudeExpiry(j.loginExpiresAt) } : {}),
        note_code: null,
    };
}
export function readClaudeCapture(text: string | undefined, currentAlias: string | null, now: number, stampAt: (measuredAt: number) => number | undefined = () => undefined): {
    windows: ReportWindow[];
    observed_at: string | null;
    note_code: NoteCode | null;
} {
    if (text === undefined)
        return { windows: [], observed_at: null, note_code: "capture_inactive" };
    let j: any;
    try {
        j = JSON.parse(text);
    }
    catch {
        return { windows: [], observed_at: null, note_code: "parse_failed" };
    }
    const account = alias(j?.email) ?? alias(j?.account);
    const observed = typeof j?.observedAt === "string" ? Date.parse(j.observedAt) : NaN;
    if (!account || !Number.isFinite(observed) || !j?.rate_limits || typeof j.rate_limits !== "object")
        return { windows: [], observed_at: null, note_code: "parse_failed" };
    if (now - observed > CAPTURE_MAX_AGE_MS)
        return { windows: [], observed_at: null, note_code: "capture_stale" };
    if (!currentAlias || account.toLowerCase() !== currentAlias.toLowerCase())
        return { windows: [], observed_at: null, note_code: "capture_stale" };
    const windows: ReportWindow[] = [];
    const epoch = stampAt(observed);
    for (const [key, raw] of Object.entries(j.rate_limits as Record<string, any>)) {
        const bucket_id = key.toLowerCase().replace(/[^a-z0-9._:-]/g, "_").slice(0, 64);
        if (!bucket_id)
            continue;
        const used = typeof raw?.used_percentage === "number" ? raw.used_percentage
            : typeof raw?.used_percent === "number" ? raw.used_percent : null;
        const resets = typeof raw?.resets_at === "number" ? new Date(raw.resets_at * 1000).toISOString()
            : typeof raw?.resets_at === "string" && Number.isFinite(Date.parse(raw.resets_at)) ? new Date(Date.parse(raw.resets_at)).toISOString()
                : null;
        windows.push({
            bucket_id,
            label: null,
            used_percent: Number.isFinite(used as number) ? (used as number) : null,
            window_minutes: typeof raw?.window_minutes === "number" ? raw.window_minutes : null,
            resets_at: resets,
            observed_at: new Date(observed).toISOString(),
            ...(epoch === undefined ? UNSTAMPED : { declared_epoch: epoch }),
            note_code: null,
        });
        if (windows.length >= 12)
            break;
    }
    windows.push(...claudeModelLimits(j.model_limits, now, stampAt).slice(0, Math.max(0, 12 - windows.length)));
    return { windows, observed_at: new Date(observed).toISOString(), note_code: null };
}
export const MODEL_BUCKET_PREFIX = "model:";
export const modelBucketId = (name: string) => {
    const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return slug ? MODEL_BUCKET_PREFIX + slug : null;
};
export function claudeModelLimits(raw: unknown, now: number, stampAt: (measuredAt: number) => number | undefined = () => undefined): ReportWindow[] {
    if (!Array.isArray(raw))
        return [];
    const out: ReportWindow[] = [];
    const seen = new Set<string>();
    for (const n of raw.slice(0, 6)) {
        if (!n || typeof n !== "object")
            continue;
        const name = typeof n.name === "string" && /^[A-Za-z0-9][A-Za-z0-9 .-]{0,39}$/.test(n.name.trim()) ? n.name.trim() : null;
        const at = typeof n.notice_at === "string" ? Date.parse(n.notice_at) : NaN;
        const words = typeof n.resets === "string" && n.resets.length <= 80 ? n.resets : null;
        const bucket_id = name ? modelBucketId(name) : null;
        if (!name || !bucket_id || seen.has(bucket_id) || !Number.isFinite(at) || at > now + 5 * 60000 || !words)
            continue;
        const reset = providerReset(`resets ${words}`, at);
        if (reset === null || reset <= now)
            continue;
        seen.add(bucket_id);
        const epoch = stampAt(at);
        out.push({
            bucket_id,
            label: name,
            used_percent: 100,
            window_minutes: null,
            resets_at: new Date(reset).toISOString(),
            observed_at: new Date(at).toISOString(),
            ...(epoch === undefined ? UNSTAMPED : { declared_epoch: epoch }),
            note_code: null,
        });
    }
    return out;
}
async function claudeReport(env: ObserverEnv): Promise<SubscriptionReport> {
    const now = env.now();
    const profile = env.claudeConfigDir, epoch = env.laneEpochs?.claude;
    const credentials = env.loginFiles?.claudeCredentials;
    const facts = !!credentials;
    const cached = claudeCache;
    const same = cached && cached.profile === profile && cached.epoch === epoch && cached.facts === facts && now >= cached.at;
    let id: ClaudeIdentity;
    if (same && now - cached.at < IDENTITY_TTL_MS)
        id = cached.value;
    else {
        id = unknownClaude("cli_unavailable");
        try {
            const bin = may("usage-claude", { subscriptionUsage: { claudeStatus: env.claudeStatus } }) ? env.findBinImpl("claude") : null;
            if (bin) {
                const result = await env.run(bin, ["auth", "status", "--json"]);
                id = parseClaudeAuthStatus(result.code, result.stdout, profile, facts);
            }
        }
        catch {
            id = unknownClaude("cli_rejected");
        }
        const negative = !!profile && id.auth_mode === "logged-out";
        if (id.auth_mode === "logged-out" && !(negative && same && cached.negative))
            id = unknownClaude("cli_rejected");
        claudeCache = { at: now, profile, epoch, facts, negative, value: id };
    }
    const capture = env.claudeCaptureFile
        ? readClaudeCapture(env.readText(env.claudeCaptureFile), id.alias, now, (m) => bracketedEpoch(env.epochReads ?? [], "claude", m, env.epochAmbiguousThrough))
        : { windows: [] as ReportWindow[], observed_at: null, note_code: "capture_inactive" as NoteCode };
    return {
        provider: "claude",
        observed_at: new Date(now).toISOString(),
        source: capture.windows.length ? "statusline-capture" : "cli-status",
        auth_mode: id.auth_mode,
        account_alias: id.alias,
        account_alias_kind: id.alias ? "sign_in_alias" : null,
        account_scope: id.scope,
        plan: id.plan,
        windows: capture.windows,
        credits: null,
        limit_reached: false,
        usage_permission: null,
        declared_epoch: env.laneEpochs?.claude ?? null,
        note_code: id.note_code ?? capture.note_code,
        login_expires_at: id.auth_mode !== "subscription" || !credentials ? null
            : id.login_expires_at !== undefined ? id.login_expires_at
                : profile && path.resolve(path.dirname(credentials)) !== path.resolve(profile) ? null
                    : claudeLoginFacts(env.readText(credentials))?.login_expires_at ?? null,
    };
}
export function parseAgyUsage(code: number, stdout: string, measuredAt: number, stampAt: (measuredAt: number) => number | undefined = () => undefined): {
    windows: ReportWindow[];
    note_code: NoteCode | null;
    ranTurn: boolean;
} {
    if (code !== 0)
        return { windows: [], note_code: code === 127 ? "cli_unavailable" : "cli_rejected", ranTurn: false };
    let groups: unknown, ranTurn = false;
    try {
        const o = JSON.parse(stdout);
        ranTurn = (typeof o?.num_turns === "number" && o.num_turns !== 0) || (typeof o?.conversation_id === "string" && o.conversation_id !== "");
        groups = !ranTurn && o?.status === "SUCCESS" && o?.command?.name === "usage" && o?.num_turns === 0 && o?.conversation_id === "" ? o.command.data?.groups : undefined;
    }
    catch {
        return { windows: [], note_code: "parse_failed", ranTurn: false };
    }
    if (!Array.isArray(groups))
        return { windows: [], note_code: "parse_failed", ranTurn };
    const windows: ReportWindow[] = [], seen = new Set<string>();
    const epoch = stampAt(measuredAt);
    for (const g of groups.slice(0, 6)) {
        const group = typeof g?.name === "string" && /^[A-Za-z0-9][A-Za-z0-9 .&-]{0,39}$/.test(g.name.trim()) ? g.name.trim() : null;
        if (!group || !Array.isArray(g.buckets))
            continue;
        for (const b of g.buckets.slice(0, 6)) {
            const id = typeof b?.id === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(b.id) ? b.id : null;
            const left = typeof b?.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction) && b.remaining_fraction >= 0 && b.remaining_fraction <= 1 ? b.remaining_fraction : null;
            const reset = typeof b?.reset_time === "string" && b.reset_time.length <= 40 ? Date.parse(b.reset_time) : NaN;
            if (!id || left === null || seen.has(id))
                continue;
            seen.add(id);
            const minutes = b.window === "5h" ? 300 : b.window === "weekly" ? 10080 : null;
            windows.push({
                bucket_id: id,
                label: `${group} · ${minutes === 300 ? "5-hour" : minutes === 10080 ? "weekly" : "limit"}`,
                used_percent: Math.round((1 - left) * 1000) / 10,
                window_minutes: minutes,
                resets_at: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
                observed_at: new Date(measuredAt).toISOString(),
                ...(epoch === undefined ? UNSTAMPED : { declared_epoch: epoch }),
                note_code: null,
            });
        }
    }
    return { windows, note_code: windows.length ? null : "unsupported", ranTurn: false };
}
export function parseAgyAuthLog(text: string | undefined): {
    auth_mode: SubscriptionReport["auth_mode"];
    alias: string | null;
} {
    let found: RegExpExecArray | null = null;
    for (const line of (text ?? "").split("\n").slice(0, 2000)) {
        const m = /\] applyAuthResult: email=([^,\s]{1,320}), authMethod=([a-z_-]{1,40})(?:,|\s|$)/.exec(line);
        if (m)
            found = m;
    }
    if (!found)
        return { auth_mode: "unknown", alias: null };
    const method = found[2];
    return { auth_mode: method === "consumer" ? "subscription" : /key/.test(method) ? "api-key" : "unknown", alias: alias(found[1]) };
}
const AGY_USAGE_TTL_MS = 5 * 60000;
let agyCache: {
    at: number;
    report: SubscriptionReport;
} | null = null;
let agyLatch: string | null = null;
function agyBuild(bin: string): string {
    try {
        const real = fs.realpathSync(bin), st = fs.statSync(real);
        return `${real}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    }
    catch {
        return `unreadable:${bin}`;
    }
}
async function antigravityReport(env: ObserverEnv): Promise<SubscriptionReport | null> {
    if (!may("usage-google", { subscriptionUsage: { antigravity: env.antigravityUsage } }) || !env.findBinImpl("agy"))
        return null;
    const now = env.now();
    if (agyCache && now - agyCache.at >= 0 && now - agyCache.at < AGY_USAGE_TTL_MS)
        return agyCache.report;
    const report = await antigravityRead(env, now);
    agyCache = { at: now, report };
    return report;
}
async function antigravityRead(env: ObserverEnv, now: number): Promise<SubscriptionReport> {
    const bin = env.findBinImpl("agy");
    const base = { provider: "antigravity" as const, observed_at: new Date(now).toISOString(), source: "cli-status" as const,
        account_scope: null, plan: null, credits: null, limit_reached: false, usage_permission: null,
        declared_epoch: env.laneEpochs?.antigravity ?? null };
    if (!bin)
        return { ...base, auth_mode: "unknown", account_alias: null, account_alias_kind: null, windows: [], note_code: "cli_unavailable" };
    const build = agyBuild(bin);
    if (agyLatch === build)
        return { ...base, auth_mode: "unknown", account_alias: null, account_alias_kind: null, windows: [], note_code: "cli_rejected" };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earmark-agy-usage-"));
    const log = path.join(dir, "usage.log");
    try {
        const scrubbed = googleSubscriptionEnvironment([path.dirname(bin), "/usr/bin", "/bin"].join(":"));
        const run = await env.run(scrubbed[0], [...scrubbed.slice(1), bin, "-p", "/usage", "--output-format", "json",
            "--settings", JSON.stringify({ ...GOOGLE_SUBSCRIPTION_SETTINGS, toolPermission: "strict" }), "--log-file", log]);
        const usage = parseAgyUsage(run.code, run.stdout, now, (m) => bracketedEpoch(env.epochReads ?? [], "antigravity", m, env.epochAmbiguousThrough));
        if (usage.ranTurn)
            agyLatch = build;
        const id = parseAgyAuthLog(env.readText(log));
        const windows = id.alias ? usage.windows : [];
        return { ...base, auth_mode: id.auth_mode, account_alias: id.alias, account_alias_kind: id.alias ? "sign_in_alias" : null, windows,
            note_code: usage.note_code ?? (id.alias ? null : "unsupported") };
    }
    finally {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        catch { }
    }
}
interface CodexIdentity {
    auth_mode: SubscriptionReport["auth_mode"];
    note_code: NoteCode | null;
}
export function parseCodexLoginStatus(code: number, text: string): CodexIdentity {
    if (code !== 0)
        return { auth_mode: "unknown", note_code: code === 127 ? "cli_unavailable" : "cli_rejected" };
    const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
    if (/not logged in/i.test(line))
        return { auth_mode: "logged-out", note_code: "logged_out" };
    if (/api key/i.test(line))
        return { auth_mode: "api-key", note_code: null };
    if (/logged in/i.test(line))
        return { auth_mode: "subscription", note_code: null };
    return { auth_mode: "unknown", note_code: "parse_failed" };
}
export function parseCodexRateLimits(tails: string[]): {
    observed_at: string | null;
    windows: ReportWindow[];
    plan: string | null;
    credits: SubscriptionReport["credits"];
    limit_reached: boolean;
} {
    const newestBy = new Map<string, {
        at: string;
        limits: any;
    }>();
    let newestAny: {
        at: string;
        limits: any;
    } | null = null;
    for (const tail of tails)
        for (const line of tail.split("\n").reverse()) {
            if (!line.includes('"rate_limits"'))
                continue;
            let rec: any;
            try {
                rec = JSON.parse(line);
            }
            catch {
                continue;
            }
            const limits = rec?.payload?.rate_limits;
            if (!limits || typeof limits !== "object" || typeof rec.timestamp !== "string")
                continue;
            const at = Date.parse(rec.timestamp);
            if (!Number.isFinite(at))
                continue;
            const iso = new Date(at).toISOString();
            const key = typeof limits.limit_id === "string" && limits.limit_id !== "codex" ? limits.limit_id : "";
            const held = newestBy.get(key);
            if (!held || iso > held.at)
                newestBy.set(key, { at: iso, limits });
            if (!newestAny || iso > newestAny.at)
                newestAny = { at: iso, limits };
        }
    const newest = newestBy.get("") ?? newestAny;
    if (!newest)
        return { observed_at: null, windows: [], plan: null, credits: null, limit_reached: false };
    const l = newest.limits;
    const label = typeof l.limit_name === "string" ? l.limit_name : typeof l.limit_id === "string" ? l.limit_id : null;
    const at = newest.at;
    const coherent = readable(l, "primary") && typeof l.primary.used_percent === "number";
    const bucket = (id: "primary" | "secondary"): ReportWindow => {
        const b = l[id];
        const blank = (note: NoteCode | null): ReportWindow => ({ bucket_id: id, label, used_percent: null, window_minutes: null, resets_at: null, observed_at: at, ...UNSTAMPED, note_code: note });
        if (!stated(l, id))
            return blank(UNREAD);
        if (b === null)
            return blank(id === "secondary" && !coherent ? UNREAD : null);
        if (typeof b !== "object")
            return blank(UNREAD);
        return {
            bucket_id: id,
            label,
            used_percent: typeof b.used_percent === "number" ? b.used_percent : null,
            window_minutes: typeof b.window_minutes === "number" ? b.window_minutes : null,
            resets_at: typeof b.resets_at === "number" ? new Date(b.resets_at * 1000).toISOString()
                : typeof b.resets_at === "string" && Number.isFinite(Date.parse(b.resets_at)) ? new Date(Date.parse(b.resets_at)).toISOString()
                    : null,
            observed_at: at,
            ...UNSTAMPED,
            note_code: typeof b.used_percent === "number" ? null : UNREAD,
        };
    };
    const c = l.credits;
    const models: ReportWindow[] = [];
    if (newestBy.has(""))
        for (const [id, snap] of [...newestBy.entries()].sort(([a], [b]) => a.localeCompare(b))) {
            if (!id || models.length >= 6)
                continue;
            const w = codexModelWindow(id, snap.limits, snap.at);
            if (w)
                models.push(w);
        }
    return {
        observed_at: newest.at,
        windows: [bucket("primary"), bucket("secondary"), ...models],
        plan: typeof l.plan_type === "string" ? l.plan_type : null,
        credits: c && typeof c === "object"
            ? { has_credits: c.has_credits === true, unlimited: c.unlimited === true, balance: typeof c.balance === "string" ? c.balance : null }
            : null,
        limit_reached: typeof l.rate_limit_reached_type === "string" && l.rate_limit_reached_type !== "",
    };
}
function codexModelWindow(id: string, l: any, at: string): ReportWindow | null {
    const bucket_id = modelBucketId(id);
    if (!bucket_id)
        return null;
    const figures = (["primary", "secondary"] as const).map((k) => l?.[k])
        .filter((b) => b && typeof b === "object" && typeof b.used_percent === "number" && Number.isFinite(b.used_percent));
    if (!figures.length)
        return null;
    const b = figures.sort((x, y) => (Number(y.window_minutes) || 0) - (Number(x.window_minutes) || 0))[0];
    const label = typeof l.limit_name === "string" && l.limit_name.trim() ? l.limit_name.trim().slice(0, 40) : id.slice(0, 40);
    return {
        bucket_id,
        label,
        used_percent: b.used_percent,
        window_minutes: typeof b.window_minutes === "number" ? b.window_minutes : null,
        resets_at: typeof b.resets_at === "number" ? new Date(b.resets_at * 1000).toISOString()
            : typeof b.resets_at === "string" && Number.isFinite(Date.parse(b.resets_at)) ? new Date(Date.parse(b.resets_at)).toISOString()
                : null,
        observed_at: at,
        ...UNSTAMPED,
        note_code: null,
    };
}
export async function readCodexAccountMetadata(env: ObserverEnv): Promise<{
    alias: string | null;
    scope: string | null;
    plan: string | null;
    authMode: SubscriptionReport["auth_mode"] | null;
    accountId: string | null;
    limits: any | null;
    ordinaryUsageAllowed: boolean | null;
    resetCredits: ResetCreditsReading | null;
    identityChanged?: true;
} | null> {
    if (!may("usage-codex", { subscriptionUsage: { codexStatus: env.codexStatus } }) || !env.startHelper)
        return null;
    const bin = may("usage-codex", { subscriptionUsage: { codexStatus: env.codexStatus } }) ? env.findBinImpl("codex") : null;
    if (!bin)
        return null;
    let child: HelperProcess | null;
    try {
        child = env.startHelper(bin, ["app-server"]);
    }
    catch {
        return null;
    }
    if (!child)
        return null;
    let done = false;
    const finish = () => {
        if (done)
            return;
        done = true;
        try {
            child!.kill();
        }
        catch {
        }
    };
    try {
        return await new Promise((resolve) => {
            const timer = setTimeout(() => {
                finish();
                resolve(null);
            }, HELPER_DEADLINE_MS);
            timer.unref?.();
            const settle = (value: Awaited<ReturnType<typeof readCodexAccountMetadata>>) => {
                clearTimeout(timer);
                finish();
                resolve(value);
            };
            let account: any;
            let first: ReturnType<typeof parseAccountRead> | undefined;
            let usage: {
                accountId: string | null;
                limits: any;
                ordinaryUsageAllowed: boolean | null;
                resetCredits: ResetCreditsReading;
            } | undefined;
            const send = (message: unknown) => {
                try {
                    child!.write(JSON.stringify(message));
                }
                catch {
                    settle(null);
                }
            };
            child!.onLine((line) => {
                if (done)
                    return;
                let message: any;
                try {
                    message = JSON.parse(line);
                }
                catch {
                    return;
                }
                if (message?.id === 0) {
                    send({ method: "initialized" });
                    send({ method: "account/read", id: 1, params: { refreshToken: false } });
                    return;
                }
                if (message?.id === 1) {
                    account = message.result;
                    first = parseAccountRead(account);
                    send({ method: "account/rateLimits/read", id: 2 });
                    return;
                }
                if (message?.id === 2) {
                    const result = message.result && typeof message.result === "object" ? message.result : {};
                    const limits = result.rateLimits;
                    usage = {
                        accountId: alias(result.accountId),
                        limits: limits && typeof limits === "object" ? limits : null,
                        ordinaryUsageAllowed: typeof result.ordinaryUsageAllowed === "boolean" ? result.ordinaryUsageAllowed : null,
                        resetCredits: parseResetCredits(result.rateLimitResetCredits),
                    };
                    send({ method: "account/read", id: 3, params: { refreshToken: false } });
                    return;
                }
                if (message?.id === 3) {
                    const second = parseAccountRead(message.result);
                    const before = first ?? { alias: null, scope: null, plan: null, authMode: null };
                    const snapshotElsewhere = Boolean(usage?.accountId && second.scope && usage.accountId !== second.scope);
                    if (second.alias !== before.alias || second.authMode !== before.authMode || second.scope !== before.scope
                        || snapshotElsewhere) {
                        settle({ alias: null, scope: null, plan: null, authMode: null, accountId: null, limits: null,
                            ordinaryUsageAllowed: null, resetCredits: null, identityChanged: true });
                        return;
                    }
                    settle({
                        alias: second.alias,
                        scope: second.scope,
                        plan: second.plan,
                        authMode: second.authMode,
                        accountId: usage?.accountId ?? null,
                        limits: usage?.limits ?? null,
                        ordinaryUsageAllowed: usage?.ordinaryUsageAllowed ?? null,
                        resetCredits: usage?.resetCredits ?? null,
                    });
                }
            });
            send({ method: "initialize", id: 0, params: { clientInfo: { name: "earmark-subscription-observer", version: "1" } } });
        });
    }
    catch {
        return null;
    }
    finally {
        finish();
    }
}
export interface ResetCreditsReading {
    available_count: number | null;
    next_expiry_at: string | null;
}
const RESET_COUNT_MAX = 10000;
const RESET_DETAILS_MAX = 50;
const RESET_SPENT = new Set(["used", "redeemed", "consumed", "expired", "revoked"]);
export function parseResetCredits(raw: unknown): ResetCreditsReading {
    const none: ResetCreditsReading = { available_count: null, next_expiry_at: null };
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return none;
    const r = raw as Record<string, unknown>;
    const n = r.availableCount;
    const available_count = typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= RESET_COUNT_MAX ? n : null;
    if (available_count === null)
        return none;
    let next: number | null = null;
    if (available_count > 0 && Array.isArray(r.credits)) {
        for (const d of r.credits.slice(0, RESET_DETAILS_MAX)) {
            if (!d || typeof d !== "object" || Array.isArray(d))
                continue;
            const status = (d as any).status;
            if (typeof status === "string" && RESET_SPENT.has(status.toLowerCase()))
                continue;
            const t = resetTime((d as any).expiresAt);
            if (t !== null && (next === null || t < next))
                next = t;
        }
    }
    return { available_count, next_expiry_at: next === null ? null : new Date(next).toISOString() };
}
function resetTime(v: unknown): number | null {
    let ms: number;
    if (typeof v === "number" && Number.isFinite(v))
        ms = v < 1e11 ? v * 1000 : v;
    else if (typeof v === "string" && v.length <= 40)
        ms = Date.parse(v);
    else
        return null;
    return Number.isFinite(ms) && ms >= Date.UTC(2020, 0, 1) && ms < Date.UTC(2100, 0, 1) ? ms : null;
}
export function parseAccountRead(result: unknown): {
    alias: string | null;
    scope: string | null;
    plan: string | null;
    authMode: SubscriptionReport["auth_mode"] | null;
} {
    const none = { alias: null, scope: null, plan: null, authMode: null };
    if (!result || typeof result !== "object")
        return none;
    const r = result as any;
    const routing = r.workspaceRouting;
    const scope = routing && typeof routing === "object" ? alias(routing.chatgptAccountId) : null;
    const account = r.account;
    if (account === null)
        return { ...none, authMode: "logged-out" };
    if (!account || typeof account !== "object")
        return none;
    switch (account.type) {
        case "chatgpt":
            return { alias: alias(account.email), scope, plan: alias(account.planType), authMode: "subscription" };
        case "apiKey":
            return { alias: null, scope: null, plan: null, authMode: "api-key" };
        case "amazonBedrock":
            return { alias: null, scope: null, plan: null, authMode: "third-party" };
        default:
            return none;
    }
}
const UNREAD: NoteCode = "parse_failed";
const stated = (o: any, key: string) => o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, key);
const readable = (o: any, key: string) => stated(o, key) && o[key] !== null && typeof o[key] === "object" && typeof o[key] === "object";
export function helperLimits(limits: any, at: string, ordinaryUsageAllowed: boolean | null, epoch: number | undefined): {
    windows: ReportWindow[];
    credits: SubscriptionReport["credits"];
    limit_reached: boolean;
} {
    const stamp = epoch === undefined ? UNSTAMPED : { declared_epoch: epoch };
    const label = typeof limits.limitName === "string" ? limits.limitName : typeof limits.limitId === "string" ? limits.limitId : null;
    const coherent = readable(limits, "primary") && typeof limits.primary.usedPercent === "number";
    const bucket = (id: "primary" | "secondary"): ReportWindow => {
        const b = limits[id];
        const blank = (note: NoteCode | null): ReportWindow => ({ bucket_id: id, label, used_percent: null, window_minutes: null, resets_at: null, observed_at: at, ...stamp, note_code: note });
        if (!stated(limits, id))
            return blank(UNREAD);
        if (b === null)
            return blank(id === "secondary" && !coherent ? UNREAD : null);
        if (typeof b !== "object")
            return blank(UNREAD);
        const resets = typeof b.resetsAt === "number" ? new Date(b.resetsAt * 1000).toISOString()
            : typeof b.resetsAt === "string" && Number.isFinite(Date.parse(b.resetsAt)) ? new Date(Date.parse(b.resetsAt)).toISOString()
                : null;
        return {
            bucket_id: id,
            label,
            used_percent: typeof b.usedPercent === "number" ? b.usedPercent : null,
            window_minutes: typeof b.windowDurationMins === "number" ? b.windowDurationMins : null,
            resets_at: resets,
            observed_at: at,
            ...stamp,
            note_code: typeof b.usedPercent === "number" ? null : UNREAD,
        };
    };
    const c = limits.credits;
    return {
        windows: [bucket("primary"), bucket("secondary")],
        credits: c && typeof c === "object"
            ? { has_credits: c.hasCredits === true, unlimited: c.unlimited === true, balance: typeof c.balance === "number" ? c.balance : Number(c.balance) }
            : null,
        limit_reached: ordinaryUsageAllowed === false
            || limits.spendControlReached === true
            || (typeof limits.rateLimitReachedType === "string" && limits.rateLimitReachedType !== ""),
    };
}
async function codexReport(env: ObserverEnv): Promise<SubscriptionReport> {
    const now = env.now();
    const cached = identityCache.get("codex");
    let id: CodexIdentity;
    if (cached && now - cached.at < IDENTITY_TTL_MS)
        id = cached.value as CodexIdentity;
    else {
        const bin = may("usage-codex", { subscriptionUsage: { codexStatus: env.codexStatus } }) ? env.findBinImpl("codex") : null;
        id = bin
            ? parseCodexLoginStatus(...(await env.run(bin, ["login", "status"]).then((r) => [r.code, r.stdout.trim() ? r.stdout : r.stderr] as const)))
            : { auth_mode: "unknown", note_code: "cli_unavailable" };
        identityCache.set("codex", { at: now, value: id });
    }
    const at = new Date(now).toISOString();
    const facts = env.loginFiles?.codexAuth ? codexLoginFacts(env.readText(env.loginFiles.codexAuth)) : null;
    const periodEnd = (alias: string | null, kind: "sign_in_alias" | "account_id" | null) => codexPeriodEndFor(facts, alias, kind);
    const live = await readCodexAccountMetadata(env);
    const named = live?.identityChanged ? null : live?.alias ?? live?.accountId ?? null;
    if (named && live?.limits && live.authMode === "subscription") {
        const q = helperLimits(live.limits, at, live.ordinaryUsageAllowed, env.laneEpochs?.codex);
        return {
            provider: "codex",
            observed_at: at,
            source: "cli-status",
            auth_mode: "subscription",
            account_alias: named,
            account_alias_kind: live.alias ? "sign_in_alias" : "account_id",
            account_scope: live.scope,
            plan: live.plan,
            windows: q.windows,
            credits: q.credits,
            limit_reached: q.limit_reached,
            usage_permission: live.ordinaryUsageAllowed === true ? "allowed"
                : live.ordinaryUsageAllowed === false ? "blocked"
                    : "unavailable",
            declared_epoch: env.laneEpochs?.codex ?? null,
            note_code: null,
            period_end: periodEnd(named, live.alias ? "sign_in_alias" : "account_id"),
            reset_credits: live.resetCredits
                ? { ...live.resetCredits, observed_at: at, declared_epoch: env.laneEpochs?.codex ?? null }
                : null,
        };
    }
    if (live && (live.authMode === "api-key" || live.authMode === "third-party" || live.authMode === "logged-out"))
        return {
            provider: "codex",
            observed_at: at,
            source: "cli-status",
            auth_mode: live.authMode,
            account_alias: null,
            account_alias_kind: null,
            account_scope: null,
            plan: null,
            windows: [],
            credits: null,
            limit_reached: false,
            usage_permission: null,
            declared_epoch: env.laneEpochs?.codex ?? null,
            note_code: live.authMode === "logged-out" ? "logged_out" : null,
        };
    const quota = parseCodexRateLimits(env.codexTails());
    return {
        provider: "codex",
        observed_at: at,
        source: quota.observed_at ? "session-log" : "cli-status",
        auth_mode: id.auth_mode,
        account_alias: null,
        account_alias_kind: null,
        account_scope: null,
        plan: quota.plan,
        windows: quota.windows,
        credits: quota.credits,
        limit_reached: quota.limit_reached,
        usage_permission: null,
        declared_epoch: env.laneEpochs?.codex ?? null,
        note_code: live?.identityChanged ? "identity_changed" : id.note_code,
        period_end: id.auth_mode === "subscription" && !live?.identityChanged ? periodEnd(null, null) : null,
    };
}
export async function collectSubscriptionReports(env: ObserverEnv): Promise<SubscriptionReport[]> {
    const deadline = new Promise<null>((resolve) => setTimeout(() => resolve(null), COLLECT_DEADLINE_MS).unref?.());
    const settle = async (p: Promise<SubscriptionReport | null>) => {
        try {
            return await Promise.race([p, deadline]);
        }
        catch {
            return null;
        }
    };
    const [claude, codex, agy] = await Promise.all([settle(claudeReport(env)), settle(codexReport(env)), settle(antigravityReport(env))]);
    return [claude, codex, agy].filter((r): r is SubscriptionReport => r !== null);
}
let inFlight = false;
export async function fetchLaneEpochs(hubUrl: string, token: string, env: ObserverEnv): Promise<LaneEpochs> {
    return (await readLaneEpochs(hubUrl, token, env)).epochs;
}
async function readLaneEpochs(hubUrl: string, token: string, env: ObserverEnv): Promise<{
    ok: boolean;
    epochs: LaneEpochs;
}> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), POST_DEADLINE_MS);
    timer.unref?.();
    try {
        const res = await env.fetchImpl(`${hubUrl}/api/v1/ledger/subscription-usage/context`, {
            headers: { authorization: `Bearer ${token}` },
            signal: abort.signal,
        });
        if (!res.ok)
            return { ok: false, epochs: {} };
        const body = (await res.json()) as any;
        const out: LaneEpochs = {};
        for (const lane of Array.isArray(body?.lanes) ? body.lanes : []) {
            const provider: Provider | null = lane?.provider === "claude" ? "claude" : lane?.provider === "codex" ? "codex" : null;
            if (!provider)
                continue;
            if (Number.isSafeInteger(lane?.epoch) && (lane.epoch as number) >= 1)
                out[provider] = lane.epoch as number;
        }
        return { ok: true, epochs: out };
    }
    catch {
        return { ok: false, epochs: {} };
    }
    finally {
        clearTimeout(timer);
    }
}
const epochMemory: EpochMemory = { reads: [], ambiguousThrough: -Infinity };
export function forgetEpochReads(): void { epochMemory.reads.length = 0; epochMemory.ambiguousThrough = -Infinity; }
export async function runSubscriptionPass(hubUrl: string, token: string, env = defaultEnv(), localEpochs?: () => LaneEpochs): Promise<void> {
    if (inFlight)
        return;
    inFlight = true;
    try {
        const sentAt = env.now(), sentMono = env.monotonic?.() ?? performance.now();
        let laneEpochs: LaneEpochs, ok: boolean;
        if (localEpochs) {
            try {
                laneEpochs = localEpochs();
                ok = true;
            }
            catch {
                laneEpochs = {};
                ok = false;
            }
        }
        else {
            const read = await readLaneEpochs(hubUrl, token, env);
            laneEpochs = read.epochs;
            ok = read.ok;
        }
        if (ok)
            rememberEpochRead(epochMemory, { sentAt, receivedAt: env.now(), epochs: laneEpochs, sentMono });
        let reports: SubscriptionReport[];
        try {
            reports = await collectSubscriptionReports({ ...env, laneEpochs, epochReads: [...epochMemory.reads], epochAmbiguousThrough: epochMemory.ambiguousThrough });
        }
        catch {
            return;
        }
        if (!reports.length)
            return;
        if (env.accountLabels)
            reports = reports.map((r) => {
                try {
                    return { ...r, ...env.accountLabels!(r) };
                }
                catch {
                    return r;
                }
            });
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), POST_DEADLINE_MS);
        timer.unref?.();
        try {
            await env.fetchImpl(`${hubUrl}/api/v1/ledger/subscription-usage/report`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify({ reports }),
                signal: abort.signal,
            });
        }
        catch {
        }
        finally {
            clearTimeout(timer);
        }
    }
    finally {
        inFlight = false;
    }
}
export function resetObserverCache(): void {
    agyCache = null;
    agyLatch = null;
    identityCache.clear();
    claudeCache = undefined;
    inFlight = false;
}
