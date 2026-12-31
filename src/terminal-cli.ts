import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import type { EarmarkConfig } from "./types.js";
import { findBin } from "./bin.js";
import { TmuxRuntime, quote } from "./tmux-runtime.js";
import { effortError, validEffort } from "./launch-defaults.js";
export const NEW_HELP = `usage: earmark new [codex|claude] [options]

Open a new agent here if you are in a tmux shell, or in an Earmark window.
New windows share earmark-01; full groups overflow after 16 total panes.
The resident assistant uses its own reserved terminal session.

  --cwd <folder>    Working folder (default: current directory)
  --name <name>     Agent name (default: a random available friendly name)
  --model <model>   Override this harness's configured model
  --effort <level>  Codex reasoning or Claude effort (Claude: medium, high, xhigh, max)
  --prompt <text>  Send an opening prompt
  --no-prompt      Open quietly (the default); also disables its heartbeat
  --detach         Create a separate window without attaching or reusing this pane

Codex is the default. Use 'earmark new claude' for Claude Code. Native tool approvals follow your private launch policy. Fresh installations keep approval prompts enabled.
Without --model or --effort the hub's configured defaults apply; Claude's fallback
is claude-opus-5-5 at medium effort.
Without --prompt, no input is sent; finish any startup screen yourself.
Use 'earmark attach [session]' to return later.`;
export function parseNew(args: string[], cwd = process.cwd()) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
            cwd: { type: "string" }, name: { type: "string" }, model: { type: "string" }, effort: { type: "string" }, prompt: { type: "string" },
            "no-prompt": { type: "boolean" }, detach: { type: "boolean" }, help: { type: "boolean", short: "h" },
        } });
    if (values.help)
        return null;
    if (positionals.length > 1 || !["codex", "claude", "claude-code"].includes(positionals[0] ?? "codex"))
        throw new Error(NEW_HELP);
    if (values["no-prompt"] && values.prompt !== undefined)
        throw new Error("Choose --prompt or --no-prompt, not both.");
    if (values.prompt !== undefined && (!values.prompt.trim() || values.prompt.length > 4000))
        throw new Error("The opening prompt must contain 1–4000 characters.");
    const harness = positionals[0] === "claude" || positionals[0] === "claude-code" ? "claude-code" : "codex";
    if (values.effort !== undefined && !validEffort(harness, values.effort))
        throw new Error(`${effortError(harness).replace(/^i/, "I")}.`);
    const folder = fs.realpathSync(path.resolve(cwd, (values.cwd ?? cwd).replace(/^~(?=$|\/)/, os.homedir())));
    if (!fs.statSync(folder).isDirectory())
        throw new Error("The working folder must be a directory.");
    return { harness, cwd: folder, name: values.name, model: values.model, reasoning_effort: values.effort,
        prompt: values.prompt ?? "", no_prompt: values.prompt === undefined, detached: !!values.detach };
}
export function connectionArgs(target: string, insideTmux = !!process.env.TMUX): string[] {
    return [insideTmux ? "switch-client" : "attach-session", "-t", target];
}
function connect(target: string) {
    const binary = findBin("tmux");
    if (!binary)
        throw new Error("tmux is not installed on this device.");
    const result = spawnSync(binary, connectionArgs(target), { stdio: "inherit" });
    if (result.error)
        throw result.error;
    if (result.status !== 0)
        throw new Error(`Could not attach. Run: tmux attach-session -t ${quote(target)}`);
}
type Options = {
    fetch?: typeof fetch;
    runtime?: TmuxRuntime;
    connect?: typeof connect;
    log?: (message: string) => void;
    interactive?: boolean;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    timeoutMs?: number;
    tmuxPane?: string;
};
type LaunchResult = {
    status: string;
    tmux_target?: string | null;
    tmux_pane_id?: string | null;
    error?: string | null;
};
export async function newTerminal(args: string[], cfg: EarmarkConfig, options: Options = {}): Promise<void> {
    const log = options.log ?? console.log, parsed = parseNew(args);
    if (!parsed) {
        log(NEW_HELP);
        return;
    }
    if (!cfg.hub.token)
        throw new Error("This device needs its Earmark token. Run: earmark ledger install");
    const runtime = options.runtime ?? new TmuxRuntime();
    runtime.run(["-V"]);
    const interactive = options.interactive ?? (!!process.stdin.isTTY && !!process.stdout.isTTY);
    const hub = (cfg.role === "agent" ? cfg.hub.url : `http://127.0.0.1:${cfg.hub.port}`).replace(/\/$/, "");
    const request = async <T>(route: string, body?: unknown): Promise<T> => {
        const response = await (options.fetch ?? fetch)(hub + "/api/v1/ledger" + route, {
            method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${cfg.hub.token}`, "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000),
        });
        let data: any;
        try {
            data = await response.json();
        }
        catch {
            throw new Error(`Earmark returned an unreadable response (HTTP ${response.status}).`);
        }
        if (!response.ok)
            throw new Error(data?.error || `Earmark returned HTTP ${response.status}.`);
        return data as T;
    };
    const policy = await request<{
        machine: string;
        launch_executor_version?: number;
    }>("/collection-policy");
    if (typeof policy.machine !== "string" || !policy.machine)
        throw new Error("Earmark could not identify this device from its token.");
    const { detached, ...launch } = parsed;
    const currentPane = options.tmuxPane ?? (process.env.TMUX ? process.env.TMUX_PANE : undefined);
    if (interactive && !detached && currentPane && (policy.launch_executor_version ?? 0) < 4)
        throw new Error("Update the Earmark hub before reusing a tmux pane. Nothing was queued.");
    const reuse = interactive && !detached && currentPane ? runtime.reservePane(currentPane, options.timeoutMs) : null;
    const release = () => { if (reuse)
        runtime.releasePane(reuse); };
    const interrupt = () => { release(); process.exit(130); };
    const terminate = () => { release(); process.exit(143); };
    if (reuse) {
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", terminate);
        process.once("exit", release);
    }
    try {
        let id: number;
        let agentName: string | undefined;
        try {
            const queued = await request<{
                id: number;
                agent_name?: string;
            }>("/launches", { ...launch, machine: policy.machine, ...(reuse ? { reuse_pane: reuse } : {}) });
            if (!Number.isSafeInteger(queued.id) || queued.id < 1)
                throw new Error("No launch ID returned.");
            id = queued.id;
            agentName = queued.agent_name;
        }
        catch (error) {
            throw new Error(`${(error as Error).message} Check Earmark's launch history before retrying if the request may have reached the hub.`);
        }
        log(`Queued ${agentName ? `${agentName} ` : ""}#${id} on ${policy.machine}.${reuse ? " This pane will become the agent; Ctrl-C cancels while waiting." : " Waiting for the device daemon…"}`);
        const now = options.now ?? Date.now, deadline = now() + (options.timeoutMs ?? 90000);
        const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
        let result: LaunchResult | undefined;
        try {
            while (now() < deadline) {
                result = await request<LaunchResult>(`/launches/${id}`);
                if (result.status === "launched" || result.status === "failed")
                    break;
                await sleep(1000);
            }
        }
        catch (error) {
            throw new Error(`Launch #${id} is already queued. ${(error as Error).message} Check ${hub}/api/v1/ledger/launches/${id}; do not queue a duplicate.`);
        }
        const target = result?.tmux_pane_id || result?.tmux_target;
        if (result?.status === "failed") {
            if (target)
                log(`Inspect the open pane: tmux attach-session -t ${quote(target)}`);
            throw new Error(`Launch #${id}: ${result.error || "startup failed"}`);
        }
        if (result?.status !== "launched" || !target)
            throw new Error(`Launch #${id} is ${result?.status || "pending"}. Check ${hub}/api/v1/ledger/launches/${id}; it may still start. Do not queue a duplicate.`);
        log(`Opened ${parsed.harness} in ${result.tmux_target || target}.`);
        if (!detached && interactive && !reuse)
            (options.connect ?? connect)(target);
        else
            log(`tmux attach-session -t ${quote(target)}`);
    }
    finally {
        release();
        if (reuse) {
            process.removeListener("SIGINT", interrupt);
            process.removeListener("SIGTERM", terminate);
            process.removeListener("exit", release);
        }
    }
}
export function attachTerminal(args: string[], options: Options = {}): void {
    if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
        (options.log ?? console.log)("usage: earmark attach [session]\nAttach to an existing Earmark tmux session on this device.");
        return;
    }
    if (args.length > 1 || args.some((arg) => arg.startsWith("-")))
        throw new Error("usage: earmark attach [session]");
    const runtime = options.runtime ?? new TmuxRuntime();
    const sessions = [...new Set([...runtime.sessions(), ...runtime.panes().map((pane) => pane.session)])];
    const session = args[0] ?? sessions[0];
    if (!session)
        throw new Error("No Earmark tmux session yet. Run 'earmark new' to start one.");
    if (!sessions.includes(session))
        throw new Error(`No Earmark tmux session named ${session}. Available: ${sessions.join(", ") || "none"}`);
    if (options.interactive ?? (!!process.stdin.isTTY && !!process.stdout.isTTY))
        (options.connect ?? connect)(`=${session}`);
    else
        (options.log ?? console.log)(`tmux attach-session -t ${quote("=" + session)}`);
}
