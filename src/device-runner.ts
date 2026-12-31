import { may } from "./outbound.js";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPOSITORY } from "./client-version.js";
import { CONFIG_PATH } from "./config.js";
import { redactConversationText } from "./conversation-normalize.js";
import { collectDoctor, type DoctorReport } from "./doctor.js";
import { hubUpdateStatus, startHubUpdate } from "./hub-update.js";
import { LaunchJournal } from "./launch-journal.js";
import { DeviceTaskJournal, type TaskStart } from "./device-task-journal.js";
import { findBin } from "./bin.js";
import { recordHoursSkip, recordPrelaunchSkip, withinHours, type JobHours } from "./job-hours.js";
import { appendShadowRecord, runPrelaunchDecide, type JobPrelaunch } from "./job-prelaunch.js";
import { HARNESS_BIN, compareVersions, forgetLocalHarnessFacts, harnessFact, harnessLabel, harnessUpdateCommand, localHarnessFacts, resolveLoginBin, SPAWN_RETRY_DELAYS_MS, TRANSIENT_SPAWN_CODES, type Harness, type HarnessFact } from "./harness-versions.js";
import type { EarmarkConfig } from "./types.js";
import { VERSION } from "./version.js";
import { collectCheckoutFacts } from "./device-checkout.js";
import { runAutoUpdatePass, type AutoUpdateDeps } from "./auto-update.js";
import { porcelainPaths, type Drift } from "./device-drift.js";
export interface BuildFacts {
    running: string;
    repository: string;
    head: string | null;
    branch: string | null;
    dirty: number | null;
    dirty_paths?: string[];
    supported: string | null;
    relation: "same" | "behind" | "ahead" | "diverged" | "unknown_commit" | "unknown";
    node: string;
    platform: string;
    arch: string;
    update_job: {
        id: string;
        status: string;
        finished_at: string | null;
        error?: string;
    } | null;
    build_stale: boolean | null;
}
type Supported = {
    version: string;
    commit: string | null;
};
type CommandJob = {
    id: string;
    name: string;
    kind?: "command";
    argv: string[];
    cwd: string | null;
    timeout_s: number;
};
type AgentJob = {
    id: string;
    name: string;
    kind: "agent";
    revision?: number;
    timeout_s: number;
    prompt: string;
    fallback_active?: boolean;
    agent: {
        mode: "fresh" | "resume";
        harness: string;
        model: string;
        effort: string;
        cwd: string;
        system_prompt: string | null;
        agent_name: string;
        hours?: JobHours | null;
        prelaunch?: JobPrelaunch | null;
    };
    session: {
        session_uuid: string;
        session_id: string | null;
    } | null;
};
type Task = {
    id: number;
    kind: string;
    claim_token: string;
    slot?: string | null;
    result?: any;
    job?: CommandJob | AgentJob;
};
type Report = {
    id: number;
    token: string;
    status: "running" | "succeeded" | "failed";
    result?: unknown;
    error?: string;
    journaled?: boolean;
};
export interface RunnerDeps {
    capacity?: () => unknown;
    checkout?: typeof collectCheckoutFacts;
    autoUpdate?: AutoUpdateDeps;
    fetch?: typeof fetch;
    doctor?: (cfg: EarmarkConfig) => Promise<DoctorReport>;
    build?: (supported: Supported | null) => BuildFacts;
    startUpdate?: (cfg: EarmarkConfig) => {
        id: string;
    };
    updateStatus?: typeof hubUpdateStatus;
    restart?: () => void;
    home?: string;
    now?: () => number;
    jobSwitch?: () => {
        enabled: boolean;
        killed: boolean;
    };
    agentPoll?: {
        pollMs?: number;
        waitMs?: number;
    };
    launchesInFlight?: () => number[];
    drain?: {
        waitMs?: number;
        pollMs?: number;
    };
    harnesses?: () => Record<string, HarnessFact>;
    harnessUpdate?: (harness: Harness, runId: number) => Promise<{
        status: "succeeded" | "failed";
        result: unknown;
        error?: string;
    }>;
    journal?: DeviceTaskJournal | null;
    processAlive?: (pid: number) => boolean;
}
export async function runHarnessUpdate(harness: Harness, runId: number, home = os.homedir(), deps: {
    resolve?: (name: string) => string | null;
    fact?: (bin: string) => HarnessFact;
    run?: typeof runJobCommand;
} = {}): Promise<{
    status: "succeeded" | "failed";
    result: unknown;
    error?: string;
}> {
    const fact = deps.fact ?? ((b: string) => harnessFact(b));
    const bin = (deps.resolve ?? resolveLoginBin)(HARNESS_BIN[harness]);
    if (!bin)
        return { status: "failed", result: { harness }, error: `${harnessLabel(harness)} is not installed on this device's login PATH.` };
    const before = fact(bin), real = before.path ?? bin;
    const argv = harnessUpdateCommand(harness, bin, real, findBin);
    if (!argv)
        return { status: "failed", result: { harness, path: real, from: before.version },
            error: `Not sure how ${real} was installed, so it was left alone. Update ${harnessLabel(harness)} on this device by hand.` };
    const extra = [path.dirname(argv[0]), "/opt/homebrew/bin", "/usr/local/bin"].join(":");
    const run = await (deps.run ?? runJobCommand)({ id: "harness-update", name: `harness-update ${harness}`, argv, cwd: home, timeout_s: 900 }, runId, home, { PATH: `${extra}:${process.env.PATH ?? "/usr/bin:/bin"}`, NONINTERACTIVE: "1" });
    forgetLocalHarnessFacts();
    const after = fact(bin);
    const result = { harness, command: argv, from: before.version, to: after.version, path: after.path, output: run.result };
    if (run.status !== "succeeded")
        return { status: "failed", result, error: run.error ?? "The updater exited with an error; see its output." };
    if (!after.version || (before.version && compareVersions(after.version, before.version) <= 0))
        return { status: "failed", result: { ...result, unchanged: true },
            error: `The updater finished, but ${after.path ?? bin} is still ${after.version ?? "of unknown version"}. It may have updated a different install, or this is already the newest; check which ${HARNESS_BIN[harness]} launches use.` };
    return { status: "succeeded", result };
}
export async function drainLaunches(inFlight: () => number[] = () => new LaunchJournal().inFlight(), options: {
    waitMs?: number;
    pollMs?: number;
} = {}): Promise<number[]> {
    const until = Date.now() + (options.waitMs ?? 90000);
    for (;;) {
        const busy = inFlight();
        if (!busy.length || Date.now() >= until)
            return busy;
        await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 2000));
    }
}
export function localJobSwitch(file = CONFIG_PATH): {
    enabled: boolean;
    killed: boolean;
} {
    try {
        const jobs = JSON.parse(fs.readFileSync(file, "utf8"))?.deviceJobs;
        const killed = jobs?.killed === true;
        return { enabled: jobs?.enabled === true && !killed, killed };
    }
    catch {
        return { enabled: false, killed: false };
    }
}
const TAIL_BYTES = 4096;
let claiming = false;
const unsent: Report[] = [];
const NOT_RECORDED = "Not started: this device could not record the run in its task journal first, so it was not run (a restart could otherwise run it twice).";
const owned = new Set<string>();
const checkoutReported = new Map<string, number>();
const toAck = new Map<string, Set<number>>();
let holdAfterUpdate = false;
export const runningJobs = new Map<number, {
    kill: (reason: string) => void;
}>();
export function buildFacts(supported: Supported | null): BuildFacts {
    const git = (...args: string[]) => execFileSync("git", ["-C", REPOSITORY, ...args], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    let head: string | null = null, branch: string | null = null, dirty: number | null = null, dirtyPaths: string[] = [];
    try {
        head = git("rev-parse", "HEAD");
    }
    catch {
        head = null;
    }
    try {
        branch = git("symbolic-ref", "--quiet", "--short", "HEAD") || null;
    }
    catch {
        branch = null;
    }
    try {
        const status = head ? git("status", "--porcelain", "--untracked-files=all") : null;
        dirty = status === null ? null : status.split("\n").filter(Boolean).length;
        if (status)
            dirtyPaths = porcelainPaths(execFileSync("git", ["-C", REPOSITORY, "status", "--porcelain", "-z", "--untracked-files=all"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }));
    }
    catch {
        dirty = null;
    }
    let relation: BuildFacts["relation"] = "unknown";
    const commit = supported?.commit && /^[a-f0-9]{40}$/.test(supported.commit) ? supported.commit : null;
    if (head && commit) {
        const ancestor = (a: string, b: string): boolean | null => {
            try {
                execFileSync("git", ["-C", REPOSITORY, "merge-base", "--is-ancestor", a, b], { timeout: 10000, stdio: "ignore" });
                return true;
            }
            catch (e: any) {
                return e.status === 1 ? false : null;
            }
        };
        if (head === commit)
            relation = "same";
        else {
            const behind = ancestor(head, commit), ahead = ancestor(commit, head);
            relation = behind === null || ahead === null ? "unknown_commit" : behind ? "behind" : ahead ? "ahead" : "diverged";
        }
    }
    let buildStale: boolean | null = null;
    try {
        const committed = Number(git("log", "-1", "--format=%ct")) * 1000, built = fs.statSync(path.join(REPOSITORY, "dist", "cli.js")).mtimeMs;
        buildStale = Number.isFinite(committed) && committed > 0 ? built < committed : null;
    }
    catch {
        buildStale = null;
    }
    const job = hubUpdateStatus();
    return { build_stale: buildStale, running: VERSION, repository: REPOSITORY, head, branch, dirty, ...(dirtyPaths.length ? { dirty_paths: dirtyPaths } : {}), supported: supported?.version ?? null, relation,
        node: process.version, platform: process.platform, arch: process.arch,
        update_job: job ? { id: job.id, status: job.status, finished_at: job.finished_at, ...(job.error ? { error: job.error } : {}), ...(job.note ? { note: job.note } : {}) } : null };
}
export function restartDaemon(): void {
    const [command, args] = process.platform === "darwin"
        ? ["/bin/launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 501}/dev.earmark.daemon`]]
        : ["systemctl", ["--user", "restart", "earmark"]];
    spawn(command as string, args as string[], { detached: true, stdio: "ignore" }).unref();
}
function tail(chunks: Buffer[]): string {
    const all = Buffer.concat(chunks);
    return redactConversationText(all.subarray(Math.max(0, all.length - TAIL_BYTES)).toString("utf8")).text;
}
function logTail(file: string | undefined): string | null {
    if (!file)
        return null;
    try {
        const fd = fs.openSync(file, "r");
        try {
            const size = fs.fstatSync(fd).size, bytes = Buffer.alloc(Math.min(TAIL_BYTES, size));
            fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
            return redactConversationText(bytes.toString("utf8")).text;
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return null;
    }
}
const JOB_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ"];
export function jobEnvironment(name: string, runId: number, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of JOB_ENV)
        if (source[key] !== undefined)
            env[key] = source[key];
    return { ...env, EARMARK_JOB: name, EARMARK_JOB_RUN: String(runId) };
}
export async function runAgentJob(job: AgentJob, machine: string, request: (route: string, init?: RequestInit) => Promise<Response>, options: {
    pollMs?: number;
    waitMs?: number;
} = {}, claim?: {
    id: number;
    token: string;
}, journal: AgentRunHooks = {}): Promise<{
    status: "succeeded" | "failed";
    result: unknown;
    error?: string;
}> {
    const { agent } = job, post = (route: string, body: unknown) => request(route, { method: "POST", body: JSON.stringify(body) });
    const read = async (response: Response) => { try {
        return await response.json() as any;
    }
    catch {
        return {};
    } };
    const instructions = agent.system_prompt ? { system_prompt: agent.system_prompt } : {};
    let path: "launch" | "revive" | "wake" | "switch", response: Response, body: any;
    const resumed = journal.resume;
    if (resumed?.launch_id) {
        path = job.session && agent.mode === "resume" ? "revive" : "launch";
        return watchLaunch(resumed.launch_id);
    }
    if (agent.mode === "resume" && job.session) {
        if (!job.session.session_id)
            return { status: "failed", result: { agent: { path: "revive", session_uuid: job.session.session_uuid } },
                error: "The agent's saved conversation is not recorded on the hub yet; the next run tries again." };
        path = "revive";
        if (resumed?.path === "wake") {
            response = new Response(null, { status: 409 });
            body = { reason: "agent_active" };
        }
        else {
            response = await post("/api/v1/ledger/revive", { session_id: job.session.session_id, prompt: job.prompt, model: agent.model, reasoning_effort: agent.effort, ...instructions });
            body = await read(response);
        }
        if (response.status === 409 && body.reason === "agent_active") {
            path = "wake";
            const agentResult = (extra: object = {}) => ({ agent: { path, session_uuid: job.session!.session_uuid, launch_id: null, tmux_target: null, ...extra } });
            if (!claim)
                return { status: "failed", result: agentResult(), error: "No task claim to deliver this run with." };
            if (journal.onDeliver?.() === false)
                return { status: "failed", result: agentResult(), error: NOT_RECORDED };
            response = await post(`/api/v1/ledger/devices/tasks/${claim.id}/deliver`, { token: claim.token });
            body = await read(response);
            if (!response.ok)
                return { status: "failed", result: agentResult(), error: body.error ?? `Delivery refused (${response.status}).` };
            if (body.path === "switch" && Number.isSafeInteger(body.switch_id)) {
                path = "switch";
                const deadline = Date.now() + (options.waitMs ?? Math.min(job.timeout_s * 1000, 20 * 60000));
                let sw: {
                    status?: string;
                    reason?: string | null;
                    model?: string;
                    launch_id?: number | null;
                } = body.switch ?? {};
                for (;;) {
                    const switched = agentResult({ switch_id: body.switch_id, model_switch: { to: sw.model ?? null, status: sw.status ?? null, launch_id: sw.launch_id ?? null } });
                    if (sw.status === "prompt_delivered")
                        return { status: "succeeded", result: switched };
                    if (sw.status === "failed")
                        return { status: "failed", result: switched, error: `The agent was on another model, and model switch #${body.switch_id} to the job's failed: ${sw.reason ?? "no reason given"}.` };
                    if (Date.now() >= deadline)
                        return { status: "failed", result: switched,
                            error: `Model switch #${body.switch_id} carrying this run was still ${sw.status ?? "unknown"} when the job's time ran out; it may yet deliver the run.` };
                    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 15000));
                    try {
                        sw = (await read(await post(`/api/v1/ledger/devices/tasks/${claim.id}/delivery`, { token: claim.token }))).switch ?? sw;
                    }
                    catch { }
                }
            }
            const result = agentResult({ message_id: body.message_id ?? null, wake_request_id: body.wake_request_id ?? null, handle: body.to ?? null,
                ...(body.model_mismatch ? { model_mismatch: body.model_mismatch } : {}) });
            if (!body.wake_request_id)
                return { status: "failed", result,
                    error: "The run's prompt was saved, but no wake could be queued; the agent sees it only when it next checks its inbox." };
            const deadline = Date.now() + (options.waitMs ?? Math.min(job.timeout_s * 1000, 10 * 60000));
            for (;;) {
                let seen: any = {};
                try {
                    seen = await read(await post(`/api/v1/ledger/devices/tasks/${claim.id}/delivery`, { token: claim.token }));
                }
                catch { }
                const wake = seen.wake as {
                    status?: string;
                    reason?: string;
                } | null | undefined, evidence = { wake_status: wake?.status ?? null, active_after: Boolean(seen.active_after) };
                const proven = { agent: { ...result.agent, ...evidence } };
                if (["submitted", "already_read"].includes(wake?.status ?? ""))
                    return { status: "succeeded", result: proven };
                if (["unavailable", "expired", "unconfirmed"].includes(wake?.status ?? ""))
                    return { status: "failed", result: proven, error: `The run was delivered, but its wake ended ${wake!.status}${wake!.reason ? ` (${wake!.reason})` : ""} and the agent has shown no activity since.` };
                if (Date.now() >= deadline)
                    return { status: "failed", result: proven,
                        error: "The run was delivered and its wake queued, but there was no sign the agent took it before the job's time ran out." };
                await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 15000));
            }
        }
    }
    else {
        path = "launch";
        response = await post("/api/v1/ledger/launches", { machine, harness: agent.harness, cwd: agent.cwd, prompt: job.prompt, model: agent.model,
            reasoning_effort: agent.effort, name: agent.agent_name, ...(claim ? { job_run: { id: claim.id, token: claim.token } } : {}), ...instructions });
        body = await read(response);
    }
    const session = job.session?.session_uuid ?? null;
    if (!response.ok || !Number.isSafeInteger(body.id))
        return { status: "failed", result: { agent: { path, session_uuid: session } }, error: body.error ?? `${path} refused (${response.status}).` };
    journal.onLaunch?.(body.id as number);
    return watchLaunch(body.id as number);
    async function watchLaunch(launch: number): Promise<{
        status: "succeeded" | "failed";
        result: unknown;
        error?: string;
    }> {
        const session = job.session?.session_uuid ?? null;
        const until = Date.now() + (options.waitMs ?? Math.min(job.timeout_s * 1000, 10 * 60000));
        for (;;) {
            const state = await read(await request(`/api/v1/ledger/launches/${launch}`));
            const result = { agent: { path, launch_id: launch, tmux_target: state.tmux_target ?? null, session_uuid: session, message_id: null, wake_request_id: null } };
            if (state.status === "launched")
                return { status: "succeeded", result };
            if (state.status === "failed")
                return { status: "failed", result, error: state.error ?? "The launch failed on this device." };
            if (Date.now() >= until)
                return { status: "failed", result, error: `Launch ${launch} was still ${state.status ?? "unknown"}; it may yet start.` };
            await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 5000));
        }
    }
}
export type AgentRunHooks = {
    resume?: TaskStart;
    onLaunch?: (id: number) => void;
    onDeliver?: () => boolean;
};
export function runJobCommand(job: CommandJob, runId: number, home = os.homedir(), env: NodeJS.ProcessEnv = {}, onSpawn?: (pid: number | null) => void, retryDelays: readonly number[] = SPAWN_RETRY_DELAYS_MS): Promise<{
    status: "succeeded" | "failed";
    result: unknown;
    error?: string;
}> {
    return new Promise(resolve => {
        const cwd = job.cwd ?? home;
        if (!Array.isArray(job.argv) || !job.argv.length || !path.isAbsolute(job.argv[0]))
            return resolve({ status: "failed", result: null, error: "The job's program is not an absolute path." });
        try {
            if (!fs.statSync(cwd).isDirectory())
                throw new Error();
        }
        catch {
            return resolve({ status: "failed", result: null, error: `The job's folder does not exist on this device: ${cwd}` });
        }
        const started = Date.now(), out: Buffer[] = [], err: Buffer[] = [];
        const keep = (list: Buffer[], chunk: Buffer) => { list.push(chunk); while (list.length > 1 && Buffer.concat(list.slice(1)).length >= TAIL_BYTES)
            list.shift(); };
        let timedOut = false, settled = false, stopped: string | null = null;
        const start = (attempt: number) => {
            const failedStart = (error: Error) => {
                const code = (error as NodeJS.ErrnoException).code;
                if (code && TRANSIENT_SPAWN_CODES.has(code) && attempt < retryDelays.length) {
                    console.error(`earmark: job ${job.name} run ${runId} could not start (${code}); retry ${attempt + 1} of ${retryDelays.length} in ${retryDelays[attempt]} ms`);
                    const retry = setTimeout(() => start(attempt + 1), retryDelays[attempt]);
                    runningJobs.set(runId, { kill: reason => {
                            clearTimeout(retry);
                            runningJobs.delete(runId);
                            resolve({ status: "failed", result: { duration_ms: Date.now() - started, start_attempts: attempt + 1 }, error: reason });
                        } });
                    return;
                }
                runningJobs.delete(runId);
                resolve({ status: "failed", result: { duration_ms: Date.now() - started, start_attempts: attempt + 1 },
                    error: `Could not start the job's program: ${code ?? error.message}${attempt ? ` (after ${attempt + 1} attempts)` : ""}` });
            };
            let child: ReturnType<typeof spawn>;
            try {
                child = spawn(job.argv[0], job.argv.slice(1), { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...jobEnvironment(job.name, runId), ...env } });
            }
            catch (error) {
                failedStart(error as Error);
                return;
            }
            if (child.pid === undefined) {
                child.once("error", failedStart);
                return;
            }
            try {
                onSpawn?.(child.pid ?? null);
            }
            catch { }
            const group = (signal: NodeJS.Signals) => { try {
                if (child.pid)
                    process.kill(-child.pid, signal);
            }
            catch { } };
            const timer = setTimeout(() => { timedOut = true; group("SIGTERM"); setTimeout(() => group("SIGKILL"), 10000).unref(); }, job.timeout_s * 1000);
            runningJobs.set(runId, { kill: reason => { stopped = reason; group("SIGTERM"); setTimeout(() => group("SIGKILL"), 10000).unref(); } });
            child.stdout!.on("data", chunk => keep(out, chunk));
            child.stderr!.on("data", chunk => keep(err, chunk));
            const finish = (value: {
                status: "succeeded" | "failed";
                result: unknown;
                error?: string;
            }) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                runningJobs.delete(runId);
                resolve(value);
            };
            child.on("error", error => finish({ status: "failed", result: { duration_ms: Date.now() - started },
                error: `Could not start the job's program: ${(error as NodeJS.ErrnoException).code ?? error.message}` }));
            child.on("close", (code, signal) => {
                const result = { exit_code: code, signal, timed_out: timedOut, duration_ms: Date.now() - started, stdout_tail: tail(out), stderr_tail: tail(err) };
                finish({ status: code === 0 && !timedOut && !stopped ? "succeeded" : "failed", result, ...(stopped ? { error: stopped } : {}) });
            });
        };
        start(0);
    });
}
const journalFor = (deps: RunnerDeps): DeviceTaskJournal | null => deps.journal !== undefined ? deps.journal : deps.fetch ? null : new DeviceTaskJournal();
const pidAlive = (pid: number) => { try {
    process.kill(pid, 0);
    return true;
}
catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
} };
export async function runDeviceTaskPass(cfg: EarmarkConfig, hubUrl: string, token: string, deps: RunnerDeps = {}): Promise<number> {
    if (claiming)
        return 0;
    claiming = true;
    const call = deps.fetch ?? fetch, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const journal = journalFor(deps), clock = deps.now ?? Date.now, alive = deps.processAlive ?? pidAlive;
    const keep = <T>(step: () => T): T | null => {
        try {
            return step();
        }
        catch (error) {
            console.error(`[device-task] journal: ${(error as Error).message}`);
            return null;
        }
    };
    const owner = (id: number) => `${journal?.dir}|${hubUrl}|${id}`;
    const send = async (report: Report) => {
        try {
            const response = await call(`${hubUrl}/api/v1/ledger/devices/tasks/${report.id}/report`, { method: "POST", headers,
                body: JSON.stringify({ token: report.token, status: report.status, result: report.result, error: report.error }), signal: AbortSignal.timeout(15000) });
            if (response.status >= 500)
                unsent.push(report);
            else if (report.journaled && journal) {
                keep(() => journal.remove(report.id));
                owned.delete(owner(report.id));
            }
        }
        catch {
            unsent.push(report);
        }
    };
    const settle = (task: Task, outcome: {
        status: "succeeded" | "failed";
        result?: unknown;
        error?: string;
    }) => {
        const stored = journal ? keep(() => journal.update(hubUrl, task.id, { phase: "reporting", report: outcome })) : null;
        return send({ id: task.id, token: task.claim_token, ...outcome, journaled: stored !== null });
    };
    try {
        for (const report of unsent.splice(0))
            await send(report);
        const orphans = journal ? keep(() => journal.entries(hubUrl).filter(e => !owned.has(owner(e.taskId)))) ?? [] : [];
        for (const entry of orphans.filter(e => e.phase === "reporting" && e.report)) {
            owned.add(owner(entry.taskId));
            await send({ id: entry.taskId, token: entry.claimToken, ...entry.report!, journaled: true });
        }
        const jobs = (deps.jobSwitch ?? localJobSwitch)();
        if (jobs.killed)
            for (const run of runningJobs.values())
                run.kill("Stopped by this device's kill switch (deviceJobs.killed).");
        const updates = deps.updateStatus ?? hubUpdateStatus;
        const holdJobs = holdAfterUpdate || updates()?.status === "running";
        let body: {
            supported?: Supported;
            tasks?: Task[];
            running?: Task[];
            drift?: Drift;
            hub?: boolean;
        };
        const acks = toAck.get(hubUrl) ?? new Set<number>(), sentAcks = [...acks].slice(0, 200);
        toAck.set(hubUrl, acks);
        try {
            const reportKey = `${hubUrl}|${cfg.machineName}`, last = checkoutReported.get(reportKey);
            const checkout = last === undefined || clock() - last >= 60000 ? await (deps.checkout ?? collectCheckoutFacts)() : undefined;
            const response = await call(`${hubUrl}/api/v1/ledger/devices/tasks/claim`, { method: "POST", headers,
                body: JSON.stringify({ checkout, capacity: deps.capacity?.(), running: VERSION, jobs: jobs.enabled, killed: jobs.killed, hold_jobs: holdJobs, harnesses: (deps.harnesses ?? (() => localHarnessFacts(Date.now(), name => may("login-shell", cfg) ? resolveLoginBin(name) : findBin(name), h => may(h === "codex" ? "usage-codex" : "usage-claude", cfg))))(),
                    ...(journal ? { offers: true, ack: sentAcks } : {}) }), signal: AbortSignal.timeout(15000) });
            if (!response.ok)
                return 0;
            body = await response.json() as typeof body;
            for (const id of sentAcks)
                acks.delete(id);
            if (checkout)
                checkoutReported.set(reportKey, clock());
        }
        catch {
            return 0;
        }
        const repeats = new Set<number>();
        if (journal)
            for (const task of body.tasks ?? [])
                if (task.kind === "job" && task.job) {
                    if (owned.has(owner(task.id)) || runningJobs.has(task.id) || keep(() => journal.get(hubUrl, task.id)) !== null) {
                        repeats.add(task.id);
                        acks.add(task.id);
                        console.log(`[device-task] ${task.id}: offered again; already journaled, confirming without running it again`);
                        continue;
                    }
                    const { claim_token: _token, ...row } = task;
                    if (keep(() => journal.write({ hub: hubUrl, taskId: task.id, claimToken: task.claim_token, phase: "claimed", task: row })) !== null) {
                        owned.add(owner(task.id));
                        acks.add(task.id);
                    }
                }
        if (repeats.size)
            body.tasks = (body.tasks ?? []).filter(task => !repeats.has(task.id));
        const inFlight = deps.launchesInFlight ?? (() => new LaunchJournal().inFlight());
        const startedRuns = () => journal ? keep(() => journal.inFlight().length) ?? runningJobs.size : runningJobs.size;
        let restart = false, draining = false;
        for (const task of body.running ?? []) {
            const job = updates(), expected = task.result?.update_job_id;
            if (job && job.id === expected && ["queued", "running"].includes(job.status))
                continue;
            if (job && job.id === expected && job.status === "succeeded") {
                draining = true;
                if (startedRuns() || inFlight().length)
                    continue;
                await send({ id: task.id, token: task.claim_token, status: "succeeded",
                    result: { ...task.result, installed: job.version ?? null, finished_at: job.finished_at, restart: "requested" } });
                restart = true;
                continue;
            }
            await send({ id: task.id, token: task.claim_token, status: "failed", result: { ...task.result, log_tail: logTail(job?.log_path) },
                error: job && job.id === expected ? job.error ?? "The update failed; see its log." : "This device has no record of that update job any more." });
        }
        const machine = (body as {
            machine?: string;
        }).machine ?? cfg.machineName;
        const runJob = (task: Task, resume?: TaskStart) => {
            const job = task.job!;
            const started = (patch: Partial<TaskStart>): boolean => !journal
                || keep(() => journal.update(hubUrl, task.id, { phase: "started", start: { at: resume?.at ?? new Date(clock()).toISOString(), ...patch } })) !== null;
            const skip = !resume && job.kind === "agent" && job.agent.hours && !withinHours(job.agent.hours, new Date(clock()));
            const enforce = !resume && !skip && job.kind === "agent" && job.agent.mode === "fresh" && job.agent.prelaunch?.mode === "enforce" ? job.agent.prelaunch : null;
            if (!resume && !skip && !enforce && !started({})) {
                void settle(task, { status: "failed", result: null, error: NOT_RECORDED });
                return;
            }
            const shadow = !resume && !skip && job.kind === "agent" && job.agent.mode === "fresh" && job.agent.prelaunch?.mode === "shadow" ? job.agent.prelaunch : null;
            const shadowHome = deps.home ?? os.homedir();
            const shadowBase = { task: task.id, job_id: job.id, job: job.name, job_revision: (job as AgentJob).revision ?? null, slot: task.slot ?? null, program: shadow?.argv[0] ?? null, version: 1 };
            if (shadow)
                void runPrelaunchDecide(shadow, { version: 1, mode: "shadow", job: { id: job.id, name: job.name, revision: (job as AgentJob).revision ?? 0, cwd: (job as AgentJob).agent.cwd },
                    task: { id: task.id, slot: task.slot ?? null }, fresh: true, daemon_home: shadowHome, now: new Date(clock()).toISOString() })
                    .then(d => appendShadowRecord(shadowHome, { kind: "decision", at: new Date(clock()).toISOString(), ...shadowBase, decision: d.decision,
                    problem: d.problem, reason: d.reason, observed: d.observed, ms: d.ms }))
                    .catch(() => { });
            const launchAgent = () => runAgentJob(job as AgentJob, machine, (route, init = {}) => call(`${hubUrl}${route}`, { ...init, headers, signal: AbortSignal.timeout(15000) }), deps.agentPoll, { id: task.id, token: task.claim_token }, { resume, onLaunch: id => { started({ launch_id: id }); }, onDeliver: () => started({ path: "wake" }) });
            const enforced = (spec: JobPrelaunch) => runPrelaunchDecide(spec, { version: 1, mode: "enforce", job: { id: job.id, name: job.name, revision: (job as AgentJob).revision ?? 0, cwd: (job as AgentJob).agent.cwd },
                task: { id: task.id, slot: task.slot ?? null }, fresh: true, daemon_home: shadowHome, now: new Date(clock()).toISOString() })
                .then(d => {
                const prelaunch = { mode: "enforce", program: spec.argv[0], decision: d.decision, problem: d.problem, reason: d.reason, observed: d.observed, ms: d.ms };
                appendShadowRecord(shadowHome, { kind: "decision", at: new Date(clock()).toISOString(), ...shadowBase, program: spec.argv[0], mode: "enforce",
                    decision: d.decision, problem: d.problem, reason: d.reason, observed: d.observed, ms: d.ms });
                if (d.decision === "DEFER" && !d.problem) {
                    console.info(`[device-jobs] ${job.name} task ${task.id}: launch skipped by its prelaunch check (${d.ms} ms): ${d.reason ?? "no reason given"}`);
                    const log = recordPrelaunchSkip(job as AgentJob, task.id, task.slot ?? null, d.reason, new Date(clock()));
                    if (log)
                        console.info(`[device-jobs] ${job.name} task ${task.id}: prelaunch skip ${log.appended ? `logged in ${log.file}${log.commit ? ` (commit ${log.commit})` : log.commit_error ? ` (commit failed: ${log.commit_error})` : ""}` : `not logged: ${log.error}`}`);
                    return { status: "succeeded" as const, result: { skipped: `prelaunch: ${d.reason ?? "deferred"}`, prelaunch, ...(log ? { log } : {}) } as unknown };
                }
                console.info(`[device-jobs] ${job.name} task ${task.id}: prelaunch check says launch${d.problem ? ` (${d.problem})` : ""}: ${d.reason ?? "no reason given"}`);
                if (!started({}))
                    return { status: "failed" as const, result: { prelaunch } as unknown, error: NOT_RECORDED };
                return launchAgent().then(o => ({ ...o, result: { ...((o.result ?? {}) as object), prelaunch } as unknown }));
            });
            const run = skip ? Promise.resolve(recordHoursSkip(job as AgentJob, task.id, task.slot ?? null, new Date(clock())))
                : enforce ? enforced(enforce)
                    : job.kind === "agent" ? launchAgent()
                        : runJobCommand(job, task.id, deps.home, {}, pid => { started({ pid }); });
            void run.catch(error => ({ status: "failed" as const, result: null, error: (error as Error).message }))
                .then(outcome => {
                const reported = settle(task, { status: outcome.status,
                    result: job.kind === "agent" ? { ...(outcome.result ?? {}), dispatch: { harness: job.agent.harness, model: job.agent.model,
                            effort: job.agent.effort, fallback: job.fallback_active === true } } : outcome.result, error: outcome.error });
                if (shadow)
                    void Promise.resolve(reported).finally(() => appendShadowRecord(shadowHome, { kind: "outcome", at: new Date(clock()).toISOString(), ...shadowBase,
                        status: outcome.status, agent_path: (outcome.result as any)?.agent?.path ?? null, error: outcome.error ? String(outcome.error).slice(0, 200) : null }));
                return reported;
            });
        };
        const forbidden = jobs.killed ? `Not started: device jobs are stopped on ${machine} by its kill switch (deviceJobs.killed).`
            : !jobs.enabled ? `Not started: device jobs are not enabled on ${machine} (deviceJobs.enabled).` : null;
        for (const entry of orphans.filter(e => e.phase !== "reporting")) {
            const task = { ...entry.task, id: entry.taskId, claim_token: entry.claimToken } as Task;
            if (entry.phase === "claimed") {
                if (Date.parse(String((entry.task as {
                    deadline_at?: unknown;
                }).deadline_at ?? "")) <= clock()) {
                    keep(() => journal!.remove(entry.taskId));
                    continue;
                }
                if (draining || restart)
                    continue;
                owned.add(owner(entry.taskId));
                if (forbidden)
                    await settle(task, { status: "failed", result: null, error: forbidden });
                else
                    runJob(task);
                continue;
            }
            owned.add(owner(entry.taskId));
            const start = entry.start ?? { at: entry.updatedAt };
            if (task.job?.kind === "agent" && (start.launch_id || (start.path === "wake" && !forbidden))) {
                runJob(task, start);
                continue;
            }
            const pid = start.pid ?? null, running = pid ? alive(pid) : null;
            await settle(task, { status: "failed", result: { interrupted: true, started_at: start.at, pid, still_running: running },
                error: `Interrupted: this device's daemon restarted while the run was in progress${pid ? ` (its process ${pid} ${running ? "is still running" : "has ended"})` : ""}. Its outcome is unknown, so it is not run again.` });
        }
        for (const task of body.tasks ?? []) {
            if (task.kind === "check") {
                try {
                    const doctor = await (deps.doctor ?? collectDoctor)(cfg), build = (deps.build ?? buildFacts)(body.supported ?? null);
                    if (build.build_stale) {
                        doctor.sections.push({ title: "build", lines: [{ state: "warn", text: "dist/ is older than the checked-out commit — rebuild (npx tsc), then restart the daemon" }] });
                        doctor.warned++;
                    }
                    await send({ id: task.id, token: task.claim_token, status: "succeeded", result: { doctor, build } });
                }
                catch (error) {
                    await send({ id: task.id, token: task.claim_token, status: "failed", error: `Check failed: ${(error as Error).message}` });
                }
            }
            else if (task.kind === "update" || task.kind === "restart") {
                if (cfg.role !== "agent") {
                    await send({ id: task.id, token: task.claim_token, status: "failed", error: "The hub updates and restarts from its own reviewed checkout." });
                    continue;
                }
                if (task.kind === "restart") {
                    const still = await drainLaunches(inFlight, deps.drain);
                    await send({ id: task.id, token: task.claim_token, status: "succeeded",
                        result: { from: VERSION, restart: "requested", interrupted_jobs: startedRuns(), interrupted_launches: still } });
                    restart = true;
                    continue;
                }
                try {
                    const job = (deps.startUpdate ?? (c => startHubUpdate(c, { env: { EARMARK_UPDATE_NO_RESTART: "1" }, running: VERSION })))(cfg);
                    await send({ id: task.id, token: task.claim_token, status: "running", result: { from: VERSION, update_job_id: job.id } });
                }
                catch (error) {
                    await send({ id: task.id, token: task.claim_token, status: "failed", error: (error as Error).message });
                }
            }
            else if (task.kind === "harness-update" && ["claude-code", "codex"].includes((task as {
                slot?: string;
            }).slot ?? "")) {
                const harness = (task as {
                    slot?: string;
                }).slot as Harness;
                void (deps.harnessUpdate ?? runHarnessUpdate)(harness, task.id).catch(error => ({ status: "failed" as const, result: { harness }, error: (error as Error).message }))
                    .then(outcome => send({ id: task.id, token: task.claim_token, status: outcome.status, result: outcome.result, error: outcome.error }));
            }
            else if (task.kind === "job" && task.job && (draining || restart)) {
                if (journal && owned.has(owner(task.id))) {
                    owned.delete(owner(task.id));
                    continue;
                }
                await send({ id: task.id, token: task.claim_token, status: "failed", error: "Not started: the device is restarting into an updated build." });
            }
            else if (task.kind === "job" && task.job && forbidden) {
                await settle(task, { status: "failed", result: null, error: forbidden });
            }
            else if (task.kind === "job" && task.job) {
                runJob(task);
            }
            else
                await send({ id: task.id, token: task.claim_token, status: "failed", error: `This device does not run ${task.kind} tasks.` });
        }
        const auto = restart || draining || (body.running?.length ?? 0) > 0 || (body.tasks ?? []).some(t => t.kind === "update" || t.kind === "restart")
            ? { holdJobs: false, restart: false }
            : await runAutoUpdatePass(cfg, body, { ...deps.autoUpdate, checkout: deps.autoUpdate?.checkout ?? deps.checkout,
                busy: () => startedRuns() > 0 || inFlight().length > 0 });
        restart ||= auto.restart;
        holdAfterUpdate = (draining && !restart) || auto.holdJobs;
        if (restart)
            (deps.restart ?? restartDaemon)();
        return body.tasks?.length ?? 0;
    }
    finally {
        claiming = false;
    }
}
