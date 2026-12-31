import type { Hono } from "hono";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type TrustedInternalActor } from "./trusted-internal-actor.js";
import { latestInstantAfter } from "./instants.js";
import type { DB } from "./db.js";
import { ignoresPath, incognitoPath } from "./ignore.js";
import { TmuxRuntime, UUID, isResidentSession, transcriptFile, type Pane } from "./tmux-runtime.js";
import { savedIdle } from "./runtime.js";
import { parseUpdateQuiet } from "./update-quiet.js";
import { pastedPrompt } from "./launch-defaults.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export const STRAY_DEAD_MS = 60 * 60000;
export const STRAY_UNBOUND_MS = 30 * 60000;
export const STRAY_UNREGISTERED_MS = 60 * 60000;
export const JOB_SETTLE_MS = 5 * 60000;
export const BACKGROUND_PATIENCE_MS = 30 * 60000;
export const STRAY_ALIVE_MAX = 500;
export const STRAY_JOB_MS = 6 * 60 * 60000;
export const FINISHED_RUN_QUIET_MS = 60 * 60000;
const INVENTORY_FRESH_MS = 3 * 60000;
export type StrayKind = "dead" | "unbound" | "unregistered" | "finished_run";
export type StrayPane = {
    pane_id: string;
    launch_id: number;
    kind: StrayKind;
    session_uuid: string;
    harness: string;
    age_min: number;
};
export const AUTO_STOP: StrayKind[] = ["dead", "finished_run"];
export interface StrayPolicy {
    machine: string;
    resident_session_uuid: string | null;
    resident_launch_id: number | null;
    protected_launches: number[];
    protected_sessions: string[];
    job_launches: number[];
    registered_sessions: string[];
    finished_launches: number[];
    approved: {
        pane_id: string;
        launch_id: number;
    }[];
    lock_holders?: Record<string, string>;
    job_runs?: Record<string, string>;
    held_sessions?: Record<string, string>;
    failed_launch_prompts?: {
        pane_id: string;
        launch_id: number;
        harness: string;
        prompt: string;
    }[];
}
const SCHEMA = `CREATE TABLE IF NOT EXISTS stray_panes (
  machine TEXT NOT NULL, pane_id TEXT NOT NULL, launch_id INTEGER NOT NULL, kind TEXT NOT NULL,
  session_uuid TEXT NOT NULL DEFAULT '', harness TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, announced_at TEXT, approved_at TEXT, approved_by TEXT,
  state TEXT NOT NULL DEFAULT 'open', outcome TEXT, closed_at TEXT,
  PRIMARY KEY(machine, pane_id, launch_id)
)`;
export function initStrayPanes(db: DB): void {
    db.exec(SCHEMA);
    if (!(db.prepare("PRAGMA table_info(stray_panes)").all() as {
        name: string;
    }[]).some(c => c.name === "approved_actor_json"))
        db.exec("ALTER TABLE stray_panes ADD COLUMN approved_actor_json TEXT");
}
const has = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const iso = (ms: number) => new Date(ms).toISOString();
export function strayPolicy(db: DB, machine: string, now = Date.now()): StrayPolicy {
    const resident = has(db, "resident_profile")
        ? db.prepare("SELECT session_uuid,launch_id FROM resident_profile WHERE id='resident'").get() as {
            session_uuid: string | null;
            launch_id: number | null;
        } | undefined : undefined;
    const lower = (rows: {
        s: string | null;
    }[]) => rows.flatMap(r => typeof r.s === "string" && UUID.test(r.s) ? [r.s.toLowerCase()] : []);
    const protectedLaunches: number[] = [];
    const protectedSessions: string[] = [];
    if (has(db, "incognito_chats"))
        protectedLaunches.push(...(db.prepare("SELECT launch_id FROM incognito_chats WHERE machine=? COLLATE NOCASE AND ended_at IS NULL").all(machine) as {
            launch_id: number;
        }[]).map(r => r.launch_id));
    if (has(db, "device_jobs")) {
        protectedSessions.push(...lower(db.prepare("SELECT agent_session_uuid s FROM device_jobs WHERE kind='agent' AND agent_session_uuid IS NOT NULL").all() as {
            s: string;
        }[]));
        if (has(db, "device_job_sessions"))
            protectedSessions.push(...lower(db.prepare("SELECT session_uuid s FROM device_job_sessions").all() as {
                s: string;
            }[]));
    }
    if (has(db, "autonomy_assignments") && has(db, "autonomy_assignment_bindings")) {
        for (const row of db.prepare(`SELECT b.binding_json FROM autonomy_assignments a JOIN autonomy_assignment_bindings b ON b.assignment_id=a.assignment_id
      AND b.generation=a.current_generation WHERE a.state NOT IN ('accepted','cancelled')`).all() as {
            binding_json: string;
        }[]) {
            try {
                const s = JSON.parse(row.binding_json)?.sessionUuid;
                if (typeof s === "string" && UUID.test(s))
                    protectedSessions.push(s.toLowerCase());
            }
            catch { }
        }
    }
    if (has(db, "autonomy_run_launches"))
        protectedLaunches.push(...(db.prepare("SELECT launch_id FROM autonomy_run_launches").all() as {
            launch_id: number;
        }[]).map(r => r.launch_id));
    const registered = lower(db.prepare("SELECT session_uuid s FROM ledger_agents WHERE external=0 AND session_uuid IS NOT NULL").all() as {
        s: string;
    }[]);
    const approved = db.prepare("SELECT pane_id,launch_id FROM stray_panes WHERE machine=? COLLATE NOCASE AND state='open' AND approved_at IS NOT NULL").all(machine) as {
        pane_id: string;
        launch_id: number;
    }[];
    const lockHolders: Record<string, string> = {};
    for (const r of db.prepare("SELECT handle,session_uuid s FROM ledger_agents WHERE external=0 AND session_uuid IS NOT NULL AND machine=? COLLATE NOCASE").all(machine) as {
        handle: string;
        s: string;
    }[])
        if (UUID.test(r.s))
            lockHolders[r.handle.toLowerCase()] = r.s.toLowerCase();
    const jobRuns: Record<string, string> = {}, held: Record<string, string> = {};
    if (has(db, "device_tasks") && has(db, "device_jobs"))
        for (const r of db.prepare(`SELECT t.job_id,json_extract(t.result_json,'$.agent.launch_id') launch FROM device_tasks t
      JOIN device_jobs j ON j.id=t.job_id WHERE t.machine=? AND t.status='succeeded'
      AND j.kind='agent' AND json_extract(j.agent_json,'$.mode')='fresh' AND t.result_json IS NOT NULL AND t.created_at>=?`).all(machine, iso(now - 7 * 86400000)) as {
            job_id: string;
            launch: unknown;
        }[])
            if (Number.isSafeInteger(r.launch))
                jobRuns[String(r.launch)] = r.job_id;
    if (has(db, "wake_requests"))
        for (const r of db.prepare("SELECT session_uuid FROM wake_requests WHERE machine=? AND status IN ('pending','attempting')").all(machine) as {
            session_uuid: string;
        }[])
            held[r.session_uuid.toLowerCase()] = "pending_wake";
    if (has(db, "for_you_questions")) {
        const joined = has(db, "for_you_askers") ? `UNION SELECT COALESCE(f.session_uuid,a.session_uuid) session_uuid
      FROM for_you_askers f JOIN for_you_questions q ON q.id=f.question_id
      LEFT JOIN ledger_agents a ON a.handle=f.asker AND a.machine=f.machine COLLATE NOCASE
      WHERE f.machine=? COLLATE NOCASE AND q.state='open'` : "";
        const rows = db.prepare(`SELECT COALESCE(q.session_uuid,a.session_uuid) session_uuid FROM for_you_questions q
      LEFT JOIN ledger_agents a ON a.handle=q.asker AND a.machine=q.machine COLLATE NOCASE
      WHERE q.machine=? COLLATE NOCASE AND q.state IN ('open','answered') ${joined}`)
            .all(...(joined ? [machine, machine] : [machine])) as {
            session_uuid: string | null;
        }[];
        for (const r of rows)
            if (r.session_uuid)
                held[r.session_uuid.toLowerCase()] = "pending_ask";
    }
    return { job_runs: jobRuns, held_sessions: held, machine, resident_session_uuid: resident?.session_uuid ?? null, resident_launch_id: resident?.launch_id ?? null,
        protected_launches: protectedLaunches, job_launches: jobLaunches(db, machine, now), protected_sessions: [...new Set(protectedSessions)], registered_sessions: [...new Set(registered)],
        finished_launches: finishedRuns(db, machine, now), approved, lock_holders: lockHolders, failed_launch_prompts: failedLaunchPrompts(db, machine) };
}
function failedLaunchPrompts(db: DB, machine: string): NonNullable<StrayPolicy["failed_launch_prompts"]> {
    const rows = db.prepare(`SELECT s.pane_id,s.launch_id,l.harness,l.prompt,l.system_prompt,l.resume_uuid FROM stray_panes s
    JOIN launches l ON l.id=s.launch_id AND l.machine=s.machine COLLATE NOCASE AND l.tmux_pane_id=s.pane_id AND l.harness=s.harness
    WHERE s.machine=? COLLATE NOCASE AND s.state='open' AND s.approved_at IS NOT NULL AND l.status='failed' AND l.no_prompt=0`)
        .all(machine) as {
        pane_id: string;
        launch_id: number;
        harness: string;
        prompt: string;
        system_prompt: string | null;
        resume_uuid: string | null;
    }[];
    return rows.flatMap(r => {
        const prompt = typeof r.prompt === "string" ? pastedPrompt(r) : "";
        return prompt ? [{ pane_id: r.pane_id, launch_id: r.launch_id, harness: r.harness, prompt }] : [];
    });
}
export function failedLaunchDraft(runtime: Pick<TmuxRuntime, "composerHoldsPaste">, pane: Pane, stray: StrayPane, policy: StrayPolicy): {
    stop: boolean;
    reason: string;
} {
    if (pane.id !== stray.pane_id || pane.launch_id !== stray.launch_id)
        return { stop: false, reason: "draft_pane_mismatch" };
    if (!policy.approved.some(a => a.pane_id === stray.pane_id && a.launch_id === stray.launch_id))
        return { stop: false, reason: "draft_not_approved" };
    const failed = (policy.failed_launch_prompts ?? []).find(f => f.pane_id === pane.id && f.launch_id === pane.launch_id);
    if (!failed)
        return { stop: false, reason: "draft_not_failed_launch" };
    if (failed.harness !== pane.harness)
        return { stop: false, reason: "draft_harness_mismatch" };
    if (typeof failed.prompt !== "string" || !failed.prompt.trim())
        return { stop: false, reason: "draft_no_prompt" };
    const texts = [...new Set([failed.prompt, failed.prompt.replace(/\s*\n\s*/g, " ")])];
    let own = false;
    try {
        own = texts.some(text => runtime.composerHoldsPaste(pane.id, text, pane.harness));
    }
    catch {
        own = false;
    }
    return own ? { stop: true, reason: "failed_launch_own_prompt" } : { stop: false, reason: "draft_not_launch_prompt" };
}
function jobLaunches(db: DB, machine: string, now: number): number[] {
    if (!has(db, "device_tasks"))
        return [];
    const out: number[] = [];
    for (const row of db.prepare("SELECT json_extract(result_json,'$.agent.launch_id') id FROM device_tasks WHERE machine=? AND kind='job' AND result_json IS NOT NULL AND created_at>=?").all(machine, new Date(now - 7 * 86400000).toISOString()) as {
        id: unknown;
    }[])
        if (Number.isSafeInteger(row.id))
            out.push(row.id as number);
    return out;
}
export function finishedRuns(db: DB, machine: string, now: number): number[] {
    if (!has(db, "device_jobs") || !has(db, "device_tasks"))
        return [];
    const jobs = db.prepare("SELECT id,agent_json FROM device_jobs WHERE kind='agent' AND machine=? COLLATE NOCASE").all(machine) as {
        id: string;
        agent_json: string | null;
    }[];
    const inventory = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
        panes_json: string;
    } | undefined;
    let panes: Pane[] = [];
    try {
        panes = inventory ? JSON.parse(inventory.panes_json) : [];
    }
    catch {
        panes = [];
    }
    const handleOf = db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? COLLATE NOCASE AND external=0");
    const lastWord = db.prepare("SELECT MAX(ts) ts FROM ledger_messages WHERE from_handle=? AND ts>?");
    const lastTurn = has(db, "sessions") && has(db, "machines")
        ? db.prepare("SELECT s.last_at ts FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=? COLLATE NOCASE AND lower(s.session_uuid)=lower(?) AND s.last_at IS NOT NULL")
        : null;
    const latestAfter = (rows: {
        ts: string | null;
    }[], after: number) => latestInstantAfter(rows.map(r => r.ts), after);
    const done: number[] = [];
    for (const job of jobs) {
        try {
            if (JSON.parse(job.agent_json ?? "null")?.mode !== "fresh")
                continue;
        }
        catch {
            continue;
        }
        const runs = db.prepare("SELECT result_json,claimed_at FROM device_tasks WHERE job_id=? AND status='succeeded' ORDER BY id DESC LIMIT 20").all(job.id) as {
            result_json: string | null;
            claimed_at: string | null;
        }[];
        for (const run of runs) {
            let launch: unknown;
            try {
                launch = JSON.parse(run.result_json ?? "null")?.agent?.launch_id;
            }
            catch {
                continue;
            }
            const pane = panes.find(p => p.launch_id === launch && !p.dead);
            if (!pane || !UUID.test(pane.session_uuid ?? "") || !run.claimed_at)
                continue;
            const handle = handleOf.get(pane.session_uuid) as {
                handle: string;
            } | undefined;
            const spoke = handle ? (lastWord.get(handle.handle, run.claimed_at) as {
                ts: string | null;
            }).ts : null;
            const claimed = Date.parse(run.claimed_at);
            if (!Number.isFinite(claimed))
                continue;
            const worked = lastTurn ? latestAfter(lastTurn.all(machine, pane.session_uuid) as {
                ts: string | null;
            }[], claimed) : -Infinity;
            const said = spoke ? Date.parse(spoke) : NaN;
            const latest = Math.max(Number.isFinite(said) ? said : -Infinity, worked);
            if (Number.isFinite(latest) && now - latest >= JOB_SETTLE_MS)
                done.push(pane.launch_id);
        }
    }
    return done;
}
export function findStrayPanes(panes: Pane[], policy: StrayPolicy, now: number): StrayPane[] {
    const out: StrayPane[] = [];
    for (const p of panes) {
        if (p.managed === false || isResidentSession(p.session))
            continue;
        const uuid = (p.session_uuid ?? "").toLowerCase();
        if (policy.resident_launch_id === p.launch_id || (uuid && uuid === policy.resident_session_uuid?.toLowerCase()))
            continue;
        if (policy.protected_launches.includes(p.launch_id) || (uuid && policy.protected_sessions.includes(uuid)))
            continue;
        const age = now - p.created_at;
        const ageMin = Math.max(0, Math.round(age / 60000));
        const base = { pane_id: p.id, launch_id: p.launch_id, session_uuid: uuid, harness: p.harness, age_min: ageMin };
        if (policy.finished_launches.includes(p.launch_id) && !p.dead) {
            out.push({ ...base, kind: "finished_run" });
            continue;
        }
        if (p.dead) {
            if (age >= STRAY_DEAD_MS)
                out.push({ ...base, kind: "dead" });
            continue;
        }
        if (!uuid) {
            if (age >= STRAY_UNBOUND_MS)
                out.push({ ...base, kind: "unbound" });
            continue;
        }
        if (policy.job_launches?.includes(p.launch_id)) {
            if (age >= STRAY_JOB_MS && !policy.registered_sessions.includes(uuid))
                out.push({ ...base, kind: "unregistered" });
            continue;
        }
        if (!policy.registered_sessions.includes(uuid) && age >= STRAY_UNREGISTERED_MS)
            out.push({ ...base, kind: "unregistered" });
    }
    return out;
}
export type StopOutcome = {
    pane_id: string;
    launch_id: number;
    status: "closed" | "skipped" | "failed";
    reason: string;
};
const BUSY = /esc to interrupt|esc to cancel|working|thinking|running/i;
const BACKGROUND = /still running|\b\d+ (?:background )?(?:shell|monitor|agent|task)s?\b/i;
export const backgroundWork = (screen: string) => BACKGROUND.test(screen.split("\n").filter(l => l.trim()).slice(-8).join("\n"));
export function strayLocks(config: {
    updateQuiet?: unknown;
}): string[] {
    const quiet = parseUpdateQuiet(config.updateQuiet);
    return quiet && typeof quiet === "object" ? quiet.locks : [];
}
export type RunGuards = {
    ended?: (harness: string, uuid: string) => boolean;
    locks?: string[];
    exists?: (file: string) => boolean;
    quietFor?: (harness: string, uuid: string, ms: number) => boolean;
    readLock?: (file: string) => string;
    reported?: (harness: string, uuid: string, since: number) => boolean;
    journal?: (line: string) => void;
};
const lockPath = (file: string) => file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
const lockHeld = (file: string): boolean => {
    try {
        fs.lstatSync(lockPath(file));
        return true;
    }
    catch (error) {
        return (error as {
            code?: string;
        }).code !== "ENOENT";
    }
};
function lockKeepsPane(file: string, pane: Pane, panes: Pane[], policy: StrayPolicy, guards: RunGuards): boolean {
    if (!(guards.exists ?? lockHeld)(file))
        return false;
    const session = (pane.session_uuid ?? "").toLowerCase();
    try {
        const lock = JSON.parse((guards.readLock ?? (f => fs.readFileSync(lockPath(f), "utf8")))(file));
        if (!lock || typeof lock !== "object")
            return true;
        if ("session" in lock)
            return !(typeof lock.session === "string" && UUID.test(lock.session) && lock.session.toLowerCase() !== session);
        if (typeof lock.holder !== "string" || !lock.holder.trim())
            return true;
        const theirs = policy.lock_holders && Object.hasOwn(policy.lock_holders, lock.holder.trim().toLowerCase()) ? policy.lock_holders[lock.holder.trim().toLowerCase()] : undefined;
        if (typeof theirs !== "string" || !UUID.test(theirs) || theirs.toLowerCase() === session)
            return true;
        return !panes.some(p => p.id !== pane.id && !p.dead && p.managed !== false && (p.session_uuid ?? "").toLowerCase() === theirs.toLowerCase());
    }
    catch {
        return true;
    }
}
export function savedJobReport(harness: string, uuid: string, since: number, home?: string): boolean {
    const file = transcriptFile(harness, uuid, home);
    if (!file)
        return false;
    const fd = fs.openSync(file, "r");
    try {
        const size = fs.fstatSync(fd).size, start = Math.max(0, size - 2 * 1024 * 1024), buffer = Buffer.alloc(size - start);
        const read = fs.readSync(fd, buffer, 0, buffer.length, start);
        let text = buffer.subarray(0, read).toString("utf8");
        if (start)
            text = text.slice(text.indexOf("\n") + 1);
        return text.split("\n").some(line => {
            let o: any;
            try {
                o = JSON.parse(line);
            }
            catch {
                return false;
            }
            if (!(Date.parse(o.timestamp ?? "") >= since))
                return false;
            if (harness === "codex")
                return o.type === "event_msg" && o.payload?.type === "task_complete";
            return harness === "claude-code" && o.type === "assistant" && o.message?.stop_reason === "end_turn";
        });
    }
    finally {
        fs.closeSync(fd);
    }
}
export async function stopStrayPane(runtime: TmuxRuntime, stray: StrayPane, policyFor: () => Promise<StrayPolicy>, now = Date.now, settleMs = 1500, guards: RunGuards = {}): Promise<StopOutcome> {
    let job: string | null = null;
    const result = (status: StopOutcome["status"], reason: string): StopOutcome => {
        if (stray.kind === "finished_run")
            (guards.journal ?? console.info)(JSON.stringify({ event: "job_pane_retirement", job,
                launch: stray.launch_id, pane: stray.pane_id, status, reason }));
        return { pane_id: stray.pane_id, launch_id: stray.launch_id, status, reason };
    };
    const same = (p: Pane) => p.id === stray.pane_id && p.launch_id === stray.launch_id && (p.session_uuid ?? "").toLowerCase() === stray.session_uuid && p.harness === stray.harness;
    const inspect = (policy: StrayPolicy): StopOutcome | Pane => {
        job = policy.job_runs?.[String(stray.launch_id)] ?? null;
        const all = runtime.panes(true), pane = all.find(same);
        if (!pane)
            return result("skipped", "gone_or_changed");
        const current = findStrayPanes([pane], policy, now()).find(s => s.kind === stray.kind);
        if (!current)
            return result("skipped", "no_longer_stray");
        if (stray.kind === "finished_run") {
            if (!policy.held_sessions)
                return result("skipped", "pending_state_unknown");
            const hold = policy.held_sessions[stray.session_uuid];
            if (hold)
                return result("skipped", hold);
            let reported = false;
            try {
                reported = (guards.reported ?? savedJobReport)(pane.harness, stray.session_uuid, pane.created_at);
            }
            catch { }
            if (!reported)
                return result("skipped", "not_reported");
        }
        if (!pane.dead) {
            if (!runtime.alive(pane.id))
                return result("skipped", "gone_or_changed");
            let ownPrompt = false;
            if (runtime.composerDraft(pane.id)) {
                const decision = failedLaunchDraft(runtime, pane, stray, policy);
                (guards.journal ?? console.info)(JSON.stringify({ event: "stray_stop_draft", launch: stray.launch_id, pane: stray.pane_id,
                    decision: decision.stop ? "stop" : "refuse", reason: decision.reason }));
                if (!decision.stop)
                    return result("skipped", "draft");
                ownPrompt = true;
            }
            if (!ownPrompt && (stray.session_uuid ? !runtime.idle(pane.id, pane.harness) : BUSY.test(runtime.screen(pane.id))))
                return result("skipped", "not_idle");
            if (backgroundWork(runtime.screen(pane.id))) {
                let patient = false;
                if (stray.kind === "finished_run")
                    try {
                        patient = (guards.quietFor ?? ((h, u, ms) => savedIdle(h, u, ms)))(pane.harness, stray.session_uuid, BACKGROUND_PATIENCE_MS);
                    }
                    catch {
                        patient = false;
                    }
                if (!patient)
                    return result("skipped", "background_tasks");
            }
        }
        if (stray.kind === "finished_run") {
            let ended = false;
            try {
                ended = (guards.ended ?? ((h, u) => savedIdle(h, u, JOB_SETTLE_MS)))(pane.harness, stray.session_uuid);
            }
            catch {
                ended = false;
            }
            if (!ended)
                return result("skipped", "run_not_ended");
            if ((guards.locks ?? []).some(file => lockKeepsPane(file, pane, all, policy, guards)))
                return result("skipped", "lock_held");
        }
        return pane;
    };
    try {
        const first = inspect(await policyFor());
        if ("status" in first)
            return first;
        if (stray.kind !== "dead")
            await new Promise(r => setTimeout(r, settleMs));
        const second = inspect(await policyFor());
        if ("status" in second)
            return second;
        if (second.pid !== first.pid)
            return result("skipped", "changed");
        if (!AUTO_STOP.includes(stray.kind) && !(await policyFor()).approved.some(a => a.pane_id === stray.pane_id && a.launch_id === stray.launch_id))
            return result("skipped", "not_approved");
        runtime.kill(second.id);
        return result("closed", stray.kind);
    }
    catch {
        return result("failed", "inspection_failed");
    }
}
type Options = {
    runtime?: TmuxRuntime;
    fetch?: typeof fetch;
    now?: () => number;
    settleMs?: number;
} & RunGuards;
let sweeping = false;
export async function runStrayPass(hubUrl: string, token: string, options: Options = {}): Promise<void> {
    if (sweeping)
        return;
    sweeping = true;
    const runtime = options.runtime ?? new TmuxRuntime(), now = options.now ?? Date.now;
    const request: typeof fetch = (url, init = {}) => (options.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(10000) });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const policyFor = async () => {
        const res = await request(`${hubUrl}/api/v1/ledger/panes/stray-policy`, { headers });
        if (!res.ok)
            throw new Error("Stray-pane policy unavailable");
        return await res.json() as StrayPolicy;
    };
    try {
        const policy = await policyFor();
        const strays = findStrayPanes(runtime.panes(true), policy, now());
        const stopped: StopOutcome[] = [];
        for (const stray of strays) {
            const ready = AUTO_STOP.includes(stray.kind) || policy.approved.some(a => a.pane_id === stray.pane_id && a.launch_id === stray.launch_id);
            if (ready)
                stopped.push(await stopStrayPane(runtime, stray, policyFor, now, options.settleMs, options));
        }
        const visible = runtime.panes(true).filter(p => p.managed !== false);
        const alive = visible.length <= STRAY_ALIVE_MAX ? visible.map(p => ({ pane_id: p.id, launch_id: p.launch_id })) : undefined;
        const report = await request(`${hubUrl}/api/v1/ledger/panes/stray`, { method: "POST", headers, body: JSON.stringify({ strays, stopped, ...(alive ? { alive } : {}) }) });
        if (!report.ok)
            console.error("[stray] could not report");
    }
    catch (e) {
        console.error("[stray]", e instanceof Error ? e.message.slice(0, 160) : "device unavailable");
    }
    finally {
        sweeping = false;
    }
}
export function mountStrayPanes(app: Hono, db: DB, deps: {
    machineOf: (c: any) => {
        ok?: boolean;
        machine?: string | null;
    };
    ownerOk: (c: any) => boolean;
    residentMachine?: () => string | undefined;
    ownDevices?: () => readonly string[];
    systemSenders?: () => readonly string[];
}): void {
    initStrayPanes(db);
    app.get("/api/v1/ledger/panes/stray-policy", c => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "machine token required" }, 401);
        return c.json(strayPolicy(db, auth.machine));
    });
    app.get("/api/v1/ledger/panes/stray", c => {
        const auth = deps.machineOf(c);
        if (!auth.ok && !deps.ownerOk(c))
            return c.json({ error: "auth required" }, 401);
        return c.json(db.prepare("SELECT machine,pane_id,launch_id,kind,session_uuid,harness,first_seen,last_seen,approved_at,approved_by,state,outcome FROM stray_panes WHERE state='open' ORDER BY machine,first_seen").all());
    });
    app.post("/api/v1/ledger/panes/stray", async (c) => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "machine token required" }, 401);
        const b = await c.req.json().catch(() => null);
        const kinds: StrayKind[] = ["dead", "unbound", "unregistered", "finished_run"];
        if (!b || !Array.isArray(b.strays) || b.strays.length > 200 || (b.stopped !== undefined && (!Array.isArray(b.stopped) || b.stopped.length > 200)) ||
            (b.alive !== undefined && (!Array.isArray(b.alive) || b.alive.length > STRAY_ALIVE_MAX || b.alive.some((a: any) => !a || !/^%\d+$/.test(a.pane_id) || !Number.isSafeInteger(a.launch_id)))) ||
            b.strays.some((s: any) => !s || !/^%\d+$/.test(s.pane_id) || !Number.isSafeInteger(s.launch_id) || !kinds.includes(s.kind)))
            return c.json({ error: "A bounded stray-pane report is required." }, 400);
        const stamp = iso(Date.now()), machine = auth.machine;
        const fresh: StrayPane[] = [];
        db.transaction(() => {
            const seen = new Set<string>();
            for (const s of b.strays as StrayPane[]) {
                seen.add(`${s.pane_id}:${s.launch_id}`);
                const info = db.prepare(`INSERT INTO stray_panes(machine,pane_id,launch_id,kind,session_uuid,harness,first_seen,last_seen) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(machine,pane_id,launch_id) DO UPDATE SET kind=excluded.kind,last_seen=excluded.last_seen,state='open',closed_at=NULL RETURNING announced_at`)
                    .get(machine, s.pane_id, s.launch_id, s.kind, String(s.session_uuid ?? "").slice(0, 40), String(s.harness ?? "").slice(0, 30), stamp, stamp) as {
                    announced_at: string | null;
                } | undefined;
                if (info && !info.announced_at)
                    fresh.push(s);
            }
            const outcomes = new Map(((b.stopped ?? []) as StopOutcome[]).map(o => [`${o?.pane_id}:${o?.launch_id}`, o]));
            for (const s of b.strays as StrayPane[]) {
                if (s.kind !== "finished_run")
                    continue;
                const i = fresh.indexOf(s);
                const row = db.prepare("SELECT announced_at,first_seen FROM stray_panes WHERE machine=? AND pane_id=? AND launch_id=?").get(machine, s.pane_id, s.launch_id) as {
                    announced_at: string | null;
                    first_seen: string;
                } | undefined;
                const status = outcomes.get(`${s.pane_id}:${s.launch_id}`)?.status;
                const stuck = status !== "closed" && (status === "failed" || (row ? Date.parse(stamp) - Date.parse(row.first_seen) >= FINISHED_RUN_QUIET_MS : false));
                if (i >= 0 && !stuck)
                    fresh.splice(i, 1);
                else if (i < 0 && row && !row.announced_at && stuck)
                    fresh.push(s);
            }
            const alive = Array.isArray(b.alive) ? new Set((b.alive as {
                pane_id: string;
                launch_id: number;
            }[]).map(a => `${a.pane_id}:${a.launch_id}`)) : null;
            for (const row of db.prepare("SELECT pane_id,launch_id FROM stray_panes WHERE machine=? AND state='open'").all(machine) as {
                pane_id: string;
                launch_id: number;
            }[]) {
                const key = `${row.pane_id}:${row.launch_id}`;
                if (seen.has(key))
                    continue;
                const gone = alive !== null && !alive.has(key);
                db.prepare("UPDATE stray_panes SET state=?,closed_at=? WHERE machine=? AND pane_id=? AND launch_id=?").run(gone ? "closed" : "cleared", gone ? stamp : null, machine, row.pane_id, row.launch_id);
            }
            for (const o of (b.stopped ?? []) as StopOutcome[])
                if (o && /^%\d+$/.test(o.pane_id) && ["closed", "skipped", "failed"].includes(o.status))
                    db.prepare("UPDATE stray_panes SET outcome=?,state=CASE WHEN ?='closed' THEN 'closed' ELSE state END,closed_at=CASE WHEN ?='closed' THEN ? ELSE closed_at END WHERE machine=? AND pane_id=? AND launch_id=?")
                        .run(`${o.status}: ${String(o.reason).slice(0, 80)}`, o.status, o.status, stamp, machine, o.pane_id, o.launch_id);
            if (fresh.length)
                announce(db, machine, fresh, stamp);
        })();
        return c.json({ ok: true, announced: fresh.length });
    });
    app.post("/api/v1/ledger/panes/stray/stop", async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(k => !["machine", "pane_id", "launch_id", "from", "session"].includes(k)) ||
            typeof b.machine !== "string" || typeof b.pane_id !== "string" || !/^%\d+$/.test(b.pane_id) || !Number.isSafeInteger(b.launch_id))
            return c.json({ error: "machine, pane_id and launch_id required; optional from and session identify the approving agent." }, 400);
        const legacyApprover = () => {
            const auth = deps.machineOf(c);
            return auth.ok && auth.machine ? (auth.machine === deps.residentMachine?.() ? auth.machine : null) : deps.ownerOk(c) ? "dashboard" : null;
        };
        let internal: TrustedInternalActor | undefined;
        let by = legacyApprover();
        if (b.from !== undefined || b.session !== undefined || !by) {
            const auth = deps.machineOf(c);
            const resolved = resolveTrustedInternalActor(db, { ok: auth.ok === true, machine: auth.machine ?? null }, deps.ownDevices?.() ?? [], { from: b.from, session: b.session }, deps.systemSenders?.() ?? []);
            if (!deps.systemSenders || !resolved.ok)
                return c.json({ error: "The owner dashboard, Resident's device or a trusted internal actor can approve a stop.", reason: resolved.ok ? "system_senders_required" : resolved.reason }, 403);
            internal = resolved.actor;
            by = `agent:${internal.handle}`;
        }
        return db.transaction(() => {
            if (internal) {
                const current = recheckTrustedInternalActor(db, () => {
                    const auth = deps.machineOf(c);
                    return { ok: auth.ok === true, machine: auth.machine ?? null };
                }, () => deps.ownDevices?.() ?? [], internal, () => deps.systemSenders!());
                if (!current.ok)
                    return c.json({ error: "The internal actor is no longer qualified.", reason: current.reason }, 403);
                internal = current.actor;
                if (!(deps.ownDevices?.() ?? []).some(m => m.toLowerCase() === b.machine.toLowerCase()))
                    return c.json({ error: "The stop target must be Owner's own device." }, 403);
            }
            else if (legacyApprover() !== by)
                return c.json({ error: "Stop approval is no longer authorized." }, 403);
            const info = db.prepare("UPDATE stray_panes SET approved_at=?,approved_by=?,approved_actor_json=? WHERE machine=? COLLATE NOCASE AND pane_id=? AND launch_id=? AND state='open' AND approved_at IS NULL")
                .run(iso(Date.now()), by, internal ? JSON.stringify(internal) : null, b.machine, b.pane_id, b.launch_id);
            if (info.changes)
                return c.json({ ok: true });
            const approved = db.prepare("SELECT 1 FROM stray_panes WHERE machine=? COLLATE NOCASE AND pane_id=? AND launch_id=? AND state='open' AND approved_at IS NOT NULL")
                .get(b.machine, b.pane_id, b.launch_id);
            return approved ? c.json({ ok: true, already_approved: true }) : c.json({ error: "No open stray pane matches." }, 404);
        })();
    });
}
const LABEL: Record<StrayKind, string> = { dead: "finished window left open", unbound: "never reached a session (stuck dialog?)", unregistered: "agent not registered with Earmark", finished_run: "job run that reported and went quiet" };
function announce(db: DB, machine: string, panes: StrayPane[], stamp: string): void {
    const assistant = has(db, "resident_profile") ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string;
    } | undefined)?.handle : undefined;
    db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
    ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(stamp);
    const who = db.prepare("SELECT agent_name,cwd FROM launches WHERE id=?");
    const lines = panes.map(p => {
        const l = who.get(p.launch_id) as {
            agent_name: string | null;
            cwd: string | null;
        } | undefined;
        const folder = l?.cwd ? (incognitoPath(l.cwd) || ignoresPath(db, machine, l.cwd) ? "excluded folder" : l.cwd) : "";
        return { p, name: [l?.agent_name, folder].filter(Boolean).join(", ") };
    }).map(({ p, name }) => `- ${p.pane_id}${name ? ` "${name}"` : ""} (launch ${p.launch_id}, ${p.harness || "no harness"}, ${p.age_min} min): ${LABEL[p.kind]}${p.kind === "dead" ? " — closing it" : p.kind === "finished_run" ? " — closing it once its conversation has ended, unless it holds the phone lock" : ""}`);
    const needs = panes.filter(p => !AUTO_STOP.includes(p.kind));
    const body = `Update: ${panes.length} tmux pane${panes.length === 1 ? "" : "s"} on ${machine} no live agent accounts for.\n${lines.join("\n")}` +
        (needs.length ? `\nTo stop one that needs a yes: POST /api/v1/ledger/panes/stray/stop {"machine":"${machine}","pane_id":"%N","launch_id":N}. The device re-checks it has no draft or running turn first.` : "");
    db.prepare("INSERT INTO ledger_messages (from_handle, to_addr, kind, body) VALUES ('earmark', ?, 'note', ?)").run(assistant ?? "all", body);
    const mark = db.prepare("UPDATE stray_panes SET announced_at=? WHERE machine=? AND pane_id=? AND launch_id=?");
    for (const p of panes)
        mark.run(stamp, machine, p.pane_id, p.launch_id);
}
