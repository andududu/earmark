import { historyWake } from "./codex-history-wake.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isHeartbeatInput } from "./heartbeat-input.js";
import { antigravityRowIdle, antigravityUserText } from "./antigravity-wake.js";
import type { Pane } from "./tmux-runtime.js";
export const WAKE_STATES = ["pending", "running", "completed", "interrupted", "unconfirmed", "unavailable"] as const;
export type Wake = {
    wake_id: string;
    pane_id: string;
    session_uuid: string;
    harness: string;
    launch_id: number | null;
    message_id: number;
    urgency: "ordinary" | "urgent";
    started_at: string;
    submitted_at: string | null;
    ended_at: string | null;
    observed_until: string | null;
    status: typeof WAKE_STATES[number];
    updated_at: string;
};
type LocalWake = Wake & {
    file: string;
    cwd: string;
    inode: number;
    device: number;
    offset: number;
    dirty: boolean;
    turn_id?: string;
    submission_prompt?: string;
    enter?: "never" | "lost";
    recovered_at?: string;
    recovery?: "claimed" | "failed";
    started_offset?: number;
};
const terminal = (w: Wake) => !["pending", "running"].includes(w.status);
const STRANDED_MS = 48 * 3600000;
const kept = (w: LocalWake, now: number) => (w.enter === "never" || (w.enter === "lost" && w.status === "unconfirmed")) && !w.recovered_at && !w.submitted_at && now - Date.parse(w.started_at) <= STRANDED_MS;
const stranded = (w: LocalWake, now: number) => kept(w, now) && !w.recovery;
export class HeartbeatTracker {
    private rows: LocalWake[] = [];
    constructor(private stateFile: string | null, private prompt: string, private now: () => number = Date.now) {
        if (stateFile) {
            try {
                const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
                if (Array.isArray(data))
                    this.rows = data.filter((r) => r && typeof r.file === "string" && typeof r.cwd === "string" && Number.isSafeInteger(r.offset) && WAKE_STATES.includes(r.status)).slice(-500);
            }
            catch { }
        }
    }
    private save() {
        if (!this.stateFile)
            return;
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
        const temporary = this.stateFile + ".next";
        fs.writeFileSync(temporary, JSON.stringify(this.rows), { mode: 0o600 });
        fs.renameSync(temporary, this.stateFile);
    }
    begin(pane: Pane, cwd: string, file: string, messageId: number, urgent: boolean, prompt = this.prompt): string {
        const stat = fs.statSync(file), now = new Date(this.now()).toISOString();
        const row: LocalWake = { wake_id: randomUUID(), pane_id: pane.id, session_uuid: pane.session_uuid, harness: pane.harness,
            launch_id: pane.launch_id || null, message_id: messageId, urgency: urgent ? "urgent" : "ordinary", started_at: now,
            submitted_at: null, ended_at: null, observed_until: null, status: "pending", updated_at: now,
            file, cwd, inode: stat.ino, device: stat.dev, offset: stat.size, started_offset: stat.size, dirty: true,
            ...(prompt !== this.prompt ? { submission_prompt: prompt } : {}) };
        this.rows.push(row);
        this.rows = this.rows.slice(-500);
        this.save();
        return row.wake_id;
    }
    wake(id: string): {
        submitted_at: string | null;
        status: string;
    } | null {
        const row = this.rows.find((r) => r.wake_id === id);
        return row ? { submitted_at: row.submitted_at, status: row.status } : null;
    }
    failed(id: string) {
        const row = this.rows.find((r) => r.wake_id === id);
        if (row && !row.submitted_at) {
            row.status = "unconfirmed";
            row.dirty = true;
            row.updated_at = new Date(this.now()).toISOString();
            this.save();
        }
    }
    notSent(id: string) {
        const row = this.rows.find((r) => r.wake_id === id);
        if (row && !row.submitted_at) {
            row.enter = "never";
            this.failed(id);
        }
    }
    enterLost(id: string) {
        const row = this.rows.find((r) => r.wake_id === id);
        if (row && !row.submitted_at) {
            row.enter = "lost";
            this.save();
        }
    }
    stranded(paneId: string, sessionUuid: string): {
        wakeId: string;
        prompt: string;
        since: string;
        transcript: {
            offset: number;
            inode: number;
            device: number;
        };
    } | null {
        const row = this.rows.filter((r) => r.pane_id === paneId && r.session_uuid === sessionUuid && (r.harness === "claude-code" || r.harness === "codex" || r.harness === "antigravity") &&
            stranded(r, this.now()) && (r.submission_prompt === undefined || !!r.submission_prompt?.startsWith("Earmark addressed wake: ") ||
            (r.harness === "codex" && r.submission_prompt === historyWake()) ||
            (r.harness === "antigravity" && !!r.submission_prompt?.startsWith(this.prompt)))).at(-1);
        return row ? { wakeId: row.wake_id, prompt: row.submission_prompt ?? this.prompt, since: row.started_at,
            transcript: { offset: row.started_offset ?? 0, inode: row.inode, device: row.device } } : null;
    }
    recoveryEnded(id: string, state: "claimed" | "failed") {
        const row = this.rows.find((r) => r.wake_id === id);
        if (row) {
            row.recovery = state;
            this.save();
        }
    }
    recovered(id: string) {
        const row = this.rows.find((r) => r.wake_id === id);
        if (!row)
            return;
        row.recovered_at = new Date(this.now()).toISOString();
        if (!row.dirty && terminal(row))
            this.rows = this.rows.filter((r) => r !== row);
        this.save();
    }
    poll(allowed: (cwd: string) => boolean) {
        this.rows = this.rows.filter((r) => allowed(r.cwd));
        for (const row of this.rows) {
            if (terminal(row))
                continue;
            try {
                const fd = fs.openSync(row.file, "r");
                try {
                    const stat = fs.fstatSync(fd);
                    if (stat.ino !== row.inode || stat.dev !== row.device || stat.size < row.offset)
                        throw new Error("Transcript replaced");
                    const size = Math.min(stat.size - row.offset, 8 * 1024 * 1024);
                    if (size) {
                        const buffer = Buffer.alloc(size);
                        fs.readSync(fd, buffer, 0, size, row.offset);
                        const end = buffer.lastIndexOf(10);
                        if (end < 0 && size === 8 * 1024 * 1024)
                            throw new Error("Record too large");
                        if (end >= 0) {
                            row.offset += end + 1;
                            for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
                                let o: any;
                                try {
                                    o = JSON.parse(line);
                                }
                                catch {
                                    continue;
                                }
                                this.observe(row, o);
                                if (terminal(row))
                                    break;
                            }
                        }
                    }
                    if (!terminal(row) && this.now() - Date.parse(row.started_at) > (row.submitted_at ? 86400000 : 120000)) {
                        row.status = row.submitted_at ? "unavailable" : "unconfirmed";
                        row.dirty = true;
                    }
                }
                finally {
                    fs.closeSync(fd);
                }
            }
            catch {
                row.status = "unavailable";
                row.dirty = true;
            }
            if (row.dirty)
                row.updated_at = new Date(Math.max(this.now(), Date.parse(row.updated_at) + 1)).toISOString();
        }
        this.save();
    }
    private observe(row: LocalWake, o: any) {
        if (row.harness === "antigravity")
            return this.observeAntigravity(row, o);
        if (!o || typeof o.timestamp !== "string" || !Number.isFinite(Date.parse(o.timestamp)) || Date.parse(o.timestamp) < Date.parse(row.started_at))
            return;
        if (row.harness === "claude-code" && o.sessionId && o.sessionId !== row.session_uuid)
            return;
        const ts = new Date(o.timestamp).toISOString();
        const prompt = row.submission_prompt ?? this.prompt;
        if (isHeartbeatInput(o, row.harness, prompt)) {
            row.submitted_at ??= ts;
            row.status = "running";
            row.dirty = true;
        }
        if (row.harness === "codex" && o.type === "event_msg" && o.payload?.type === "task_started" && typeof o.payload.turn_id === "string") {
            if (row.submitted_at && row.turn_id && row.turn_id !== o.payload.turn_id)
                this.end(row, ts, "interrupted");
            row.turn_id = o.payload.turn_id;
        }
        if (!row.submitted_at || terminal(row))
            return;
        row.observed_until = ts;
        row.dirty = true;
        if (row.harness === "codex") {
            if (o.type === "event_msg" && o.payload?.type === "task_complete" && (!row.turn_id || !o.payload.turn_id || row.turn_id === o.payload.turn_id))
                this.end(row, ts, "completed");
            else if (o.type === "event_msg" && o.payload?.type === "turn_aborted")
                this.end(row, ts, "interrupted");
            else if (((o.type === "event_msg" && o.payload?.type === "user_message") ||
                (o.type === "response_item" && o.payload?.type === "message" && o.payload.role === "user")) && !isHeartbeatInput(o, row.harness, prompt))
                this.end(row, ts, "interrupted");
        }
        else {
            if (o.type === "assistant" && !o.isSidechain && o.message?.stop_reason === "end_turn")
                this.end(row, ts, "completed");
            else if (o.type === "user" && !o.isMeta && !o.isSidechain && !isHeartbeatInput(o, row.harness, prompt) &&
                !(Array.isArray(o.message?.content) && o.message.content.some((b: any) => b.type === "tool_result")))
                this.end(row, ts, "interrupted");
        }
    }
    private observeAntigravity(row: LocalWake, o: any) {
        if (!o || typeof o !== "object")
            return;
        const at = typeof o.created_at === "string" && Number.isFinite(Date.parse(o.created_at)) ? Date.parse(o.created_at) : this.now();
        const ts = new Date(Math.max(at, Date.parse(row.started_at))).toISOString();
        const prompt = row.submission_prompt ?? this.prompt;
        if (!row.submitted_at && isHeartbeatInput(o, row.harness, prompt)) {
            row.submitted_at = ts;
            row.status = "running";
            row.dirty = true;
            return;
        }
        if (!row.submitted_at || terminal(row))
            return;
        row.observed_until = ts;
        row.dirty = true;
        if (antigravityRowIdle(o))
            this.end(row, ts, "completed");
        else if (antigravityUserText(o) !== null)
            this.end(row, ts, "interrupted");
    }
    private end(row: LocalWake, ts: string, status: "completed" | "interrupted") { row.ended_at = ts; row.observed_until = ts; row.status = status; row.dirty = true; }
    reports(): Wake[] {
        return this.rows.filter((r) => r.dirty).map(({ file, cwd, inode, device, offset, dirty, turn_id, submission_prompt, enter, recovered_at, recovery, started_offset, ...report }) => report);
    }
    acknowledge(ids: string[]) {
        const received = new Set(ids);
        this.rows = this.rows.filter((r) => !(received.has(r.wake_id) && terminal(r)) || kept(r, this.now()));
        for (const r of this.rows)
            if (received.has(r.wake_id))
                r.dirty = false;
        this.save();
    }
}
