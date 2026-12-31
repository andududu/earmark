import { harnessProfileHome } from "./harness-profile.js";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import { snapshotCodex, unpackCodex, codexMetadata, snapshotClaude, unpackClaude, COPY_TIMEOUT } from "./copy-archive.js";
export { snapshotCodex, unpackCodex, snapshotClaude, unpackClaude } from "./copy-archive.js";
import { UUID, transcriptFile } from "./tmux-runtime.js";
import { claudeProjectDir } from "./launch-recovery.js";
import { releaseClaudeCopy, writeStaging } from "./claude-copy-staging.js";
export { stagedClaudeCopies, sweepClaudeCopies, releaseClaudeCopy } from "./claude-copy-staging.js";
import { initialCodexState, parseCodexLines } from "./sources/codex.js";
import { stageCodexHistoryFile, lastCompletedTurn, installCodexHistory, materializeCodexHistory } from "./codex-history.js";
export const COPY_INCOMPATIBLE = "Incompatible: duplicating conversations requires Codex 0.154.0 or newer with native thread/fork support on the destination device.";
export function requireCopyVersion(bin: string, env: NodeJS.ProcessEnv = process.env): void {
    let version = "";
    try {
        version = execFileSync(bin, ["--version"], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    }
    catch {
        throw new Error(COPY_INCOMPATIBLE);
    }
    const v = version.match(/codex-cli (\d+)\.(\d+)\.(\d+)/);
    if (!v || (Number(v[1]) === 0 && Number(v[2]) < 154))
        throw new Error(COPY_INCOMPATIBLE);
}
export async function forkCodex(bin: string, file: string, source: string, cwd: string, env: NodeJS.ProcessEnv = process.env, note?: string, lastTurnId?: string): Promise<{
    uuid: string;
    file: string;
    eventCount: number;
}> {
    requireCopyVersion(bin, env);
    const child = spawn(bin, ["app-server", "--stdio"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const lines = createInterface({ input: child.stdout });
    let next = 0;
    const pending = new Map<number, {
        resolve: (r: any) => void;
        reject: (e: Error) => void;
    }>();
    const fail = (error: Error) => { for (const p of pending.values())
        p.reject(error); pending.clear(); };
    child.on("error", () => fail(new Error(COPY_INCOMPATIBLE)));
    child.on("exit", () => fail(new Error("Codex stopped before the conversation could be forked.")));
    child.stdin.on("error", () => fail(new Error(COPY_INCOMPATIBLE)));
    lines.on("line", (line) => {
        let msg: any;
        try {
            msg = JSON.parse(line);
        }
        catch {
            return;
        }
        const p = pending.get(msg.id);
        if (!p)
            return;
        pending.delete(msg.id);
        if (msg.error)
            p.reject(new Error(`${COPY_INCOMPATIBLE} The native fork was rejected; no replacement conversation was launched.`));
        else
            p.resolve(msg.result);
    });
    const rpc = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
        const id = ++next;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
    const timeout = setTimeout(() => { fail(new Error("Codex timed out while copying the saved conversation.")); child.kill("SIGKILL"); }, 300000);
    let thread: any;
    try {
        await rpc("initialize", { clientInfo: { name: "earmark", version: "0.2.0" }, capabilities: { experimentalApi: true } });
        child.stdin.write('{"method":"initialized"}\n');
        const result = await rpc("thread/fork", { threadId: source, path: file, cwd, excludeTurns: true, ...(lastTurnId ? { lastTurnId } : {}),
            deferGoalContinuation: true, approvalPolicy: "never", sandbox: "danger-full-access" });
        thread = result?.thread;
        if (!UUID.test(thread?.id || "") || thread.id === source || typeof thread.path !== "string" || thread.cwd !== cwd)
            throw new Error("Codex did not return a distinct conversation in the destination folder.");
        await rpc("thread/goal/clear", { threadId: thread.id });
        if (note)
            await rpc("thread/inject_items", { threadId: thread.id, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: note }] }] });
    }
    finally {
        clearTimeout(timeout);
        lines.close();
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
            await closed;
            clearTimeout(kill);
        }
    }
    const state = initialCodexState();
    const input = createInterface({ input: fs.createReadStream(thread.path), crlfDelay: Infinity });
    for await (const line of input)
        parseCodexLines([line], state);
    if (state.session?.sessionUuid !== thread.id)
        throw new Error("The forked conversation has an unexpected saved identity.");
    return { uuid: thread.id, file: thread.path, eventCount: state.seq };
}
export async function importCodex(packed: Readable, source: string, name: string, cwd: string, bin: string, env: NodeJS.ProcessEnv = process.env): Promise<{
    uuid: string;
    file: string;
    eventCount: number;
}> {
    let dir: string | undefined;
    try {
        requireCopyVersion(bin, env);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "earmark-session-copy-"));
        const file = path.join(dir, "sessions", `rollout-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}-${source}.jsonl`);
        const unpacked = await unpackCodex(packed, source, dir);
        fs.mkdirSync(path.dirname(file));
        fs.renameSync(unpacked.file, file);
        const rawBytes = fs.statSync(file).size;
        const note = `Earmark session duplication: this is a NEW agent named ${name}, in ${cwd} on the current device. The preceding conversation was copied as context from session ${source}, which remains independent. Use your current CODEX_THREAD_ID and EARMARK_AGENT_NAME, and fetch the local /llms.txt guide and directory. Earlier agent names, machine paths, inbox cursors and ownership describe the source agent; do not reuse its identity or claim its work. Wait for Owner's current task or an explicit handoff before continuing work from that history.`;
        if (!unpacked.historyFile)
            return await forkCodex(bin, file, source, cwd, env, note);
        const localHome = harnessProfileHome("codex", os.homedir(), env);
        await stageCodexHistoryFile(localHome, dir, unpacked.historyFile, file, cwd);
        const completed = lastCompletedTurn(dir, source, rawBytes);
        const fork = await forkCodex(bin, file, source, cwd, { ...env, CODEX_HOME: dir }, note, completed);
        const { meta, headerBytes: childHeader } = codexMetadata(fork.file, fork.uuid);
        const { headerBytes: sourceHeader } = codexMetadata(file, source);
        const base = meta.payload?.history_base;
        if (base?.thread_id !== source || !Number.isSafeInteger(base.end_ordinal_exclusive) || base.end_ordinal_exclusive < 1 || !Number.isSafeInteger(base.end_byte_offset) || base.end_byte_offset <= sourceHeader || base.end_byte_offset > rawBytes)
            throw new Error("Incompatible: Codex returned an unsupported linked history format.");
        const fd = fs.openSync(file, "r"), last = Buffer.alloc(1);
        try {
            fs.readSync(fd, last, 0, 1, base.end_byte_offset - 1);
        }
        finally {
            fs.closeSync(fd);
        }
        if (last[0] !== 10)
            throw new Error("Incompatible: Codex returned an incomplete history boundary.");
        delete meta.payload.history_base;
        delete meta.payload.forked_from_ordinal_exclusive;
        const header = Buffer.from(JSON.stringify(meta) + "\n"), offsetDelta = header.length - sourceHeader;
        const childFile = fork.file;
        async function* standalone() {
            yield header;
            yield* fs.createReadStream(file, { start: sourceHeader, end: base.end_byte_offset - 1 });
            yield* fs.createReadStream(childFile, { start: childHeader });
        }
        await pipeline(Readable.from(standalone()), fs.createWriteStream(fork.file + ".standalone", { flags: "wx", mode: 0o600 }));
        fs.renameSync(fork.file + ".standalone", fork.file);
        materializeCodexHistory(dir, fork.uuid, source, base.end_ordinal_exclusive, base.end_byte_offset, offsetDelta);
        const state = initialCodexState();
        const lines = createInterface({ input: fs.createReadStream(fork.file), crlfDelay: Infinity });
        for await (const line of lines)
            parseCodexLines([line], state);
        fork.eventCount = state.seq;
        fork.file = installCodexHistory(localHome, dir, fork.uuid, fork.file, cwd);
        return fork;
    }
    finally {
        packed.destroy();
        if (dir)
            fs.rmSync(dir, { recursive: true, force: true });
    }
}
export const CLAUDE_COPY_INCOMPATIBLE = "Incompatible: duplicating Claude Code conversations needs a Claude Code with --fork-session and --session-id on the destination device.";
export function requireClaudeCopy(bin: string, env: NodeJS.ProcessEnv = process.env): void {
    let help = "";
    try {
        help = execFileSync(bin, ["--help"], { env, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] });
    }
    catch {
        throw new Error(CLAUDE_COPY_INCOMPATIBLE);
    }
    if (!/(^|\s)--fork-session\b/m.test(help) || !/(^|\s)--session-id\b/m.test(help))
        throw new Error(CLAUDE_COPY_INCOMPATIBLE);
}
export async function importClaude(packed: Readable, source: string, cwd: string, bin: string, launchId: number, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Promise<{
    uuid: string;
    file: string;
    eventCount: number;
    until: string | null;
}> {
    let partial: string | undefined, staged = false;
    try {
        requireClaudeCopy(bin, env);
        const slug = claudeProjectDir(fs.realpathSync(cwd));
        if (slug.length > 200)
            throw new Error("The destination folder path is too long for a Claude Code copy.");
        if (transcriptFile("claude-code", source, home))
            throw new Error("This device already has a saved conversation with the source's identity; nothing was overwritten and no agent was launched.");
        const dir = path.join(home, ".claude", "projects", slug), file = path.join(dir, `${source}.jsonl`), uuid = randomUUID();
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeStaging(home, { launch_id: launchId, file, source, fork: uuid });
        staged = true;
        partial = path.join(dir, `.${source}.${randomUUID()}.earmark-partial`);
        const { until } = await unpackClaude(packed, source, partial);
        fs.linkSync(partial, file);
        writeStaging(home, { launch_id: launchId, file, source, fork: uuid, ino: fs.lstatSync(file).ino });
        return { uuid, file, eventCount: 0, until };
    }
    catch (error) {
        if (staged)
            releaseClaudeCopy(home, launchId);
        throw error;
    }
    finally {
        packed.destroy();
        if (partial)
            fs.rmSync(partial, { force: true });
    }
}
let exporting = false;
export async function runSessionExportPass(hub: string, token: string, options: {
    fetch?: typeof fetch;
    transcriptFile?: typeof transcriptFile;
} = {}): Promise<void> {
    if (exporting)
        return;
    exporting = true;
    const request: typeof fetch = (url, init = {}) => (options.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(COPY_TIMEOUT) });
    const headers = { authorization: `Bearer ${token}` };
    try {
        const res = await request(`${hub}/api/v1/ledger/session-copies/exports?format=3`, { headers });
        if (!res.ok)
            return;
        for (const row of await res.json() as {
            launch_id: number;
            source_uuid: string;
            harness?: string;
        }[]) {
            let snapshot: Awaited<ReturnType<typeof snapshotCodex>> | undefined;
            let body: fs.ReadStream | undefined;
            try {
                const claude = row.harness === "claude-code";
                const file = (options.transcriptFile ?? transcriptFile)(claude ? "claude-code" : "codex", row.source_uuid);
                if (!file)
                    throw new Error(`The source device no longer has this saved ${claude ? "Claude Code" : "Codex"} conversation.`);
                console.log(`[copy] #${row.launch_id}: packaging ${Math.ceil(fs.statSync(file).size / 1024 / 1024)} MiB of saved conversation`);
                snapshot = claude ? await snapshotClaude(file, row.source_uuid) : await snapshotCodex(file, row.source_uuid);
                console.log(`[copy] #${row.launch_id}: uploading ${Math.ceil(snapshot.bytes / 1024 / 1024)} MiB compressed`);
                body = fs.createReadStream(snapshot.file);
                const result = await request(`${hub}/api/v1/ledger/session-copies/${row.launch_id}/history`, { method: "PUT", headers: { ...headers, "content-type": "application/gzip", "content-length": String(snapshot.bytes) }, body: Readable.toWeb(body) as ReadableStream, duplex: "half" } as RequestInit);
                body.destroy();
                if (!result.ok)
                    throw new Error(result.status === 507 ? "The hub ran out of disk space while staging this conversation." : "Earmark rejected or interrupted the conversation transfer.");
                console.log(`[copy] #${row.launch_id}: conversation snapshot ready`);
            }
            catch (e) {
                const error = (e as NodeJS.ErrnoException)?.code === "ENOSPC" ? "The source device ran out of disk space while packaging this conversation." : e instanceof Error ? e.message.slice(0, 300) : "Could not export conversation.";
                console.error(`[copy] #${row.launch_id}: ${error}`);
                await request(`${hub}/api/v1/ledger/session-copies/${row.launch_id}/error`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ error }) });
            }
            finally {
                body?.destroy();
                snapshot?.cleanup();
            }
        }
    }
    catch {
        console.error("[copy] Could not reach the session transfer queue.");
    }
    finally {
        exporting = false;
    }
}
