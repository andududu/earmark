#!/usr/bin/env node
import { residentStatePaths, readResidentBinding, migrateResidentRecord, verifyResidentBindingWithHub, isResidentStateRetryable } from './resident-state.mjs';
import fs from "node:fs";
import { enrolledHub } from "./enrolled-hub.mjs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
const mode = process.argv[2];
const input = await new Promise(resolve => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", d => { raw += d; }).on("end", () => { try {
        resolve(JSON.parse(raw));
    }
    catch {
        resolve({});
    } });
});
const session = typeof input.session_id === "string" ? input.session_id : "";
if (!["wait", "take"].includes(mode) || !/^[0-9a-f-]{36}$/i.test(session))
    process.exit(0);
let hub, token, config;
try {
    config = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".earmark", "config.json"), "utf8"));
    token = config.hub?.token;
    hub = enrolledHub(config);
}
catch {
    process.exit(0);
}
if (!token || !hub)
    process.exit(0);
const base = `${hub}/api/v1/ledger/resident/runtime/claude-hook`;
const SHELLS = new Set(["sh", "dash", "bash", "zsh"]);
const exeOf = pid => {
    if (process.platform === "linux")
        return fs.readlinkSync(`/proc/${pid}/exe`);
    const out = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { encoding: "utf8", timeout: 2000 });
    return out.split("\n").find(l => l.startsWith("n"))?.slice(1) ?? null;
};
const parentOf = pid => process.platform === "linux"
    ? Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[1])
    : Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim());
const { claudePid, executable } = (() => {
    try {
        let pid = process.ppid;
        for (let hop = 0; hop < 3 && pid > 1; hop++) {
            const exe = exeOf(pid);
            if (exe && !SHELLS.has(path.basename(exe)))
                return { claudePid: pid, executable: exe };
            pid = parentOf(pid);
        }
    }
    catch { }
    return { claudePid: process.ppid, executable: null };
})();
const shellParent = process.ppid;
const alive = () => { if (process.ppid !== shellParent)
    return false; try {
    process.kill(claudePid, 0);
    return true;
}
catch {
    return false;
} };
if (mode === 'wait')
    setInterval(() => { if (!alive())
        process.exit(0); }, 1000).unref();
function logRefusal() {
    let fd;
    try {
        const file = path.join(os.homedir(), '.earmark', 'earmark.log');
        fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
        const s = fs.fstatSync(fd);
        if (s.isFile() && s.nlink === 1 && s.uid === process.getuid?.() && !(s.mode & 0o022))
            fs.writeSync(fd, 'resident hook: private state transition refused; inspect the documented local transition.\n');
    }
    catch { }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
let statePaths, transitionBackoff = 500;
for (;;) {
    try {
        statePaths = residentStatePaths(process.env.CLAUDE_PROJECT_DIR || process.cwd());
        if (!fs.lstatSync(statePaths.session, { throwIfNoEntry: false }))
            await migrateResidentRecord(statePaths, 'session', state => verifyResidentBindingWithHub(state, statePaths, config), { allowed: config.residentState?.allowWorkspaceMigration === true, expected: { session_uuid: session } });
        break;
    }
    catch (error) {
        if (!isResidentStateRetryable(error)) {
            logRefusal();
            process.exit(0);
        }
        if (mode !== 'wait' || !alive())
            process.exit(0);
        await new Promise(resolve => setTimeout(resolve, transitionBackoff));
        transitionBackoff = Math.min(transitionBackoff * 2, 10000);
    }
}
const secret = () => {
    try {
        const state = readResidentBinding(statePaths.workspace, { session_uuid: session });
        return state.session_uuid === session && typeof state.secret === "string" ? state.secret : null;
    }
    catch {
        return null;
    }
};
async function post(route, body, timeoutMs) {
    const s = secret();
    const response = await fetch(`${base}/${route}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-earmark-resident-session": session, "x-earmark-resident-client": "resident-hook",
            ...(s ? { "x-earmark-resident-secret": s } : {}) },
        body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    return { status: response.status, result };
}
async function shown(offerId) {
    for (let i = 0; i < 3; i++) {
        try {
            if ((await post("shown", { offer_id: offerId }, 3000)).status < 500)
                return;
        }
        catch { }
        await new Promise(r => setTimeout(r, 300));
    }
}
if (mode === "take") {
    try {
        const { status, result } = await post("take", { harness_executable: executable }, 2500);
        if (status === 200 && result.action === "deliver" && result.text) {
            process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: result.text } }) + "\n");
            await shown(result.offer_id);
        }
    }
    catch { }
    process.exit(0);
}
const waiter = randomUUID();
let backoff = 500, registered = false;
while (alive()) {
    try {
        const { status, result } = await post("wait", { waiter_id: waiter, event: input.hook_event_name ?? null, harness_executable: executable, resume: registered }, 35000);
        if (status === 403 || status === 404 || status === 400)
            process.exit(0);
        if (status === 200) {
            backoff = 500;
            registered = true;
            if (result.action === "exit")
                process.exit(0);
            if (result.action === "deliver" && result.text) {
                if (!alive())
                    process.exit(0);
                process.stderr.write(result.text + "\n");
                await shown(result.offer_id);
                process.exit(2);
            }
            continue;
        }
    }
    catch { }
    await new Promise(r => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 10000);
}
process.exit(0);
