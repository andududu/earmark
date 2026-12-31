import { harnessProfileHome } from "./harness-profile.js";
import type { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { TmuxRuntime, type Pane } from "./tmux-runtime.js";
import { CLAUDE_METADATA_RECORDS, wakeTranscriptFile } from "./runtime.js";
import { ignoresPath } from "./ignore.js";
import { browserCsrf, ownerBrowserSession, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { ANTIGRAVITY_MODELS, CLAUDE_LAUNCH_EFFORT, CODEX_LAUNCH_EFFORT, LAUNCH_PRESETS, RESIDENT_MOVE_REQUESTER, antigravityEffort, launchExecutor, validEffort } from "./launch-defaults.js";
import { HandoverError, abortHandover, cutoverHandover, defaultHandoverProbes, ensureHandoverSchema, fenceHandover, handoverOwner, openHandover, prepareHandover, profileFingerprint, restoreUnreadyHandover, handoverTargetReady, type HandoverProbes, type HandoverTarget } from "./resident-handover.js";
import { alertOwner, launchLimitFailure, limitErrorOnScreen } from "./resident-recovery.js";
import { providerReset } from "./provider-limit.js";
import { currentHarnessQuota, harnessLabel } from "./harness-versions.js";
import { parseCleanupTarget, type ResidentRetirement } from "./inactive-kills.js";
import { checkResidentSecret } from "./resident-secret.js";
import { deviceStatuses, providerForHarness, routingEligibility } from "./subscription-usage.js";
type Row = Record<string, any>;
export type MoveState = "launching" | "preparing" | "awaiting_ack" | "fenced" | "awaiting_adopt" | "done" | "failed" | "aborted";
export type MoveTrigger = "owner" | "auto_limit" | "auto_return";
export type Engine = {
    harness: ResidentProfile["harness"];
    model: string;
    reasoning_effort: string | null;
};
const OPEN_STATES = ["launching", "preparing", "awaiting_ack", "fenced", "awaiting_adopt"];
const ENDED = "('done','failed','aborted')";
export const MOVE_TIMEOUT_MS = 25 * 60000;
export const MOVE_SOURCE_GRACE_MS = 3 * 60000;
export const MOVE_ADOPT_MS = 15 * 60000;
export const MOVE_BUSY_MS = 5 * 60000;
export const MOVE_MISSING_MS = 30000;
export const MOVE_RETIRE_MS = 15 * 60000;
export const MOVE_RETIRE_RETRY_MS = 60000;
export const AUTO_MOVE_COOLDOWN_MS = 60 * 60000;
const AUTO_PLAN = "resident_move_auto:v1", AUTO_LAST = "resident_move_auto_last:v1";
const ENGINE_NAME: Record<string, string> = { codex: "Codex", "claude-code": "Claude", antigravity: "Antigravity" };
const SUFFIX: Record<string, string> = { codex: "codex", "claude-code": "claude", antigravity: "agy" };
const HANDOVER_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
export const DEFAULT_AGENT_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "resident-agent.js");
export class MoveError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 409) { super(message); }
}
export function ensureMoveSchema(db: DB): void {
    ensureHandoverSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS resident_moves (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('launching','preparing','awaiting_ack','fenced','awaiting_adopt','done','failed','aborted')),
    trigger TEXT NOT NULL, reason TEXT, machine TEXT NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, reasoning_effort TEXT,
    source_json TEXT NOT NULL, target_cwd TEXT NOT NULL, temp_handle TEXT NOT NULL, temp_registered INTEGER NOT NULL DEFAULT 0,
    launch_id INTEGER, target_session TEXT, target_pane TEXT, handover_id TEXT, kill_id INTEGER, retire_kill_id INTEGER,
    waiting_on TEXT, error TEXT, log_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, committed_at INTEGER, ended_at INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS resident_moves_one_open ON resident_moves((state NOT IN ${ENDED})) WHERE state NOT IN ${ENDED};`);
    const columns = db.prepare("PRAGMA table_info(resident_moves)").all() as Row[];
    for (const [name, type] of [["target_missing_since", "INTEGER"], ["target_missing_count", "INTEGER NOT NULL DEFAULT 0"], ["retirement_recorded", "INTEGER NOT NULL DEFAULT 0"], ["retirement_attempted_at", "INTEGER"], ["retirement_missing_since", "INTEGER"], ["retirement_missing_count", "INTEGER NOT NULL DEFAULT 0"]])
        if (!columns.some(c => c.name === name))
            db.exec(`ALTER TABLE resident_moves ADD COLUMN ${name} ${type}`);
}
const hasTable = (db: DB, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
export function openMove(db: DB): Row | undefined {
    if (!hasTable(db, "resident_moves"))
        return undefined;
    return db.prepare(`SELECT * FROM resident_moves WHERE state NOT IN ${ENDED}`).get() as Row | undefined;
}
export function residentMoveOpen(db: DB): boolean {
    try {
        const m = openMove(db);
        return Boolean(m);
    }
    catch {
        return true;
    }
}
export function moveCatalog(): {
    harness: string;
    model: string;
    label: string;
    efforts: string[];
    default_effort: string | null;
}[] {
    const efforts = (h: string) => HANDOVER_EFFORTS.filter(e => validEffort(h, e));
    return [
        ...LAUNCH_PRESETS.map(p => ({ harness: p.harness, model: p.model, label: p.label, efforts: efforts(p.harness),
            default_effort: p.harness === "codex" ? CODEX_LAUNCH_EFFORT : CLAUDE_LAUNCH_EFFORT })),
        ...ANTIGRAVITY_MODELS.map(([model, effort]) => ({ harness: "antigravity", model, label: `Antigravity · ${model}`, efforts: [effort], default_effort: effort })),
    ];
}
export function validateEngine(b: any): Engine {
    const harness = b?.harness, model = b?.model;
    if (!["codex", "claude-code", "antigravity"].includes(harness))
        throw new MoveError("Choose codex, claude-code or antigravity.", 400);
    if (typeof model !== "string")
        throw new MoveError("Choose a model from the launch catalog.", 400);
    const entry = moveCatalog().find(e => e.harness === harness && e.model === model);
    if (!entry)
        throw new MoveError(`${model} is not in the ${ENGINE_NAME[harness]} launch catalog.`, 400);
    const effort = b.reasoning_effort ?? null;
    if (effort !== null && !entry.efforts.includes(effort))
        throw new MoveError(harness === "antigravity" ? `${model} runs at effort ${antigravityEffort(model)} only.` : `Choose an effort of ${entry.efforts.join(", ")}.`, 400);
    return { harness, model, reasoning_effort: effort ?? entry.default_effort };
}
export function residentFallbackConfig(raw: unknown): (Engine & {
    cooldownMs: number;
    quotaRetirement?: "visible-screen";
}) | null {
    if (!raw || typeof raw !== "object")
        return null;
    try {
        const engine = validateEngine(raw);
        const minutes = (raw as Row).cooldownMinutes;
        return { ...engine, ...((raw as Row).quotaRetirement === "visible-screen" ? { quotaRetirement: "visible-screen" as const } : {}), cooldownMs: Number.isFinite(minutes) && minutes >= 30 ? minutes * 60000 : AUTO_MOVE_COOLDOWN_MS };
    }
    catch (e) {
        console.error(`earmark resident-move: residentFallback ignored: ${(e as Error).message}`);
        return null;
    }
}
const workspaceBase = (cwd: string) => cwd.replace(/\/+$/, "").replace(/-(?:codex|claude|agy)(?:-b|-[a-f0-9-]{36})?$/, "");
export function moveWorkspace(sourceCwd: string, harness: string): string {
    const base = workspaceBase(sourceCwd);
    const first = `${base}-${SUFFIX[harness]}`;
    const candidate = path.resolve(first) === path.resolve(sourceCwd) ? `${first}-b` : first;
    try {
        fs.lstatSync(candidate);
    }
    catch (e: any) {
        if (e.code === "ENOENT")
            return candidate;
        throw e;
    }
    return `${first}-${randomUUID()}`;
}
export function prepareWorkspace(sourceCwd: string, targetCwd: string): {
    linked: number;
    skipped: string[];
} {
    const source = fs.realpathSync(sourceCwd);
    if (path.dirname(path.resolve(targetCwd)) !== path.dirname(path.resolve(sourceCwd)))
        throw new MoveError("The new workspace must sit beside the assistant's.");
    if (path.resolve(targetCwd) === path.resolve(sourceCwd))
        throw new MoveError("The new workspace must differ from the assistant's own.");
    const wanted = new Map<string, string>(), skipped: string[] = [];
    for (const name of fs.readdirSync(source)) {
        if (name.startsWith(".resident-"))
            continue;
        try {
            wanted.set(name, fs.realpathSync(path.join(source, name)));
        }
        catch (e: any) {
            if (e.code === "ENOENT")
                skipped.push(name);
            else
                throw e;
        }
    }
    try {
        fs.mkdirSync(targetCwd, { mode: 0o700 });
    }
    catch (e: any) {
        if (e.code === "EEXIST")
            throw new MoveError(`${targetCwd} exists; a fresh workspace is required. Nothing was changed in it.`);
        throw e;
    }
    try {
        for (const [name, to] of wanted)
            fs.symlinkSync(to, path.join(targetCwd, name));
    }
    catch (e) {
        throw new MoveError(`Workspace preparation incomplete at ${targetCwd}; source files were preserved: ${(e as Error).message}`);
    }
    return { linked: wanted.size, skipped };
}
export const claudeProjectSlug = (cwd: string) => path.resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
export const claudeHome = () => harnessProfileHome("claude-code");
export function linkClaudeMemory(sourceCwd: string, targetCwd: string, home = claudeHome()): string {
    const base = workspaceBase(sourceCwd);
    const canonical = path.join(home, "projects", claudeProjectSlug(base), "memory");
    const target = path.join(home, "projects", claudeProjectSlug(targetCwd), "memory");
    if (path.resolve(canonical) === path.resolve(target))
        return "memory: the workspace is the store's own";
    let real: string;
    try {
        real = fs.realpathSync(canonical);
        if (!fs.statSync(real).isDirectory())
            return `memory: ${canonical} is not a folder; not linked`;
    }
    catch {
        return `memory: no store at ${canonical}; not linked`;
    }
    let st: fs.Stats | null = null;
    try {
        st = fs.lstatSync(target);
    }
    catch (e: any) {
        if (e.code !== "ENOENT")
            return `memory: cannot read ${target} (${e.code}); not linked`;
    }
    if (st?.isSymbolicLink()) {
        let to = "";
        try {
            to = fs.realpathSync(target);
        }
        catch { }
        if (to === real)
            return `memory: ${target} already links to ${real}`;
        return `memory: ${target} points elsewhere; left alone, not linked to ${real}`;
    }
    else if (st?.isDirectory()) {
        if (fs.readdirSync(target).length)
            return `memory: ${target} holds its own files; left alone, not linked to ${real}`;
        fs.rmdirSync(target);
    }
    else if (st)
        return `memory: ${target} is not a folder; left alone`;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.symlinkSync(real, target);
    return `memory: linked ${target} -> ${real}`;
}
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
export function movePrompt(agentScript: string): string {
    const run = `node ${quote(agentScript)}`;
    return `You are about to become Resident, Owner's resident assistant: Earmark is moving Resident to this engine. ` +
        `Until step 3 succeeds, do not register a ledger name, post messages or start other work. Read AGENTS.md in this folder, then run in order:\n` +
        `1. ${run} handover-packet --wait (it waits for Earmark's handover file, then prints the packet; read all of it)\n` +
        `2. ${run} handover-ack --packet-sha256 <the packet_sha256 it printed>\n` +
        `3. ${run} adopt --wait (it waits for the cutover, then saves Resident's binding)\n` +
        `When adopt succeeds you are Resident: run ${run} inbox and handle pending requests.`;
}
const engineOf = (p: ResidentProfile): Engine => ({ harness: p.harness, model: p.model ?? "", reasoning_effort: p.reasoning_effort });
const sameEngine = (a: Engine, b: Engine) => a.harness === b.harness && a.model === b.model && (a.reasoning_effort ?? null) === (b.reasoning_effort ?? null);
const engineText = (e: Engine) => `${ENGINE_NAME[e.harness] ?? e.harness} ${e.model}${e.reasoning_effort ? ` (${e.reasoning_effort})` : ""}`;
function log(db: DB, m: Row, step: string, detail: string, now: number, changes: Row = {}): Row {
    const entries = JSON.parse(m.log_json || "[]") as Row[];
    entries.push({ at: now, step, detail });
    const next: Row = { ...m, ...changes, log_json: JSON.stringify(entries.slice(-40)), updated_at: now, waiting_on: changes.waiting_on ?? null };
    const keys = Object.keys(changes).filter(k => k !== "id").concat(["log_json", "updated_at", "waiting_on"]);
    db.prepare(`UPDATE resident_moves SET ${[...new Set(keys)].map(k => `${k}=?`).join(",")} WHERE id=?`)
        .run(...[...new Set(keys)].map(k => next[k] ?? null), m.id);
    console.error(`earmark resident-move: ${m.id.slice(0, 8)} ${step}: ${detail}`);
    return next;
}
function waiting(db: DB, m: Row, reason: string, now: number): Row {
    if (m.waiting_on === reason) {
        db.prepare("UPDATE resident_moves SET updated_at=? WHERE id=?").run(now, m.id);
        return m;
    }
    db.prepare("UPDATE resident_moves SET waiting_on=?,updated_at=? WHERE id=?").run(reason, now, m.id);
    console.error(`earmark resident-move: ${m.id.slice(0, 8)} waiting: ${reason}`);
    return { ...m, waiting_on: reason };
}
export interface StartMoveOptions {
    machine: string;
    trigger?: MoveTrigger;
    reason?: string | null;
    agentScript?: string;
    now?: number;
    claudeHome?: string;
}
export function startMove(db: DB, body: any, o: StartMoveOptions): Row {
    ensureMoveSchema(db);
    const now = o.now ?? Date.now();
    const engine = validateEngine(body);
    const p = new ResidentStore(db).getProfile();
    if (!p.enabled || !p.session_uuid || p.launch_id == null)
        throw new MoveError("Resident has no active binding to move. Resume the assistant first.");
    if (p.machine.toLowerCase() !== o.machine.toLowerCase())
        throw new MoveError(`Resident runs on ${p.machine}. A move builds the new workspace beside the existing workspace, so it starts only on its configured hub.`);
    if (sameEngine(engineOf(p), engine))
        throw new MoveError(`Resident already runs on ${engineText(engine)}.`);
    if (openMove(db))
        throw new MoveError("A move is already in progress.");
    if (openHandover(db, now))
        throw new MoveError("A handover is already open. Finish or abort it first.");
    const cwd = moveWorkspace(p.cwd, engine.harness);
    if (ignoresPath(db, o.machine, cwd))
        throw new MoveError("The new workspace is excluded from Earmark.");
    const linked = prepareWorkspace(p.cwd, cwd);
    let memory = "";
    if (engine.harness === "claude-code") {
        try {
            memory = linkClaudeMemory(p.cwd, cwd, o.claudeHome);
        }
        catch (e) {
            memory = `memory: link failed: ${(e as Error).message}`;
        }
        console.error(`earmark resident-move: ${memory}`);
    }
    const id = randomUUID(), handle = `resident-move-${id.slice(0, 8)}`;
    const mode = engine.harness === "antigravity" ? "auto" : null;
    const created = db.transaction(() => {
        if (openMove(db))
            return null;
        const launch = Number(db.prepare(`INSERT INTO launches(machine,harness,cwd,prompt,model,reasoning_effort,requested_by,agent_name,no_prompt,executor_version,launch_mode)
      VALUES (?,?,?,?,?,?,?,?,0,?,?)`).run(o.machine.toLowerCase(), engine.harness, cwd, movePrompt(o.agentScript ?? DEFAULT_AGENT_SCRIPT), engine.model, engine.reasoning_effort, RESIDENT_MOVE_REQUESTER, `${p.name} (moving)`, launchExecutor(engine.harness, engine.reasoning_effort, 4, mode), mode).lastInsertRowid);
        const source = { handle: p.handle, session_uuid: p.session_uuid, launch_id: p.launch_id, harness: p.harness, model: p.model, reasoning_effort: p.reasoning_effort, cwd: p.cwd };
        const entries = [{ at: now, step: "launching", detail: `workspace ${cwd} (${linked.linked} links${linked.skipped.length ? `; skipped missing entries: ${JSON.stringify(linked.skipped)}` : ""}${memory ? `; ${memory}` : ""}); launch #${launch} of ${engineText(engine)}` }];
        db.prepare(`INSERT INTO resident_moves(id,state,trigger,reason,machine,harness,model,reasoning_effort,source_json,target_cwd,temp_handle,launch_id,log_json,created_at,updated_at)
      VALUES (?,'launching',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, o.trigger ?? "owner", o.reason ?? null, o.machine.toLowerCase(), engine.harness, engine.model, engine.reasoning_effort, JSON.stringify(source), cwd, handle, launch, JSON.stringify(entries), now, now);
        return launch;
    })();
    if (created === null)
        throw new MoveError("A move is already in progress.");
    console.error(`earmark resident-move: ${id.slice(0, 8)} started (${o.trigger ?? "owner"}): ${engineText(engineOf(p))} -> ${engineText(engine)}, launch #${created}`);
    return moveView(db.prepare("SELECT * FROM resident_moves WHERE id=?").get(id) as Row)!;
}
export function moveView(m: Row | undefined): Row | null {
    if (!m)
        return null;
    const source = JSON.parse(m.source_json);
    return { id: m.id, state: m.state, trigger: m.trigger, reason: m.reason, waiting_on: m.waiting_on, error: m.error,
        from: { harness: source.harness, model: source.model, reasoning_effort: source.reasoning_effort },
        to: { harness: m.harness, model: m.model, reasoning_effort: m.reasoning_effort }, workspace: m.target_cwd, launch_id: m.launch_id,
        handover_id: m.handover_id, log: JSON.parse(m.log_json || "[]"), created_at: m.created_at, updated_at: m.updated_at, ended_at: m.ended_at };
}
type MoveRuntime = Pick<TmuxRuntime, "panes" | "screen"> & Partial<Pick<TmuxRuntime, "providerLimitIdle" | "composerDraftText">>;
export const MOVE_LIMIT_CONFIRM_MS = 5000;
const LIMIT_OBSERVATION = "resident_limit_observation:v1", LIMIT_NOTICE = "resident_limit_notice:v1", LIMIT_UNCERTAIN = "resident_limit_uncertain:v1";
export const MOVE_LIMIT_UNCERTAIN_MS = 30000;
export interface MoveDriverDeps {
    machine: string;
    runtime?: MoveRuntime;
    probes?: HandoverProbes;
    now?: () => number;
    fallback?: (Engine & {
        cooldownMs: number;
        quotaRetirement?: "visible-screen";
    }) | null;
    headroom?: (machine: string, harness: string) => {
        state: "ok" | "exhausted" | "unknown";
        observed_at: string | null;
    };
    agentScript?: string;
    limitTranscript?: (harness: string, uuid: string) => string | null;
}
function guardedStop(db: DB, m: Row, session: string, harness: string, cwd: string, pane: string, launch: number, now: number, retirement = false): number {
    return Number(db.prepare(`INSERT INTO kills(machine,session_uuid,harness,cwd,requested_by,tmux_pane_id,
    cleanup_request_id,cleanup_hours,cleanup_cutoff,cleanup_expires_at,cleanup_target_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(m.machine, session, harness, cwd, RESIDENT_MOVE_REQUESTER, pane, randomUUID(), 1, new Date(now).toISOString(), new Date(now + 5 * 60000).toISOString(), JSON.stringify({ pane_id: pane, launch_id: launch, session_uuid: session, harness, ...(retirement ? { resident_move_id: m.id } : {}) })).lastInsertRowid);
}
export function residentRetirementPolicy(db: DB, machine: string, kill: number): ResidentRetirement | null {
    try {
        if (!Number.isSafeInteger(kill) || kill <= 0 || !hasTable(db, "resident_moves"))
            return null;
        const m = db.prepare(`SELECT m.*,k.cleanup_target_json retirement_target_json FROM resident_moves m
      JOIN kills k ON k.id=m.retire_kill_id WHERE k.id=? AND k.machine=? AND m.machine=? AND k.requested_by=? AND m.state='done'`)
            .get(kill, machine.toLowerCase(), machine.toLowerCase(), RESIDENT_MOVE_REQUESTER) as Row | undefined;
        if (!m)
            return null;
        const h = db.prepare("SELECT * FROM resident_handovers WHERE id=? AND state='committed' AND adopted_at IS NOT NULL").get(m.handover_id) as Row | undefined;
        if (!h || !handoverTargetReady(db, h))
            return null;
        const successor = JSON.parse(h.target_json) as HandoverTarget, source = JSON.parse(m.source_json);
        const requested = parseCleanupTarget(m.retirement_target_json), p = new ResidentStore(db).getProfile();
        if (!requested || requested === "invalid" || requested.resident_move_id !== m.id || requested.session_uuid !== source.session_uuid ||
            requested.launch_id !== source.launch_id || requested.harness !== source.harness || !p.enabled ||
            p.session_uuid !== successor.session_uuid || p.launch_id !== successor.launch_id || p.harness !== successor.harness ||
            p.machine.toLowerCase() !== machine.toLowerCase() || p.cwd !== successor.cwd || checkResidentSecret(db, p, undefined) !== "missing")
            return null;
        return { move_id: m.id, kill_id: kill, source: requested, ...(source.quota_blocked === true ? { quota_retirement: source.quota_retirement === "visible-screen" ? "visible-screen" as const : "preserve" as const } : {}), successor: { pane_id: successor.pane_id,
                launch_id: successor.launch_id, session_uuid: successor.session_uuid, harness: successor.harness } };
    }
    catch {
        return null;
    }
}
function retainSource(db: DB, m: Row, now: number): Row {
    const source = JSON.parse(m.source_json), changes: Row = {};
    for (const field of ["kill_id", "retire_kill_id"]) {
        if (!m[field])
            continue;
        const changed = db.prepare(`UPDATE kills SET status='failed',error='Move retains source until target adoption',done_at=?
      WHERE id=? AND session_uuid=? AND requested_by=? AND status='pending' AND cleanup_request_id IS NULL`)
            .run(new Date(now).toISOString(), m[field], source.session_uuid, RESIDENT_MOVE_REQUESTER).changes;
        if (changed)
            changes[field] = null;
    }
    return Object.keys(changes).length ? log(db, m, m.state, "withdrew an unclaimed source stop; its window is retained", now, changes) : m;
}
function endMove(db: DB, move: Row, state: "failed" | "aborted", reason: string, now: number, runtime?: Pick<TmuxRuntime, "panes"> & Partial<Pick<TmuxRuntime, "screen">>): Row {
    return db.transaction(() => {
        let m = db.prepare("SELECT * FROM resident_moves WHERE id=?").get(move.id) as Row;
        if (!OPEN_STATES.includes(m.state))
            return m;
        m = retainSource(db, m, now);
        const h = m.handover_id ? db.prepare("SELECT * FROM resident_handovers WHERE id=?").get(m.handover_id) as Row | undefined : undefined;
        if (h?.state === "committed" && h.ready_at == null) {
            try {
                restoreUnreadyHandover(db, h.id, now);
                reason += "; previous binding restored before confirmation";
            }
            catch {
                reason += "; previous binding could not be restored safely";
            }
        }
        else if (m.handover_id)
            abortHandover(db, m.handover_id, now);
        const store = new ResidentStore(db), p = store.getProfile(), source = JSON.parse(m.source_json);
        let panes: Pane[] = [];
        try {
            panes = (runtime?.panes(true) ?? []) as Pane[];
        }
        catch { }
        const old = panes.filter(x => !x.dead && x.session_uuid === source.session_uuid && x.harness === source.harness && x.launch_id === source.launch_id);
        let sourceReady = false, sourceLimited = false;
        try {
            const pendingStop = db.prepare("SELECT 1 FROM kills WHERE session_uuid=? AND status IN ('pending','claimed') LIMIT 1").get(source.session_uuid);
            const screen = old.length === 1 && runtime?.screen ? runtime.screen(old[0].id) : null;
            sourceLimited = screen !== null && limitErrorOnScreen(screen);
            sourceReady = p.session_uuid === source.session_uuid && p.launch_id === source.launch_id &&
                checkResidentSecret(db, p, undefined) === "missing" && !pendingStop &&
                screen !== null && !limitErrorOnScreen(screen) && !/not logged in|please run \/login/i.test(screen);
        }
        catch { }
        const launch = m.launch_id ? db.prepare("SELECT * FROM launches WHERE id=?").get(m.launch_id) as Row | undefined : undefined;
        let stopped: number | null = null;
        if (launch?.status === "pending")
            db.prepare("UPDATE launches SET status='failed',error=?,done_at=? WHERE id=? AND status='pending'")
                .run(`Resident move ${state}: ${reason}`, new Date(now).toISOString(), launch.id);
        else if (sourceReady && launch && launch.tmux_pane_id) {
            const candidate = panes.find(x => x.id === launch.tmux_pane_id && x.launch_id === launch.id && x.harness === m.harness);
            const session = m.target_session ?? candidate?.session_uuid;
            if (session)
                stopped = guardedStop(db, m, session, m.harness, m.target_cwd, launch.tmux_pane_id, launch.id, now);
        }
        if (m.temp_registered && m.target_session)
            db.prepare("UPDATE ledger_agents SET session_uuid=NULL WHERE handle=? AND session_uuid=?").run(m.temp_handle, m.target_session);
        if (m.trigger === "auto_limit")
            db.prepare("DELETE FROM meta WHERE k=?").run(AUTO_PLAN);
        m = log(db, m, state, `${reason}; previous windows retained: ${old.map(x => x.id).join(", ") || "none confirmed"}` +
            (stopped ? `; guarded candidate stop queued #${stopped}` : "; no candidate stop queued"), now, { state, error: reason, ended_at: now });
        if (state === "failed" || m.trigger !== "owner" || !sourceReady) {
            const name = p.name || "The assistant", engine = harnessLabel(m.harness);
            const confirmed = h?.state === "committed" && handoverTargetReady(db, h);
            const body = reason.startsWith("the original session is still working")
                ? `${name} was still working, so the move was cancelled and messages can come through again. The original window is unchanged.`
                : confirmed
                    ? `The new ${engine} session connected successfully and remains selected, but its window could not be checked. The previous window is still open. Please check the assistant before retrying the move.`
                    : sourceReady
                        ? `${name} could not move to ${engine}. The original session can still receive messages and its window is open. You can try the move again.`
                        : sourceLimited
                            ? `${name} could not move to ${engine} and cannot answer at the moment because the original engine has reached its usage limit. Available windows and unsent input have been kept. Please try another engine.`
                            : `${name} could not move to ${engine}. A session that can answer could not be confirmed. Available windows and unsent input have been kept. Please check the assistant or try another engine.`;
            alertOwner(db, p, body, now, sourceReady ? "if_unseen" : "now");
        }
        return m;
    })();
}
export function abortMove(db: DB, id: string, now = Date.now(), runtime?: Pick<TmuxRuntime, "panes">): Row {
    ensureMoveSchema(db);
    const m = db.prepare("SELECT * FROM resident_moves WHERE id=?").get(id) as Row | undefined;
    if (!m)
        throw new MoveError("No such move.", 404);
    if (!OPEN_STATES.includes(m.state))
        return moveView(m)!;
    if (m.state === "awaiting_adopt")
        throw new MoveError("Resident's binding has already moved; there is nothing left to abort.");
    return moveView(endMove(db, m, "aborted", "Owner aborted the move", now, runtime))!;
}
export function defaultHeadroom(db: DB): NonNullable<MoveDriverDeps["headroom"]> {
    return (machine, harness) => {
        try {
            const provider = providerForHarness(harness);
            const device = provider ? deviceStatuses(db).find(d => d.machine === machine && d.provider === provider) : undefined;
            if (!device)
                return { state: "unknown", observed_at: null };
            const decision = routingEligibility([device])[0];
            return { state: decision?.eligible ? "ok" : decision?.reason === "window_pressure" ? "exhausted" : "unknown", observed_at: device.quota_observed_at ?? null };
        }
        catch {
            return { state: "unknown", observed_at: null };
        }
    };
}
function settleRetirement(db: DB, now: number, runtime: Pick<TmuxRuntime, "panes" | "screen">, machine: string): Row | null {
    const rows = db.prepare(`SELECT m.*,k.status retirement_status,k.cleanup_expires_at retirement_expires,k.cleanup_result_json,k.cleanup_target_json
    FROM resident_moves m JOIN kills k ON k.id=m.retire_kill_id WHERE m.state='done' AND m.retirement_recorded=0 AND m.machine=LOWER(?)
      AND CASE WHEN json_valid(k.cleanup_target_json) THEN json_extract(k.cleanup_target_json,'$.resident_move_id') END=m.id`).all(machine) as Row[];
    for (let m of rows) {
        const source = JSON.parse(m.source_json), deadline = m.ended_at + MOVE_RETIRE_MS;
        let report: Row | undefined, outcome: Row | undefined;
        try {
            report = JSON.parse(m.cleanup_result_json);
            outcome = report?.cleanup_outcomes?.find((o: Row) => o.session_uuid === source.session_uuid && o.harness === source.harness);
        }
        catch { }
        let presence: "present" | "absent" | "unknown" = "unknown";
        try {
            const panes = runtime.panes(true) as Pane[];
            presence = panes.some(p => !p.dead && p.session_uuid === source.session_uuid && p.harness === source.harness && p.launch_id === source.launch_id) ? "present" : "absent";
        }
        catch { }
        const since = presence === "absent" ? m.retirement_missing_since ?? now : null;
        const count = presence === "absent" ? (m.retirement_missing_count ?? 0) + 1 : 0;
        db.prepare("UPDATE resident_moves SET retirement_missing_since=?,retirement_missing_count=? WHERE id=? AND retirement_recorded=0").run(since, count, m.id);
        m = { ...m, retirement_missing_since: since, retirement_missing_count: count };
        const gone = presence === "absent" && count >= 3 && now - since >= MOVE_MISSING_MS;
        const capture = outcome?.snapshot_file ? `; private screen ${outcome.snapshot_file}` :
            outcome?.snapshot_state === "unavailable" ? "; private screen could not be saved" : "";
        const draft = outcome?.draft_state ? `; composer ${outcome.draft_state}` : "";
        if (outcome?.status === "closed" || gone || now >= deadline) {
            if (presence === "absent" && !gone && outcome?.status !== "closed")
                continue;
            return db.transaction(() => {
                const current = db.prepare("SELECT * FROM resident_moves WHERE id=? AND state='done' AND retirement_recorded=0 AND retire_kill_id=?")
                    .get(m.id, m.retire_kill_id) as Row | undefined;
                if (!current)
                    return null;
                const complete = outcome?.status === "closed" || gone;
                db.prepare("UPDATE kills SET status='failed',error='Resident retirement reconciliation ended',done_at=? WHERE id=? AND status='pending'")
                    .run(new Date(now).toISOString(), m.retire_kill_id);
                const result = log(db, current, "done", complete ?
                    `old-window retirement complete: ${gone ? "no live source window on repeated observations" : "closed"}${capture}${draft}` :
                    `move complete; old-window retirement needs attention after its retry limit${capture}${draft}`, now, { retirement_recorded: 1 });
                if (!complete) {
                    const profile = new ResidentStore(db).getProfile();
                    const body = presence === "present"
                        ? source.quota_blocked === true
                            ? "The move completed, but the previous window is still open and may carry on with its last task when its usage limit resets. Its assistant replies are refused, but its other work is not stopped. Please check that window."
                            : "The move completed, but the previous window could not be safely retired. It is still open with any remaining work and input preserved. Please check that window."
                        : "The move completed, but the previous window could not be checked or safely retired. Its old task may still be running. Please check the assistant and the previous window.";
                    alertOwner(db, profile, body, now, "now");
                }
                return result;
            })();
        }
        const attempted = m.retirement_attempted_at ?? m.ended_at;
        const expired = Number.isFinite(Date.parse(m.retirement_expires)) && Date.parse(m.retirement_expires) <= now;
        if ((["done", "failed"].includes(m.retirement_status) || expired) && now - attempted >= MOVE_RETIRE_RETRY_MS &&
            presence !== "absent" && residentRetirementPolicy(db, machine, m.retire_kill_id)) {
            const target = parseCleanupTarget(m.cleanup_target_json);
            if (!target || target === "invalid")
                continue;
            return db.transaction(() => {
                const current = db.prepare("SELECT * FROM resident_moves WHERE id=? AND state='done' AND retirement_recorded=0 AND retire_kill_id=?")
                    .get(m.id, m.retire_kill_id) as Row | undefined;
                if (!current)
                    return null;
                db.prepare("UPDATE kills SET status='failed',error='Superseded by a new guarded resident retirement',done_at=? WHERE id=? AND status='pending'")
                    .run(new Date(now).toISOString(), m.retire_kill_id);
                const stop = guardedStop(db, m, source.session_uuid, source.harness, source.cwd, target.pane_id, source.launch_id, now, true);
                db.prepare("UPDATE kills SET cleanup_expires_at=? WHERE id=?").run(new Date(Math.min(now + 5 * 60000, deadline)).toISOString(), stop);
                return log(db, current, "done", `old-window guarded retirement retry queued #${stop}`, now, { retire_kill_id: stop, retirement_attempted_at: now });
            })();
        }
        if (report && m.waiting_on !== `retirement:${m.retire_kill_id}`) {
            return log(db, m, "done", `old-window attempt: ${outcome?.reason ?? "no confirmed result"}; retry waits${capture}${draft}`, now, { waiting_on: `retirement:${m.retire_kill_id}` });
        }
    }
    return null;
}
export function driveResidentMove(db: DB, deps: MoveDriverDeps): Row | null {
    ensureMoveSchema(db);
    const now = (deps.now ?? Date.now)();
    const runtime = deps.runtime ?? new TmuxRuntime();
    const retirement = settleRetirement(db, now, runtime, deps.machine);
    if (retirement)
        return moveView(retirement);
    const observations = deps.probes ?? defaultHandoverProbes(db, runtime as TmuxRuntime);
    const probes: HandoverProbes = {
        sourceIdle: (p, since) => { try {
            return observations.sourceIdle(p, since);
        }
        catch {
            return { ok: false, reason: "source observation unavailable" };
        } },
        targetLive: t => { try {
            return observations.targetLive(t);
        }
        catch {
            return { ok: false, reason: "target observation unavailable" };
        } },
    };
    let m = openMove(db);
    if (!m)
        return autoMove(db, deps, runtime, now);
    const store = new ResidentStore(db);
    if (m.state !== "awaiting_adopt" && now - m.created_at > MOVE_TIMEOUT_MS)
        return moveView(endMove(db, m, "failed", `timed out${m.waiting_on ? ` waiting on: ${m.waiting_on}` : ""}`, now, runtime));
    const handover = m.handover_id ? db.prepare("SELECT * FROM resident_handovers WHERE id=?").get(m.handover_id) as Row | undefined : undefined;
    if (handover && ["expired", "aborted"].includes(handover.state) && m.state !== "awaiting_adopt")
        return moveView(endMove(db, m, "failed", `the handover ${handover.state}`, now, runtime));
    if (m.trigger === "owner" && m.state !== "awaiting_adopt" && now - m.created_at >= MOVE_BUSY_MS) {
        const p = store.getProfile(), source = JSON.parse(m.source_json);
        let limited = false;
        try {
            limited = !!assistantLimitEvidence(db, p, runtime, now, deps.limitTranscript);
        }
        catch { }
        if (p.session_uuid === source.session_uuid && p.launch_id === source.launch_id && !limited && !probes.sourceIdle(p, handover?.fenced_at).ok)
            return moveView(endMove(db, m, "failed", "the original session is still working; manual move wait expired", now, runtime));
    }
    switch (m.state) {
        case "launching": {
            const launch = db.prepare("SELECT * FROM launches WHERE id=?").get(m.launch_id) as Row | undefined;
            if (!launch)
                return moveView(endMove(db, m, "failed", "the target launch row is missing", now, runtime));
            if (launch.status === "failed")
                return moveView(endMove(db, m, "failed", `the new session did not start: ${launch.error ?? "unknown error"}`, now, runtime));
            if (launch.status !== "launched" || !launch.tmux_pane_id)
                return moveView(waiting(db, m, `launch #${launch.id} (${launch.status})`, now));
            const pane = (runtime.panes(true) as Pane[]).find(x => x.id === launch.tmux_pane_id && x.launch_id === launch.id);
            if (!pane)
                return moveView(waiting(db, m, `pane ${launch.tmux_pane_id} of launch #${launch.id}`, now));
            if (pane.dead)
                return moveView(endMove(db, m, "failed", "the new session exited", now, runtime));
            if (pane.harness !== m.harness || !/^[0-9a-f-]{36}$/i.test(pane.session_uuid ?? ""))
                return moveView(waiting(db, m, "the new session's identity", now));
            const session = pane.session_uuid.toLowerCase();
            const temp = registerTemporaryHandle(db, m, session);
            if ("error" in temp)
                return moveView(endMove(db, { ...m, target_session: session }, "failed", temp.error, now, runtime));
            m = log(db, m, "preparing", `new session ${session} in pane ${pane.id}, temporary name @${temp.handle}`, now, { state: "preparing", target_session: session, target_pane: pane.id, temp_handle: temp.handle, temp_registered: temp.registered ? 1 : 0 });
            return moveView(m);
        }
        case "preparing": {
            const other = openHandover(db, now);
            if (other)
                return moveView(waiting(db, m, "another open handover", now));
            const p = store.getProfile(), source = JSON.parse(m.source_json);
            if (p.session_uuid !== source.session_uuid || p.launch_id !== source.launch_id)
                return moveView(endMove(db, m, "failed", "Resident's binding changed since the move started", now, runtime));
            const target: HandoverTarget = { handle: m.temp_handle, session_uuid: m.target_session, launch_id: m.launch_id, pane_id: m.target_pane, harness: m.harness,
                model: m.model, reasoning_effort: m.reasoning_effort, cwd: m.target_cwd, machine: m.machine };
            try {
                const h = prepareHandover(db, { source: { handle: p.handle, session_uuid: p.session_uuid, launch_id: p.launch_id, harness: p.harness }, target,
                    profile_fingerprint: profileFingerprint(p) }, probes, now, deps.machine);
                return moveView(log(db, m, "awaiting_ack", `handover ${h.id} prepared; waiting for the new session's acknowledgement`, now, { state: "awaiting_ack", handover_id: h.id }));
            }
            catch (e) {
                if (!(e instanceof HandoverError))
                    throw e;
                return moveView(waiting(db, m, `prepare: ${e.message}`, now));
            }
        }
        case "awaiting_ack": {
            if (handover?.state === "prepared")
                return moveView(waiting(db, m, "the new session's acknowledgement of the packet", now));
            if (handover?.state !== "acknowledged" && handover?.state !== "fenced")
                return moveView(endMove(db, m, "failed", `the handover is ${handover?.state ?? "missing"}`, now, runtime));
            fenceHandover(db, m.handover_id, now);
            return moveView(log(db, m, "fenced", "acknowledged; Resident's old session gets no new input", now, { state: "fenced" }));
        }
        case "fenced": return moveView(fencedStep(db, m, handover!, deps, runtime, probes, now));
        case "awaiting_adopt": {
            const target = handover ? JSON.parse(handover.target_json) as HandoverTarget : null;
            const p = store.getProfile();
            if (!target || handover?.state !== "committed" || p.session_uuid !== target.session_uuid || p.launch_id !== target.launch_id ||
                p.machine !== target.machine || p.harness !== target.harness || p.cwd !== target.cwd)
                return moveView(endMove(db, m, "failed", "the committed target binding changed", now, runtime));
            const live = probes.targetLive(target);
            if (!live.ok) {
                let absent = false;
                try {
                    const exact = (runtime.panes(true) as Pane[]).filter(x => x.id === target.pane_id && x.launch_id === target.launch_id &&
                        x.session_uuid === target.session_uuid && x.harness === target.harness);
                    absent = exact.length === 0 || (exact.length === 1 && exact[0].dead);
                }
                catch { }
                const since = absent ? m.target_missing_since ?? now : null;
                const count = absent ? (m.target_missing_count ?? 0) + 1 : 0;
                if (absent && count >= 3 && now - since >= MOVE_MISSING_MS)
                    return moveView(endMove(db, m, "failed", "the target window was absent or dead on repeated observations", now, runtime));
                if (now - (m.committed_at ?? now) > MOVE_ADOPT_MS)
                    return moveView(endMove(db, m, "failed", "the target window could not be verified before the time limit", now, runtime));
                const reason = `target observation: ${live.reason}; previous window retained`;
                if (m.waiting_on !== reason)
                    m = log(db, m, "awaiting_adopt", reason, now, { waiting_on: reason });
                db.prepare("UPDATE resident_moves SET target_missing_since=?,target_missing_count=?,updated_at=? WHERE id=?").run(since, count, now, m.id);
                return moveView({ ...m, target_missing_since: since, target_missing_count: count });
            }
            if (m.target_missing_count)
                m = log(db, m, "awaiting_adopt", "target live identity confirmed again", now, { target_missing_since: null, target_missing_count: 0 });
            if (handoverTargetReady(db, handover)) {
                return moveView(db.transaction(() => {
                    m = retainSource(db, m!, now);
                    const source = { ...p, ...JSON.parse(m.source_json), machine: m.machine } as ResidentProfile;
                    let old: Pane[] = [];
                    try {
                        old = (runtime.panes(true) as Pane[]).filter(x => !x.dead && x.session_uuid === source.session_uuid && x.harness === source.harness);
                    }
                    catch { }
                    const recorded = db.prepare("SELECT tmux_pane_id FROM launches WHERE id=? AND machine=? AND harness=?")
                        .get(source.launch_id, m.machine, source.harness) as Row | undefined;
                    const exact = old.filter(x => x.launch_id === source.launch_id);
                    const pane = exact.length === 1 ? exact[0].id : recorded?.tmux_pane_id;
                    if (!m.retire_kill_id && typeof pane === "string" && /^%\d+$/.test(pane)) {
                        const stop = guardedStop(db, m, source.session_uuid!, source.harness, source.cwd, pane, source.launch_id!, now, true);
                        m = log(db, m, "awaiting_adopt", `target confirmed; guarded old-session stop queued #${stop} for ${pane}; device draft checks remain`, now, { retire_kill_id: stop, retirement_attempted_at: now });
                    }
                    else if (!m.retire_kill_id) {
                        if (now - (m.committed_at ?? now) <= MOVE_ADOPT_MS)
                            return waiting(db, m, "the previous window's exact reference; target confirmed, no stop queued", now);
                        if (m.trigger !== "auto_limit")
                            db.prepare("DELETE FROM meta WHERE k=?").run(AUTO_PLAN);
                        const result = log(db, m, "done", "target confirmed; original window reference unavailable after the time limit", now, { state: "done", ended_at: now, retirement_recorded: 1 });
                        alertOwner(db, p, "The move completed, but the previous window could not be identified for a safe stop. Its old task may still be running. Please check the previous window.", now, "now");
                        return result;
                    }
                    if (m.trigger !== "auto_limit")
                        db.prepare("DELETE FROM meta WHERE k=?").run(AUTO_PLAN);
                    return log(db, m, "done", "the live target confirmed the resident binding", now, { state: "done", ended_at: now });
                })());
            }
            if (now - (m.committed_at ?? now) > MOVE_ADOPT_MS)
                return moveView(endMove(db, m, "failed", "the target never confirmed its binding before the time limit", now, runtime));
            return moveView(waiting(db, m, "the new session to use its binding proof; previous window retained", now));
        }
    }
    return moveView(m);
}
function registerTemporaryHandle(db: DB, m: Row, session: string): {
    handle: string;
    registered: boolean;
} | {
    error: string;
} {
    const p = new ResidentStore(db).getProfile();
    const own = db.prepare("SELECT handle,machine FROM ledger_agents WHERE session_uuid=?").all(session) as Row[];
    if (own.length > 1)
        return { error: `the new session is bound to several names (${own.map(r => "@" + r.handle).join(", ")})` };
    if (own.length === 1) {
        if (own[0].handle === p.handle || own[0].machine !== m.machine)
            return { error: `the new session is bound to @${own[0].handle}` };
        return { handle: own[0].handle, registered: false };
    }
    const held = db.prepare("SELECT session_uuid FROM ledger_agents WHERE handle=?").get(m.temp_handle) as Row | undefined;
    if (held?.session_uuid && held.session_uuid !== session)
        return { error: `the temporary name @${m.temp_handle} is bound to another session` };
    db.prepare(`INSERT INTO ledger_agents(handle,display_name,machine,harness,session_uuid,purpose,external,last_seen)
    VALUES (?,?,?,?,?,'Resident engine move target',0,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(handle) DO UPDATE SET machine=excluded.machine,harness=excluded.harness,session_uuid=excluded.session_uuid,last_seen=excluded.last_seen`)
        .run(m.temp_handle, m.temp_handle, m.machine, m.harness, session);
    return { handle: m.temp_handle, registered: true };
}
function fencedStep(db: DB, m: Row, h: Row, deps: MoveDriverDeps, runtime: MoveRuntime, probes: HandoverProbes, now: number): Row {
    m = retainSource(db, m, now);
    const p = new ResidentStore(db).getProfile();
    const old = (runtime.panes(true) as Pane[]).filter(x => !x.dead && x.harness === p.harness && x.session_uuid === p.session_uuid);
    if (old.length > 1)
        return endMove(db, m, "failed", "the source appears in several windows; none was stopped", now, runtime);
    const limited = assistantLimitEvidence(db, p, runtime, now, deps.limitTranscript) !== null;
    const handoverProbes: HandoverProbes = limited ? { ...probes, sourceIdle: () => ({ ok: true,
            detail: { process: "fenced at usage limit; source retained", pane: old[0].id } }) } : probes;
    try {
        const result = cutoverHandover(db, m.handover_id, { profile_fingerprint: h.profile_fingerprint }, handoverProbes, now, deps.machine);
        return log(db, m, "awaiting_adopt", `cut over to ${result.session_uuid}; previous window retained until adoption`, now, { state: "awaiting_adopt", committed_at: now, source_json: JSON.stringify({ ...JSON.parse(m.source_json),
                ...(limited ? { quota_blocked: true, ...(m.trigger === "auto_limit" && deps.fallback?.quotaRetirement === "visible-screen" ? { quota_retirement: "visible-screen" } : {}) } : {}) }) });
    }
    catch (e) {
        if (!(e instanceof HandoverError))
            throw e;
        return waiting(db, m, `cutover: ${e.message}; previous window retained`, now);
    }
}
type AutoPlan = {
    primary: Engine;
    fallback: Engine;
    moved_at: number;
    reset_at: number | null;
    reason: string;
    move_id: string;
};
const readMeta = (db: DB, k: string) => { try {
    return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(k) as Row | undefined)?.v ?? "null");
}
catch {
    return null;
} };
const writeMeta = (db: DB, k: string, v: unknown) => db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, JSON.stringify(v));
export const readAutoPlan = (db: DB): AutoPlan | null => readMeta(db, AUTO_PLAN);
function nativeMoveLimit(screen: string, harness: string, model: string | null): string | null {
    const plain = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trimEnd();
    const rows = plain.split("\n");
    const notice = currentHarnessQuota(plain, model);
    if (!notice || !["claude-code", "codex"].includes(harness))
        return null;
    const marker = harness === "claude-code" ? /^(?:  )?⎿ {2}/ : /^■\s+/;
    let at = -1, composer = -1;
    for (let i = 0; i < rows.length; i++) {
        if (marker.test(rows[i]) && currentHarnessQuota(rows[i], model))
            at = i;
        if ((harness === "claude-code" ? /^❯(?:\s|$)/ : /^›(?:\s|$)/).test(rows[i]))
            composer = i;
    }
    if (at < 0 || composer <= at)
        return null;
    let previous = at - 1;
    while (previous >= 0 && !rows[previous].trim())
        previous--;
    if (previous >= 0) {
        let sent = previous;
        while (sent >= 0 && (!rows[sent].trim() || (/^ {2,}\S/.test(rows[sent]) && !/^\s*[⎿■]/.test(rows[sent]))))
            sent--;
        const message = (harness === "claude-code" ? /^❯[ \u00a0]+(.+)$/ : /^›[ \u00a0]+(.+)$/).exec(rows[sent] ?? "")?.[1]?.trim();
        if (!message || /^[\/!]/.test(message))
            return null;
    }
    let end = composer;
    if (harness === "claude-code") {
        if (!/^[─━]{8,}\s*$/.test(rows[composer - 1] ?? "") || !/^[─━]{8,}\s*$/.test(rows[composer + 1] ?? ""))
            return null;
        end--;
    }
    if (rows.slice(at + 1, end).some(r => r.trim() && !/^\s*(?:resets\b|try again (?:at|in)\b|\d{1,2}:\d{2}\b|\/usage-credits to finish)/i.test(r)))
        return null;
    return notice.slice(0, 200);
}
const CLAUDE_LIMIT_TRAILING_RECORDS = new Set(["data-flow-records", "api-request-route", "tools-used", "file-history-snapshot"]);
function nativeApiLimit(p: ResidentProfile, now: number, fileFor: (harness: string, uuid: string) => string | null): string | null {
    if (p.harness !== "claude-code" || !p.session_uuid)
        return null;
    let fd: number | undefined;
    try {
        const file = fileFor(p.harness, p.session_uuid);
        if (!file || path.basename(file) !== p.session_uuid + ".jsonl")
            return null;
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid?.() || !stat.size)
            return null;
        const size = Math.min(stat.size, 128 * 1024), bytes = Buffer.alloc(size);
        if (fs.readSync(fd, bytes, 0, size, stat.size - size) !== size)
            return null;
        const text = bytes.toString("utf8");
        if (!text.endsWith("\n"))
            return null;
        const lines = text.split("\n");
        if (size < stat.size)
            lines.shift();
        let row: Row | null = null;
        for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].trim())
                continue;
            const candidate = JSON.parse(lines[i]);
            if (candidate?.sessionId !== undefined && candidate.sessionId !== p.session_uuid)
                return null;
            if (candidate && typeof candidate === "object" &&
                ((!("timestamp" in candidate) && (CLAUDE_METADATA_RECORDS.has(candidate.type) || CLAUDE_LIMIT_TRAILING_RECORDS.has(candidate.type))) ||
                    candidate.type === "pr-link" ||
                    (candidate.type === "system" && candidate.subtype === "turn_duration")))
                continue;
            row = candidate;
            break;
        }
        const after = fs.fstatSync(fd), current = fs.lstatSync(file);
        if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs ||
            after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || row?.type !== "assistant" || row.sessionId !== p.session_uuid ||
            row.isSidechain || row.message?.role !== "assistant" || row.isApiErrorMessage !== true || row.error !== "rate_limit")
            return null;
        const at = Date.parse(row.timestamp);
        if (!Number.isFinite(at) || at > now || now - at > 5 * 60000)
            return null;
        const content = row.message?.content;
        const body = typeof content === "string" ? content : Array.isArray(content) ?
            content.filter((r: Row) => r?.type === "text" && typeof r.text === "string").map((r: Row) => r.text).join("\n") : "";
        return body.length <= 8192 ? currentHarnessQuota(body, p.model)?.slice(0, 200) ?? null : null;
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
export function assistantLimitEvidence(_db: DB, p: ResidentProfile, runtime: MoveRuntime, now = Date.now(), fileFor = wakeTranscriptFile): {
    line: string;
    source: "screen" | "transcript";
} | null {
    try {
        if (!p.session_uuid || p.launch_id == null)
            return null;
        const panes = (runtime.panes(true) as Pane[]).filter(x => !x.dead && x.managed !== false && x.pid > 0 &&
            x.harness === p.harness && x.session_uuid === p.session_uuid && x.launch_id === p.launch_id);
        if (panes.length !== 1)
            return null;
        const pane = panes[0], screen = runtime.screen(pane.id), framed = nativeMoveLimit(screen, p.harness, p.model);
        const line = framed ?? nativeApiLimit(p, now, fileFor);
        if (!line)
            return null;
        const blocked = runtime.providerLimitIdle?.(pane.id, p.harness, p.model) === true || runtime.composerDraftText?.(pane.id) != null;
        if (!blocked || runtime.screen(pane.id) !== screen)
            return null;
        return { line, source: framed ? "screen" : "transcript" };
    }
    catch {
        return null;
    }
}
function heldLimitNotice(db: DB, p: ResidentProfile, reason: string, now: number, urgent = false): void {
    const binding = `${p.machine}:${p.session_uuid}:${p.launch_id}`;
    const already = () => { const saved = readMeta(db, LIMIT_NOTICE); return saved?.binding === binding && (saved.urgent || !urgent); };
    if (already())
        return;
    db.transaction(() => {
        if (already())
            return;
        writeMeta(db, LIMIT_NOTICE, { binding, reason, urgent });
        const body = urgent
            ? "The assistant could not start. No current program window could confirm its reported account cap, so no automatic engine move was made. Please choose another engine or check the login."
            : "An automatic engine move was held because a current account cap could not be confirmed. The current session and its input were left alone. Please check the assistant if it is not answering.";
        alertOwner(db, p, body, now, urgent ? "now" : "if_unseen");
    })();
}
function autoMove(db: DB, deps: MoveDriverDeps, runtime: MoveRuntime, now: number): Row | null {
    const fallback = deps.fallback;
    if (!fallback)
        return null;
    const p = new ResidentStore(db).getProfile();
    if (!p.enabled || !p.session_uuid || p.launch_id == null || p.machine.toLowerCase() !== deps.machine.toLowerCase())
        return null;
    if (openHandover(db, now))
        return null;
    const last = Number(readMeta(db, AUTO_LAST)) || 0;
    if (now - last < fallback.cooldownMs)
        return null;
    const headroom = deps.headroom ?? defaultHeadroom(db);
    const plan = readAutoPlan(db);
    const start = (engine: Engine, trigger: MoveTrigger, reason: string, alert: string): Row | null => {
        try {
            const view = startMove(db, engine, { machine: deps.machine, trigger, reason, agentScript: deps.agentScript, now });
            writeMeta(db, AUTO_LAST, now);
            alertOwner(db, p, alert, now, "if_unseen");
            return { ...view!, plan_move_id: view!.id };
        }
        catch (e) {
            writeMeta(db, AUTO_LAST, now);
            console.error(`earmark resident-move: automatic ${trigger} refused: ${(e as Error).message}`);
            return null;
        }
    };
    if (plan) {
        if (!sameEngine(engineOf(p), plan.fallback)) {
            db.prepare("DELETE FROM meta WHERE k=?").run(AUTO_PLAN);
            return null;
        }
        if (plan.reset_at && now < plan.reset_at)
            return null;
        const after = Math.max(plan.reset_at ?? 0, plan.moved_at);
        const reading = headroom(p.machine, plan.primary.harness);
        if (reading.state !== "ok" || !reading.observed_at || !(Date.parse(reading.observed_at) > after))
            return null;
        return start(plan.primary, "auto_return", `${ENGINE_NAME[plan.primary.harness]}'s login has reset`, `Resident's ${ENGINE_NAME[plan.primary.harness]} login has reset (fresh reading ${reading.observed_at}). Moving the assistant back to ${engineText(plan.primary)}.`);
    }
    if (sameEngine(engineOf(p), fallback))
        return null;
    const clear = () => db.prepare("DELETE FROM meta WHERE k=?").run(LIMIT_OBSERVATION);
    const evidence = assistantLimitEvidence(db, p, runtime, now, deps.limitTranscript);
    if (!evidence) {
        clear();
        let uncertain = false, urgent = false;
        try {
            const panes = (runtime.panes(true) as Pane[]).filter(x => x.session_uuid === p.session_uuid && x.harness === p.harness && x.launch_id === p.launch_id);
            const launch = db.prepare("SELECT status,error,requested_by FROM launches WHERE id=?").get(p.launch_id) as Row | undefined;
            const reported = launch?.status === "failed" && launch.requested_by === "resident:primary" && launchLimitFailure(launch.error)?.kind === "quota";
            urgent = reported && !panes.some(x => !x.dead && x.pid > 0);
            uncertain = urgent || panes.some(x => {
                const native = currentHarnessQuota(runtime.screen(x.id).trimEnd(), p.model);
                return native !== null && /^[⎿■]/.test(native);
            });
        }
        catch {
            uncertain = true;
        }
        if (urgent)
            heldLimitNotice(db, p, "unverified", now, true);
        else if (headroom(p.machine, p.harness).state === "ok" || !uncertain)
            db.prepare("DELETE FROM meta WHERE k=?").run(LIMIT_UNCERTAIN);
        else {
            const binding = `${p.machine}:${p.session_uuid}:${p.launch_id}`, previous = readMeta(db, LIMIT_UNCERTAIN);
            const same = previous?.binding === binding && previous.since <= now && previous.last <= now && now - previous.last <= 15000;
            const since = same ? previous.since : now;
            writeMeta(db, LIMIT_UNCERTAIN, { binding, since, last: now });
            if (same && now - since >= MOVE_LIMIT_UNCERTAIN_MS)
                heldLimitNotice(db, p, "unverified", now);
        }
        return null;
    }
    if (headroom(p.machine, p.harness).state === "ok") {
        clear();
        db.prepare("DELETE FROM meta WHERE k=?").run(LIMIT_UNCERTAIN);
        return null;
    }
    db.prepare("DELETE FROM meta WHERE k=?").run(LIMIT_UNCERTAIN);
    if (headroom(p.machine, fallback.harness).state === "exhausted") {
        clear();
        heldLimitNotice(db, p, "fallback-unavailable", now);
        return null;
    }
    let pane: Pane;
    try {
        const exact = (runtime.panes(true) as Pane[]).filter(x => !x.dead && x.session_uuid === p.session_uuid && x.harness === p.harness && x.launch_id === p.launch_id);
        if (exact.length !== 1) {
            clear();
            return null;
        }
        pane = exact[0];
    }
    catch {
        clear();
        return null;
    }
    const signature = createHash("sha256").update(JSON.stringify([p.machine, p.harness, p.session_uuid, p.launch_id, pane.id, pane.pid, evidence.line])).digest("hex");
    const previous = readMeta(db, LIMIT_OBSERVATION);
    const same = previous?.signature === signature && previous.since <= now && previous.last <= now && now - previous.last <= 15000;
    const since = same ? previous.since : now;
    writeMeta(db, LIMIT_OBSERVATION, { signature, since, last: now });
    if (!same || now - since < MOVE_LIMIT_CONFIRM_MS)
        return null;
    db.prepare("DELETE FROM meta WHERE k=?").run(LIMIT_NOTICE);
    const resetAt = providerReset(evidence.line, now);
    const engine: Engine = { harness: fallback.harness, model: fallback.model, reasoning_effort: fallback.reasoning_effort };
    const when = resetAt ? ` after it resets (${new Date(resetAt).toISOString()})` : " once a fresh reading shows it has reset";
    const moved = start(engine, "auto_limit", `${ENGINE_NAME[p.harness]} limit: ${evidence.line}`, `⚠️ Resident hit the ${ENGINE_NAME[p.harness]} limit ("${evidence.line}") and no other login has headroom. Moving the assistant to ${engineText(engine)}; it moves back${when}.`);
    if (moved)
        writeMeta(db, AUTO_PLAN, { primary: engineOf(p), fallback: engine, moved_at: now, reset_at: resetAt, reason: evidence.line, move_id: moved.id } satisfies AutoPlan);
    return moved;
}
export interface MoveApiOptions {
    machine: string;
    browserOriginPolicy?: () => BrowserOriginPolicy;
    runtime?: () => Pick<TmuxRuntime, "panes">;
    now?: () => number;
    agentScript?: string;
}
export function mountResidentMove(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, options: MoveApiOptions): void {
    ensureMoveSchema(db);
    const base = "/api/v1/ledger/resident/move";
    const now = () => (options.now ?? Date.now)();
    const owner = (c: any) => handoverOwner(c, db, auth, options.browserOriginPolicy);
    const refuse = (c: any) => c.json({ error: "Owner dashboard required." }, 403);
    const fail = (c: any, e: unknown) => e instanceof MoveError || e instanceof HandoverError ? c.json({ error: e.message }, e.status)
        : (console.error(`earmark resident-move: ${(e as Error)?.message ?? e}`), c.json({ error: "Move state unavailable; nothing was changed." }, 409));
    app.get(base, c => {
        if (!owner(c))
            return refuse(c);
        c.header("Cache-Control", "no-store");
        const p = new ResidentStore(db).getProfile();
        const principal = ownerBrowserSession(c, db);
        const recent = db.prepare("SELECT * FROM resident_moves ORDER BY created_at DESC LIMIT 5").all() as Row[];
        return c.json({ current: { harness: p.harness, model: p.model, reasoning_effort: p.reasoning_effort, machine: p.machine, enabled: p.enabled },
            open: moveView(openMove(db)), recent: recent.map(moveView), catalog: moveCatalog(), auto: readAutoPlan(db),
            csrf_token: principal && options.browserOriginPolicy && verifiedBrowserOrigin(c, options.browserOriginPolicy()) ? browserCsrf(principal) : null });
    });
    app.post(base, async (c) => {
        if (!owner(c))
            return refuse(c);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(k => !["harness", "model", "reasoning_effort"].includes(k)))
            return c.json({ error: "Send {harness, model, reasoning_effort}." }, 400);
        try {
            return c.json(startMove(db, b, { machine: options.machine, trigger: "owner", agentScript: options.agentScript, now: now() }));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/abort", c => {
        if (!owner(c))
            return refuse(c);
        try {
            return c.json(abortMove(db, String(c.req.param("id")), now(), options.runtime?.()));
        }
        catch (e) {
            return fail(c, e);
        }
    });
}
