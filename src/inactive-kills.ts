import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { TmuxRuntime, UUID, isResidentSession, ownedPanePid, PANE_START_FORMAT, transcriptFile, type Pane } from "./tmux-runtime.js";
import { sessionProcesses } from "./session-process.js";
import { transcriptIdle } from "./runtime.js";
import { withinLocalFolder as withinFolder } from "./ignore.js";
export const CLEANUP_TTL_MS = 5 * 60000;
export const CLEANUP_LIMIT = 200;
export interface InactiveKill {
    id: number;
    machine: string;
    cleanup_hours: number | null;
    cleanup_cutoff: string;
    cleanup_expires_at: string;
    cleanup_target_json?: string | null;
    cleanup_mode?: string | null;
    cleanup_grace_minutes?: number | null;
}
export type CleanupTarget = {
    pane_id: string;
    launch_id: number;
    session_uuid: string;
    harness: string;
    resident_move_id?: string;
};
export type ResidentRetirement = {
    move_id: string;
    kill_id: number;
    source: CleanupTarget;
    successor: CleanupTarget;
    quota_retirement?: "preserve" | "visible-screen";
};
export function parseCleanupTarget(raw: string | null | undefined): CleanupTarget | null | "invalid" {
    if (raw === null || raw === undefined)
        return null;
    try {
        const t = JSON.parse(raw);
        if (t && /^%\d+$/.test(t.pane_id) && Number.isSafeInteger(t.launch_id) && t.launch_id > 0 && UUID.test(t.session_uuid ?? "") &&
            ["codex", "claude-code"].includes(t.harness) && (t.resident_move_id === undefined || UUID.test(t.resident_move_id)))
            return { pane_id: t.pane_id, launch_id: t.launch_id, session_uuid: t.session_uuid, harness: t.harness,
                ...(t.resident_move_id === undefined ? {} : { resident_move_id: t.resident_move_id }) };
    }
    catch { }
    return "invalid";
}
export type CompletedEvidence = {
    session_uuid: string;
    harness: string;
    assignment_id: string;
    generation: number;
    state: string;
    terminal_at: string;
};
export interface CleanupPolicy {
    machine: string;
    kill_executor_version: number;
    ignored_folders: string[];
    ignored_session_uuids: string[];
    resident_session_uuid: string | null;
    resident_launch_id: number | null;
    completed_sessions?: CompletedEvidence[];
    resident_retirement?: ResidentRetirement | null;
}
export interface CleanupOutcome {
    pane_id: string;
    pane_pid: number;
    launch_id: number;
    session_uuid: string;
    harness: string;
    status: "closed" | "skipped" | "failed";
    reason: string;
    snapshot_file?: string;
    snapshot_state?: "saved" | "unavailable";
    draft_state?: "empty" | "visible" | "hidden_or_unknown";
}
export interface CleanupResult {
    ok: boolean;
    error?: string;
    summary: {
        closed: number;
        skipped: number;
        failed: number;
    };
    cleanup_outcomes: CleanupOutcome[];
}
export interface CleanupOptions {
    now?: () => number;
    moveScreens?: string;
    transcriptFile?: typeof transcriptFile;
    sessionProcesses?: typeof sessionProcesses;
    processInPane?: (pid: number, panePid: number) => boolean;
}
function saveMoveScreen(directory: string, move: string, kill: number, screen: string, draft: {
    text: string;
    hidden: boolean;
} | null): string | null {
    let fd: number | undefined;
    try {
        if (!path.isAbsolute(directory))
            return null;
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const dir = fs.lstatSync(directory);
        if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== process.getuid?.() || (dir.mode & 0o077))
            return null;
        const name = `resident-move-${move}-${kill}.json`, file = path.join(directory, name);
        const bytes = Buffer.from(JSON.stringify({ screen, composer: draft, saved_at: new Date().toISOString() }));
        if (bytes.length > 2000000)
            return null;
        fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd), saved = Buffer.alloc(bytes.length);
        if (stat.size !== bytes.length || (stat.mode & 0o077) || stat.nlink !== 1 ||
            fs.readSync(fd, saved, 0, saved.length, 0) !== bytes.length || !saved.equals(bytes))
            return null;
        const current = fs.lstatSync(file);
        if (current.dev !== stat.dev || current.ino !== stat.ino)
            return null;
        const parent = fs.openSync(directory, "r");
        try {
            fs.fsyncSync(parent);
        }
        finally {
            fs.closeSync(parent);
        }
        return name;
    }
    catch {
        return null;
    }
    finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            }
            catch { }
        }
    }
}
class PolicyUnavailable extends Error {
}
function processInPane(pid: number, panePid: number): boolean {
    if (pid === panePid)
        return true;
    const text = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 4000, maxBuffer: 8 * 1024 * 1024 });
    const parents = new Map(text.split("\n").flatMap(line => {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        return m ? [[Number(m[1]), Number(m[2])] as const] : [];
    }));
    for (let depth = 0; depth < 30 && pid > 1; depth++) {
        if (pid === panePid)
            return true;
        const parent = parents.get(pid);
        if (!parent || parent === pid)
            break;
        pid = parent;
    }
    return false;
}
type Detail = {
    snapshot: string;
    cwd: string;
    deadAt: number;
    protected: boolean;
};
function detail(runtime: TmuxRuntime, pane: Pane): Detail {
    const snapshot = runtime.run(["display-message", "-p", "-t", pane.id,
        "#{pane_id}|#{pane_pid}|#{@earmark_pid}|#{@earmark_managed}|#{@earmark_launch}|#{@earmark_harness}|#{@earmark_uuid}|#{pane_dead}|#{pane_dead_time}|#{@earmark_resident}|#{session_name}|#{pane_current_path}"]);
    const [id, pid, owner, managed, launch, harness, uuid, dead, deadAt, resident, session, ...cwd] = snapshot.split("|");
    const start = dead === "1" && pid === "" ? runtime.run(["display-message", "-p", "-t", pane.id, PANE_START_FORMAT]) : "";
    const [sameCommand = "", sameFolder = ""] = start.split("|");
    if (id !== pane.id || ownedPanePid(dead, pid, owner, sameCommand, sameFolder) !== pane.pid || managed !== "1" || Number(launch) !== pane.launch_id ||
        harness !== pane.harness || uuid !== pane.session_uuid || dead !== String(Number(pane.dead)) || session !== pane.session)
        throw new Error("Pane identity changed");
    const sessionResident = runtime.run(["show-option", "-qv", "-t", `=${session}:`, "@earmark_resident"]);
    const startPath = pane.dead && !cwd.join("|") ? runtime.run(["display-message", "-p", "-t", pane.id, "#{pane_start_path}"]) : "";
    return { snapshot: snapshot + "\n" + startPath + "\n" + start, cwd: cwd.join("|") || startPath, deadAt: /^\d+$/.test(deadAt) ? Number(deadAt) * 1000 : NaN,
        protected: isResidentSession(session) || resident !== "" || sessionResident !== "" };
}
type Transcript = {
    identity: string;
    cwd: string;
};
function savedTranscript(file: string, pane: Pane, cutoff: number): Transcript | null {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || !stat.size || (!pane.dead && stat.mtimeMs >= cutoff))
            return null;
        const head = Buffer.alloc(Math.min(stat.size, 2 * 1024 * 1024));
        fs.readSync(fd, head, 0, head.length, 0);
        const firstEnd = head.indexOf(10);
        if (firstEnd < 0)
            return null;
        const first = JSON.parse(head.subarray(0, firstEnd).toString("utf8"));
        const tail = Buffer.alloc(Math.min(stat.size, 131072)), start = stat.size - tail.length;
        fs.readSync(fd, tail, 0, tail.length, start);
        const text = tail.toString("utf8");
        if (!text.endsWith("\n"))
            return null;
        const lines = text.split("\n");
        if (start)
            lines.shift();
        const records = lines.filter(line => line.trim()).map(line => JSON.parse(line));
        let cwd: string | undefined;
        if (pane.harness === "codex") {
            if (first.type !== "session_meta" || first.payload?.source !== "cli" || first.payload.id !== pane.session_uuid)
                return null;
            cwd = first.payload.cwd;
        }
        else {
            const record = [first, ...records].find(row => row.sessionId === pane.session_uuid && typeof row.cwd === "string" && !row.isSidechain);
            if (!record)
                return null;
            cwd = record.cwd;
        }
        if (typeof cwd !== "string" || !path.isAbsolute(cwd) || (!pane.dead && !transcriptIdle(lines.join("\n"), pane.harness)))
            return null;
        return { identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`, cwd };
    }
    finally {
        fs.closeSync(fd);
    }
}
function validPolicy(policy: CleanupPolicy, machine: string, completed = false): boolean {
    if (completed && (!Array.isArray(policy?.completed_sessions) || policy.completed_sessions.length > 1000 ||
        !policy.completed_sessions.every(e => e && UUID.test(e.session_uuid) && typeof e.harness === "string" &&
            typeof e.assignment_id === "string" && Number.isSafeInteger(e.generation) && typeof e.state === "string" && typeof e.terminal_at === "string")))
        return false;
    return policy?.machine === machine && policy.kill_executor_version >= 3 &&
        Array.isArray(policy.ignored_folders) && policy.ignored_folders.every(x => typeof x === "string" && path.isAbsolute(x)) &&
        Array.isArray(policy.ignored_session_uuids) && policy.ignored_session_uuids.every(x => typeof x === "string") &&
        (policy.resident_session_uuid === null || typeof policy.resident_session_uuid === "string") &&
        (policy.resident_launch_id === null || Number.isSafeInteger(policy.resident_launch_id));
}
export async function clearInactivePanes(runtime: TmuxRuntime, job: InactiveKill, policyFor: () => Promise<CleanupPolicy>, options: CleanupOptions = {}): Promise<CleanupResult> {
    const result: CleanupResult = { ok: true, summary: { closed: 0, skipped: 0, failed: 0 }, cleanup_outcomes: [] };
    const now = options.now ?? Date.now, cutoff = Date.parse(job.cleanup_cutoff), expires = Date.parse(job.cleanup_expires_at);
    const completed = job.cleanup_mode === "completed";
    const validTiming = completed
        ? Number.isSafeInteger(job.cleanup_grace_minutes) && job.cleanup_grace_minutes! >= 30 && job.cleanup_grace_minutes! <= 10080
        : job.cleanup_mode == null && [1, 6, 24].includes(job.cleanup_hours!);
    if (!validTiming || !Number.isFinite(cutoff) || !Number.isFinite(expires) || cutoff > now() || now() >= expires)
        return { ...result, ok: false, error: "Cleanup request expired or has invalid timing." };
    const evidence = (p: CleanupPolicy, pane: Pane) => {
        const rows = (p.completed_sessions ?? []).filter(e => e.session_uuid === pane.session_uuid && e.harness === pane.harness);
        return rows.length === 1 ? JSON.stringify(rows[0]) : null;
    };
    const fileFor = options.transcriptFile ?? transcriptFile, processes = options.sessionProcesses ?? sessionProcesses;
    const belongs = options.processInPane ?? processInPane;
    const record = (pane: Pane, status: CleanupOutcome["status"], reason: string, capture: Partial<Pick<CleanupOutcome, "snapshot_file" | "snapshot_state" | "draft_state">> = {}) => {
        result.summary[status]++;
        if (reason === "excluded")
            return;
        result.cleanup_outcomes.push({ pane_id: pane.id, pane_pid: pane.pid, launch_id: pane.launch_id,
            session_uuid: pane.session_uuid, harness: pane.harness, status, reason, ...capture });
    };
    const target = parseCleanupTarget(job.cleanup_target_json);
    if (target === "invalid")
        return { ...result, ok: false, error: "Cleanup target is invalid." };
    const successorReady = (policy: CleanupPolicy): boolean => {
        try {
            const proof = policy.resident_retirement, successor = proof?.successor;
            if (!target?.resident_move_id || !proof || proof.move_id !== target.resident_move_id || proof.kill_id !== job.id || !successor ||
                !["pane_id", "launch_id", "session_uuid", "harness"].every(k => (proof.source as any)?.[k] === (target as any)[k]) ||
                successor.session_uuid === target.session_uuid || successor.pane_id === target.pane_id ||
                policy.resident_session_uuid !== successor.session_uuid || policy.resident_launch_id !== successor.launch_id)
                return false;
            const panes = runtime.panes(true).filter(p => p.id === successor.pane_id && p.launch_id === successor.launch_id &&
                p.session_uuid === successor.session_uuid && p.harness === successor.harness && !p.dead && p.managed !== false && p.pid > 0);
            if (panes.length !== 1)
                return false;
            const file = fileFor(successor.harness, successor.session_uuid);
            if (!file)
                return false;
            const pids = processes(successor.harness, successor.session_uuid, file);
            return pids.length === 1 && belongs(pids[0], panes[0].pid);
        }
        catch {
            return false;
        }
    };
    let candidates: Pane[];
    try {
        candidates = runtime.panes(true);
    }
    catch {
        return { ...result, ok: false, error: "Could not inspect managed terminals." };
    }
    if (target) {
        candidates = candidates.filter(p => p.id === target.pane_id && p.launch_id === target.launch_id &&
            p.session_uuid === target.session_uuid && p.harness === target.harness);
        if (candidates.length !== 1)
            return { ...result, ok: false, error: "The target pane is gone or changed; nothing was stopped." };
    }
    result.summary.skipped += Math.max(0, candidates.length - CLEANUP_LIMIT);
    const readPolicy = async () => {
        try {
            const policy = await policyFor();
            if (validPolicy(policy, job.machine, completed))
                return policy;
        }
        catch { }
        throw new PolicyUnavailable("Cleanup policy is unavailable; remaining panes were left alone.");
    };
    for (const pane of candidates.slice(0, CLEANUP_LIMIT)) {
        if (!(pane.pid > 0)) {
            result.summary.skipped++;
            continue;
        }
        let killing = false;
        try {
            if (now() >= expires) {
                record(pane, "skipped", "expired");
                continue;
            }
            const policy = await readPolicy();
            if (target?.resident_move_id && !successorReady(policy)) {
                record(pane, "skipped", "resident_successor_unavailable");
                continue;
            }
            if (policy.ignored_session_uuids.includes(pane.session_uuid)) {
                record(pane, "skipped", "excluded");
                continue;
            }
            if (!/^%\d+$/.test(pane.id) || pane.managed === false || candidates.filter(p => p.id === pane.id).length !== 1) {
                record(pane, "skipped", "unknown_identity");
                continue;
            }
            const proof = completed ? evidence(policy, pane) : null;
            if (completed && !proof) {
                record(pane, "skipped", "no_completion_evidence");
                continue;
            }
            const first = detail(runtime, pane);
            const protectedPane = (p: CleanupPolicy, d: Detail) => p.resident_session_uuid === pane.session_uuid ||
                p.resident_launch_id === pane.launch_id || (d.protected && !successorReady(p));
            const excluded = (p: CleanupPolicy, ...folders: string[]) => p.ignored_session_uuids.includes(pane.session_uuid) || folders.some(folder => p.ignored_folders.some(ignore => {
                if (withinFolder(folder, ignore))
                    return true;
                const real = fs.realpathSync(folder);
                if (withinFolder(real, ignore))
                    return true;
                let root = ignore;
                try {
                    root = fs.realpathSync(ignore);
                }
                catch { }
                return withinFolder(real, root);
            }));
            if (!path.isAbsolute(first.cwd) || excluded(policy, first.cwd)) {
                record(pane, "skipped", "excluded");
                continue;
            }
            if (protectedPane(policy, first)) {
                record(pane, "skipped", "protected_resident");
                continue;
            }
            const quota = policy.resident_retirement?.quota_retirement;
            if (target?.resident_move_id && quota && !pane.dead) {
                const file = fileFor(pane.harness, pane.session_uuid), pids = processes(pane.harness, pane.session_uuid, file);
                if (!file || pids.length !== 1 || !belongs(pids[0], pane.pid)) {
                    record(pane, "skipped", "process_mismatch");
                    continue;
                }
                const screen = runtime.screen(pane.id);
                let draft: {
                    text: string;
                    hidden: boolean;
                } | null = null, empty = false;
                try {
                    draft = runtime.composerDraftText(pane.id);
                    empty = !draft && (runtime.idle(pane.id, pane.harness) || runtime.providerLimitIdle(pane.id, pane.harness));
                }
                catch { }
                const draftState = empty ? "empty" : draft && !draft.hidden ? "visible" : "hidden_or_unknown";
                const snapshot = saveMoveScreen(options.moveScreens ?? path.join(os.homedir(), ".earmark-private", "stalled-screens"), target.resident_move_id, job.id, screen, draft);
                const capture = { snapshot_state: snapshot ? "saved" as const : "unavailable" as const,
                    ...(snapshot ? { snapshot_file: snapshot } : {}), draft_state: draftState as CleanupOutcome["draft_state"] };
                if (quota !== "visible-screen" && (!snapshot || draftState === "hidden_or_unknown")) {
                    record(pane, "skipped", "resident_draft_retained", capture);
                    continue;
                }
                const current = await readPolicy();
                if (!successorReady(current)) {
                    record(pane, "skipped", "resident_successor_unavailable", capture);
                    continue;
                }
                const next = processes(pane.harness, pane.session_uuid, file);
                let currentDraft: typeof draft = null;
                try {
                    currentDraft = runtime.composerDraftText(pane.id);
                }
                catch { }
                if (current.resident_retirement?.quota_retirement !== quota || now() >= expires ||
                    detail(runtime, pane).snapshot !== first.snapshot || protectedPane(current, first) || excluded(current, first.cwd) ||
                    fileFor(pane.harness, pane.session_uuid) !== file || next.length !== 1 || next[0] !== pids[0] || !belongs(next[0], pane.pid) ||
                    runtime.screen(pane.id) !== screen || (quota !== "visible-screen" && JSON.stringify(currentDraft) !== JSON.stringify(draft))) {
                    record(pane, "skipped", "changed", capture);
                    continue;
                }
                if (!successorReady(current)) {
                    record(pane, "skipped", "resident_successor_unavailable", capture);
                    continue;
                }
                if (runtime.screen(pane.id) !== screen || detail(runtime, pane).snapshot !== first.snapshot) {
                    record(pane, "skipped", "changed", capture);
                    continue;
                }
                killing = true;
                runtime.kill(pane.id);
                record(pane, "closed", "closed", capture);
                continue;
            }
            if (pane.dead && (!Number.isFinite(first.deadAt) || first.deadAt >= cutoff || first.deadAt <= 0)) {
                record(pane, "skipped", "recent_or_unknown_death");
                continue;
            }
            if (!pane.dead && (!UUID.test(pane.session_uuid) || !["codex", "claude-code"].includes(pane.harness))) {
                record(pane, "skipped", "unknown_identity");
                continue;
            }
            const file = pane.dead ? null : fileFor(pane.harness, pane.session_uuid);
            if (!pane.dead && !file) {
                record(pane, "skipped", "missing_transcript");
                continue;
            }
            const saved = file ? savedTranscript(file, pane, cutoff) : null;
            if (!pane.dead && !saved) {
                record(pane, "skipped", "recent_or_unverified_transcript");
                continue;
            }
            if (saved && excluded(policy, saved.cwd)) {
                record(pane, "skipped", "excluded");
                continue;
            }
            let native: number | null = null;
            if (!pane.dead) {
                if (!runtime.idle(pane.id)) {
                    record(pane, "skipped", "not_idle");
                    continue;
                }
                const pids = processes(pane.harness, pane.session_uuid, file);
                if (pids.length !== 1 || !belongs(pids[0], pane.pid)) {
                    record(pane, "skipped", "process_mismatch");
                    continue;
                }
                native = pids[0];
            }
            const currentPolicy = await readPolicy();
            if (target?.resident_move_id && !successorReady(currentPolicy)) {
                record(pane, "skipped", "resident_successor_unavailable");
                continue;
            }
            const second = detail(runtime, pane), currentSaved = file ? savedTranscript(file, pane, cutoff) : null;
            if (excluded(currentPolicy, second.cwd, ...(saved ? [saved.cwd] : []))) {
                record(pane, "skipped", "excluded");
                continue;
            }
            if (now() >= expires || second.snapshot !== first.snapshot || protectedPane(currentPolicy, second) ||
                (completed && evidence(currentPolicy, pane) !== proof) ||
                (!pane.dead && (!currentSaved || currentSaved.identity !== saved!.identity || fileFor(pane.harness, pane.session_uuid) !== file))) {
                record(pane, "skipped", "changed");
                continue;
            }
            if (!pane.dead) {
                const pids = processes(pane.harness, pane.session_uuid, file);
                if (pids.length !== 1 || pids[0] !== native || !belongs(pids[0], pane.pid) || !runtime.idle(pane.id)) {
                    record(pane, "skipped", "changed");
                    continue;
                }
                if (savedTranscript(file!, pane, cutoff)?.identity !== saved!.identity || detail(runtime, pane).snapshot !== second.snapshot || !runtime.idle(pane.id)) {
                    record(pane, "skipped", "changed");
                    continue;
                }
            }
            if (now() >= expires) {
                record(pane, "skipped", "expired");
                continue;
            }
            if (target?.resident_move_id && !successorReady(currentPolicy)) {
                record(pane, "skipped", "resident_successor_unavailable");
                continue;
            }
            killing = true;
            runtime.kill(pane.id);
            record(pane, "closed", "closed");
        }
        catch (error) {
            if (error instanceof PolicyUnavailable) {
                result.ok = false;
                result.error = error.message;
                result.summary.skipped += candidates.length - result.summary.closed - result.summary.skipped - result.summary.failed;
                break;
            }
            record(pane, killing ? "failed" : "skipped", killing ? "kill_failed" : "inspection_failed");
        }
    }
    if (result.summary.failed) {
        result.ok = false;
        result.error = "Some managed panes could not be closed.";
    }
    if (now() >= expires) {
        result.ok = false;
        result.error = "Cleanup expired; remaining panes were left alone.";
    }
    return result;
}
export function validCleanupResult(value: any): value is CleanupResult {
    if (typeof value?.ok !== "boolean" || !value.summary || !Array.isArray(value.cleanup_outcomes) || value.cleanup_outcomes.length > CLEANUP_LIMIT)
        return false;
    const statuses = ["closed", "skipped", "failed"] as const;
    if (statuses.some(key => !Number.isSafeInteger(value.summary[key]) || value.summary[key] < 0 || value.summary[key] > 10000))
        return false;
    if (value.ok && value.summary.failed > 0)
        return false;
    if (value.cleanup_outcomes.some((o: any) => !o || !/^%\d+$/.test(o.pane_id) || !Number.isSafeInteger(o.pane_pid) || o.pane_pid < 1 ||
        !Number.isSafeInteger(o.launch_id) || o.launch_id < 1 || typeof o.session_uuid !== "string" || o.session_uuid.length > 80 ||
        typeof o.harness !== "string" || o.harness.length > 30 || !statuses.includes(o.status) || typeof o.reason !== "string" || o.reason.length > 80 ||
        (o.snapshot_file !== undefined && (typeof o.snapshot_file !== "string" || !/^resident-move-[a-f0-9-]{36}-[1-9]\d*\.json$/i.test(o.snapshot_file))) ||
        (o.snapshot_state !== undefined && !["saved", "unavailable"].includes(o.snapshot_state)) ||
        (o.draft_state !== undefined && !["empty", "visible", "hidden_or_unknown"].includes(o.draft_state))))
        return false;
    return statuses.every(key => key === "skipped"
        ? value.summary[key] >= value.cleanup_outcomes.filter((o: CleanupOutcome) => o.status === key).length
        : value.summary[key] === value.cleanup_outcomes.filter((o: CleanupOutcome) => o.status === key).length);
}
