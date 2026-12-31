import { checkSetupCheckout } from "./snapshot-setup-checkout.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { createConnection } from "node:net";
import { CONFIG_PATH, EARMARK_DIR, saveConfig } from "./config.js";
import { findBin } from "./bin.js";
import { parseCodexLoginStatus } from "./subscription-observer.js";
import { enrollLocalMachine } from "./local-enrollment.js";
import { freshSetupPoll, readSetupRuntime } from "./setup-runtime.js";
import { finishSetupIntegrationUndo, hasSetupIntegrationBackup, installSetupIntegration, retargetSetupIntegration, undoSetupIntegration } from "./setup-integration.js";
import type { EarmarkConfig } from "./types.js";
import { accountExistsOnDisk } from "./account-presence.js";
const STATE = path.join(EARMARK_DIR, "setup.json");
const LOG = path.join(EARMARK_DIR, "setup-hub.log");
type State = {
    run: string;
    port: number;
    pid?: number;
    processStarted?: string;
    startedAt?: number;
    integration?: "not-asked" | "declined" | "installed";
    complete?: boolean;
    harness?: string;
};
const HELP = "usage: earmark setup [--port <port>] [--no-integration] | --undo-integration | --finish-integration-undo | --stop\nStart a local hub, create your account, and connect this computer.\n--finish-integration-undo: after manually reviewing files left by undo, archive the journal and keep those files.";
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
export function setupCommand(script = process.argv[1], node = process.execPath): string {
    return script && /\.[cm]?js$/.test(script) ? `${quote(node)} ${quote(path.resolve(script))}` : "earmark";
}
export const FIRST_AGENT_PROMPT = "Fetch /llms.txt with scripts/hub-get.mjs from the checkout named in ~/.earmark/repo-path. Follow the guide to register with Earmark, pin yourself under Chats, and send me a hello there. Check the send response before saying it was sent: HTTP 202 with held:true means not delivered yet; read the check, review your message, then send again with checked:true. Confirm a delivered message id. Never display the machine token.";
const writeState = (state: State) => {
    const tmp = STATE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE);
};
type Probe = (name: string, args: string[]) => {
    status: number | null;
    stdout?: string;
    stderr?: string;
} | null;
export function setupRequirements(probe: Probe = (name, args) => {
    const bin = findBin(name);
    if (!bin)
        return null;
    const result = spawnSync(bin, args, { encoding: "utf8", timeout: 10000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}, nodeVersion = process.versions.node, platform = process.platform): {
    harness: "codex" | "claude" | null;
    missing: string[];
} {
    const missing: string[] = [];
    const brew = platform === "darwin";
    if (Number(nodeVersion.split(".")[0]) < 20)
        missing.push(`Node 20 or newer is needed. Run: ${brew ? "brew install node@22" : "nvm install 22"}`);
    if (probe("tmux", ["-V"])?.status !== 0)
        missing.push(`tmux is needed. Run: ${brew ? "brew install tmux" : "sudo apt-get install tmux"}`);
    if (probe("zsh", ["--version"])?.status !== 0)
        missing.push(`zsh is needed by the launcher. Run: ${brew ? "brew install zsh" : "sudo apt-get install zsh"}`);
    const codex = probe("codex", ["login", "status"]);
    const claude = probe("claude", ["auth", "status", "--json"]);
    if (codex && ["subscription", "api-key"].includes(parseCodexLoginStatus(codex.status ?? 1, (codex.stdout ?? "") + (codex.stderr ?? "")).auth_mode))
        return { harness: "codex", missing };
    if (claude?.status === 0) {
        try {
            const auth = JSON.parse(claude.stdout ?? "");
            if (auth.loggedIn === true && auth.error == null)
                return { harness: "claude", missing };
        }
        catch { }
    }
    if (!codex && !claude)
        missing.push("Install an agent CLI. Run: npm install -g @openai/codex; then: codex login");
    else if (codex)
        missing.push("A Codex sign-in is needed. Run: codex login");
    else
        missing.push("A Claude Code sign-in is needed. Run: claude auth login");
    return { harness: null, missing };
}
async function authStatus(url: string): Promise<{
    usersExist: boolean;
} | null> {
    try {
        const response = await fetch(url + "/api/v1/auth/status", { signal: AbortSignal.timeout(2000), redirect: "error" });
        if (!response.ok)
            return null;
        const value = await response.json() as {
            usersExist?: unknown;
        };
        return typeof value.usersExist === "boolean" ? { usersExist: value.usersExist } : null;
    }
    catch {
        return null;
    }
}
function isSetupHub(state: State | null): boolean {
    if (!state?.pid)
        return false;
    try {
        process.kill(state.pid, 0);
    }
    catch {
        return false;
    }
    const receipt = readSetupRuntime();
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    const command = spawnSync("/bin/ps", ["-p", String(state.pid), "-o", "lstart=,command="], { encoding: "utf8", timeout: 2000 });
    const started = state.processStarted || (receipt?.run === state.run && receipt.pid === state.pid && receipt.port === state.port ? receipt.processStarted : undefined);
    return !!started && command.status === 0 && command.stdout.trim().startsWith(started + " ") && command.stdout.includes(cli + " start");
}
function freePort(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = createConnection({ host: "127.0.0.1", port });
        const finish = (free: boolean) => { socket.destroy(); resolve(free); };
        socket.once("connect", () => finish(false));
        socket.once("error", error => finish((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
        socket.setTimeout(1000, () => finish(false));
    });
}
async function stopSetupHub(state: State): Promise<void> {
    if (!state.pid)
        return;
    try {
        process.kill(state.pid, 0);
    }
    catch {
        return;
    }
    if (!isSetupHub(state))
        throw new Error("Could not verify that this process is the hub started by setup. No process was stopped.");
    process.kill(state.pid, "SIGTERM");
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        try {
            process.kill(state.pid, 0);
        }
        catch {
            return;
        }
        await pause(100);
    }
    throw new Error("The setup hub is still stopping. Wait, then run earmark setup again.");
}
export async function setup(args: string[], cfg: EarmarkConfig, options: {
    requirements?: typeof setupRequirements;
} = {}): Promise<void> {
    const lock = path.join(EARMARK_DIR, "setup.lock");
    const claim = randomUUID();
    if (fs.existsSync(lock)) {
        const raw = fs.readFileSync(lock, "utf8");
        const previous = raw.trim() ? JSON.parse(raw) as {
            pid: number;
        } : null;
        let alive = false;
        if (previous && Number.isSafeInteger(previous.pid) && previous.pid > 1)
            try {
                process.kill(previous.pid, 0);
                alive = true;
            }
            catch { }
        if (alive)
            throw new Error("Setup is already running in another terminal. Finish or stop that setup first.");
        fs.rmSync(lock);
    }
    const temporary = lock + "." + claim;
    fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, claim }), { mode: 0o600 });
    try {
        fs.linkSync(temporary, lock);
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
    const release = () => {
        try {
            if (JSON.parse(fs.readFileSync(lock, "utf8")).claim === claim)
                fs.rmSync(lock);
        }
        catch { }
    };
    const interrupt = () => { release(); process.exit(130); };
    const terminate = () => { release(); process.exit(143); };
    process.once("exit", release);
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    try {
        await setupSession(args, cfg, options);
    }
    finally {
        release();
        process.removeListener("exit", release);
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
    }
}
async function setupSession(args: string[], cfg: EarmarkConfig, options: {
    requirements?: typeof setupRequirements;
}): Promise<void> {
    const command = setupCommand();
    const { values, positionals } = parseArgs({ args, options: {
            port: { type: "string" }, "no-integration": { type: "boolean" }, "undo-integration": { type: "boolean" }, "finish-integration-undo": { type: "boolean" }, stop: { type: "boolean" }, help: { type: "boolean", short: "h" },
        } });
    if (values.help) {
        console.log(HELP);
        return;
    }
    if (positionals.length)
        throw new Error(HELP);
    try {
        JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
    catch {
        throw new Error("The local configuration is unreadable. Repair config.json before setup; it was left unchanged.");
    }
    if (values["finish-integration-undo"]) {
        if (values["undo-integration"])
            throw new Error("Choose undo or finish after review, not both.");
        const archive = finishSetupIntegrationUndo();
        if (fs.existsSync(STATE)) {
            const state = JSON.parse(fs.readFileSync(STATE, "utf8")) as State;
            state.integration = "not-asked";
            writeState(state);
        }
        console.log(`Recovery review recorded. Your files were kept exactly as reviewed. The private journal is archived at ${archive}. Run ${command} setup to choose integration again.`);
        return;
    }
    if (values["undo-integration"]) {
        undoSetupIntegration();
        if (fs.existsSync(STATE)) {
            const state = JSON.parse(fs.readFileSync(STATE, "utf8")) as State;
            state.integration = "declined";
            writeState(state);
        }
        console.log("Earmark integration was undone. Your other settings were kept.");
        return;
    }
    let state: State | null = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : null;
    if (values.stop) {
        if (!state)
            throw new Error("There is no hub managed by setup; the existing installation was left unchanged.");
        await stopSetupHub(state);
        console.log(`The local setup hub is stopped. Run ${command} setup to start it again.`);
        return;
    }
    if (!state && cfg.hub.token) {
        console.log("This computer is already enrolled. No settings changed.");
        return;
    }
    if (cfg.role !== "hub")
        throw new Error("Setup runs on the computer hosting your hub; this agent installation was left unchanged.");
    const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    checkSetupCheckout(EARMARK_DIR, checkout);
    console.log(`Earmark setup uses this folder: ${checkout}. Keep it here; run setup from this folder to resume.`);
    const port = values.port === undefined ? state?.port ?? cfg.hub.port : Number(values.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535)
        throw new Error("Choose a port from 1024 to 65535. Run: earmark setup --port 4848");
    const requirements = (options.requirements ?? setupRequirements)();
    if (requirements.missing.length)
        throw new Error(requirements.missing.join("\n"));
    console.log("Checked Node, tmux and a signed-in agent CLI.");
    const url = `http://127.0.0.1:${port}`;
    const since = Date.now();
    let changedPort = false;
    let alive = isSetupHub(state);
    if (state && port !== state.port) {
        if (!await freePort(port))
            throw new Error(`Port ${port} is already in use. Choose another port with ${command} setup --port <free-port>.`);
        if (alive)
            await stopSetupHub(state);
        if (state.integration === "installed")
            retargetSetupIntegration(`http://127.0.0.1:${state.port}`, url);
        alive = false;
        changedPort = true;
        state.port = port;
        cfg.hub.port = port;
        cfg.hub.url = url;
        saveConfig(cfg);
        writeState(state);
    }
    if (alive && state && state.startedAt && since - state.startedAt >= 29 * 60000 && !(await authStatus(url))?.usersExist) {
        await stopSetupHub(state);
        alive = false;
    }
    if (!state) {
        if (!await freePort(port))
            throw new Error(`Port ${port} is already in use. Choose another port with ${command} setup --port <free-port>.`);
        state = { run: randomUUID(), port };
        cfg.machineName = cfg.machineName.toLowerCase();
        cfg.hub = { ...cfg.hub, host: "127.0.0.1", port, url, tailscale: false, publicGuest: undefined, publicOrigin: null, extraOrigins: [], trustLoopbackProxy: false };
        saveConfig(cfg);
        writeState(state);
    }
    if (!alive) {
        if (!await freePort(port))
            throw new Error(`Port ${port} is already in use. Choose another port with ${command} setup --port <free-port>.`);
        state.run = randomUUID();
        state.startedAt = Date.now();
        writeState(state);
        const log = fs.openSync(LOG, "w", 0o600);
        try {
            const env: NodeJS.ProcessEnv = { ...process.env, EARMARK_SETUP_RUN: state.run };
            delete env.EARMARK_TOKEN;
            const child = spawn(process.execPath, [fileURLToPath(new URL("./cli.js", import.meta.url)), "start"], {
                detached: true, stdio: ["ignore", log, log], env,
            });
            const spawned = new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
            state.pid = child.pid;
            state.processStarted = child.pid ? spawnSync("/bin/ps", ["-p", String(child.pid), "-o", "lstart="], { encoding: "utf8", timeout: 2000 }).stdout?.trim() : undefined;
            writeState(state);
            child.unref();
            await spawned;
            if (!state.processStarted) {
                child.kill("SIGTERM");
                throw new Error("Could not record the new hub's process identity. It was stopped; run setup again.");
            }
        }
        finally {
            fs.closeSync(log);
        }
    }
    if (accountExistsOnDisk() || (await authStatus(url))?.usersExist)
        console.log("Your account already exists. Checking this computer's connection.");
    else {
        console.log(`Open ${url} to create your account.`);
        console.log(`Waiting for the local account; Ctrl-C is safe, and ${command} setup resumes here.`);
    }
    let shown = false, status: {
        usersExist: boolean;
    } | null = null;
    const accountDeadline = Date.now() + 30 * 60000;
    while (Date.now() < accountDeadline) {
        status = await authStatus(url);
        if (status?.usersExist)
            break;
        if (!shown) {
            const match = fs.readFileSync(LOG, "utf8").match(/earmark first account setup code: ([A-Za-z0-9_-]+)/);
            if (match) {
                console.log(`Setup code: ${match[1]}`);
                shown = true;
            }
        }
        try {
            process.kill(state.pid!, 0);
        }
        catch {
            throw new Error(`The setup hub stopped. See ${LOG}; then run earmark setup again.`);
        }
        await pause(500);
    }
    if (!status?.usersExist)
        throw new Error("Account setup is still incomplete; run earmark setup again for a new code.");
    enrollLocalMachine(cfg);
    const deadline = Date.now() + 45000;
    let connected = false;
    while (Date.now() < deadline) {
        if (freshSetupPoll(readSetupRuntime(), state.run, state.pid!, port, since)) {
            connected = true;
            break;
        }
        await pause(500);
    }
    if (!connected)
        throw new Error(`The account exists, but the launch loop has not reported in. See ${LOG}; rerun earmark setup to retry.`);
    console.log("This computer is connected.");
    const integrationBefore = state.integration;
    if (!state.integration || state.integration === "not-asked") {
        let answer = values["no-integration"] ? "no" : "";
        if (!values["no-integration"] && process.stdin.isTTY) {
            const reader = createInterface({ input: process.stdin, output: process.stdout });
            try {
                answer = (await reader.question(`Let Earmark check messages when you type in Claude or Codex and add its guidance to their settings (undo with ${command} setup --undo-integration)? [y/n, Enter to decide later] `)).trim();
            }
            finally {
                reader.close();
            }
        }
        if (/^y(?:es)?$/i.test(answer)) {
            installSetupIntegration(cfg);
            state.integration = "installed";
        }
        else if (/^n(?:o)?$/i.test(answer)) {
            if (hasSetupIntegrationBackup())
                undoSetupIntegration();
            state.integration = "declined";
        }
        else
            state.integration = "not-asked";
        writeState(state);
    }
    if (state.integration === "declined")
        console.log("No new hooks or guidance were installed by this setup run. Settings you kept by hand stay unchanged. Agents can use the printed opening prompt.");
    else if (state.integration === "installed")
        console.log("Hooks and guidance are installed; Codex requires /hooks once to trust its inbox hook.");
    else
        console.log(`The hooks and guidance choice is not answered yet; nothing was installed. Run ${command} setup in a terminal to answer yes or no, or ${command} setup --no-integration to decline.`);
    if (state.complete && changedPort)
        console.log("Local hub address updated. Your account and enrollment were kept.");
    else if (state.complete && state.integration !== integrationBefore)
        console.log("Your hooks and guidance choice was saved. Your account and enrollment were kept.");
    else if (state.complete)
        console.log("Setup is unchanged; no settings were rewritten.");
    else {
        state.complete = true;
        state.harness = requirements.harness!;
        writeState(state);
    }
    console.log(`Start your first agent in a project folder: ${command} new ${requirements.harness} --prompt "${FIRST_AGENT_PROMPT}"`);
    console.log("If native startup asks for trust or permission, use its printed attach command, make your choice, then paste the opening prompt into that same agent.");
    console.log(`Open ${url} and look under Chats; an agent appears after it registers and is pinned.`);
    console.log(`This local hub keeps running after setup; stop it with: ${command} setup --stop`);
}
