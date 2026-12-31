import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { readCodexComposer, type TmuxRuntime } from "./tmux-runtime.js";
import { isHeartbeatInput } from "./heartbeat-input.js";
import type { WatchdogDemand } from "./resident-watchdog.js";
import type { CodexActiveTurn } from "./resident-turn-observer.js";
export { readCodexActiveTurn, type CodexActiveTurn } from "./resident-turn-observer.js";
export interface SteeringCheckpoint {
    file: string;
    dev: number;
    ino: number;
    offset: number;
    cursor: number;
    skipping: boolean;
    nativeSince?: number;
}
export interface PendingSteering {
    id: string;
    requestId: number;
    afterRequestId: number;
    sessionUuid: string;
    launchId: number;
    paneId: string;
    panePid: number;
    nativePid: number;
    target: string;
    prompt: string;
    turn: CodexActiveTurn;
    checkpoint: SteeringCheckpoint;
    phase: "pasting" | "entering" | "awaiting_ack";
    createdAt?: number;
    recoveries?: number;
    watchdog?: WatchdogDemand;
    transport?: "claude-steer";
    requestIds?: number[];
    queuedAt?: number;
}
export function steeringCheckpoint(file: string, nativeSince = Date.now()): SteeringCheckpoint {
    const stat = fs.statSync(file);
    return { file, dev: stat.dev, ino: stat.ino, offset: stat.size, cursor: stat.size, skipping: false, nativeSince };
}
export function observeSteering(checkpoint: SteeringCheckpoint, prompt: string, harness = "codex"): {
    status: "accepted" | "pending" | "unavailable";
    checkpoint: SteeringCheckpoint;
} {
    const next = { ...checkpoint };
    let fd: number | undefined;
    try {
        fd = fs.openSync(next.file, "r");
        const stat = fs.fstatSync(fd);
        if (stat.dev !== next.dev || stat.ino !== next.ino || stat.size < next.cursor)
            return { status: "unavailable", checkpoint: next };
        for (let batch = 0; batch < 4 && next.cursor < stat.size; batch++) {
            const length = Math.min(1024 * 1024, stat.size - next.cursor), bytes = Buffer.alloc(length);
            fs.readSync(fd, bytes, 0, length, next.cursor);
            let start = 0, newline: number;
            while ((newline = bytes.indexOf(10, start)) >= 0) {
                if (!next.skipping) {
                    let row: unknown;
                    try {
                        row = JSON.parse(bytes.subarray(start, newline).toString("utf8"));
                    }
                    catch { }
                    const record = row as any;
                    const retained = record?.metadata?.retained_source;
                    const recent = !retained || (Number.isFinite(Date.parse(record.timestamp)) && Date.parse(record.timestamp) >= (next.nativeSince ?? 0));
                    if (recent && isHeartbeatInput(row, harness, prompt))
                        return { status: "accepted", checkpoint: next };
                }
                next.skipping = false;
                start = newline + 1;
            }
            if (start)
                next.cursor += start;
            else if (length === 1024 * 1024) {
                next.cursor += length;
                next.skipping = true;
            }
            else
                break;
        }
        return { status: "pending", checkpoint: next };
    }
    catch {
        return { status: "unavailable", checkpoint: next };
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
export function residentSteeringPrompt(requestId: number): string {
    if (!Number.isSafeInteger(requestId) || requestId < 1)
        throw new Error("Invalid resident steering request.");
    return `Resident: New Owner follow-ups through request #${requestId} are in your resident inbox. Read them now; apply corrections to ongoing work. Use request IDs and the reply helper; keep unrelated unfinished work and do not repeat completed replies.`;
}
export function codexSteeringComposer(runtime: TmuxRuntime, id: string, expected = "", working = true): boolean {
    if (!/^%\d+$/.test(id) || !runtime.alive(id))
        return false;
    const composer = readCodexComposer(runtime, id, working);
    if (!composer || composer.hidden)
        return false;
    const [x, y] = [composer.cursorX, composer.cursorY], lines = composer.screen.split("\n");
    const tail = lines.slice(-12).join("\n");
    if (/^\s*[•●]?\s*(?:Working|Thinking|Running|Waiting)\b.*\besc to interrupt\b/im.test(tail) !== working)
        return false;
    if (!expected)
        return composer.empty;
    if (composer.cursorY !== composer.end)
        return false;
    if (lines[y].slice(x).trim())
        return false;
    if (x !== lines[y].trimEnd().length)
        return false;
    const first = composer.start;
    if (composer.end - first >= 12)
        return false;
    if (/^\s*[›❯>][ \u00a0] /.test(lines[first]))
        return false;
    const parts = composer.rows.map((line, i) => (i === 0 ? line.replace(/^\s*[›❯>]\s*/, "") : line).trim());
    let remaining = expected;
    for (const part of parts) {
        if (!remaining.startsWith(part))
            return false;
        remaining = remaining.slice(part.length).trimStart();
    }
    return !remaining;
}
export async function submitResidentSteering(runtime: TmuxRuntime, id: string, prompt: string, options: {
    unchanged: () => boolean;
    mode: () => "working" | "idle" | null;
    beforeEnter: () => boolean;
    afterEnter: () => void;
    allowIdleStart?: boolean;
    resumeDraft?: boolean;
    sleep?: (ms: number) => Promise<void>;
}): Promise<"not_sent" | "draft_pending" | "awaiting_ack"> {
    if (!prompt || /[^\x20-\x7e]/.test(prompt))
        throw new Error("Resident steering must be one literal ASCII line.");
    const wait = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    if (!options.resumeDraft) {
        const mode = options.mode();
        if (!options.unchanged() || !mode || (mode === "idle" && !options.allowIdleStart) ||
            !codexSteeringComposer(runtime, id, "", mode === "working"))
            return "not_sent";
        const buffer = `earmark-steer-${randomUUID()}`;
        let pasted = false;
        try {
            runtime.run(["set-buffer", "-b", buffer, "--", prompt]);
            const currentMode = options.mode();
            if (!options.unchanged() || !currentMode || !codexSteeringComposer(runtime, id, "", currentMode === "working"))
                return "not_sent";
            pasted = true;
            if (!options.unchanged())
                return "not_sent";
            runtime.run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", id]);
        }
        catch {
            return pasted ? "draft_pending" : "not_sent";
        }
        finally {
            try {
                runtime.run(["delete-buffer", "-b", buffer]);
            }
            catch { }
        }
    }
    await wait(800);
    const mode = options.mode();
    if (!options.unchanged() || !mode || !codexSteeringComposer(runtime, id, prompt, mode === "working"))
        return "draft_pending";
    if (options.mode() !== mode)
        return "draft_pending";
    if (!options.beforeEnter())
        return "draft_pending";
    runtime.run(["send-keys", "-t", id, "Enter"]);
    options.afterEnter();
    return "awaiting_ack";
}
