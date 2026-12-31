import path from "node:path";
export interface JobPrelaunch {
    argv: string[];
    timeout_ms: number;
    mode: "off" | "shadow" | "enforce";
    version: 1;
}
const KEYS = ["argv", "timeout_ms", "mode", "version"];
const CONTROL = /[\x00-\x1f\x7f]/;
export const PRELAUNCH_TIMEOUT_MS = { min: 100, max: 30000 };
export function parseJobPrelaunch(input: unknown): JobPrelaunch | string {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !KEYS.includes(k)))
        return "agent.prelaunch: an object with argv, timeout_ms, mode and version.";
    const v = input as Record<string, unknown>;
    if (!Array.isArray(v.argv) || v.argv.length < 1 || v.argv.length > 16 ||
        v.argv.some(a => typeof a !== "string" || !a.length || a.length > 1024 || CONTROL.test(a)))
        return "agent.prelaunch.argv: a program and up to 15 arguments, each non-empty text of at most 1024 characters.";
    const argv = v.argv as string[];
    if (!path.isAbsolute(argv[0]) || path.resolve(argv[0]) !== argv[0])
        return "agent.prelaunch.argv[0] must be a normalised absolute path to the program (no shell, no PATH lookup).";
    const t = v.timeout_ms;
    if (typeof t !== "number" || !Number.isInteger(t) || t < PRELAUNCH_TIMEOUT_MS.min || t > PRELAUNCH_TIMEOUT_MS.max)
        return `agent.prelaunch.timeout_ms: a whole number from ${PRELAUNCH_TIMEOUT_MS.min} to ${PRELAUNCH_TIMEOUT_MS.max}.`;
    if (v.mode !== "off" && v.mode !== "shadow" && v.mode !== "enforce")
        return 'agent.prelaunch.mode: "off", "shadow" or "enforce".';
    if (v.version !== 1)
        return "agent.prelaunch.version: 1 is the only supported contract version.";
    return { argv: [...argv], timeout_ms: t, mode: v.mode, version: 1 };
}
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
export const PRELAUNCH_OUTPUT_MAX = 64 * 1024;
export interface PrelaunchInput {
    version: 1;
    mode: "shadow" | "enforce";
    job: {
        id: string;
        name: string;
        revision: number;
        cwd: string;
    };
    task: {
        id: number;
        slot: string | null;
    };
    fresh: true;
    daemon_home: string;
    now: string;
}
export interface PrelaunchDecision {
    decision: "LAUNCH" | "DEFER";
    problem: string | null;
    reason: string | null;
    observed: unknown;
    ms: number;
}
export function runPrelaunchDecide(spec: JobPrelaunch, input: PrelaunchInput, now = () => Date.now()): Promise<PrelaunchDecision> {
    const started = now();
    return new Promise(resolve => {
        let settled = false, out = "", err = 0, child: ReturnType<typeof spawn> | null = null, timer: NodeJS.Timeout | null = null;
        const done = (problem: string | null, parsed?: {
            decision: "LAUNCH" | "DEFER";
            reason: string | null;
            observed: unknown;
        }) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            resolve({ decision: problem || !parsed ? "LAUNCH" : parsed.decision, problem, reason: parsed?.reason ?? null, observed: parsed?.observed ?? null, ms: now() - started });
        };
        const killGroup = () => { try {
            if (child?.pid)
                process.kill(-child.pid, "SIGKILL");
        }
        catch {
            try {
                child?.kill("SIGKILL");
            }
            catch { }
        } };
        try {
            child = spawn(spec.argv[0], spec.argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true, shell: false, cwd: input.job.cwd,
                env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin", HOME: os.homedir(), LANG: "C" } });
        }
        catch (error) {
            return done(`could not start: ${(error as Error).message.slice(0, 160)}`);
        }
        timer = setTimeout(() => { killGroup(); done(`timed out after ${spec.timeout_ms} ms`); }, spec.timeout_ms);
        child.on("error", e => done(`could not start: ${e.message.slice(0, 160)}`));
        child.stdin!.on("error", () => { });
        child.stdin!.end(JSON.stringify(input));
        child.stderr!.on("data", (b: Buffer) => { err += b.length; if (err > PRELAUNCH_OUTPUT_MAX) {
            killGroup();
            done("stderr too large");
        } });
        child.stdout!.on("data", (b: Buffer) => {
            out += b.toString("utf8");
            if (Buffer.byteLength(out) > PRELAUNCH_OUTPUT_MAX) {
                killGroup();
                done("output too large");
            }
        });
        child.on("close", (code, signal) => {
            killGroup();
            if (settled)
                return;
            if (code !== 0)
                return done(`exited ${signal ?? code}`);
            let v: any;
            try {
                v = JSON.parse(out);
            }
            catch {
                return done("output is not JSON");
            }
            if (!v || typeof v !== "object" || Array.isArray(v) || v.version !== 1)
                return done("unknown result version");
            if (v.decision !== "LAUNCH" && v.decision !== "DEFER")
                return done("unknown decision");
            const reason = typeof v.reason === "string" ? v.reason.slice(0, 500) : null;
            return done(null, { decision: v.decision, reason, observed: v.observed ?? null });
        });
    });
}
export const SHADOW_FILE_MAX = 32 * 1024 * 1024;
export const SHADOW_LINE_MAX = 16 * 1024;
export function appendShadowRecord(home: string, record: Record<string, unknown>): string {
    try {
        const me = typeof process.getuid === "function" ? process.getuid() : null;
        let dir = home;
        for (const [name, closed] of [[".earmark", false], ["prelaunch", true]] as const) {
            dir = path.join(dir, name);
            let st: fs.Stats | null = null;
            try {
                st = fs.lstatSync(dir);
            }
            catch (error) {
                if ((error as {
                    code?: string;
                }).code !== "ENOENT")
                    throw error;
            }
            if (!st) {
                fs.mkdirSync(dir, { mode: 0o700 });
                st = fs.lstatSync(dir);
            }
            if (st.isSymbolicLink())
                return `${name} is a link`;
            if (!st.isDirectory())
                return `${name} is not a directory`;
            if (me !== null && st.uid !== me)
                return `${name} is not owned by this user`;
            if ((st.mode & (closed ? 0o077 : 0o022)) !== 0)
                return `${name} is open to other users`;
        }
        const line = JSON.stringify(record) + "\n";
        if (Buffer.byteLength(line) > SHADOW_LINE_MAX)
            return "record too large";
        const file = path.join(dir, "shadow.jsonl");
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
        try {
            const st = fs.fstatSync(fd);
            if (!st.isFile())
                return "shadow.jsonl is not a regular file";
            if (st.nlink !== 1)
                return "shadow.jsonl has more than one link";
            if (me !== null && st.uid !== me)
                return "shadow.jsonl is not owned by this user";
            if ((st.mode & 0o077) !== 0)
                return "shadow.jsonl is open to other users";
            if (st.size + Buffer.byteLength(line) > SHADOW_FILE_MAX)
                return "shadow.jsonl is full";
            const now = fs.lstatSync(file);
            if (now.dev !== st.dev || now.ino !== st.ino)
                return "shadow.jsonl changed while opening";
            fs.writeSync(fd, line);
            return "ok";
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch (error) {
        return `not written: ${(error as {
            code?: string;
        }).code ?? "error"}`;
    }
}
