import type { Hono } from "hono";
import { diagnosticText } from "../scripts/diagnostic-text.mjs";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { HANDOVER_FIELDS, HANDOVER_WAIT, bindHandover, handoverBlock, launchHandover, prepareSummary, requestHandover, safeNote, type HandoverFields, type Summarize } from "./model-handover.js";
import { ANTIGRAVITY_MODELS, REASONING_EFFORTS, CLAUDE_EFFORTS } from "./launch-defaults.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { antigravityLastLaunch, canReviveSql } from "./revival.js";
import { UUID } from "./tmux-runtime.js";
import { ignoredSession, ignoresPath } from "./ignore.js";
import { CLAUDE_LAUNCH_EFFORT, CLAUDE_LAUNCH_MODEL, CLAUDE_WORK_EFFORT, LAUNCH_PRESETS, MODEL_SLUG, systemPromptExecutor, antigravityEffort, modelAliasError, resolveModelAlias, effortError, launchExecutor, validEffort } from "./launch-defaults.js";
import { googleMode } from "./antigravity-launch.js";
import { harnessRefusal } from "./harness-fleet.js";
import { modelFamily } from "./harness-versions.js";
import { subagentFromSessionId } from "./no-session.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import { recordLaunchParent } from "./launch-parents.js";
import { recordRevivePlacement } from "./managed-rooms.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { privateReviveTarget, type PrivateTargetRow } from "./runtime-api.js";
import { agyPoolWarning } from "./provider-limit-api.js";
export const ROUTE = "/api/v1/ledger/agents/switch-model";
export const SWITCH_REVIVE_WINDOW_MS = 15 * 60000;
const FRESH_REPORT_MS = 90000;
export const NEEDS_ATTENTION = "The harness needs attention before it can accept a prompt. The pane is open;";
const IN_FLIGHT = ["queued", "stopping", "reviving", "launched"] as const;
export const SWITCH_DEADLINE_MS = 24 * 3600000;
const TERMINAL = ["prompt_delivered", "failed"] as const;
const FIELDS = new Set(["session_id", "harness", "expected_handle", "model", "reasoning_effort", "prompt", "note", "limit_fallback"]);
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type Row = Record<string, any>;
export type SwitchStatus = "queued" | "stopping" | "reviving" | "launched" | "prompt_delivered" | "failed";
export type ModelSwitch = HandoverFields & {
    id: number;
    session_id: string;
    machine: string;
    harness: string;
    session_uuid: string;
    handle: string;
    model: string;
    reasoning_effort: string | null;
    prompt: string | null;
    note: string | null;
    limit_fallback?: number;
    system_prompt?: string | null;
    actor: "resident" | "owner" | "system";
    actor_handle: string | null;
    actor_session: string | null;
    actor_machine: string | null;
    actor_harness: string | null;
    status: SwitchStatus;
    reason: string | null;
    pane_id: string | null;
    kill_id: number | null;
    kill_done_at: string | null;
    launch_id: number | null;
    attention_at: string | null;
    message_id: number | null;
    wake_request_id: number | null;
    report_message_id: number | null;
    revive_attempts: number;
    last_refusal: string | null;
    deadline_at: string | null;
    created_at: string;
    updated_at: string;
};
type Refusal = {
    status: 400 | 403 | 404 | 409;
    error: string;
    reason: string;
    extra?: Record<string, unknown>;
};
export type SwitchContext = {
    summarize?: Summarize;
    ownDevices: () => readonly string[];
    now?: () => number;
    log?: (line: string) => void;
};
export function ensureModelSwitchSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS model_switches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL, machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL, handle TEXT NOT NULL,
    model TEXT NOT NULL, reasoning_effort TEXT, prompt TEXT, note TEXT,
    actor TEXT NOT NULL CHECK (actor IN ('resident','owner','system')), actor_handle TEXT, actor_session TEXT, actor_machine TEXT, actor_harness TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued','stopping','reviving','launched','prompt_delivered','failed')), reason TEXT,
    pane_id TEXT, kill_id INTEGER, kill_done_at TEXT, launch_id INTEGER, attention_at TEXT, message_id INTEGER, wake_request_id INTEGER, report_message_id INTEGER,
    revive_attempts INTEGER NOT NULL DEFAULT 0, last_refusal TEXT, deadline_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  DROP INDEX IF EXISTS model_switches_in_flight;`);
    const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='model_switches'").get() as {
        sql: string;
    } | undefined)?.sql ?? "";
    const widened = ddl.replace("CHECK (actor IN ('resident','owner'))", "CHECK (actor IN ('resident','owner','system'))");
    if (ddl && !ddl.includes("'system'") && widened !== ddl)
        db.transaction(() => {
            db.exec("DROP INDEX IF EXISTS model_switches_open; ALTER TABLE model_switches RENAME TO model_switches_before_system");
            db.exec(widened);
            db.exec("INSERT INTO model_switches SELECT * FROM model_switches_before_system; DROP TABLE model_switches_before_system");
        })();
    try {
        db.exec("ALTER TABLE model_switches ADD COLUMN limit_fallback INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
    try {
        db.exec("ALTER TABLE model_switches ADD COLUMN system_prompt TEXT");
    }
    catch { }
    const columns = new Set((db.prepare("PRAGMA table_info(model_switches)").all() as Row[]).map(c => c.name));
    for (const [column, type] of Object.entries(HANDOVER_FIELDS))
        if (!columns.has(column))
            db.exec(`ALTER TABLE model_switches ADD COLUMN ${column} ${type}`);
    try {
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS model_switches_open ON model_switches(session_id) WHERE status IN ('queued','stopping','reviving','launched')");
    }
    catch (e) {
        console.error(`earmark switch-model: open-switch index not created (${(e as Error).message.slice(0, 120)}); the request-time check still refuses a second switch`);
    }
}
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const residentProfile = (db: DB) => hasTable(db, "resident_profile")
    ? db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined : undefined;
const iso = (ms: number) => new Date(ms).toISOString();
const read = (db: DB, id: number) => db.prepare("SELECT * FROM model_switches WHERE id=?").get(id) as ModelSwitch | undefined;
function sessionRow(db: DB, sessionId: string): Row | undefined {
    return db.prepare(`SELECT s.*,m.name machine,COALESCE(la.display_name,la.handle) agent_name,${canReviveSql()} can_revive FROM sessions s JOIN machines m ON m.id=s.machine_id
    LEFT JOIN ledger_agents la ON la.session_uuid=s.session_uuid AND la.machine=m.name AND (la.harness=s.harness OR la.harness IS NULL)
    WHERE s.id=?`).get(sessionId) as Row | undefined;
}
const SESSION_FORM = `"<machine-id>:<harness>:<uuid>" (for example "6:codex:<uuid>")`;
export function resolveSwitchTarget(db: DB, input: string, now: number = Date.now()): {
    sessionId: string;
    via: "session_id" | "handle" | "uuid";
} | {
    refusal: Refusal;
} {
    const value = input.trim();
    if (db.prepare("SELECT 1 FROM sessions WHERE id=?").get(value))
        return { sessionId: value, via: "session_id" };
    const many = (ids: string[], what: string): {
        refusal: Refusal;
    } => ({ refusal: { status: 409, reason: "ambiguous_target",
            error: `${what} matches ${ids.length} recorded sessions; give session_id as ${SESSION_FORM}.`, extra: { candidates: ids.slice(0, 10) } } });
    const live = (id: string, via: "handle" | "uuid", handle?: string): {
        sessionId: string;
        via: "handle" | "uuid";
    } | {
        refusal: Refusal;
    } => {
        const s = db.prepare("SELECT m.name machine,s.harness,s.session_uuid FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.id=?").get(id) as {
            machine: string;
            harness: string;
            session_uuid: string;
        };
        const panes = freshPanes(db, s.machine, now);
        const count = panes ? livePanes(panes, s).length : 0;
        if (count === 1)
            return { sessionId: id, via };
        const elsewhere = panes && handle ? panes.filter(p => p && !p.dead && String(p.name || "").toLowerCase() === handle && p.session_uuid
            && String(p.session_uuid).toLowerCase() !== String(s.session_uuid).toLowerCase()).map(p => String(p.session_uuid)) : [];
        return { refusal: { status: 409, reason: "target_not_live",
                error: `${via === "handle" ? `@${handle}` : "That UUID"} resolves to ${id}, which has ${panes ? `${count} live panes` : "no fresh pane report"} on ${s.machine}. ` +
                    `Give session_id as ${SESSION_FORM} to switch a conversation that is not running.`,
                extra: { resolved_session_id: id, ...(elsewhere.length ? { live_pane_session_uuids: [...new Set(elsewhere)] } : {}) } } };
    };
    if (UUID.test(value)) {
        const ids = (db.prepare("SELECT id FROM sessions WHERE lower(session_uuid)=lower(?) ORDER BY id").all(value) as {
            id: string;
        }[]).map(r => r.id);
        if (ids.length === 1)
            return live(ids[0], "uuid");
        if (ids.length > 1)
            return many(ids, "That UUID");
    }
    else if (/^@?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
        const handle = value.replace(/^@/, "").toLowerCase();
        const ids = (db.prepare(`SELECT DISTINCT s.id FROM ledger_agents la JOIN machines m ON m.name=la.machine COLLATE NOCASE
      JOIN sessions s ON s.machine_id=m.id AND lower(s.session_uuid)=lower(la.session_uuid) AND (la.harness IS NULL OR s.harness=la.harness)
      WHERE lower(la.handle)=? AND la.external=0 AND la.session_uuid IS NOT NULL ORDER BY s.id`).all(handle) as {
            id: string;
        }[]).map(r => r.id);
        if (ids.length === 1)
            return live(ids[0], "handle", handle);
        if (ids.length > 1)
            return many(ids, `@${handle}`);
    }
    return { refusal: { status: 404, reason: "session_not_found",
            error: `No recorded session matches "${value.slice(0, 80)}". Give session_id as ${SESSION_FORM}, an agent handle, or a conversation UUID.` } };
}
function targetRefusal(db: DB, row: Row, model: string, effort: string | null, ownDevices: readonly string[], destination = row.harness): Refusal | null {
    const p = residentProfile(db);
    if (p && db.prepare("SELECT 1 FROM resident_profile WHERE machine=? AND harness=? AND lower(session_uuid)=lower(?)").get(row.machine, row.harness, row.session_uuid))
        return { status: 409, error: "Resident is supervised on its own lifecycle. Use Resident's Resume or Retry control.", reason: "resident_session" };
    
    if (!["codex", "claude-code", "antigravity"].includes(row.harness))
        return { status: 400, error: "Switching models supports Codex, Claude Code and Antigravity.", reason: "harness_unsupported" };
    if (!UUID.test(row.session_uuid))
        return { status: 400, error: "The saved session has no resumable UUID.", reason: "no_uuid" };
    if (!db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash IS NOT NULL").get(row.machine))
        return { status: 400, error: "This device needs to reconnect to Earmark before it can accept launches.", reason: "device_disconnected" };
    if (!row.cwd || ignoresPath(db, row.machine, row.cwd))
        return { status: 400, error: "The recorded folder is missing or excluded.", reason: "folder_excluded" };
    if (!ownDevices.some(m => m.toLowerCase() === String(row.machine).toLowerCase()) || privateReviveTarget(db, row as PrivateTargetRow))
        return { status: 403, error: "The target must be an own device's nonprivate session.", reason: "target_not_allowed" };
    if (destination === "antigravity" ? antigravityEffort(model) === null || effort !== antigravityEffort(model)
        : !LAUNCH_PRESETS.some(preset => preset.harness === destination && preset.model === model))
        return { status: 400, error: destination === "antigravity" ? "Choose an Antigravity model from the approved list, at its own effort."
                : `Choose a ${destination} model from the approved launch presets.`, reason: "model_not_in_catalog" };
    if (effort !== null && !validEffort(destination, effort))
        return { status: 400, error: effortError(destination), reason: "invalid_effort" };
    const tooOld = harnessRefusal(db, row.machine, destination, model);
    if (tooOld) {
        const { error, reason, ...extra } = tooOld;
        return { status: 409, error, reason, extra };
    }
    return null;
}
function freshPanes(db: DB, machine: string, now: number, after?: string | null): Row[] | null {
    const inv = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(machine) as {
        panes_json: string;
        updated_at: string;
    } | undefined;
    if (!inv || !Number.isFinite(Date.parse(inv.updated_at)) || now - Date.parse(inv.updated_at) > FRESH_REPORT_MS || (after && Date.parse(inv.updated_at) <= Date.parse(after)))
        return null;
    try {
        const panes = JSON.parse(inv.panes_json);
        return Array.isArray(panes) ? panes : null;
    }
    catch {
        return null;
    }
}
const livePanes = (panes: Row[], sw: {
    session_uuid: string;
    harness: string;
}) => panes.filter(p => p && !p.dead && p.harness === sw.harness && String(p.session_uuid || "").toLowerCase() === sw.session_uuid.toLowerCase());
export function viewSwitch(db: DB, sw: ModelSwitch) {
    const kill = sw.kill_id ? db.prepare("SELECT id,status,error,tmux_pane_id,done_at FROM kills WHERE id=?").get(sw.kill_id) ?? null : null;
    const launch = sw.launch_id ? db.prepare("SELECT id,status,error,model,reasoning_effort,no_prompt,tmux_pane_id,done_at FROM launches WHERE id=?").get(sw.launch_id) ?? null : null;
    const wake = sw.wake_request_id ? db.prepare("SELECT id,status,reason,updated_at FROM wake_requests WHERE id=?").get(sw.wake_request_id) ?? null : null;
    return { id: sw.id, status: sw.status, reason: sw.reason, session_id: sw.session_id, handle: sw.handle, machine: sw.machine, harness: sw.harness,
        target_harness: sw.target_harness ?? sw.harness, successor: sw.successor ?? null, note_source: sw.note_source ?? null,
        phase: sw.target_harness && sw.status === "queued" ? (!sw.preflight ? "checking" : sw.summary_started ? "summarizing" : "handover")
            : sw.target_harness && sw.status === "reviving" && (launch as Row)?.status === "launched" ? "binding" : sw.status,
        model: sw.model, reasoning_effort: sw.reasoning_effort, limit_fallback: sw.limit_fallback === 1, actor: sw.actor, pane_id: sw.pane_id, kill_id: sw.kill_id, launch_id: sw.launch_id,
        message_id: sw.message_id, wake_request_id: sw.wake_request_id, report_message_id: sw.report_message_id,
        revive_attempts: sw.revive_attempts, last_refusal: sw.last_refusal, deadline_at: sw.deadline_at, created_at: sw.created_at, updated_at: sw.updated_at,
        kill, launch, wake, status_url: `${ROUTE}/${sw.id}` };
}
function line(ctx: SwitchContext, sw: Pick<ModelSwitch, "id" | "handle" | "machine" | "model">, text: string): void {
    (ctx.log ?? (s => console.error(s)))(`earmark switch-model: #${sw.id} @${sw.handle} on ${sw.machine} to ${sw.model}: ${text}`.slice(0, 600));
}
function promptBody(sw: ModelSwitch): string {
    if (sw.prompt)
        return sw.prompt;
    const by = sw.actor === "owner" ? "Owner" : sw.actor === "system" ? "Earmark" : "Resident";
    return `You're now on ${sw.model} (switched by ${by}${sw.note ? `: ${sw.note}` : ""}). Check your inbox, then continue your work.`;
}
const SWITCH_FAILURE_CODES = new Set(["ambiguous_pane", "observed_pane", "no_device_report", "kill_missing", "kill_failed", "terminal_still_open",
    "revive_timeout", "launch_missing", "launch_failed", "wake_unavailable", "wake_missing", "wake_unconfirmed", "wake_expired", "deadline",
    "session_changed", "revive_pending", "device_disconnected", "folder_excluded", "target_not_allowed", "harness_too_old", "agent_active", "launch_pasted", "already_read", "handover_delivered"]);
function switchFailureCode(reason: string | null): string {
    if (/^kill #\d+ queued for exact pane %\d+$/.test(reason ?? ""))
        return "kill_queued";
    if (reason === "no live pane in the device's fresh report")
        return "no_live_pane";
    if (reason === "device reports the terminal gone")
        return "terminal_gone";
    if (/^launch #\d+ launched and pasted the prompt$/.test(reason ?? ""))
        return "launch_pasted";
    if (/^launch #\d+ needs attention at startup; fallback wake #\d+ queued for message #\d+$/.test(reason ?? ""))
        return "fallback_wake_queued";
    const code = String(reason ?? "").split(":", 1)[0];
    return SWITCH_FAILURE_CODES.has(code) ? code : "details withheld";
}
function report(db: DB, sw: ModelSwitch): number | null {
    const p = residentProfile(db);
    if (!p?.handle)
        return null;
    const who = `@${sw.handle} (${sw.machine}, ${sw.target_harness ?? sw.harness})`;
    const settings = `${sw.model}${sw.reasoning_effort ? `, effort ${sw.reasoning_effort}` : ""}`;
    const steps = [sw.kill_id ? `kill #${sw.kill_id}` : "no live pane to stop", sw.launch_id ? `launch #${sw.launch_id}` : null,
        sw.wake_request_id ? `wake #${sw.wake_request_id}` : null].filter(Boolean).join(", ");
    const job = sw.actor === "system" && /^device job [a-z0-9][a-z0-9._-]{0,63}, run [1-9][0-9]*$/.test(sw.note ?? "")
        ? ` (${diagnosticText(sw.note)})` : "";
    const body = sw.status === "prompt_delivered"
        ? `Model switch #${sw.id}: ${who} is now on ${settings}. ${sw.wake_request_id == null ? (sw.target_harness ? "The new app received the handover and kept the handle." : "The revive pasted its prompt.") : `Its startup needed attention, so the prompt went by mail and the guarded wake${sw.reason === "already_read" ? " (it had already read the message)" : ""}.`} Steps: ${steps}. Requested by ${sw.actor === "owner" ? "Owner" : sw.actor === "system" ? "Earmark" : "Resident"}${job}.`
        : `Model switch #${sw.id} for ${who} to ${settings} failed: ${switchFailureCode(sw.reason)}. Steps: ${steps}. Nothing else was stopped, and no dialog or credit option was touched. Status: GET ${ROUTE}/${sw.id}`;
    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')")
        .run(p.handle, body.slice(0, 4000)).lastInsertRowid);
    recordMessage(db, id, []);
    return id;
}
function transition(db: DB, ctx: SwitchContext, sw: ModelSwitch, status: SwitchStatus, reason: string | null, fields: Partial<ModelSwitch> = {}): ModelSwitch {
    const now = iso(ctx.now?.() ?? Date.now());
    const next = { ...sw, ...fields, status, reason, updated_at: now } as ModelSwitch;
    const cols = Object.keys(fields).filter(k => k !== "id");
    db.prepare(`UPDATE model_switches SET status=?,reason=?,updated_at=?${cols.map(k => `,${k}=?`).join("")} WHERE id=?`)
        .run(status, reason, now, ...cols.map(k => (fields as any)[k] ?? null), sw.id);
    line(ctx, next, `${sw.status} -> ${status} (reason: ${reason === null ? "none" : switchFailureCode(reason)})`);
    if ((TERMINAL as readonly string[]).includes(status)) {
        if (sw.target_harness)
            db.prepare("UPDATE model_switches SET handover_note=NULL WHERE id=?").run(sw.id);
        const noted = report(db, next);
        if (noted) {
            db.prepare("UPDATE model_switches SET report_message_id=? WHERE id=?").run(noted, sw.id);
            next.report_message_id = noted;
        }
    }
    return next;
}
function stopOrSkip(db: DB, ctx: SwitchContext, sw: ModelSwitch, now: number): ModelSwitch | null {
    const panes = freshPanes(db, sw.machine, now);
    if (!panes)
        return null;
    const live = livePanes(panes, sw);
    if (live.length > 1)
        return transition(db, ctx, sw, "failed", `ambiguous_pane: ${live.length} live panes report this conversation; nothing was stopped`);
    if (live.length === 1) {
        const pane = live[0];
        if (pane.managed === false || typeof pane.id !== "string" || !/^%\d+$/.test(pane.id))
            return transition(db, ctx, sw, "failed", "observed_pane: its pane is not Earmark-managed, so Earmark does not stop it; nothing was stopped");
        if (sw.target_harness && (pane.managed !== true || pane.id !== sw.pane_id))
            return transition(db, ctx, sw, "failed", "The original pane changed during handover. Nothing was stopped.");
        const session = db.prepare("SELECT tmux_target,cwd FROM sessions WHERE id=?").get(sw.session_id) as {
            tmux_target: string | null;
            cwd: string | null;
        } | undefined;
        const kill = Number(db.prepare("INSERT INTO kills (machine, session_uuid, harness, tmux_target, cwd, requested_by, tmux_pane_id) VALUES (?,?,?,?,?,?,?)")
            .run(sw.machine.toLowerCase(), sw.session_uuid, sw.harness, session?.tmux_target ?? null, session?.cwd ?? null, `model-switch:${sw.id}`, pane.id).lastInsertRowid);
        return transition(db, ctx, sw, "stopping", `kill #${kill} queued for exact pane ${pane.id}`, { kill_id: kill, pane_id: pane.id, deadline_at: null });
    }
    return transition(db, ctx, sw, "reviving", "no live pane in the device's fresh report", { deadline_at: iso(now + SWITCH_REVIVE_WINDOW_MS) });
}
function tryRevive(db: DB, ctx: SwitchContext, sw: ModelSwitch): {
    ok: true;
    id: number;
} | {
    ok: false;
    retry: boolean;
    reason: string;
} {
    const row = sessionRow(db, sw.session_id);
    if (!row || row.machine !== sw.machine || row.session_uuid !== sw.session_uuid || row.harness !== sw.harness)
        return { ok: false, retry: false, reason: "session_changed: the saved session no longer matches" };
    const refused = targetRefusal(db, row, sw.model, sw.reasoning_effort, ctx.ownDevices(), sw.target_harness ?? sw.harness);
    if (refused)
        return { ok: false, retry: false, reason: `${refused.reason}: ${refused.error}` };
    const pending = db.prepare("SELECT id,model,reasoning_effort,no_prompt,prompt,system_prompt FROM launches WHERE resume_session_id=? AND status IN ('pending','claimed')").get(row.id) as Row | undefined;
    if (pending) {
        if (sw.target_harness)
            return { ok: false, retry: false, reason: "revive_pending" };
        if (pending.model === sw.model && (pending.reasoning_effort ?? null) === sw.reasoning_effort && pending.no_prompt === 0 && pending.prompt === promptBody(sw) && (pending.system_prompt ?? null) === (sw.system_prompt ?? null))
            return { ok: true, id: pending.id };
        return { ok: false, retry: false, reason: `revive_pending: revive #${pending.id} is already queued with other settings` };
    }
    if (!row.can_revive)
        return { ok: false, retry: true, reason: "agent_active" };
    if (sw.target_harness)
        return { ok: true, id: launchHandover(db, sw, row) };
    const mode = row.harness === "antigravity" ? googleMode(antigravityLastLaunch(db, row.machine, row.session_uuid)?.launch_mode) : null;
    const info = db.prepare(`INSERT INTO launches(machine,harness,cwd,prompt,requested_by,resume_session_id,resume_uuid,agent_name,no_prompt,executor_version,force_revive,model,reasoning_effort,system_prompt,launch_mode)
    VALUES (?,?,?,?,?,?,?,?,0,?,0,?,?,?,?)`).run(row.machine, row.harness, row.cwd, promptBody(sw), `model-switch:${sw.id}`, row.id, row.session_uuid, row.agent_name || row.title || row.harness, Math.max(launchExecutor(row.harness, sw.reasoning_effort, 2, mode, true), systemPromptExecutor(sw.system_prompt)), sw.model, sw.reasoning_effort, sw.system_prompt ?? null, mode);
    const id = Number(info.lastInsertRowid);
    if (sw.actor === "resident" && sw.actor_handle && sw.actor_session)
        recordLaunchParent(db, id, { kind: "resident", handle: sw.actor_handle, sessionUuid: sw.actor_session, machine: sw.actor_machine,
            harness: sw.actor_harness ?? undefined, unproven: ["session", "handle", "harness"] });
    recordRevivePlacement(db, id, { machine: row.machine, harness: row.harness, sessionUuid: row.session_uuid });
    return { ok: true, id };
}
function waitingOn(db: DB, sw: ModelSwitch): string {
    const kill = sw.kill_id ? db.prepare("SELECT status FROM kills WHERE id=?").get(sw.kill_id) as {
        status: string;
    } | undefined : undefined;
    const launch = sw.launch_id ? db.prepare("SELECT status FROM launches WHERE id=?").get(sw.launch_id) as {
        status: string;
    } | undefined : undefined;
    if (sw.status === "queued")
        return "a fresh device report";
    if (sw.status === "stopping")
        return sw.kill_done_at ? "a device report that the stopped terminal is gone" : `kill #${sw.kill_id} (${kill?.status ?? "missing"})`;
    if (sw.status === "reviving")
        return sw.launch_id == null ? `revive eligibility (${sw.last_refusal ?? "not yet tried"})`
            : sw.attention_at ? `a device report of launch #${sw.launch_id}'s open pane` : `launch #${sw.launch_id} (${launch?.status ?? "missing"})`;
    return `fallback wake #${sw.wake_request_id}`;
}
function expire(db: DB, ctx: SwitchContext, sw: ModelSwitch): ModelSwitch {
    const waiting = waitingOn(db, sw), cancelled: string[] = [], running: string[] = [];
    const kill = sw.kill_id ? db.prepare("SELECT status FROM kills WHERE id=?").get(sw.kill_id) as {
        status: string;
    } | undefined : undefined;
    if (kill?.status === "pending" && db.prepare(`UPDATE kills SET status='failed',error=?,done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'`)
        .run(`Cancelled before it started: model switch #${sw.id} passed its deadline.`, sw.kill_id).changes === 1)
        cancelled.push(`kill #${sw.kill_id}`);
    else if (kill?.status === "claimed")
        running.push(`kill #${sw.kill_id}`);
    const launch = sw.launch_id ? db.prepare("SELECT status FROM launches WHERE id=?").get(sw.launch_id) as {
        status: string;
    } | undefined : undefined;
    if (launch?.status === "pending" && db.prepare(`UPDATE launches SET status='failed',error=?,done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'`)
        .run(`Cancelled before it started: model switch #${sw.id} passed its deadline.`, sw.launch_id).changes === 1)
        cancelled.push(`launch #${sw.launch_id}`);
    else if (launch?.status === "claimed")
        running.push(`launch #${sw.launch_id}`);
    const reason = `deadline: ${SWITCH_DEADLINE_MS / 3600000} h passed while waiting on ${waiting}` +
        (cancelled.length ? `; cancelled ${cancelled.join(" and ")} before it started` : "") +
        (running.length ? `; ${running.join(" and ")} was already claimed by its device and may still run` : "");
    return transition(db, ctx, sw, "failed", reason);
}
export function advanceModelSwitch(db: DB, id: number, ctx: SwitchContext): ModelSwitch | undefined {
    return db.transaction(() => {
        let sw = read(db, id);
        const now = ctx.now?.() ?? Date.now();
        if (sw && (IN_FLIGHT as readonly string[]).includes(sw.status) && now > Date.parse(sw.created_at) + SWITCH_DEADLINE_MS)
            return expire(db, ctx, sw);
        for (let step = 0; sw && step < 4; step++) {
            const before = sw.status;
            if (sw.target_harness && (sw.status === "queued" || sw.status === "reviving")) {
                const row = sessionRow(db, sw.session_id);
                const reason = handoverBlock(db, sw, row) ?? targetRefusal(db, row!, sw.model, sw.reasoning_effort, ctx.ownDevices(), sw.target_harness)?.error;
                if (reason)
                    return transition(db, ctx, sw, "failed", reason);
                if (sw.status === "queued") {
                    if (sw.deadline_at && now > Date.parse(sw.deadline_at))
                        return transition(db, ctx, sw, "failed", "Handover timed out. Check the device and update Earmark. Nothing was stopped.");
                    if (!sw.preflight)
                        break;
                    if (sw.preflight !== "ok")
                        return transition(db, ctx, sw, "failed", sw.preflight + " Nothing was stopped.");
                    const panes = freshPanes(db, sw.machine, now);
                    if (!panes)
                        break;
                    const live = livePanes(panes, sw);
                    if (live.length > 1 || live.some(p => p.managed !== true || !/^%\d+$/.test(p.id)))
                        return transition(db, ctx, sw, "failed", "No unique managed pane. Nothing was stopped.");
                    if (!sw.requested_at) {
                        db.prepare("UPDATE model_switches SET pane_id=? WHERE id=?").run(live[0]?.id ?? null, sw.id);
                        requestHandover(db, sw, now, !!live.length);
                        break;
                    }
                    if (!sw.handover_note) {
                        if (live.length && sw.request_message && now < Date.parse(sw.requested_at) + HANDOVER_WAIT)
                            break;
                        prepareSummary(db, sw, row!, now, ctx.summarize);
                        break;
                    }
                }
            }
            if (sw.status === "queued") {
                const next = stopOrSkip(db, ctx, sw, now);
                if (!next) {
                    if (sw.deadline_at && now > Date.parse(sw.deadline_at))
                        sw = transition(db, ctx, sw, "failed", "no_device_report: no fresh pane report from the device; nothing was stopped");
                    break;
                }
                sw = next;
            }
            else if (sw.status === "stopping") {
                const kill = db.prepare("SELECT status,error,done_at FROM kills WHERE id=?").get(sw.kill_id) as {
                    status: string;
                    error: string | null;
                    done_at: string | null;
                } | undefined;
                if (!kill) {
                    sw = transition(db, ctx, sw, "failed", "kill_missing: the stop row is gone; no revive");
                    break;
                }
                if (kill.status === "failed") {
                    sw = transition(db, ctx, sw, "failed", `kill_failed: ${kill.error ?? "the device could not stop the pane"}; no revive`);
                    break;
                }
                if (kill.status !== "done")
                    break;
                if (!sw.kill_done_at) {
                    const doneAt = kill.done_at ?? iso(now);
                    db.prepare("UPDATE model_switches SET kill_done_at=?,deadline_at=?,updated_at=? WHERE id=?").run(doneAt, iso(now + SWITCH_REVIVE_WINDOW_MS), iso(now), sw.id);
                    sw = { ...sw, kill_done_at: doneAt, deadline_at: iso(now + SWITCH_REVIVE_WINDOW_MS) };
                    line(ctx, sw, `kill #${sw.kill_id} done; waiting for a device report that the terminal is gone`);
                }
                const panes = freshPanes(db, sw.machine, now, sw.kill_done_at);
                if (panes && livePanes(panes, sw).length === 0)
                    sw = transition(db, ctx, sw, "reviving", "device reports the terminal gone");
                else if (sw.deadline_at && now > Date.parse(sw.deadline_at)) {
                    sw = transition(db, ctx, sw, "failed", "terminal_still_open: no device report showed the stopped terminal gone; no revive");
                    break;
                }
                else
                    break;
            }
            else if (sw.status === "reviving") {
                if (sw.launch_id == null) {
                    const r = tryRevive(db, ctx, sw);
                    if (r.ok) {
                        db.prepare("UPDATE model_switches SET launch_id=?,revive_attempts=revive_attempts+1,updated_at=? WHERE id=?").run(r.id, iso(now), sw.id);
                        sw = { ...sw, launch_id: r.id, revive_attempts: sw.revive_attempts + 1 };
                        line(ctx, sw, `revive launch #${r.id} queued (prompt pasted by the launcher, model ${sw.model}${sw.reasoning_effort ? `, effort ${sw.reasoning_effort}` : ""})`);
                    }
                    else if (r.retry && !(sw.deadline_at && now > Date.parse(sw.deadline_at))) {
                        if (sw.last_refusal !== r.reason)
                            line(ctx, sw, `revive refused (${switchFailureCode(r.reason)}); retrying until ${sw.deadline_at}`);
                        db.prepare("UPDATE model_switches SET revive_attempts=revive_attempts+1,last_refusal=?,updated_at=? WHERE id=?").run(r.reason, iso(now), sw.id);
                        sw = { ...sw, revive_attempts: sw.revive_attempts + 1, last_refusal: r.reason };
                        break;
                    }
                    else {
                        sw = transition(db, ctx, sw, "failed", r.retry ? `revive_timeout: ${r.reason} for ${SWITCH_REVIVE_WINDOW_MS / 60000} minutes` : r.reason, { revive_attempts: sw.revive_attempts + 1, last_refusal: r.reason });
                        break;
                    }
                }
                const launch = db.prepare("SELECT status,error,tmux_pane_id,done_at FROM launches WHERE id=?").get(sw.launch_id) as {
                    status: string;
                    error: string | null;
                    tmux_pane_id: string | null;
                    done_at: string | null;
                } | undefined;
                if (!launch) {
                    sw = transition(db, ctx, sw, "failed", "launch_missing");
                    break;
                }
                if (sw.target_harness && launch.status === "launched") {
                    const report = freshPanes(db, sw.machine, now, launch.done_at);
                    const bound = report ? bindHandover(db, sw, report, now) : "waiting";
                    if (bound === "bound")
                        return transition(db, ctx, read(db, sw.id)!, "prompt_delivered", "handover_delivered");
                    if (bound !== "waiting" || now > Date.parse(launch.done_at ?? sw.updated_at) + 300000)
                        return transition(db, ctx, sw, "failed", bound === "waiting" ? "New session could not be verified. Handle unchanged. Inspect the new pane." : bound);
                    break;
                }
                if (launch.status === "launched") {
                    sw = transition(db, ctx, sw, "launched", `launch #${sw.launch_id} launched and pasted the prompt`);
                    continue;
                }
                if (launch.status !== "failed")
                    break;
                if (sw.target_harness || !launch.error?.startsWith(NEEDS_ATTENTION) || !launch.tmux_pane_id) {
                    sw = transition(db, ctx, sw, "failed", `launch_failed: ${launch.error ?? "the device reported a failed revive"}`);
                    break;
                }
                if (!sw.attention_at) {
                    db.prepare("UPDATE model_switches SET attention_at=?,deadline_at=?,updated_at=? WHERE id=?").run(iso(now), iso(now + SWITCH_REVIVE_WINDOW_MS), iso(now), sw.id);
                    sw = { ...sw, attention_at: iso(now), deadline_at: iso(now + SWITCH_REVIVE_WINDOW_MS) };
                    line(ctx, sw, `launch #${sw.launch_id} stopped at startup (needs attention) in pane ${launch.tmux_pane_id}; waiting for a report that it is still open`);
                }
                const reported = freshPanes(db, sw.machine, now, launch.done_at);
                if (!reported) {
                    if (sw.deadline_at && now > Date.parse(sw.deadline_at))
                        sw = transition(db, ctx, sw, "failed", `launch_failed: ${launch.error}; no device report showed its pane open`);
                    break;
                }
                const open = livePanes(reported, sw).find(p => p.id === launch.tmux_pane_id && p.managed !== false);
                if (!open) {
                    sw = transition(db, ctx, sw, "failed", `launch_failed: ${launch.error}; its pane ${launch.tmux_pane_id} is no longer open`);
                    break;
                }
                const message = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'instruction','message',?,'normal')")
                    .run(sw.handle, promptBody(sw)).lastInsertRowid);
                recordMessage(db, message, []);
                const wake = queuePlatformWake(db, message, sw.handle);
                sw = wake ? transition(db, ctx, sw, "launched", `launch #${sw.launch_id} needs attention at startup; fallback wake #${wake.id} queued for message #${message}`, { message_id: message, wake_request_id: wake.id })
                    : transition(db, ctx, sw, "failed", `wake_unavailable: launch #${sw.launch_id} needs attention, and @${sw.handle} cannot be woken; message #${message} waits in its inbox`, { message_id: message });
            }
            else if (sw.status === "launched") {
                if (sw.wake_request_id == null) {
                    sw = transition(db, ctx, sw, "prompt_delivered", "launch_pasted");
                    break;
                }
                const wake = db.prepare("SELECT status,reason FROM wake_requests WHERE id=?").get(sw.wake_request_id) as {
                    status: string;
                    reason: string;
                } | undefined;
                if (!wake)
                    sw = transition(db, ctx, sw, "failed", "wake_missing");
                else if (wake.status === "submitted")
                    sw = transition(db, ctx, sw, "prompt_delivered", null);
                else if (wake.status === "already_read")
                    sw = transition(db, ctx, sw, "prompt_delivered", "already_read");
                else if (["unavailable", "unconfirmed", "expired"].includes(wake.status))
                    sw = transition(db, ctx, sw, "failed", `wake_${wake.status}: ${wake.reason}`);
                break;
            }
            else
                break;
            if (sw.status === before)
                break;
        }
        return sw;
    })();
}
export function runModelSwitchPass(db: DB, ctx: SwitchContext): number {
    ensureModelSwitchSchema(db);
    const open = db.prepare("SELECT id FROM model_switches WHERE status IN ('queued','stopping','reviving','launched') ORDER BY id LIMIT 100").all() as {
        id: number;
    }[];
    for (const { id } of open) {
        try {
            advanceModelSwitch(db, id, ctx);
        }
        catch (e) {
            const raw = e instanceof Error ? e.message : "unknown failure";
            const why = /^Command failed:/i.test(raw) ? "The command failed; inspect the switch status." : diagnosticText(raw);
            (ctx.log ?? (s => console.error(s)))(`earmark switch-model: #${id}: pass failed: ${why}`);
        }
    }
    return open.length;
}
type Actor = {
    kind: "resident";
    handle: string;
    session: string;
    machine: string;
    harness: string;
} | {
    kind: "owner";
} | {
    kind: "system";
};
export const FRESH_LAUNCH_START_SKEW_MS = 2 * 60000;
export function lastLaunchSystemPrompt(db: DB, machine: string, harness: string, sessionUuid: string, startedAt: string | null): string | null {
    const revive = db.prepare(`SELECT id,system_prompt FROM launches WHERE lower(machine)=lower(?) AND harness=? AND status='launched'
    AND lower(resume_uuid)=lower(?) ORDER BY id DESC LIMIT 1`).get(machine, harness, sessionUuid) as {
        id: number;
        system_prompt: string | null;
    } | undefined;
    let fresh: {
        id: number;
        system_prompt: string | null;
    } | undefined;
    const started = startedAt ? Date.parse(startedAt) : NaN;
    if (hasTable(db, "launch_parents") && Number.isFinite(started)) {
        const bound = db.prepare(`SELECT l.id,l.system_prompt,l.created_at,l.status FROM launch_parents p JOIN launches l ON l.id=p.launch_id
      WHERE lower(p.child_session_uuid)=lower(?) AND lower(l.machine)=lower(?) AND l.harness=? AND l.resume_uuid IS NULL ORDER BY l.id LIMIT 2`)
            .all(sessionUuid, machine, harness) as {
            id: number;
            system_prompt: string | null;
            created_at: string;
            status: string;
        }[];
        if (bound.length === 1 && bound[0].status === "launched" && Date.parse(bound[0].created_at) <= started + FRESH_LAUNCH_START_SKEW_MS)
            fresh = bound[0];
    }
    const latest = [revive, fresh].filter(Boolean).sort((a, b) => b!.id - a!.id)[0];
    return latest?.system_prompt ?? null;
}
export function queueModelSwitch(db: DB, ctx: SwitchContext, input: {
    sessionId: string;
    harness?: string;
    expectedHandle?: string;
    model: string;
    effort?: string | null;
    prompt: string | null;
    note: string | null;
    actor: Actor;
    limitFallback?: boolean;
    systemPrompt?: string | null;
}): {
    refusal: Refusal;
} | {
    reused: boolean;
    switch: ModelSwitch;
    pool_warning: string | null;
} {
    const { actor, prompt, note } = input;
    const refuse = (status: Refusal["status"], error: string, reason: string, extra?: Record<string, unknown>) => ({ refusal: { status, error, reason, extra } });
    const parent = subagentFromSessionId(db, input.sessionId);
    if (parent)
        return refuse(404, "This is a Codex subagent inside another session; switch its parent instead.", "codex_subagent", { parent_session_id: parent.parent_session_id });
    const row = sessionRow(db, input.sessionId);
    if (!row)
        return refuse(404, `Session not found. Give session_id as ${SESSION_FORM}.`, "session_not_found");
    const destination = input.harness ?? row.harness;
    const cross = destination !== row.harness;
    if (cross && (actor.kind === "system" || input.limitFallback))
        return refuse(400, "Automatic restarts stay in the current app.", "invalid_harness");
    const wrong = modelAliasError(input.model, destination);
    if (wrong)
        return refuse(400, wrong, "invalid_model");
    const model = resolveModelAlias(input.model);
    const effort: string | null = input.effort ?? (destination === "claude-code" ? CLAUDE_LAUNCH_EFFORT : destination === "antigravity" ? antigravityEffort(model) : null);
    const refused = targetRefusal(db, row, model, effort, ctx.ownDevices(), destination);
    if (refused)
        return { refusal: refused };
    const existing = db.prepare(`SELECT * FROM model_switches WHERE session_id=? AND status IN (${IN_FLIGHT.map(() => "?").join(",")})`).get(row.id, ...IN_FLIGHT) as ModelSwitch | undefined;
    if (existing) {
        if ((existing.target_harness ?? existing.harness) === destination && existing.model === model && existing.reasoning_effort === effort)
            return { reused: true, switch: existing, pool_warning: null };
        return refuse(409, `Switch #${existing.id} for this agent is already in flight to ${existing.model}. Wait for it to finish.`, "switch_in_flight", { switch: viewSwitch(db, existing) });
    }
    const agent = db.prepare("SELECT handle FROM ledger_agents WHERE machine=? AND lower(session_uuid)=lower(?) AND (harness=? OR harness IS NULL) AND external=0 ORDER BY handle LIMIT 1")
        .get(row.machine, row.session_uuid, row.harness) as {
        handle: string;
    } | undefined;
    if (!agent)
        return refuse(409, "This conversation has no registered agent handle, so its prompt could not be delivered. Revive it instead.", "no_handle");
    if (input.expectedHandle !== undefined && input.expectedHandle !== agent.handle)
        return refuse(409, "The agent changed sessions. Reopen the switch menu.", "agent_changed");
    const panes = freshPanes(db, row.machine, ctx.now?.() ?? Date.now());
    const live = panes ? livePanes(panes, { session_uuid: row.session_uuid, harness: row.harness }) : [];
    if (live.length > 1)
        return refuse(409, "Several live panes report this conversation; stop the extra one first.", "ambiguous_pane");
    if (live.length === 1 && live[0].managed === false)
        return refuse(409, "Its pane is not Earmark-managed, so Earmark does not stop it.", "observed_pane");
    const now = ctx.now?.() ?? Date.now();
    const limitFallback = input.limitFallback === true;
    const systemPrompt = input.systemPrompt !== undefined ? input.systemPrompt : lastLaunchSystemPrompt(db, row.machine, row.harness, row.session_uuid, row.started_at ?? null);
    if (cross && destination === "antigravity" && systemPrompt)
        return refuse(409, "Antigravity cannot retain this agent’s standing instructions.", "standing_instructions");
    const id = Number(db.prepare(`INSERT INTO model_switches(session_id,machine,harness,session_uuid,handle,model,reasoning_effort,prompt,note,actor,actor_handle,actor_session,actor_machine,actor_harness,status,deadline_at,created_at,updated_at,limit_fallback,system_prompt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?)`).run(row.id, row.machine, row.harness, row.session_uuid, agent.handle, model, effort, prompt, note, actor.kind, actor.kind === "resident" ? actor.handle : null, actor.kind === "resident" ? actor.session : null, actor.kind === "resident" ? actor.machine : null, actor.kind === "resident" ? actor.harness : null, iso(now + SWITCH_REVIVE_WINDOW_MS), iso(now), iso(now), limitFallback ? 1 : 0, systemPrompt ?? null).lastInsertRowid);
    if (cross) {
        db.prepare("UPDATE model_switches SET target_harness=?,source_cwd=? WHERE id=?").run(destination, row.cwd, id);
        const reason = handoverBlock(db, read(db, id)!, row);
        if (reason) {
            db.prepare("DELETE FROM model_switches WHERE id=?").run(id);
            return refuse(409, reason, "handover_unavailable");
        }
    }
    line(ctx, { id, handle: agent.handle, machine: row.machine, model }, `queued by ${actor.kind === "owner" ? "Owner (dashboard)" : actor.kind === "system" ? (limitFallback ? "Earmark (Fable limit fallback)" : "Earmark") : `@${actor.handle} (resident)`}${limitFallback ? " as a limit fallback (a later plain revive returns to the model before it)" : ""}`);
    const sw = advanceModelSwitch(db, id, ctx)!;
    return { reused: false, switch: sw, pool_warning: agyPoolWarning(db, row.machine, destination, model) };
}
export function mountModelSwitch(app: Hono, db: DB, auth: Auth, options: SwitchContext & {
    originPolicy?: () => BrowserOriginPolicy;
}): void {
    ensureModelSwitchSchema(db);
    const bearer = (c: any) => /^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim());
    const resident = (c: any): Actor | null => {
        const a = auth(c);
        if (!a.ok || !a.machine || !options.ownDevices().some(m => m.toLowerCase() === a.machine!.toLowerCase()))
            return null;
        const p = residentProfile(db);
        if (!p?.session_uuid || !UUID.test(p.session_uuid) || !p.handle || p.launch_id == null || p.machine !== a.machine)
            return null;
        const header = c.req.header("x-earmark-resident-session");
        if (!residentSessionBound(db, a.machine, header, (m, u) => ignoredSession(db, m, u)).ok)
            return null;
        if (!residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), true))
            return null;
        return { kind: "resident", handle: p.handle, session: p.session_uuid.toLowerCase(), machine: a.machine, harness: p.harness };
    };
    const owner = (c: any, write: boolean): Response | null => {
        if (/(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "")) {
            const principal = ownerBrowserSession(c, db);
            if (!principal)
                return c.json({ error: "Your session ended. Sign in again." }, 401);
            if (write) {
                const origin = options.originPolicy ? verifiedBrowserOrigin(c, options.originPolicy()) : null;
                if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
                    return c.json({ error: "Switch models from the signed-in Earmark page." }, 403);
            }
            return cookieUser(c, db) ? null : c.json({ error: "Sign in to Earmark." }, 401);
        }
        if (!basicUser(c, db))
            return c.json({ error: "Sign in to Earmark." }, 401);
        if (write && !/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
            return c.json({ error: "Send a JSON body." }, 400);
        return null;
    };
    const authorize = (c: any, write: boolean): {
        actor: Actor;
    } | {
        refused: Response;
    } => {
        if (bearer(c)) {
            const actor = resident(c);
            return actor ? { actor } : { refused: c.json({ error: "Only Resident's strict resident binding or Owner's dashboard can switch an agent's model. Ask Resident.", reason: "resident_binding_required" }, 403) };
        }
        const refused = owner(c, write);
        return refused ? { refused } : { actor: { kind: "owner" } };
    };
    app.post(ROUTE, async (c) => {
        const first = authorize(c, true);
        if ("refused" in first)
            return first.refused;
        c.header("Cache-Control", "private, no-store");
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Send a JSON object." }, 400);
        const unknown = Object.keys(b).filter(k => !FIELDS.has(k));
        if (unknown.length)
            return c.json({ error: `Unknown field(s): ${unknown.join(", ")}. A switch takes session_id, harness, expected_handle, model, reasoning_effort, prompt, note and limit_fallback only; it never answers a dialog, uses credits or changes accounts.`, reason: "unknown_field" }, 400);
        if (b.harness !== undefined && !["claude-code", "codex", "antigravity"].includes(b.harness))
            return c.json({ error: "Choose Claude, Codex or Antigravity.", reason: "invalid_harness" }, 400);
        if (typeof b.session_id !== "string" || !b.session_id)
            return c.json({ error: "session_id is required.", reason: "session_required" }, 400);
        if (typeof b.model !== "string" || !MODEL_SLUG.test(b.model.trim()))
            return c.json({ error: "model is required: a launch-catalog model slug.", reason: "invalid_model" }, 400);
        if (b.reasoning_effort !== undefined && b.reasoning_effort !== null && typeof b.reasoning_effort !== "string")
            return c.json({ error: "reasoning_effort must be a string.", reason: "invalid_effort" }, 400);
        if (b.prompt !== undefined && b.prompt !== null && (typeof b.prompt !== "string" || !b.prompt.trim() || b.prompt.trim().length > 4000))
            return c.json({ error: "Use a prompt of 1–4000 characters, or leave it out for the default.", reason: "invalid_prompt" }, 400);
        if (b.note !== undefined && b.note !== null && (typeof b.note !== "string" || b.note.trim().length > 300 || /[\r\n]/.test(b.note)))
            return c.json({ error: "note must be one line of at most 300 characters.", reason: "invalid_note" }, 400);
        if (b.limit_fallback !== undefined && typeof b.limit_fallback !== "boolean")
            return c.json({ error: "limit_fallback must be true or false.", reason: "invalid_limit_fallback" }, 400);
        const current = authorize(c, true);
        if ("refused" in current)
            return current.refused;
        const actor = current.actor;
        if (actor.kind !== first.actor.kind)
            return c.json({ error: "Authorization changed.", reason: "resident_binding_required" }, 403);
        const queued = db.transaction(() => {
            const target = resolveSwitchTarget(db, b.session_id, options.now?.() ?? Date.now());
            if ("refusal" in target)
                return target;
            const result = queueModelSwitch(db, options, { sessionId: target.sessionId, harness: b.harness, expectedHandle: b.expected_handle, model: b.model, effort: b.reasoning_effort,
                prompt: b.prompt?.trim() || null, note: b.note?.trim() || null, actor, limitFallback: b.limit_fallback === true });
            return "refusal" in result ? result : { ...result, target };
        })();
        return "refusal" in queued
            ? c.json({ error: queued.refusal.error, reason: queued.refusal.reason, ...queued.refusal.extra }, queued.refusal.status)
            : c.json({ ok: true, reused: queued.reused, switch: viewSwitch(db, queued.switch), ...(queued.target.via !== "session_id" ? { resolved_from: queued.target.via } : {}),
                ...(queued.pool_warning ? { pool_warning: queued.pool_warning } : {}) });
    });
    app.get(ROUTE, c => {
        const allowed = authorize(c, false);
        if ("refused" in allowed)
            return allowed.refused;
        c.header("Cache-Control", "private, no-store");
        const principal = ownerBrowserSession(c, db);
        const latest = db.prepare("SELECT * FROM model_switches WHERE handle=? ORDER BY id DESC LIMIT 1").get(c.req.query("handle") ?? "") as ModelSwitch | undefined;
        return c.json({ csrf_token: principal ? browserCsrf(principal) : null, latest: latest ? viewSwitch(db, latest) : null,
            models: [...LAUNCH_PRESETS.map(p => ({ ...p, efforts: p.harness === "codex" ? REASONING_EFFORTS : CLAUDE_EFFORTS })),
                ...ANTIGRAVITY_MODELS.map(([model, effort]) => ({ harness: "antigravity", label: model, model, efforts: [effort] }))] });
    });
    app.post(`${ROUTE}/:id/:part`, async (c) => {
        const b = await c.req.json().catch(() => null);
        const a = auth(c);
        const id = Number(c.req.param("id"));
        const sw = Number.isSafeInteger(id) && id > 0 ? read(db, id) : undefined;
        if (!a.ok || !a.machine || !sw?.target_harness || sw.machine !== a.machine || sw.session_uuid !== b?.session ||
            !options.ownDevices().includes(a.machine))
            return c.json({ error: "Wrong device or session." }, 403);
        if (sw.status !== "queued" || handoverBlock(db, sw, sessionRow(db, sw.session_id)))
            return c.json({ error: "Handover expired." }, 409);
        if (c.req.param("part") === "check" && !sw.preflight) {
            const error = b.ok === true ? "ok" : b.reason === "file" ? "Original transcript unavailable." : "Check the destination app, version and folder.";
            db.prepare("UPDATE model_switches SET preflight=? WHERE id=?").run(error, sw.id);
        }
        else if (c.req.param("part") === "handover" && sw.request_message && sw.requested_at && !sw.summary_started &&
            !sw.handover_note && (options.now?.() ?? Date.now()) < Date.parse(sw.requested_at) + HANDOVER_WAIT) {
            const note = safeNote(b.note);
            if (!note)
                return c.json({ error: "Send 1–4000 characters without secrets or control characters." }, 400);
            db.prepare("UPDATE model_switches SET handover_note=?,note_source='agent' WHERE id=?").run(note, sw.id);
        }
        else
            return c.json({ error: "No longer waiting for that step." }, 409);
        return c.json({ ok: true });
    });
    app.get(`${ROUTE}/:id`, c => {
        const allowed = authorize(c, false);
        if ("refused" in allowed)
            return allowed.refused;
        c.header("Cache-Control", "private, no-store");
        const id = Number(c.req.param("id"));
        const sw = Number.isSafeInteger(id) && id > 0 ? read(db, id) : undefined;
        return sw ? c.json(viewSwitch(db, sw)) : c.json({ error: "Unknown switch." }, 404);
    });
}
export const FABLE_FALLBACK_ROUTE = "/api/v1/ledger/provider-limit/model";
export function mountFableFallback(app: Hono, db: DB, deps: SwitchContext & {
    machineOf: (c: any) => {
        ok: boolean;
        machine: string | null;
    };
    enabled: () => boolean;
    fallbackModel: () => string;
}): void {
    ensureModelSwitchSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS fable_fallbacks (machine TEXT NOT NULL, episode TEXT NOT NULL, session_uuid TEXT NOT NULL,
    switch_id INTEGER, created_at TEXT NOT NULL, PRIMARY KEY(machine, episode))`);
    app.post(FABLE_FALLBACK_ROUTE, async (c) => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "Machine token required." }, 401);
        const machine = auth.machine;
        if (!deps.ownDevices().some(m => m.toLowerCase() === machine.toLowerCase()))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b.episode !== "string" || !UUID.test(b.episode) || typeof b.session_uuid !== "string" || !UUID.test(b.session_uuid) ||
            b.harness !== "claude-code" || b.family !== "fable")
            return c.json({ error: "A Claude Fable-limit episode is required." }, 400);
        if (!deps.enabled())
            return c.json({ ok: true, skipped: "policy_off" });
        const result = db.transaction((): {
            status: 200 | 400 | 403 | 404 | 409;
            body: Record<string, unknown>;
        } => {
            const prior = db.prepare("SELECT switch_id FROM fable_fallbacks WHERE machine=? AND episode=?").get(machine, b.episode) as {
                switch_id: number | null;
            } | undefined;
            if (prior)
                return { status: 200, body: { ok: true, switch_id: prior.switch_id, deduped: true } };
            const session = db.prepare(`SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id
        WHERE m.name=? COLLATE NOCASE AND lower(s.session_uuid)=lower(?) AND s.harness='claude-code' ORDER BY s.id DESC LIMIT 2`).all(machine, b.session_uuid) as {
                id: string;
            }[];
            if (session.length !== 1)
                return { status: 404, body: { error: "No unique recorded Claude conversation on this device.", reason: "session_not_found" } };
            const metered = db.prepare("SELECT model FROM events WHERE session_id=? AND model IS NOT NULL ORDER BY ts DESC LIMIT 1").get(session[0].id) as {
                model: string;
            } | undefined;
            if (modelFamily(metered?.model) !== "fable")
                return { status: 403, body: { error: "This conversation's newest metered model is not a Fable model.", reason: "not_fable" } };
            const configured = deps.fallbackModel(), model = modelFamily(configured) === "fable" ? CLAUDE_LAUNCH_MODEL : configured;
            const queued = queueModelSwitch(db, deps, { sessionId: session[0].id, model, effort: CLAUDE_WORK_EFFORT, prompt: null, limitFallback: true,
                note: `Fable's weekly limit was reached, so Earmark moved it to ${model}`, actor: { kind: "system" } });
            if ("refusal" in queued) {
                const r = queued.refusal;
                return { status: r.status === 409 ? 409 : r.status, body: { error: r.error, reason: r.reason } };
            }
            db.prepare("INSERT INTO fable_fallbacks(machine,episode,session_uuid,switch_id,created_at) VALUES (?,?,?,?,?)")
                .run(machine, b.episode, b.session_uuid.toLowerCase(), queued.switch.id, iso(deps.now?.() ?? Date.now()));
            return { status: 200, body: { ok: true, switch_id: queued.switch.id, reused: queued.reused } };
        })();
        return c.json(result.body, result.status);
    });
}
export const CODEX_SIGN_IN_ROUTE = "/api/v1/ledger/provider-limit/codex-sign-in";
export const CODEX_SIGN_IN_COOLDOWN_MS = 60 * 60000;
export function mountCodexSignInRestart(app: Hono, db: DB, deps: SwitchContext & {
    machineOf: (c: any) => {
        ok: boolean;
        machine: string | null;
    };
    enabled: () => boolean;
    laneLoggedOut: (machine: string) => boolean;
}): void {
    ensureModelSwitchSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS codex_sign_in_restarts (machine TEXT NOT NULL, episode TEXT NOT NULL, session_uuid TEXT NOT NULL,
    switch_id INTEGER, outcome TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(machine, episode))`);
    const log = (line: string) => console.log(`earmark: codex sign-in restart ${line}`);
    app.post(CODEX_SIGN_IN_ROUTE, async (c) => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "Machine token required." }, 401);
        const machine = auth.machine;
        if (!deps.ownDevices().some(m => m.toLowerCase() === machine.toLowerCase()))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b.episode !== "string" || !UUID.test(b.episode) || typeof b.session_uuid !== "string" || !UUID.test(b.session_uuid) || b.harness !== "codex" ||
            !(b.launch_id === undefined || b.launch_id === null || (Number.isSafeInteger(b.launch_id) && b.launch_id > 0)))
            return c.json({ error: "A Codex sign-in episode is required." }, 400);
        const who = `${machine} ${b.session_uuid.slice(0, 8)}`;
        if (!deps.enabled()) {
            log(`${who}: skipped, launch.codexSignInRestart is not explicitly true`);
            return c.json({ ok: true, skipped: "policy_off" });
        }
        const now = deps.now?.() ?? Date.now();
        const result = db.transaction((): {
            status: 200 | 400 | 403 | 404 | 409;
            body: Record<string, unknown>;
        } => {
            const prior = db.prepare("SELECT switch_id,outcome FROM codex_sign_in_restarts WHERE machine=? AND episode=?").get(machine, b.episode) as {
                switch_id: number | null;
                outcome: string;
            } | undefined;
            if (prior)
                return { status: 200, body: { ok: true, switch_id: prior.switch_id, outcome: prior.outcome, deduped: true } };
            const remember = (switchId: number | null, outcome: string) => db.prepare("INSERT INTO codex_sign_in_restarts(machine,episode,session_uuid,switch_id,outcome,created_at) VALUES (?,?,?,?,?,?)")
                .run(machine, b.episode, b.session_uuid.toLowerCase(), switchId, outcome, iso(now));
            const session = db.prepare(`SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id
        WHERE m.name=? COLLATE NOCASE AND lower(s.session_uuid)=lower(?) AND s.harness='codex' ORDER BY s.id DESC LIMIT 2`).all(machine, b.session_uuid) as {
                id: string;
            }[];
            if (session.length !== 1)
                return { status: 404, body: { error: "No unique recorded Codex conversation on this device.", reason: "session_not_found" } };
            const recent = db.prepare("SELECT created_at FROM codex_sign_in_restarts WHERE machine=? AND session_uuid=? AND switch_id IS NOT NULL ORDER BY created_at DESC LIMIT 1")
                .get(machine, b.session_uuid.toLowerCase()) as {
                created_at: string;
            } | undefined;
            if (recent && now - Date.parse(recent.created_at) < CODEX_SIGN_IN_COOLDOWN_MS) {
                remember(null, "cooldown");
                return { status: 200, body: { ok: true, skipped: "cooldown", since: recent.created_at } };
            }
            if (deps.laneLoggedOut(machine))
                return { status: 409, body: { error: "This device's Codex login reads signed out; a restart would not help.", reason: "device_signed_out" } };
            type Settings = {
                model: string | null;
                reasoning_effort: string | null;
                source: string;
            };
            const own = b.launch_id ? db.prepare(`SELECT model,reasoning_effort,'launch #'||id source FROM launches WHERE id=? AND machine=lower(?) AND harness='codex'
        AND (resume_uuid IS NULL OR lower(resume_uuid)=lower(?))`).get(b.launch_id, machine, b.session_uuid) as Settings | undefined : undefined;
            const revive = db.prepare(`SELECT model,reasoning_effort,'launch #'||id source FROM launches WHERE resume_session_id=? AND status='launched' ORDER BY id DESC LIMIT 1`).get(session[0].id) as Settings | undefined;
            const switched = db.prepare(`SELECT model,reasoning_effort,'switch #'||id source FROM model_switches WHERE session_id=? ORDER BY id DESC LIMIT 1`).get(session[0].id) as Settings | undefined;
            const settings = [own, revive, switched].find(s => s?.model);
            if (!settings?.model) {
                remember(null, "model_unknown");
                return { status: 403, body: { error: "This conversation's model is not on record, so Earmark does not guess one.", reason: "model_unknown" } };
            }
            const queued = queueModelSwitch(db, deps, { sessionId: session[0].id, model: settings.model, effort: settings.reasoning_effort, actor: { kind: "system" },
                prompt: `Earmark restarted you on this device's current Codex login: your access token could no longer be refreshed because Codex was signed in to another account. Same model (${settings.model}${settings.reasoning_effort ? `, effort ${settings.reasoning_effort}` : ""}). Check your inbox, then continue your work.`,
                note: "Codex lost its sign-in after an account switch, so Earmark restarted it on the current login" });
            if ("refusal" in queued) {
                const r = queued.refusal;
                return { status: r.status === 409 ? 409 : r.status, body: { error: r.error, reason: r.reason } };
            }
            remember(queued.switch.id, "switched");
            return { status: 200, body: { ok: true, switch_id: queued.switch.id, reused: queued.reused, model: settings.model, reasoning_effort: settings.reasoning_effort, from: settings.source } };
        })();
        log(`${who} (episode ${b.episode.slice(0, 8)}): HTTP ${result.status}`);
        return c.json(result.body, result.status);
    });
}
