import { mountOwnerRuns } from "./owner-runs.js";
import { mountSelfWakes } from "./self-wakes.js";
import { initRemovalClosure, observeRemovalClosure } from "./agent-removal-closure.js";
import { recordSessionEndings } from "./no-session.js";
import { fableSpentFallback } from "./claude-model-policy.js";
import type { Hono } from "hono";
import { recordRevivePlacement } from "./managed-rooms.js";
import { canonicalMachine } from "./machines.js";
import type { DB } from "./db.js";
import { canReviveSql, antigravityLastLaunch, lastLaunch } from "./revival.js";
import { agyPoolWarning } from "./provider-limit-api.js";
import { RESIDENT_SESSION, UUID } from "./tmux-runtime.js";
import { RUNTIME_OUTCOMES } from "./runtime-events.js";
import { ignoredSession, ignoresPath, incognitoPath } from "./ignore.js";
import { heartbeatUsage, storeWakeReports, validWakeReports } from "./heartbeat-usage.js";
import { heartbeatSettings, mountWakeRequests } from "./wake-requests.js";
import { notePrivatePanes } from "./incognito.js";
import { mountSessionCopies } from "./session-copy-api.js";
import { harnessRefusal, initHarnessFleet } from "./harness-fleet.js";
import { googleLaunchError, googleMode } from "./antigravity-launch.js";
import { ANTIGRAVITY_LAUNCH_EFFORT, ANTIGRAVITY_LAUNCH_MODEL, antigravityEffort, modelAliasError, resolveModelAlias, CLAUDE_LAUNCH_EFFORT, CLAUDE_LAUNCH_MODEL, LAUNCH_PRESETS, MODEL_SLUG, systemPromptExecutor, effortError, launchExecutor, systemPromptError, validEffort, askedEffort } from "./launch-defaults.js";
import { subagentFromSessionId } from "./no-session.js";
import { recheckTrustedInternalActor, resolveTrustedInternalActor, type TrustedInternalActor } from "./trusted-internal-actor.js";
import { detachedThrough, ensureLaunchParentSchema, recordLaunchParent, resolveLaunchParent, type LaunchParent } from "./launch-parents.js";
import { sessionPathExcluded, sessionPathObservations } from "./path-evidence.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import { freshJobRunOf } from "./job-run-mail.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type ResidentReviver = Readonly<{
    kind: "resident";
    machine: string;
    handle: string;
    session: string;
    harness: ResidentProfile["harness"];
    launchId: number;
}>;
type ReviveActor = TrustedInternalActor | ResidentReviver;
export type PrivateTargetRow = {
    id: string;
    machine_id: number | string;
    machine: string;
    cwd: string | null;
    session_uuid: string;
};
export function privateReviveTarget(db: DB, row: PrivateTargetRow): boolean {
    const key = row.id.slice(String(row.machine_id).length + 1);
    return incognitoPath(row.cwd) || sessionPathObservations(db, row.machine_id as number, key)
        .some(path => incognitoPath(path.originalPath) || incognitoPath(path.canonicalPath)) || sessionPathExcluded(db, row.machine_id as number, row.machine, key, row.cwd) ||
        !!db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND lower(session_uuid)=lower(?)").get(row.machine, row.session_uuid) ||
        !!db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? AND lower(session_uuid)=lower(?)").get(row.machine, row.session_uuid);
}
export function mountRuntime(app: Hono, db: DB, auth: Auth, launchDefaults?: () => {
    claudeModel?: string | null;
    claudePace?: boolean;
}, internal?: {
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
}) {
    initRemovalClosure(db);
    mountWakeRequests(app, db, auth, { ownDevices: () => internal?.ownDevices() ?? [] });
    mountSelfWakes(app, db, auth);
    mountSessionCopies(app, db, auth);
    initHarnessFleet(db);
    ensureLaunchParentSchema(db);
    const settings = () => heartbeatSettings(db);
    app.get("/api/v1/ledger/runtime/settings", (c) => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        return c.json(settings());
    });
    const strictResident = (c: any, machine: string): boolean => {
        if (c.req.header("x-earmark-resident-session") === undefined || c.req.header(RESIDENT_SECRET_HEADER) === undefined)
            return false;
        if (!internal?.ownDevices().some(m => m.toLowerCase() === machine.toLowerCase()))
            return false;
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
            return false;
        const p = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined;
        if (!p?.session_uuid || !UUID.test(p.session_uuid) || !p.handle || p.launch_id == null || p.machine !== machine)
            return false;
        if (!residentSessionBound(db, machine, c.req.header("x-earmark-resident-session"), (m, u) => ignoredSession(db, m, u)).ok)
            return false;
        return residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), true);
    };
    mountOwnerRuns(app, db, auth, { strictResident, ownDevices: () => internal?.ownDevices() ?? [] });
    app.patch("/api/v1/ledger/runtime/settings", async (c) => {
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "Dashboard login required" }, 403);
        const actor = !caller.machine ? "owner" : strictResident(c, caller.machine) ? "resident" : null;
        if (!actor)
            return c.json({ error: "Dashboard login or Resident's strict resident binding required" }, 403);
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            b = null;
        }
        if (!b || typeof b !== "object")
            return c.json({ error: "Choose enabled and an idle interval from 5 to 120 minutes." }, 400);
        if (typeof b.enabled !== "boolean" || !Number.isInteger(b.idle_minutes) || b.idle_minutes < 5 || b.idle_minutes > 120)
            return c.json({ error: "Choose enabled and an idle interval from 5 to 120 minutes." }, 400);
        const urgent = b.urgent_minutes ?? Math.min(settings().urgent_minutes, b.idle_minutes);
        if (!Number.isInteger(urgent) || urgent < 5 || urgent > b.idle_minutes)
            return c.json({ error: "Choose an urgent interval from 5 minutes up to the ordinary interval." }, 400);
        const was = settings(), at = new Date().toISOString();
        const save = db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v");
        db.transaction(() => {
            save.run("runtime:heartbeat", JSON.stringify({ enabled: b.enabled, idle_minutes: b.idle_minutes, urgent_minutes: urgent }));
            save.run("runtime:heartbeat:set", JSON.stringify({ by: actor, at, was }));
        })();
        console.error(`earmark runtime-settings: ${actor} set enabled=${b.enabled} idle=${b.idle_minutes} urgent=${urgent} (was enabled=${was.enabled} idle=${was.idle_minutes} urgent=${was.urgent_minutes})`);
        return c.json(settings());
    });
    app.get("/api/v1/ledger/runtime/identities", (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        return c.json(db.prepare(`SELECT r.*,a.handle,a.display_name FROM session_runtime r LEFT JOIN ledger_agents a
      ON a.session_uuid=r.session_uuid AND a.machine=r.machine AND a.harness=r.harness AND a.external=0
      WHERE r.machine=? AND NOT EXISTS (SELECT 1 FROM ignored_sessions i WHERE i.machine=r.machine AND i.session_uuid=r.session_uuid)
      UNION ALL
      SELECT a.machine,a.harness,a.session_uuid,'' AS tmux_target,a.registered_at AS updated_at,a.handle,a.display_name
      FROM ledger_agents a WHERE a.machine=? AND a.external=0 AND a.session_uuid IS NOT NULL AND a.harness IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM session_runtime r WHERE r.machine=a.machine AND r.harness=a.harness AND r.session_uuid=a.session_uuid)
        AND NOT EXISTS (SELECT 1 FROM ignored_sessions i WHERE i.machine=a.machine AND i.session_uuid=a.session_uuid)`)
            .all(caller.machine, caller.machine));
    });
    app.post("/api/v1/ledger/revive", async (c) => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Send a JSON object." }, 400);
        if (b.force !== undefined && typeof b.force !== "boolean")
            return c.json({ error: "force must be a boolean." }, 400);
        if (b.job_run !== undefined && typeof b.job_run !== "boolean")
            return c.json({ error: "job_run must be true or false." }, 400);
        const force = b.force === true;
        if (force && caller.machine)
            return c.json({ error: "Dashboard login required to force revive." }, 403);
        if (b.model !== undefined && b.model !== null && (typeof b.model !== "string" || !MODEL_SLUG.test(b.model.trim())))
            return c.json({ error: "invalid model slug" }, 400);
        if (b.reasoning_effort !== undefined && b.reasoning_effort !== null && typeof b.reasoning_effort !== "string")
            return c.json({ error: "reasoning_effort must be a string." }, 400);
        if (b.model_pinned !== undefined && typeof b.model_pinned !== "boolean")
            return c.json({ error: "model_pinned must be true or false." }, 400);
        if (b.model_pinned === true && !(typeof b.model === "string" && b.model.trim()))
            return c.json({ error: "model_pinned needs a model." }, 400);
        const explicitModel: string | null = typeof b.model === "string" && b.model.trim() ? resolveModelAlias(b.model) : null, explicitEffort: string | null = (askedEffort(b.reasoning_effort) as string | null | undefined) ?? null;
        const systemPromptRefusal = systemPromptError(b.system_prompt);
        if (systemPromptRefusal)
            return c.json({ error: systemPromptRefusal }, 400);
        const systemPrompt: string | null = b.system_prompt ?? null;
        if (systemPrompt && force)
            return c.json({ error: "Give a system prompt with an ordinary revive, not Force revive." }, 400);
        if (b.launch_mode !== undefined && b.launch_mode !== null && !googleMode(b.launch_mode))
            return c.json({ error: "launch_mode must be plan or auto." }, 400);
        if ((explicitModel || explicitEffort) && force)
            return c.json({ error: "Choose a model or effort with an ordinary revive, not Force revive." }, 400);
        return db.transaction(() => {
            const row = db.prepare(`SELECT s.*,m.name machine,COALESCE(la.display_name,la.handle) agent_name,${canReviveSql()} can_revive FROM sessions s JOIN machines m ON m.id=s.machine_id
        LEFT JOIN ledger_agents la ON la.session_uuid=s.session_uuid AND la.machine=m.name AND (la.harness=s.harness OR la.harness IS NULL)
        WHERE s.id=?`).get(String(b.session_id ?? "")) as Record<string, any> | undefined;
            const parent = subagentFromSessionId(db, String(b.session_id ?? ""));
            if (parent || !row) {
                if (parent)
                    return c.json({ error: `This is a Codex subagent inside ${parent.parent_handle ? `@${parent.parent_handle}'s` : "another"} session ${parent.parent_session_id}; it has no terminal of its own and cannot be revived by itself. Ask ${parent.parent_handle ? `@${parent.parent_handle}` : "that session"}, or revive ${parent.parent_session_id} if it has stopped.`,
                        reason: "codex_subagent", parent_session_id: parent.parent_session_id, parent_handle: parent.parent_handle }, 404);
                return c.json({ error: "Session not found. Choose a recorded session to revive." }, 404);
            }
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_switches' AND sql LIKE '%target_harness%'").get() &&
                db.prepare("SELECT 1 FROM model_switches WHERE session_id=? AND target_harness IS NOT NULL AND status IN ('queued','stopping','reviving','launched')").get(row.id))
                return c.json({ error: "This agent is switching apps.", reason: "switch_in_flight" }, 409);
            const hasResident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get();
            if (hasResident && db.prepare("SELECT 1 FROM resident_profile WHERE machine=? AND harness=? AND session_uuid=?")
                .get(row.machine, row.harness, row.session_uuid))
                return c.json({ error: `Resident is supervised in ${RESIDENT_SESSION}. Use Resident's Resume or Retry control.` }, 409);
            if (!["codex", "claude-code", "antigravity"].includes(row.harness))
                return c.json({ error: "Revive supports Codex, Claude Code and Antigravity." }, 400);
            if (b.launch_mode != null && row.harness !== "antigravity")
                return c.json({ error: "launch_mode applies to Antigravity only." }, 400);
            if (!UUID.test(row.session_uuid))
                return c.json({ error: "The saved session has no resumable UUID." }, 400);
            const jobRun = freshJobRunOf(db, { machine: row.machine, harness: row.harness, session_uuid: row.session_uuid });
            if (jobRun && b.job_run !== true) {
                console.info(`[revive] ${row.id}: refused, run ${jobRun.task_id} of device job ${jobRun.job_name} (fresh each run)`);
                return c.json({ error: `This session is a finished run of the device job ${jobRun.job_name}, which starts a new agent each run` +
                        `${jobRun.next_slot ? ` (next run ${jobRun.next_slot})` : " (no run is scheduled)"}. Reviving it keeps the job's name on this old run, ` +
                        `so later runs cannot take it. Send "job_run": true to revive it anyway.`, reason: "job_run", job: jobRun.job_name, next_run: jobRun.next_slot }, 409);
            }
            if (!db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash IS NOT NULL").get(row.machine))
                return c.json({ error: "This device needs to reconnect to Earmark before it can accept launches." }, 400);
            if (!row.cwd || ignoresPath(db, row.machine, row.cwd))
                return c.json({ error: "The recorded folder is missing or excluded." }, 400);
            let actor: ReviveActor | null = null;
            const ownTarget = () => internal?.ownDevices().some(machine => machine.toLowerCase() === String(row.machine).toLowerCase()) === true;
            const privateTarget = () => privateReviveTarget(db, row as PrivateTargetRow);
            const residentNow = (): ResidentReviver | null => {
                const current = auth(c);
                if (!current.ok || !current.machine || !internal?.ownDevices().some(m => m.toLowerCase() === current.machine!.toLowerCase()) || !hasResident)
                    return null;
                const p = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined;
                if (!p?.session_uuid || !UUID.test(p.session_uuid) || p.launch_id == null || !p.handle || !["codex", "claude-code"].includes(p.harness))
                    return null;
                if (b.from !== undefined && (typeof b.from !== "string" || b.from.toLowerCase() !== p.handle.toLowerCase()))
                    return null;
                if (b.session !== undefined && (typeof b.session !== "string" || b.session.toLowerCase() !== p.session_uuid.toLowerCase()))
                    return null;
                const excluded = (machine: string, uuid: string) => {
                    if (incognitoPath(p.cwd) || ignoresPath(db, machine, p.cwd) ||
                        db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND lower(session_uuid)=lower(?)").get(machine, uuid) ||
                        db.prepare("SELECT 1 FROM incognito_chats WHERE handle=? OR (machine=? AND lower(session_uuid)=lower(?))").get(p.handle, machine, uuid))
                        return true;
                    const seen = db.prepare(`SELECT s.id,s.machine_id,s.cwd,s.harness FROM sessions s JOIN machines m ON m.id=s.machine_id
            WHERE m.name=? AND lower(s.session_uuid)=lower(?)`).all(machine, uuid) as {
                        id: string;
                        machine_id: number;
                        cwd: string | null;
                        harness: string;
                    }[];
                    return seen.some(s => {
                        const key = s.id.slice(String(s.machine_id).length + 1);
                        return s.harness !== p.harness || incognitoPath(s.cwd) || sessionPathExcluded(db, s.machine_id, machine, key, s.cwd) ||
                            sessionPathObservations(db, s.machine_id, key).some(path => incognitoPath(path.originalPath) || incognitoPath(path.canonicalPath));
                    });
                };
                if (!residentSessionBound(db, current.machine, c.req.header("x-earmark-resident-session"), excluded).ok ||
                    !residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), true))
                    return null;
                return Object.freeze({ kind: "resident", machine: current.machine, handle: p.handle, session: p.session_uuid.toLowerCase(), harness: p.harness, launchId: p.launch_id });
            };
            if (caller.machine && caller.machine.toLowerCase() !== String(row.machine).toLowerCase()) {
                const residentHeaders = c.req.header("x-earmark-resident-session") !== undefined || c.req.header(RESIDENT_SECRET_HEADER) !== undefined;
                if (residentHeaders) {
                    actor = residentNow();
                    if (!actor)
                        return c.json({ error: "A current strict resident binding is required.", reason: "resident_binding_required" }, 403);
                }
                else {
                    const resolved = internal && resolveTrustedInternalActor(db, caller, internal.ownDevices(), { from: b.from, session: b.session }, internal.systemSenders());
                    if (!resolved?.ok)
                        return c.json({ error: "Reviving another device's session requires a trusted internal actor or strict resident binding.", reason: resolved ? resolved.reason : "machine_not_allowed" }, 403);
                    actor = resolved.actor;
                }
                if (!ownTarget() || privateTarget())
                    return c.json({ error: "The target must be an own device's nonprivate session." }, 403);
                if (b.parent_session !== undefined && b.parent_session !== actor.session)
                    return c.json({ error: "parent_session must match the acting session." }, 400);
            }
            const standingAllowed = () => {
                if (!actor || actor.kind === "resident" || !systemPrompt)
                    return true;
                const parent = db.prepare(`SELECT l.id launch_id,p.kind,p.handle,p.session_uuid,p.machine,p.harness FROM launch_parents p JOIN launches l ON l.id=p.launch_id
          WHERE lower(l.machine)=lower(?) AND l.harness=?
            AND (lower(p.child_session_uuid)=lower(?) OR (l.status='launched' AND lower(l.resume_uuid)=lower(?)))
          ORDER BY l.id DESC LIMIT 1`).get(row.machine, row.harness, row.session_uuid, row.session_uuid) as {
                    launch_id: number;
                    kind: string;
                    handle: string | null;
                    session_uuid: string | null;
                    machine: string | null;
                    harness: string | null;
                } | undefined;
                if (parent && parent.launch_id <= detachedThrough(db, row.machine, row.session_uuid))
                    return false;
                return parent?.kind === "agent" && parent.handle === actor.handle && parent.session_uuid?.toLowerCase() === actor.session &&
                    parent.machine?.toLowerCase() === actor.machine.toLowerCase() && (!parent.harness || parent.harness === actor.harness);
            };
            if (!standingAllowed())
                return c.json({ error: "Cross-device standing instructions require the target's recorded launch parent.", reason: "launch_parent_required" }, 403);
            const claude = row.harness === "claude-code", google = row.harness === "antigravity";
            const before = claude ? lastLaunch(db, row.machine, "claude-code", row.session_uuid) : undefined;
            const keptModel = before?.model && LAUNCH_PRESETS.some(preset => preset.harness === "claude-code" && preset.model === before.model) ? before.model : null;
            const keptEffort = before?.reasoning_effort && validEffort("claude-code", before.reasoning_effort) ? before.reasoning_effort : null;
            const previous = google ? antigravityLastLaunch(db, row.machine, row.session_uuid) : undefined;
            const aliasRefusal = typeof b.model === "string" && b.model.trim() ? modelAliasError(b.model, row.harness) : null;
            if (aliasRefusal)
                return c.json({ error: aliasRefusal }, 400);
            let model = explicitModel ?? (claude ? keptModel || launchDefaults?.().claudeModel || CLAUDE_LAUNCH_MODEL : google ? previous?.model || ANTIGRAVITY_LAUNCH_MODEL : null);
            let fallbackFrom: string | null = null;
            if (claude && b.model_pinned !== true && launchDefaults?.().claudePace !== false) {
                const spent = fableSpentFallback(db, row.machine, model, launchDefaults?.().claudeModel || CLAUDE_LAUNCH_MODEL);
                if (spent) {
                    console.error(`earmark revive: ${row.machine}: ${model} while its Fable limit is spent${spent.until ? ` until ${spent.until}` : ""}; reviving on ${spent.model}`);
                    fallbackFrom = model;
                    model = spent.model;
                }
            }
            const effort = explicitEffort ?? (claude ? keptEffort || CLAUDE_LAUNCH_EFFORT : google ? (explicitModel ? antigravityEffort(explicitModel) : previous?.reasoning_effort) || ANTIGRAVITY_LAUNCH_EFFORT : null);
            const launchMode = google ? googleMode(b.launch_mode ?? previous?.launch_mode) : null;
            if (google) {
                const refusal = systemPrompt ? "Antigravity standing instructions are not supported yet." : googleLaunchError({ model, reasoning_effort: effort, resume_uuid: row.session_uuid, launch_mode: launchMode });
                if (refusal)
                    return c.json({ error: refusal }, 400);
            }
            if (claude && (!explicitModel || !explicitEffort))
                console.error(`earmark revive: ${row.machine} ${row.session_uuid}: model ${fallbackFrom ?? model}${fallbackFrom ? ` (running ${model} while Fable is spent)` : ""} (${explicitModel ? "asked" : keptModel ? `kept from launch #${before!.id}` : before?.model ? `default; launch #${before.id}'s ${before.model} is not a current preset` : "default; no earlier launch on record"}), effort ${effort} (${explicitEffort ? "asked" : keptEffort ? `kept from launch #${before!.id}` : before ? `default; launch #${before.id} had ${before.reasoning_effort ?? "none"}` : "default"})`);
            if (effort !== null && !validEffort(row.harness, effort))
                return c.json({ error: effortError(row.harness) }, 400);
            if (actor && !google && model !== null && !LAUNCH_PRESETS.some(preset => preset.harness === row.harness && preset.model === model))
                return c.json({ error: "Choose a model from the approved launch presets." }, 400);
            const pending = db.prepare("SELECT id,model,reasoning_effort,system_prompt FROM launches WHERE resume_session_id=? AND status IN ('pending','claimed')").get(row.id) as {
                id: number;
                model: string | null;
                reasoning_effort: string | null;
                system_prompt: string | null;
            } | undefined;
            if (pending && (pending.system_prompt ?? null) !== systemPrompt)
                return c.json({ error: `Revive #${pending.id} is already queued with different standing instructions. Wait for it to finish.` }, 409);
            if (pending && (pending.model !== model || pending.reasoning_effort !== effort))
                return c.json({ error: `Revive #${pending.id} is already queued with model ${pending.model ?? "unset"} and effort ${pending.reasoning_effort ?? "unset"}. Wait for it to finish before choosing other settings.` }, 409);
            if (pending)
                return c.json({ ok: true, id: pending.id, reused: true, model, reasoning_effort: effort });
            const tooOld = harnessRefusal(db, row.machine, row.harness, model);
            if (tooOld)
                return c.json(tooOld, 409);
            if (!row.can_revive && !force)
                return c.json({ error: "This agent has a live terminal or recent activity without a newer report confirming its terminal closed. Wait for the next device check, open its session, or choose Force revive.", reason: "agent_active" }, 409);
            const noPrompt = b.no_prompt === true;
            const prompt = noPrompt ? "" : typeof b.prompt === "string" ? b.prompt.trim() : "Hey, we are back, continue your work.";
            if (!noPrompt && (!prompt || prompt.length > 4000))
                return c.json({ error: "Use a prompt of 1–4000 characters or select No prompt." }, 400);
            if (actor) {
                if (actor.kind === "internal") {
                    const checked = recheckTrustedInternalActor(db, () => auth(c), () => internal!.ownDevices(), actor, () => internal!.systemSenders());
                    if (!checked.ok)
                        return c.json({ error: "Internal actor authorization changed.", reason: checked.reason }, 403);
                }
                else {
                    const current = residentNow();
                    if (!current || current.machine !== actor.machine || current.handle !== actor.handle || current.session !== actor.session ||
                        current.harness !== actor.harness || current.launchId !== actor.launchId)
                        return c.json({ error: "Resident binding changed.", reason: "resident_binding_required" }, 403);
                }
                if (!ownTarget() || privateTarget())
                    return c.json({ error: "The target must be an own device's nonprivate session." }, 403);
                if (!standingAllowed())
                    return c.json({ error: "Cross-device standing instructions require the target's recorded launch parent.", reason: "launch_parent_required" }, 403);
            }
            const info = db.prepare(`INSERT INTO launches(machine,harness,cwd,prompt,requested_by,resume_session_id,resume_uuid,agent_name,no_prompt,executor_version,force_revive,model,reasoning_effort,system_prompt,launch_mode,fallback_from)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.machine, row.harness, row.cwd, prompt, caller.machine ?? "dashboard", row.id, row.session_uuid, row.agent_name || row.title || row.harness, noPrompt ? 1 : 0, Math.max(launchExecutor(row.harness, effort, force ? 7 : 2, launchMode, true), systemPromptExecutor(systemPrompt)), force ? 1 : 0, model, effort, systemPrompt, launchMode, fallbackFrom);
            const id = Number(info.lastInsertRowid);
            if (actor) {
                const parent: LaunchParent = actor.kind === "resident"
                    ? { kind: "resident", handle: actor.handle, sessionUuid: actor.session, machine: actor.machine, harness: actor.harness, unproven: ["session", "handle", "harness"] }
                    : { ...resolveLaunchParent(db, { machine: actor.machine }, { from: actor.handle, parent_session: actor.session }), harness: actor.harness, unproven: ["session", "handle", "harness"] };
                recordLaunchParent(db, id, parent);
            }
            const room = recordRevivePlacement(db, id, { machine: row.machine, harness: row.harness, sessionUuid: row.session_uuid });
            const poolWarning = agyPoolWarning(db, row.machine, row.harness, model);
            return c.json({ ok: true, id, model, reasoning_effort: effort, room, ...(poolWarning ? { pool_warning: poolWarning } : {}) });
        })();
    });
    app.get("/api/v1/ledger/runtime/events", (c) => {
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        const machine = c.req.query("machine") ? canonicalMachine(db, c.req.query("machine")!) : undefined;
        const limit = Math.max(1, Math.min(200, Number(c.req.query("limit")) || 50));
        return c.json(db.prepare(`SELECT * FROM runtime_events WHERE received_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') ${machine ? "AND machine=?" : ""} ORDER BY sequence DESC LIMIT ?`)
            .all(...(machine ? [machine] : []), Math.trunc(limit)));
    });
    app.post("/api/v1/ledger/runtime", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const b = await c.req.json();
        if (!Array.isArray(b.panes) || b.panes.length > 500)
            return c.json({ error: "panes list required" }, 400);
        if (b.wakes !== undefined && !validWakeReports(b.wakes))
            return c.json({ error: "Invalid heartbeat measurements" }, 400);
        if (b.events !== undefined && (!Array.isArray(b.events) || b.events.length > 500 || b.events.some((e: any) => !e || typeof e.event_id !== "string" || !UUID.test(e.event_id) || !RUNTIME_OUTCOMES.includes(e.outcome) ||
            typeof e.occurred_at !== "string" || !Number.isFinite(Date.parse(e.occurred_at)) ||
            (e.pane_id != null && (typeof e.pane_id !== "string" || !/^%\d+$/.test(e.pane_id))) || (e.session_uuid != null && (typeof e.session_uuid !== "string" || !UUID.test(e.session_uuid))) ||
            (e.launch_id != null && (!Number.isSafeInteger(e.launch_id) || e.launch_id < 1)) ||
            (e.message_id != null && (!Number.isSafeInteger(e.message_id) || e.message_id < 1)))))
            return c.json({ error: "Invalid runtime events" }, 400);
        const privateLaunches = new Set(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get()
            ? (db.prepare("SELECT launch_id FROM incognito_chats WHERE machine=?").all(caller.machine) as {
                launch_id: number;
            }[]).map(r => r.launch_id) : []);
        observeRemovalClosure(db, caller.machine, b.panes);
        notePrivatePanes(db, caller.machine, b.panes);
        const panes = b.panes.filter((p: any) => p && /^%\d+$/.test(p.id) && typeof p.session === "string" && !privateLaunches.has(Number(p.launch_id)) && !db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(caller.machine, String(p.session_uuid || ""))).map((p: any) => ({
            id: p.id, target: String(p.target || "").slice(0, 120), session: p.session.slice(0, 80), window: String(p.window).slice(0, 40), name: String(p.managed === false ? (db.prepare("SELECT display_name FROM ledger_agents WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL) LIMIT 1").get(caller.machine, String(p.session_uuid || ""), String(p.harness || "")) as {
                display_name?: string;
            } | undefined)?.display_name || p.name : p.name).slice(0, 80),
            dead: !!p.dead, exit_status: p.dead && Number.isSafeInteger(p.exit_status) && p.exit_status >= 0 && p.exit_status <= 255 ? p.exit_status : null, pid: Number.isSafeInteger(p.pid) && p.pid > 0 ? p.pid : null,
            harness: String(p.harness).slice(0, 30), session_uuid: String(p.session_uuid || "").slice(0, 80), launch_id: Number(p.launch_id) || 0,
            managed: p.managed !== false, heartbeat: !!p.heartbeat, state: String(p.state || (p.dead ? "stopped" : "running")).slice(0, 40),
        }));
        db.transaction(() => {
            recordSessionEndings(db, caller.machine!, panes);
            db.prepare("INSERT INTO tmux_inventory(machine,panes_json,updated_at) VALUES (?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(machine) DO UPDATE SET panes_json=excluded.panes_json,updated_at=excluded.updated_at")
                .run(caller.machine, JSON.stringify(panes));
            const insert = db.prepare("INSERT OR IGNORE INTO runtime_events(machine,event_id,occurred_at,pane_id,session_uuid,launch_id,outcome,message_id) VALUES (?,?,?,?,?,?,?,?)");
            for (const e of b.events || []) {
                if (e.session_uuid && db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(caller.machine, e.session_uuid))
                    continue;
                if (e.launch_id && privateLaunches.has(Number(e.launch_id)))
                    continue;
                insert.run(caller.machine, e.event_id, new Date(e.occurred_at).toISOString(), e.pane_id ?? null, e.session_uuid ?? null, e.launch_id ?? null, e.outcome, e.message_id ?? null);
            }
            db.prepare("DELETE FROM runtime_events WHERE received_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')").run();
            db.prepare("DELETE FROM runtime_events WHERE machine=? AND sequence NOT IN (SELECT sequence FROM runtime_events WHERE machine=? ORDER BY sequence DESC LIMIT 1000)").run(caller.machine, caller.machine);
            storeWakeReports(db, caller.machine!, b.wakes ?? []);
        })();
        return c.json({ ok: true, wakes: (b.wakes ?? []).map((w: any) => w.wake_id) });
    });
    app.get("/api/v1/ledger/runtime/wakes", (c) => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        const limit = Math.trunc(Number(c.req.query("limit")) || 50);
        return c.json(heartbeatUsage(db, c.req.query("machine") ? canonicalMachine(db, c.req.query("machine")!) : undefined, limit));
    });
    app.get("/api/v1/ledger/runtime", (c) => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        return c.json((db.prepare("SELECT * FROM tmux_inventory ORDER BY machine").all() as Record<string, any>[]).map((r) => ({ machine: r.machine, updated_at: r.updated_at, panes: JSON.parse(r.panes_json) })));
    });
}
