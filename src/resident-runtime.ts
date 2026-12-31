import { codexTurnObservation } from "./resident-turn-observer.js";
import { residentDraftEvidence } from "./resident-pickup.js";
import { residentPhase, residentSyncWork, residentIdentityWork, residentTmuxRead, type ResidentTmuxRead } from "./resident-performance.js";
import { readUpdateState, announceUpdateRestart, installedClaudeExecutable, updateRestartDecision, versionOf, writeUpdateState, noteRestartHold, noteClaudeImages, restartGuardHold, type RestartHold } from "./resident-update-restart.js";
import { carryClaudeSwitches, repinClaudeSwitches } from "./resident-claude-repin.js";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
import { latestResidentWorkerMessage } from "./resident-worker-message.js";
import { residentOwnerPrompt, residentOwnerPromptCurrent } from "./resident-owner-prompt.js";
import { runActiveSteeringPass, type ActiveSteeringDependencies } from "./resident-active-steering-runtime.js";
import { pendingActiveSteer, activeSteerBlocksRequest } from "./resident-active-steering.js";
import { pairFixtureStoresMatch } from "./resident-native-pair-fixture-store.js";
import { isPairFixtureCapability } from "./resident-native-pair-fixture.js";
import { runResidentNativePairPass, type PairRuntimeDependencies } from "./resident-native-pair-runtime.js";
import { readPendingResidentWork, residentWorkerHighWater, residentGuestHighWater, unsettledResidentWork, unsettledResidentSummary, pendingGuestRequests } from "./resident-wake-work.js";
import { residentHandoverFenced } from "./resident-handover.js";
import { residentMoveOpen } from "./resident-move.js";
import { residentClaudeWakeAllowed, runningNativeExecutable } from "./resident-claude-wake.js";
import { armClaudeHookWork, claudeHookAdvancedWake, claudeHookDeliveryLive, claudeHookExhausted, claudeHookRewakeRecent, claudeStopIdle, recordClaudeHookFallback } from "./resident-claude-hook.js";
import { STALE_DRAFT_MINUTES, StaleDraftClearer } from "./stale-drafts.js";
import { ownerCredentialShaped } from "./owner-conversation.js";
import { liveCallGeneration } from "./resident-speech-relay.js";
import { recordMessage } from "./team-space.js";
import { CLAUDE_STEER_PROMPT, claudeSteerUsed, observeClaudeSteer, readClaudeSteerScreen, recordClaudeSteer, residentClaudeSteerAllowed, type ClaudeSteerState } from "./resident-claude-steer.js";
import { ensureResidentReadState } from "./resident-wake-work.js";
import { SUBMIT_SETTLE_POLLS } from "./heartbeat-input.js";
import { ACTION_SPACING_MS, INTERRUPT_KEY, NOT_RECOVERY_KILL, RECOVERY_KILLER, alertOwner, alertAssistantLimitOnce, clearManualRevive, clearIdleRestart, readIdleRestart, accountChangedAfter, backgroundWorkOnScreen, limitErrorOnScreen, transcriptAgeMs, oldestUnreadOwnerRequest, processStartedAt as defaultProcessStartedAt, readManualRevive, recentRecovery, recordRecovery, recoveryDecision, recoveryEnabled, recoveryKillPending } from "./resident-recovery.js";
import { pairOwnsInputRoute, residentInputState } from "./resident-input-state.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import type { DB } from "./db.js";
import { ignoresPath } from "./ignore.js";
import { submitHeartbeat, watchSubmission } from "./heartbeat-input.js";
import { ResidentStore, type ResidentProfile, type ResidentProfilePatch } from "./resident-store.js";
import { cancelInvalidGuestRequests } from "./resident-guest.js";
import { savedIdle, wakeTranscriptFile, wakeTextFor, withoutAntigravityInbox, antigravityInboxSuffix } from "./runtime.js";
import { RESIDENT_BIND_EXECUTOR } from "./resident-bind-claim.js";
import { processInPane, sessionProcesses } from "./session-process.js";
import { TmuxRuntime, UUID, quote, transcriptFile, readCodexComposer, dimTextAfter, type Pane } from "./tmux-runtime.js";
import { readCodexActiveTurn, codexSteeringComposer, residentSteeringPrompt, submitResidentSteering, steeringCheckpoint, observeSteering, type PendingSteering } from "./resident-steering.js";
import { WAKE_PENDING, pendingWake, saveWake, typedWakeTerminalGone, unchangedWakeTranscript, legacyWakeAccepted, type PendingWake } from "./resident-wake.js";
import { ResidentDraftRecovery } from "./resident-draft-recovery.js";
import { captureResidentComposer, composerDraft } from "./resident-capture.js";
import { recoverStrandedWake, type StrandOutcome } from "./wake-strand-recovery.js";
import { EARMARK_DIR } from "./config.js";
import { recordResidentDispatch, type DispatchState } from "./resident-dispatch.js";
import { residentRequestRevision } from "./resident-replies.js";
import { readResidentNativeQueueCanary } from "./resident-native-canary.js";
import { handoffResidentNativeRuntime, reconcileResidentNativeRuntime, releaseResidentNativeReader, type ResidentNativeRuntimeDependencies } from "./resident-native-runtime.js";
import { unreadWorkerResult, type WatchdogDemand } from "./resident-watchdog.js";
import { responseRequestPending } from "./resident-response-supervisor.js";
import { freshWorkerResult, workerResultCurrent, WORKER_RESULT_SETTLE_MS, WORKER_RESULT_SPACING_MS } from "./resident-worker-result.js";
import { ensureReliabilitySchema, workAlreadyDispatched } from "./resident-reliability.js";
import { isResidentOwnerRequest, unreadResidentOwnerRequests } from "./resident-wake-work.js";
import { RESIDENT_WAKE_PROMPT, NATIVE_RESIDENT_WAKE_PROMPT, NATIVE_WAKE_SUFFIX, residentWorkerWakePrompt, residentSettledWorkerWakePrompt } from "./resident-pair-prompt.js";
export { RESIDENT_WAKE_PROMPT } from "./resident-pair-prompt.js";
const ERROR_PREFIX = "Resident runtime: ";
const BIND_TIMEOUT_MS = 120000;
const SETTLE_MS = 30000;
const WAKE_COOLDOWN_MS = 60000;
const residentStaleDrafts = new StaleDraftClearer(path.join(EARMARK_DIR, "draft-recovery"));
const residueDecisions = new Map<string, string>();
const TRANSCRIPT_IDLE_MS = 1000;
const RESUME_RETRY_MIN_MS = 30000;
const RESUME_RETRY_MAX_MS = 300000;
const running = new WeakSet<DB>();
const watchdogRunning = new WeakSet<DB>();
const claudeSteerSubmitting = new Set<string>();
const STEERING_PENDING = "resident_steering_pending";
const STEERING_CANCELLED = "resident_steering_cancelled_turn";
const GUEST_WAKE_WATERMARK = "resident_last_guest_wake_request_id";
const residentDraftRecovery = new ResidentDraftRecovery(path.join(EARMARK_DIR, "recovered-drafts"));
function pendingSteering(db: DB): PendingSteering | null {
    const row = db.prepare("SELECT v FROM meta WHERE k=?").get(STEERING_PENDING) as {
        v: string;
    } | undefined;
    if (!row)
        return null;
    const value = JSON.parse(row.v) as PendingSteering;
    if (!value || typeof value.id !== "string" || typeof value.prompt !== "string" || !value.checkpoint ||
        typeof value.checkpoint.file !== "string" || !Number.isSafeInteger(value.checkpoint.cursor) ||
        !Number.isSafeInteger(value.requestId) || !["pasting", "entering", "awaiting_ack"].includes(value.phase))
        throw new Error("Invalid resident steering state.");
    return value;
}
type Launch = {
    id: number;
    machine: string;
    harness: string;
    cwd: string | null;
    resume_uuid: string | null;
    resume_session_id: string | null;
    requested_by: string | null;
    status: string;
    tmux_pane_id: string | null;
    tmux_target: string | null;
    created_at: string;
    done_at: string | null;
};
type SavedSession = {
    id: string;
    cwd: string | null;
};
export type ResidentRuntimeOptions = {
    legacyTerminalInput?: true;
    machine: string;
    hubUrl: string;
    token: string;
    agentScript: string;
    runtime?: TmuxRuntime;
    now?: () => number;
    evidenceNow?: () => number;
    transcriptFile?: typeof transcriptFile;
    sessionProcesses?: typeof sessionProcesses;
    savedIdle?: typeof savedIdle;
    processStartedAt?: (pid: number) => number;
    nativeQueue?: ResidentNativeRuntimeDependencies;
    nativePair?: PairRuntimeDependencies;
    activeSteering?: ActiveSteeringDependencies;
    activeCodexTurn?: typeof readCodexActiveTurn;
    processInPane?: (processPid: number, panePid: number) => boolean;
    runningExecutable?: typeof runningNativeExecutable;
    installedExecutable?: typeof installedClaudeExecutable;
    transcriptAge?: typeof transcriptAgeMs;
    restartLog?: (line: string) => void;
    claudeSteerScreen?: typeof readClaudeSteerScreen;
    watchSubmission?: typeof watchSubmission;
    sleep?: (ms: number) => Promise<void>;
    draftRecovery?: ResidentDraftRecovery;
    captureDirectory?: string;
    strandDirectory?: string;
    residueLog?: (line: string) => void;
    staleDrafts?: StaleDraftClearer | null;
    watchdogDemand?: WatchdogDemand;
    watchdogReconcileOnly?: boolean;
};
function sameOwner(a: ResidentProfile, b: ResidentProfile): boolean {
    return a.enabled && b.enabled && a.machine === b.machine && a.harness === b.harness &&
        a.cwd === b.cwd && a.session_uuid === b.session_uuid && a.launch_id === b.launch_id &&
        a.launch_bind_nonce_hash === b.launch_bind_nonce_hash;
}
function runtimeReported(db: DB, p: ResidentProfile, target: string, since: number): boolean {
    if (p.harness === "antigravity")
        return true;
    const r = db.prepare(`SELECT tmux_target,updated_at FROM session_runtime
    WHERE machine=? AND harness=? AND session_uuid=?`).get(p.machine, p.harness, p.session_uuid) as {
        tmux_target: string;
        updated_at: string;
    } | undefined;
    return r?.tmux_target === target && Date.parse(r.updated_at) >= since;
}
function residentAntigravityWakeAllowed(p: ResidentProfile): boolean {
    return p.harness === "antigravity" && Boolean(p.session_uuid) && p.launch_id != null && !p.launch_bind_nonce_hash;
}
function residentCodexWakeAllowed(p: ResidentProfile): boolean {
    return p.harness === "codex" && Boolean(p.session_uuid) && p.launch_id != null && !p.launch_bind_nonce_hash;
}
const ANTIGRAVITY_TYPED_PROMPT_LIMIT = 1000;
function timestampMs(value: string | null | undefined): number {
    if (!value)
        return 0;
    const parsed = /^\d{13}$/.test(value) ? Number(value) : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}
function resumeAck(db: DB): number {
    return timestampMs((db.prepare("SELECT v FROM meta WHERE k='resident_resume_ack'").get() as {
        v?: string;
    } | undefined)?.v);
}
const workerHighWater = residentWorkerHighWater, guestHighWater = residentGuestHighWater;
function resumeRetryDelay(db: DB, launch: Launch): number {
    const recent = db.prepare(`SELECT status FROM launches WHERE machine=? AND harness=? AND cwd=?
    AND resume_uuid=? AND requested_by='resident:primary' AND id<=? ORDER BY id DESC LIMIT 5`)
        .all(launch.machine, launch.harness, launch.cwd, launch.resume_uuid, launch.id) as {
        status: string;
    }[];
    let failures = 0;
    for (const row of recent) {
        if (row.status !== "failed")
            break;
        failures++;
    }
    return Math.min(RESUME_RETRY_MAX_MS, RESUME_RETRY_MIN_MS * 2 ** Math.max(0, failures - 1));
}
function failedResumeHasLivePane(runtime: TmuxRuntime, launch: Launch): boolean {
    let text: string;
    try {
        text = runtime.run(["list-panes", "-a", "-F", "#{pane_id}|#{pane_dead}|#{@earmark_launch}|#{@earmark_uuid}|#{session_name}:#{window_index}.#{pane_index}"]);
    }
    catch (error) {
        if (/no server running|error connecting to .*No such file or directory/i.test(String(error)))
            return false;
        throw error;
    }
    for (const line of text.split("\n").filter(Boolean)) {
        const [id, dead, launchId, uuid, ...target] = line.split("|");
        if (!/^%\d+$/.test(id) || !["0", "1"].includes(dead) || !target.length)
            throw new Error("Tmux inventory unavailable");
        if (dead === "0" && (id === launch.tmux_pane_id || target.join("|") === launch.tmux_target ||
            launchId === String(launch.id) || uuid === launch.resume_uuid))
            return true;
    }
    return false;
}
export function retryResidentRuntime(db: DB, options: ResidentRuntimeOptions): {
    ok: boolean;
    error?: string;
} {
    const refuse = (message: string) => ({ ok: false, error: message });
    if (running.has(db))
        return refuse("Resident is still completing a runtime check. Retry after it settles.");
    const store = new ResidentStore(db);
    running.add(db);
    try {
        const profile = store.getProfile();
        if (profile.machine !== options.machine)
            return refuse("Retry Resident on its configured machine.");
        if (pairOwnsInputRoute(db))
            return refuse("Selected native pair input must be reconciled through its original owner; Retry cannot change it.");
        if (pendingWake(db)?.transport === "native-queue")
            return refuse("Native queued input needs explicit readback and drain. Retry cannot discard it or fall back to terminal input.");
        const inputState = () => residentInputState(db).fingerprint;
        const initialInputState = inputState();
        if (!path.isAbsolute(profile.cwd) || /[\r\n\0]/.test(profile.cwd) || ignoresPath(db, profile.machine, profile.cwd))
            return refuse("The resident workspace is invalid or excluded from Earmark.");
        const launch = profile.launch_id == null ? null : db.prepare("SELECT * FROM launches WHERE id=?").get(profile.launch_id) as Launch | undefined;
        if (profile.launch_id != null && (!launch || launch.machine !== profile.machine || launch.harness !== profile.harness || launch.cwd !== profile.cwd))
            return refuse("The saved launch identity cannot be verified. Inspect it before retrying.");
        if (launch && ["pending", "claimed"].includes(launch.status))
            return refuse("A resident launch is still queued or starting. Wait for its result before retrying.");
        const uuid = profile.session_uuid;
        if (!uuid && launch?.resume_uuid)
            return refuse("This launch expects saved history that is no longer bound. Restore its saved identity before retrying.");
        const pendingStop = () => Boolean(uuid && db.prepare(`SELECT 1 FROM kills WHERE machine=? AND session_uuid=?
      AND (harness=? OR harness IS NULL) AND status IN ('pending','claimed') LIMIT 1`).get(profile.machine, uuid, profile.harness));
        if (pendingStop())
            return refuse("Resident is still stopping. Wait for the stop to complete before retrying.");
        if (uuid && db.prepare(`SELECT 1 FROM launches WHERE machine=? AND harness=? AND resume_uuid=?
      AND status IN ('pending','claimed') LIMIT 1`).get(profile.machine, profile.harness, uuid))
            return refuse("A launch for this saved conversation is already queued or starting.");
        const runtime = options.runtime ?? new TmuxRuntime();
        const fileFor = options.transcriptFile ?? wakeTranscriptFile;
        const processes = options.sessionProcesses ?? sessionProcesses;
        const isIdle = options.savedIdle ?? savedIdle;
        const belongs = options.processInPane ?? processInPane;
        let file: string | null = null;
        let pids: number[] = [];
        if (uuid) {
            if (!UUID.test(uuid))
                return refuse("The saved session UUID is invalid; a replacement conversation will not be created.");
            if (db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(profile.machine, uuid))
                return refuse("The saved session is excluded from Earmark.");
            const sessions = db.prepare(`SELECT s.id,s.cwd FROM sessions s JOIN machines m ON m.id=s.machine_id
        WHERE m.name=? AND s.harness=? AND s.session_uuid=?`).all(profile.machine, profile.harness, uuid) as SavedSession[];
            if (sessions.length !== 1 || sessions[0].cwd !== profile.cwd)
                return refuse("The saved conversation identity or workspace cannot be verified.");
            file = fileFor(profile.harness, uuid);
            if (!file)
                return refuse("The expected saved transcript is missing. Restore it before retrying; no replacement will be created.");
            pids = processes(profile.harness, uuid, file);
        }
        const panes = runtime.panes(true);
        const live = panes.filter(p => !p.dead && uuid && p.session_uuid === uuid && p.harness === profile.harness);
        const owned = panes.filter(p => !p.dead && launch && p.launch_id === launch.id);
        if (owned.some(p => !uuid || p.session_uuid !== uuid || p.harness !== profile.harness))
            return refuse("The existing resident pane has an unknown identity. Bind it or stop it before retrying.");
        if (!uuid && (launch?.status === "launched" || launch?.tmux_target ||
            panes.some(p => p.launch_id === launch?.id && p.session_uuid)))
            return refuse("The previous launch has unbound conversation history. Recover that identity before retrying.");
        if (live.length) {
            if (live.length !== 1 || !launch || launch.status !== "launched" || profile.launch_bind_nonce_hash)
                return refuse("The live resident terminal is not fully bound. Inspect its startup before retrying.");
            const pane = live[0], target = runtime.target(pane.id);
            if (pane.managed === false || pane.launch_id !== launch.id || pane.id !== launch.tmux_pane_id || target !== launch.tmux_target ||
                !runtimeReported(db, profile, target, pane.created_at) ||
                pids.length !== 1 || !belongs(pids[0], pane.pid))
                return refuse("The saved session is running outside one verified owned terminal. Inspect it before retrying.");
            if (!runtime.idle(pane.id, profile.harness) || !isIdle(profile.harness, uuid!, TRANSCRIPT_IDLE_MS))
                return refuse("Resident is busy or its composer contains input. Wait for a completed turn and an empty composer.");
        }
        else if (pids.length) {
            return refuse("The saved session is running elsewhere. No duplicate conversation will be started.");
        }
        return db.transaction(() => {
            const current = store.getProfile();
            if (pairOwnsInputRoute(db))
                return refuse("Selected native pair input changed while Retry was being verified.");
            if (pendingWake(db)?.transport === "native-queue")
                return refuse("Native queued input needs explicit readback and drain. Retry cannot discard it or fall back to terminal input.");
            if (current.enabled !== profile.enabled || current.machine !== profile.machine || current.harness !== profile.harness ||
                current.cwd !== profile.cwd || current.session_uuid !== uuid || current.launch_id !== profile.launch_id ||
                current.launch_bind_nonce_hash !== profile.launch_bind_nonce_hash ||
                current.runtime_wake_uncertain !== profile.runtime_wake_uncertain ||
                current.runtime_last_wake_at !== profile.runtime_last_wake_at ||
                current.runtime_last_wake_request_id !== profile.runtime_last_wake_request_id ||
                inputState() !== initialInputState || pendingStop())
                return refuse("Resident changed while retry was being verified. Inspect its current state and try again.");
            const latestStop = uuid ? db.prepare(`SELECT created_at FROM kills WHERE machine=? AND session_uuid=?
        AND (harness=? OR harness IS NULL) AND status='done' ORDER BY created_at DESC LIMIT 1`)
                .get(profile.machine, uuid, profile.harness) as {
                created_at: string;
            } | undefined : undefined;
            if (latestStop)
                db.prepare("INSERT INTO meta(k,v) VALUES ('resident_resume_ack',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                    .run(new Date(Math.max((options.now ?? Date.now)(), timestampMs(latestStop.created_at), resumeAck(db))).toISOString());
            store.patchProfile({ runtime_wake_uncertain: false, runtime_last_wake_at: null, runtime_last_wake_request_id: null,
                last_error: null, ...(!live.length ? { launch_id: null, launch_bind_nonce_hash: null } : {}) });
            db.prepare("DELETE FROM meta WHERE k=?").run(STEERING_PENDING);
            db.prepare("DELETE FROM meta WHERE k=?").run(STEERING_CANCELLED);
            db.prepare("DELETE FROM meta WHERE k=?").run(GUEST_WAKE_WATERMARK);
            db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
            return { ok: true };
        })();
    }
    catch {
        return refuse("The resident terminal or saved conversation could not be verified. No retry state was changed.");
    }
    finally {
        running.delete(db);
    }
}
function limitScreenClear(screen: string, runtime: TmuxRuntime, pane: string): boolean {
    const rows = screen.split("\n");
    let prompt = rows.length - 1;
    while (prompt >= 0 && !/^\s*[❯›]/.test(rows[prompt]))
        prompt--;
    if (/\[Image|\[Attachment|\[Pasted /i.test(rows.slice(Math.max(0, prompt - 3)).join("\n")))
        return false;
    if (prompt < 0)
        return true;
    if (/^\s*❯\s*\d+\.\s+\S/.test(rows[prompt])) {
        const shown = rows.map(row => row.trim()).filter(Boolean);
        const question = Math.max(shown.lastIndexOf("What do you want to do?"), shown.lastIndexOf("Select login method:"));
        if (question > 0 && limitErrorOnScreen(shown[question - 1])) {
            const choices = shown.slice(question + 1);
            const option = shown[question] === "Select login method:"
                ? /^(?:Claude account with subscription|Anthropic Console account|3rd-party platform)\b/i
                : /^(?:Stop and wait for (?:the )?limit to reset|Switch to (?:extra usage|usage credits)|Add funds)\b/i;
            if (option.test(rows[prompt].replace(/^\s*❯\s*\d+\.\s+/, "")) &&
                choices.filter(row => /^❯/.test(row)).length === 1 &&
                choices.every(row => /^(?:❯\s*)?\d+\.\s+\S|^(?:Enter to confirm|Esc to cancel)/i.test(row)))
                return true;
        }
    }
    const below = rows[prompt + 1] ?? "";
    if (/^\S/.test(below) && limitErrorOnScreen(below)) {
        const [y, mode] = runtime.run(["display-message", "-p", "-t", pane, "#{cursor_y}|#{pane_in_mode}"]).split("|").map(Number);
        return mode === 0 && y > prompt;
    }
    if (!/^[─━]*$/.test(below.trim()))
        return false;
    return rows[prompt].trim().length === 1 || dimTextAfter(runtime.run(["capture-pane", "-e", "-p", "-t", pane]), prompt, 2);
}
export const CLAUDE_TYPED_PROMPT_LIMIT = 780;
export async function runResidentRuntimePass(db: DB, options: ResidentRuntimeOptions): Promise<void> {
    residentPhase("setup");
    const privateCase = options.nativePair?.fixture;
    if (privateCase !== undefined && (!isPairFixtureCapability(privateCase) || !pairFixtureStoresMatch(privateCase.stores, db)))
        throw Error('Isolated pair fixture store mismatch');
    const guard = options.watchdogDemand || options.watchdogReconcileOnly ? watchdogRunning : running;
    if (guard.has(db))
        return;
    const store = new ResidentStore(db);
    const runtime = options.runtime ?? new TmuxRuntime();
    const now = options.now ?? Date.now;
    const nativeNow = options.evidenceNow ?? Date.now;
    let watchdog = options.watchdogDemand;
    const nativeOnly = options.legacyTerminalInput !== true;
    const idleRead = options.savedIdle ?? savedIdle, transcriptRead = options.transcriptFile ?? wakeTranscriptFile;
    const isIdle: typeof savedIdle = (...args) => residentSyncWork("transcript_idle", () => idleRead(...args));
    const fileFor: typeof transcriptFile = (...args) => residentSyncWork("transcript_idle", () => transcriptRead(...args));
    const restartLog = options.restartLog ?? ((line: string) => console.error(line));
    const runningExecutable = (pid: number) => residentSyncWork("executable", () => (options.runningExecutable ?? runningNativeExecutable)(pid));
    const ownerPrompt = (...args: Parameters<typeof residentOwnerPrompt>) => residentSyncWork("dispatch_prompt", () => residentOwnerPrompt(...args));
    const processes = options.sessionProcesses ?? sessionProcesses;
    const belongsToPane = options.processInPane ?? processInPane;
    const draftRecovery = options.draftRecovery ?? residentDraftRecovery;
    const initial = store.getProfile();
    const dispatch: DispatchState = { checked_at: new Date(now()).toISOString(), session_uuid: initial.session_uuid,
        launch_id: initial.launch_id, gate: "identity_check", active: false, pending: 0, newest_request_id: null,
        wake_request_id: initial.runtime_last_wake_request_id, evidence: {} };
    const gate = (value: string, active = false) => { dispatch.gate = value; dispatch.active = active; };
    const patch = (changes: ResidentProfilePatch) => residentSyncWork("writes", () => {
        const current = store.getProfile();
        const changed = Object.fromEntries(Object.entries(changes).filter(([key, value]) => value !== undefined && current[key as keyof ResidentProfile] !== value)) as ResidentProfilePatch;
        if (Object.keys(changed).length)
            store.patchProfile(changed);
    });
    const error = (message: string) => { gate("blocked"); dispatch.evidence.reason = message; patch({ last_error: ERROR_PREFIX + message }); };
    const clearError = () => store.getProfile().last_error?.startsWith(ERROR_PREFIX) ? { last_error: null } : {};
    let sending = false, nativeReconciled = false;
    guard.add(db);
    try {
        residentPhase("binding");
        const profile = store.getProfile();
        const agy = profile.harness === "antigravity";
        const nativeOptions = { ...options, runtime, profile: () => store.getProfile() };
        let activePending;
        try {
            activePending = pendingActiveSteer(db, profile);
        }
        catch {
            gate("native_steer_held", true);
            return;
        }
        if (activePending) {
            const activeReadback = await runActiveSteeringPass(db, store, nativeOptions);
            if (activeReadback.handled) {
                dispatch.evidence.turn = activeReadback.turn ?? 'unknown';
                gate(activeReadback.gate, activeReadback.active);
                return;
            }
        }
        const inputRoute = residentInputState(db);
        if (inputRoute.voice || inputRoute.lifecycle || options.nativePair?.fixture !== undefined || inputRoute.pairPending || inputRoute.pairSelected || inputRoute.pairConflict) {
            const pair = await runResidentNativePairPass(db, nativeOptions);
            if (pair.handled) {
                gate(pair.gate, pair.active);
                if (pair.reason)
                    dispatch.evidence.native_pair_stage = pair.reason;
                return;
            }
        }
        if (profile.machine === options.machine && pendingWake(db)?.transport === "native-queue") {
            const nativeLaunch = profile.launch_id == null ? null : db.prepare("SELECT created_at FROM launches WHERE id=?").get(profile.launch_id) as {
                created_at: string;
            } | undefined;
            if (profile.session_uuid && db.prepare(`SELECT 1 FROM kills WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL)
        AND ${NOT_RECOVERY_KILL} AND (status IN ('pending','claimed') OR (status='done' AND created_at>?)) LIMIT 1`).get(profile.machine, profile.session_uuid, profile.harness, new Date(Math.max(timestampMs(nativeLaunch?.created_at), resumeAck(db))).toISOString()))
                patch({ enabled: false, last_error: ERROR_PREFIX + "Resident was intentionally stopped. Enable it explicitly to resume." });
            nativeReconciled = true;
            const native = await reconcileResidentNativeRuntime(db, nativeOptions);
            if (native.handled) {
                gate(native.gate, native.active);
                return;
            }
        }
        if (!profile.enabled || profile.machine !== options.machine) {
            gate("disabled");
            return;
        }
        if (nativeOnly)
            ensureReliabilitySchema(db, now());
        cancelInvalidGuestRequests(db);
        const watchdogWork = (demand = watchdog, mode: "due" | "outstanding" = "due") => {
            if (!demand)
                return false;
            const current = store.getProfile();
            if (!sameOwner(profile, current))
                return false;
            if (demand.workerResult) {
                return demand.ownerRequestIds.length === 0 && demand.ownerNewest === null && !demand.responseRecovery &&
                    demand.workerId === demand.workerResult.id && workerResultCurrent(db, current, demand.workerResult);
            }
            if (demand.responseRecovery) {
                const refs = demand.ownerRevisions;
                if (!refs || !refs.length || refs.length > 50 || demand.workerId !== null || refs.length !== demand.ownerRequestIds.length ||
                    new Set(refs.map(r => r.id)).size !== refs.length || demand.ownerNewest !== Math.max(...refs.map(r => r.id)) ||
                    refs.some(r => !Number.isSafeInteger(r.id) || r.id < 1 || typeof r.revision !== "string" || !/^[a-f0-9]{64}$/.test(r.revision) || !demand.ownerRequestIds.includes(r.id)))
                    throw Error("Response recovery references are unavailable.");
                try {
                    return refs.map(r => responseRequestPending(db, current, r.id, r.revision, now(), mode)).some(Boolean);
                }
                catch {
                    dispatch.evidence.recovery = "response_state_unknown";
                    throw Error("Response recovery state is unavailable.");
                }
            }
            if (demand.workerId && unreadWorkerResult(db, current, demand.workerId))
                return true;
            return demand.ownerRequestIds.some(id => {
                const request = store.request(id);
                if (!request || request.status !== "pending" || request.guest_access_token_id != null ||
                    !((request.source === "earmark" && request.sender_id === "human") || (request.source === "telegram" && Boolean(profile.telegram_user_id && profile.telegram_chat_id) && request.sender_id === profile.telegram_user_id && request.chat_id === profile.telegram_chat_id)))
                    return false;
                const read = db.prepare("SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?").get(id, profile.session_uuid, residentRequestRevision(request));
                return !read;
            });
        };
        if (!path.isAbsolute(profile.cwd) || !path.isAbsolute(options.agentScript) ||
            /[\r\n\0]/.test(profile.cwd + options.agentScript)) {
            error("Configure an absolute workspace and resident helper path before starting Resident.");
            return;
        }
        if (ignoresPath(db, profile.machine, profile.cwd) || (profile.session_uuid &&
            db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(profile.machine, profile.session_uuid))) {
            error("The resident workspace or saved session is excluded from Earmark.");
            return;
        }
        const launch = profile.launch_id == null ? null : db.prepare("SELECT * FROM launches WHERE id=?").get(profile.launch_id) as Launch | undefined;
        if (profile.launch_id != null && (!launch || launch.machine !== profile.machine || launch.harness !== profile.harness || launch.cwd !== profile.cwd)) {
            error("The saved launch identity is missing or changed. Inspect Resident before retrying.");
            return;
        }
        const stopped = () => Boolean(profile.session_uuid && db.prepare(`SELECT 1 FROM kills
      WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL)
      AND ${NOT_RECOVERY_KILL} AND (status IN ('pending','claimed') OR (status='done' AND created_at>?)) LIMIT 1`)
            .get(profile.machine, profile.session_uuid, profile.harness, new Date(Math.max(timestampMs(launch?.created_at), resumeAck(db))).toISOString()));
        if (recoveryKillPending(db, profile)) {
            gate("recovery_kill_pending");
            return;
        }
        if (stopped()) {
            db.transaction(() => {
                if (!sameOwner(profile, store.getProfile()))
                    return;
                if (launch?.status === "pending")
                    db.prepare(`UPDATE launches SET status='failed',error=?,done_at=?
          WHERE id=? AND status='pending'`).run("Resident was intentionally stopped before launch.", new Date(now()).toISOString(), launch.id);
                patch({ enabled: false, last_error: ERROR_PREFIX + "Resident was intentionally stopped. Enable it explicitly to resume." });
            })();
            return;
        }
        const failedResume = launch?.status === "failed" && profile.session_uuid &&
            launch.resume_uuid === profile.session_uuid && launch.requested_by === "resident:primary";
        if (launch?.status === "failed" && !failedResume) {
            error("The resident launch failed. Inspect its terminal and retry explicitly.");
            return;
        }
        if (launch && ["pending", "claimed"].includes(launch.status)) {
            gate("launch_pending");
            if (now() - Date.parse(launch.created_at) > BIND_TIMEOUT_MS)
                error("The resident launch has not confirmed startup. Inspect it before retrying.");
            return;
        }
        if ((profile.launch_bind_nonce_hash && !failedResume) || (launch && !profile.session_uuid)) {
            gate("binding_pending");
            if (!launch || now() - Date.parse(launch.done_at ?? launch.created_at) > BIND_TIMEOUT_MS)
                error("The resident launch has not bound its saved identity. Inspect it before retrying.");
            return;
        }
        if (failedResume) {
            try {
                alertAssistantLimitOnce(db, profile, launch, now());
            }
            catch (e) {
                console.error(`earmark resident-limit: launch ${launch.id}: alert failed: ${(e as Error)?.message ?? e}`);
            }
            const failedAt = timestampMs(launch.done_at ?? launch.created_at);
            if (!failedAt) {
                error("The failed resume time cannot be verified. Inspect its launch before retrying.");
                return;
            }
            if (now() - failedAt < resumeRetryDelay(db, launch)) {
                error("The resident resume failed. Waiting before retrying the saved conversation.");
                return;
            }
        }
        residentPhase("native_identity");
        const panes = runtime.panes(true);
        let saved: SavedSession | undefined;
        let file: string | null = null;
        let pids: number[] = [];
        if (profile.session_uuid) {
            if (!UUID.test(profile.session_uuid)) {
                error("The saved session UUID is invalid; no replacement conversation was created.");
                return;
            }
            const rows = db.prepare(`SELECT s.id,s.cwd FROM sessions s JOIN machines m ON m.id=s.machine_id
        WHERE m.name=? AND s.harness=? AND s.session_uuid=?`).all(profile.machine, profile.harness, profile.session_uuid) as SavedSession[];
            if (rows.length !== 1 || rows[0].cwd !== profile.cwd) {
                error("The saved conversation identity or workspace cannot be verified; no replacement was created.");
                return;
            }
            saved = rows[0];
            if (failedResume && launch.resume_session_id !== saved.id) {
                error("The failed resume does not match the saved conversation. Inspect its identity before retrying.");
                return;
            }
            file = fileFor(profile.harness, profile.session_uuid);
            if (!file) {
                error("The saved transcript is missing on this device; no replacement conversation was created.");
                return;
            }
            pids = processes(profile.harness, profile.session_uuid, file);
        }
        const live = panes.filter(p => !p.dead && p.harness === profile.harness && p.session_uuid === profile.session_uuid);
        const owned = panes.filter(p => !p.dead && p.launch_id === profile.launch_id);
        if (owned.some(p => p.harness !== profile.harness || p.session_uuid !== profile.session_uuid)) {
            error("The resident pane has a different or unknown session identity. Its input was left alone.");
            return;
        }
        if (failedResume && failedResumeHasLivePane(runtime, launch)) {
            error("The failed resume still has a live or unknown terminal. Inspect it before retrying.");
            return;
        }
        if (!live.length) {
            if (residentHandoverFenced(db, now()) || residentMoveOpen(db)) {
                gate("move_in_progress");
                return;
            }
            const manualRevive = readManualRevive(db);
            let ladderResume = false;
            if (nativeOnly && !options.watchdogReconcileOnly && !watchdog && (recoveryEnabled(db) || manualRevive)) {
                const action = recoveryDecision({ now: now(), alive: false, unread: oldestUnreadOwnerRequest(db, profile), transcriptIdleMs: Infinity, working: false,
                    composerEmpty: false, limitError: false, accountChanged: false, manual: !!manualRevive }, recentRecovery(db));
                if (action?.step === "alert") {
                    const sent = alertOwner(db, profile, `⚠️ Resident isn't recovering: ${action.reason}. Earmark has stopped retrying on its own. Revive it from Operations → Doctor.`, now(), "if_unseen");
                    recordRecovery(db, { at: now(), step: "alert", reason: action.reason, request_id: action.requestId, session_uuid: profile.session_uuid, launch_id: profile.launch_id, message_id: sent.message_id });
                    gate("recovery_alert");
                    return;
                }
                if (action?.step !== "resume") {
                    gate("recovery_waiting");
                    return;
                }
                dispatch.evidence.recovery = action.reason;
                ladderResume = true;
            }
            else if (nativeOnly) {
                error("Resident's bound native terminal is unavailable. Work remains saved for explicit recovery; no native restart or parallel session was queued.");
                gate("native_owner_unavailable");
                return;
            }
            if (options.watchdogReconcileOnly) {
                gate("watchdog_no_native");
                return;
            }
            const goneWake = (() => { try {
                const w = pendingWake(db);
                return Boolean(w && w.sessionUuid === profile.session_uuid && typedWakeTerminalGone(w, panes));
            }
            catch {
                return false;
            } })();
            if (profile.runtime_wake_uncertain && !(ladderResume && goneWake && !pendingSteering(db))) {
                error("The previous resident prompt was not confirmed. Inspect the pane before retrying.");
                return;
            }
            if (pids.length) {
                error("The saved session is running outside its owned resident pane. No duplicate was started.");
                return;
            }
            db.transaction(() => {
                if (pairOwnsInputRoute(db) || !sameOwner(profile, store.getProfile()) || stopped())
                    return;
                if (failedResume && !db.prepare("SELECT 1 FROM launches WHERE id=? AND status='failed'").get(launch.id))
                    return;
                const pending = profile.session_uuid && db.prepare(`SELECT id FROM launches WHERE machine=? AND harness=?
          AND resume_uuid=? AND status IN ('pending','claimed')`).get(profile.machine, profile.harness, profile.session_uuid);
                if (pending) {
                    error("A launch for the saved conversation is already queued. Inspect it before retrying.");
                    return;
                }
                const nonce = randomBytes(32).toString("hex");
                const prompt = "Private resident launch pending.";
                const created = new Date(now()).toISOString();
                const mode = agy ? "auto" : null;
                const info = db.prepare(`INSERT INTO launches
          (machine,harness,cwd,prompt,model,reasoning_effort,requested_by,agent_name,no_prompt,executor_version,resume_session_id,resume_uuid,created_at,launch_mode)
          VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?)`).run(profile.machine, profile.harness, profile.cwd, prompt, profile.model, profile.reasoning_effort, "resident:primary", profile.name, RESIDENT_BIND_EXECUTOR, saved?.id ?? null, profile.session_uuid, created, mode);
                const launchId = Number(info.lastInsertRowid);
                db.prepare("UPDATE launches SET prompt=? WHERE id=?").run(`You are the resident assistant. Read AGENTS.md in this folder, then run node ${quote(options.agentScript)} bind --launch ${launchId} and handle pending requests.`, launchId);
                patch({ launch_id: launchId, launch_bind_nonce_hash: createHash("sha256").update(nonce).digest("hex"), ...clearError() });
                gate("resume_queued");
            })();
            if (dispatch.gate === "resume_queued" && nativeOnly) {
                recordRecovery(db, { at: now(), step: "resume", reason: String(dispatch.evidence.recovery ?? "Resident's session is not running"), request_id: oldestUnreadOwnerRequest(db, profile)?.id ?? null,
                    session_uuid: profile.session_uuid, launch_id: store.getProfile().launch_id });
                clearManualRevive(db);
            }
            return;
        }
        if (!profile.session_uuid || !file || live.length !== 1 || !launch || launch.status !== "launched") {
            error("Resident does not have one confirmed owned terminal. Inspect its saved identity.");
            return;
        }
        const pane = live[0];
        const target = runtime.target(pane.id);
        const validPane = (candidate: Pane) => candidate.managed !== false && candidate.launch_id === launch.id &&
            candidate.id === launch.tmux_pane_id && runtimeReported(db, profile, target, candidate.created_at);
        if (!validPane(pane) || pids.length !== 1 || !belongsToPane(pids[0], pane.pid)) {
            error("The resident terminal/process identity is ambiguous or stale. Its input was left alone.");
            return;
        }
        const activeTurn = options.activeCodexTurn ?? readCodexActiveTurn;
        dispatch.evidence.pane_id = pane.id;
        dispatch.evidence.native_pid = pids[0];
        const identityUnchanged = () => residentSyncWork("dispatch_identity", () => residentIdentityWork("checks", () => {
            if (pairOwnsInputRoute(db))
                return false;
            const current = store.getProfile();
            if (!sameOwner(profile, current) || stopped() || current.telegram_user_id !== profile.telegram_user_id ||
                current.telegram_chat_id !== profile.telegram_chat_id)
                return false;
            const matching = residentIdentityWork("panes", () => runtime.panes(true)).filter(p => !p.dead && p.harness === profile.harness && p.session_uuid === profile.session_uuid);
            if (matching.length !== 1 || matching[0].id !== pane.id || matching[0].pid !== pane.pid ||
                matching[0].launch_id !== pane.launch_id || matching[0].managed === false || residentIdentityWork("target", () => runtime.target(pane.id)) !== target)
                return false;
            if (!runtimeReported(db, profile, target, pane.created_at))
                return false;
            const currentPids = residentIdentityWork("processes", () => processes(profile.harness, profile.session_uuid!, file));
            return currentPids.length === 1 && currentPids[0] === pids[0] && residentIdentityWork("ancestry", () => belongsToPane(currentPids[0], pane.pid)) &&
                residentIdentityWork("transcript", () => fileFor(profile.harness, profile.session_uuid!)) === file && !pairOwnsInputRoute(db);
        }));
        residentPhase("recovery");
        if (profile.harness === "claude-code" && !watchdog && !options.watchdogReconcileOnly) {
            const carried = carryClaudeSwitches(db, profile, () => runningExecutable(pids[0]), now());
            if (carried.length)
                dispatch.evidence.carried = carried.join(",");
            const moved = repinClaudeSwitches(db, profile, () => runningExecutable(pids[0]), now());
            if (moved.length) {
                dispatch.evidence.repinned = moved.join(",");
                announceUpdateRestart(db, profile, runningExecutable(pids[0]), now(), body => alertOwner(db, profile, body, now(), "never"));
            }
        }
        const manualRevive = readManualRevive(db);
        if (agy && nativeOnly && !watchdog && !options.watchdogReconcileOnly && (recoveryEnabled(db) || manualRevive))
            dispatch.evidence.recovery_ladder = "not_supported_antigravity";
        else if (nativeOnly && !watchdog && !options.watchdogReconcileOnly && (recoveryEnabled(db) || manualRevive)) {
            const readRecoveryScreen = () => { try {
                return runtime.screen(pane.id);
            }
            catch {
                return "";
            } };
            const screen = readRecoveryScreen();
            const readClaude = () => {
                try {
                    return profile.harness === "claude-code" ? (options.claudeSteerScreen ?? readClaudeSteerScreen)(runtime, pane.id) : null;
                }
                catch {
                    return undefined;
                }
            };
            const claudeScreen = readClaude();
            const codexStuck = () => { try {
                return codexSteeringComposer(runtime, pane.id, "", true) && activeTurn(file)?.completed === false;
            }
            catch {
                return false;
            } };
            const codex = profile.harness === "codex" ? codexStuck() : false;
            const codexIdle = () => { try {
                const c = readCodexComposer(runtime, pane.id, false);
                return c && !c.hidden ? (c.empty && activeTurn(file)?.completed !== false ? "empty" : "draft") : "unknown";
            }
            catch {
                return "unknown";
            } };
            const codexComposer = profile.harness === "codex" && !codex ? codexIdle() : null;
            const started = (options.processStartedAt ?? defaultProcessStartedAt)(pids[0]);
            const limitError = limitErrorOnScreen(screen), accountChanged = accountChangedAfter(db, profile.machine, profile.harness, started);
            const switchClear = (plain: string, claude: typeof claudeScreen) => {
                if (claude === undefined)
                    return false;
                if (claude)
                    return claude.composer === "empty";
                try {
                    if (profile.harness === "codex") {
                        const c = readCodexComposer(runtime, pane.id, true);
                        if (c)
                            return c.empty && !c.hidden;
                    }
                    return limitScreenClear(plain, runtime, pane.id);
                }
                catch {
                    return false;
                }
            };
            const composerEmpty = limitError && accountChanged && !manualRevive ? switchClear(screen, claudeScreen) :
                profile.harness === "claude-code" ? claudeScreen?.composer === "empty" : codex || codexComposer === "empty";
            const action = recoveryDecision({ now: now(), alive: true, unread: oldestUnreadOwnerRequest(db, profile),
                transcriptIdleMs: (options.transcriptAge ?? transcriptAgeMs)(file),
                working: profile.harness === "claude-code" ? claudeScreen?.working === true : codex,
                composerEmpty,
                composerUnknown: profile.harness === "claude-code" ? claudeScreen == null : codexComposer === "unknown",
                limitError, backgroundWork: backgroundWorkOnScreen(screen), accountChanged,
                manual: !!manualRevive }, recentRecovery(db));
            const log = (step: "interrupt" | "kill" | "alert", reason: string, message_id: number | null = null) => recordRecovery(db, { at: now(), step, reason, request_id: action?.requestId ?? null,
                session_uuid: profile.session_uuid, launch_id: launch.id, message_id });
            if (action?.step === "interrupt") {
                const again = readClaude();
                const stillStuck = profile.harness === "claude-code" ? again?.working === true && again.composer === "empty" : codexStuck();
                const key = INTERRUPT_KEY[profile.harness];
                if (!key || !identityUnchanged() || !stillStuck) {
                    gate("recovery_changed");
                    return;
                }
                log("interrupt", action.reason);
                runtime.run(["send-keys", "-t", pane.id, key]);
                gate("recovery_interrupt", true);
                return;
            }
            if (action?.step === "kill") {
                if (!identityUnchanged()) {
                    gate("recovery_changed");
                    return;
                }
                if (action.accountSwitch) {
                    const fresh = readRecoveryScreen();
                    if (!limitErrorOnScreen(fresh) || !switchClear(fresh, readClaude())) {
                        gate("recovery_changed");
                        return;
                    }
                }
                if (action.idle) {
                    const again = readClaude();
                    const stillIdle = profile.harness === "claude-code" ? again?.working === false && again.composer === "empty" : !codexStuck() && codexIdle() === "empty";
                    if (!stillIdle) {
                        gate("recovery_changed");
                        return;
                    }
                }
                db.transaction(() => {
                    db.prepare("INSERT INTO kills(machine,session_uuid,harness,tmux_target,cwd,requested_by) VALUES (?,?,?,?,?,?)")
                        .run(profile.machine, profile.session_uuid, profile.harness, target, profile.cwd, RECOVERY_KILLER);
                    log("kill", action.reason);
                })();
                gate("recovery_kill");
                return;
            }
            if (action?.step === "alert") {
                const sent = alertOwner(db, profile, `⚠️ Resident isn't picking up your message: ${action.reason}. Earmark has stopped retrying on its own. Revive it from Operations → Doctor.`, now());
                log("alert", action.reason, sent.message_id);
            }
            if (!action && !manualRevive && recoveryEnabled(db) && profile.harness === "claude-code") {
                const running = runningExecutable(pids[0]);
                const installed = (options.installedExecutable ?? installedClaudeExecutable)(now());
                noteClaudeImages(db, running, installed, now());
                const update = updateRestartDecision(db, profile, { running, installed, idle: claudeScreen?.working === false && claudeScreen.composer === "empty",
                    quietMs: (options.transcriptAge ?? transcriptAgeMs)(file), unsettled: () => unsettledResidentSummary(db, store, profile, now()),
                    background: backgroundWorkOnScreen(screen), now: now(), log: recentRecovery(db) });
                noteRestartHold(db, "update", update?.action === "held" && installed ? { ...update.hold, installed_sha256: installed.sha256 } : null, now(), restartLog);
                if (update?.action === "held") {
                    dispatch.evidence.update = "held";
                    dispatch.evidence.update_held_by = update.hold.reason;
                }
                if (update?.action === "restart" && installed && running) {
                    const again = (() => { try {
                        return (options.claudeSteerScreen ?? readClaudeSteerScreen)(runtime, pane.id);
                    }
                    catch {
                        return null;
                    } })();
                    if (!identityUnchanged() || !(again?.working === false && again.composer === "empty")) {
                        gate("recovery_changed");
                        return;
                    }
                    const reason = `Claude Code ${versionOf(installed)} is installed: restarting to load it while Resident is idle`;
                    db.transaction(() => {
                        db.prepare("INSERT INTO kills(machine,session_uuid,harness,tmux_target,cwd,requested_by) VALUES (?,?,?,?,?,?)")
                            .run(profile.machine, profile.session_uuid, profile.harness, target, profile.cwd, RECOVERY_KILLER);
                        log("kill", reason);
                        writeUpdateState(db, { installed: versionOf(installed), installed_sha256: installed.sha256, running: versionOf(running), running_sha256: running.sha256, state: "restarting", at: now() });
                    })();
                    gate("recovery_update_restart");
                    return;
                }
            }
            const idleRestart = readIdleRestart(db);
            if (!idleRestart)
                noteRestartHold(db, "idle", null, now(), restartLog);
            if (!action && !manualRevive && idleRestart) {
                const idleNow = () => profile.harness === "claude-code"
                    ? (() => { try {
                        const s = (options.claudeSteerScreen ?? readClaudeSteerScreen)(runtime, pane.id);
                        return s?.working === false && s.composer === "empty";
                    }
                    catch {
                        return false;
                    } })()
                    : codexIdle() === "empty";
                const hold: RestartHold | null = readUpdateState(db)?.state === "restarting" ? { reason: "update_in_progress" } : restartGuardHold({
                    idle: profile.harness === "claude-code" ? claudeScreen?.working === false && claudeScreen.composer === "empty" : codexComposer === "empty",
                    quietMs: (options.transcriptAge ?? transcriptAgeMs)(file), unsettled: () => unsettledResidentSummary(db, store, profile, now()),
                    background: backgroundWorkOnScreen(screen), now: now(), last: recentRecovery(db)[0]
                });
                const ready = hold === null;
                noteRestartHold(db, "idle", hold && { ...hold, request_id: idleRestart.id }, now(), restartLog);
                dispatch.evidence.idle_restart = ready ? "stopping" : "waiting";
                if (hold)
                    dispatch.evidence.idle_restart_held_by = hold.reason;
                if (ready) {
                    if (!identityUnchanged() || !idleNow()) {
                        gate("recovery_changed");
                        return;
                    }
                    db.transaction(() => {
                        db.prepare("INSERT INTO kills(machine,session_uuid,harness,tmux_target,cwd,requested_by) VALUES (?,?,?,?,?,?)")
                            .run(profile.machine, profile.session_uuid, profile.harness, target, profile.cwd, RECOVERY_KILLER);
                        log("kill", `Restarting while idle: ${idleRestart.reason}`);
                        clearIdleRestart(db);
                    })();
                    gate("recovery_idle_restart");
                    return;
                }
            }
        }
        residentPhase("pending_intents");
        {
            const w = pendingWake(db);
            if (w && w.launchId < launch.id && w.sessionUuid === profile.session_uuid && typedWakeTerminalGone(w, runtime.panes(true)) && !pendingSteering(db)) {
                db.transaction(() => {
                    if (pendingWake(db)?.id !== w.id)
                        return;
                    db.prepare("DELETE FROM meta WHERE k=? AND json_extract(v,'$.id')=?").run(WAKE_PENDING, w.id);
                    patch({ runtime_wake_uncertain: false, ...clearError() });
                    gate("stale_wake_retired");
                })();
                return;
            }
        }
        if (!profile.runtime_wake_uncertain && pendingWake(db)) {
            error("A durable wake intent exists without its uncertainty flag. Inspect its acknowledgement before composer recovery.");
            gate("wake_intent_inconsistent");
            return;
        }
        if (profile.harness === "codex" && !pendingWake(db) && !pendingSteering(db) && draftRecovery.pending(pane.id, profile.session_uuid)) {
            if (nativeOnly) {
                error("An earlier terminal draft-preservation intent is held for explicit reconciliation; native dispatch will not send keys.");
                gate("legacy_draft_held");
                return;
            }
            const stat = fs.statSync(file);
            const recoveryIdentity = { machine: profile.machine, harness: profile.harness, session_uuid: profile.session_uuid,
                launch_id: launch.id, native_pid: pids[0], pane_pid: pane.pid, transcript_dev: stat.dev, transcript_ino: stat.ino, transcript_bytes: stat.size };
            const same = () => {
                const current = fs.statSync(file);
                return identityUnchanged() && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) &&
                    current.dev === stat.dev && current.ino === stat.ino && current.size === stat.size && !pendingWake(db) && !pendingSteering(db);
            };
            if (!await draftRecovery.clearStale(runtime, pane.id, recoveryIdentity, same, options.sleep)) {
                error("Native draft preservation is awaiting confirmation. No new input was submitted; inspect the recovery reason before clearing or retrying.");
                gate("draft_recovery_pending");
                dispatch.evidence.recovery = draftRecovery.reason;
                return;
            }
        }
        const readScreen = () => { try {
            return (options.claudeSteerScreen ?? readClaudeSteerScreen)(runtime, pane.id);
        }
        catch {
            return null;
        } };
        const residueLog = options.residueLog ?? ((line: string) => console.error(line));
        const residueDecision = (wake: PendingWake | undefined, decision: string) => {
            const key = wake?.id ?? "no-wake", line = `earmark resident-residue: retire wake ${wake?.id ?? "(none recorded)"} pane ${pane.id}: ${decision}`;
            if (residueDecisions.get(key) === line)
                return;
            if (residueDecisions.size > 200)
                residueDecisions.clear();
            residueDecisions.set(key, line);
            residueLog(line);
        };
        const strandDirectory = options.strandDirectory ?? (options.captureDirectory ? path.join(options.captureDirectory, "strands")
            : path.join(EARMARK_DIR, "resident-strands"));
        const clearOwnResidue = async (wake: PendingWake, step: string, same: () => boolean): Promise<StrandOutcome> => {
            const screenEmpty = profile.harness === "codex" ? () => runtime.idle(pane.id, profile.harness)
                : () => { const s = readScreen(); return s?.working === false && s.composer === "empty" && runtime.idle(pane.id, profile.harness); };
            let outcome: StrandOutcome, keptWhy = "";
            try {
                outcome = await recoverStrandedWake(runtime, pane, { wakeId: "resident:" + wake.id, prompt: wake.prompt, since: new Date(wake.createdAt).toISOString(),
                    source: "resident", transcript: { offset: wake.checkpoint.offset, inode: wake.checkpoint.ino, device: wake.checkpoint.dev } }, { transcript: file!, same, directory: strandDirectory, sleep: options.sleep, now, empty: screenEmpty, why: r => { keptWhy = r; } });
            }
            catch (e) {
                outcome = "failed";
                residueLog(`earmark resident-residue: ${step} wake ${wake.id} pane ${pane.id}: error ${(e as Error)?.message ?? e}`);
            }
            dispatch.evidence.residue = outcome;
            dispatch.evidence.residue_step = step;
            const why = { recovered: "own text removed and an empty composer read back",
                kept: "the composer is not provably exactly this wake (other text, extra characters, unreadable, non-ASCII, submitted since, or changed while read); nothing typed",
                claimed: "this wake's text was already cleared once; never twice",
                failed: "backspaces sent but no empty composer read back within 5 s" }[outcome];
            const line = `earmark resident-residue: ${step} wake ${wake.id} pane ${pane.id} ${wake.prompt.length} chars: ${outcome}: ${why}${outcome === "kept" && keptWhy ? `; check: ${keptWhy}` : ""}`;
            if (residueDecisions.get(wake.id) !== line) {
                if (residueDecisions.size > 200)
                    residueDecisions.clear();
                residueDecisions.set(wake.id, line);
                residueLog(line);
            }
            return outcome;
        };
        const retireInput = async (prompt: string, current: () => boolean, finish: () => void, wake?: PendingWake) => {
            const turn = profile.harness === "codex" ? activeTurn(file!) : null;
            gate("retired_input_pending", turn?.completed === false);
            if (profile.harness === "claude-code") {
                const screen = readScreen();
                if (screen?.working)
                    return;
                const retirable = () => identityUnchanged() && current() && runtime.idle(pane.id, profile.harness) && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS);
                if (retirable()) {
                    finish();
                    return;
                }
                if (screen?.composer === "empty")
                    return;
                if (wake && prompt === wake.prompt && screen?.working === false) {
                    const outcome = await clearOwnResidue(wake, "retire", () => identityUnchanged() && current() &&
                        isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) && readScreen()?.working === false);
                    if (outcome === "recovered" && retirable()) {
                        finish();
                        dispatch.evidence.recovery = "own_residue_cleared";
                        return;
                    }
                }
                error("An unsent Earmark wake may still be in Resident's composer. Nothing more is typed or entered until it is cleared in Resident's pane.");
                return;
            }
            if (agy) {
                if (identityUnchanged() && current() && runtime.idle(pane.id, profile.harness) && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS)) {
                    finish();
                    return;
                }
                if (!isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS))
                    return;
                error("An unsent Earmark wake may still be in Resident's Antigravity composer. Earmark never clears agy input; nothing more is typed or entered until it is cleared in Resident's pane.");
                return;
            }
            if (profile.harness !== "codex")
                return;
            const stat = fs.statSync(file!);
            const recoveryIdentity = { machine: profile.machine, harness: profile.harness, session_uuid: profile.session_uuid,
                launch_id: launch.id, native_pid: pids[0], pane_pid: pane.pid, transcript_dev: stat.dev,
                transcript_ino: stat.ino, transcript_bytes: stat.size };
            const same = () => {
                const latest = fs.statSync(file!);
                return identityUnchanged() && current() && activeTurn(file!)?.completed !== false &&
                    isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) &&
                    latest.dev === stat.dev && latest.ino === stat.ino && latest.size === stat.size;
            };
            if (!same()) {
                residueDecision(wake, "waiting: the terminal, turn or transcript changed, or Resident is not idle; nothing typed");
                return;
            }
            const recovering = draftRecovery.pending(pane.id, profile.session_uuid!);
            if (!recovering) {
                const composer = readCodexComposer(runtime, pane.id);
                const ownSplit = !!composer && !composer.attachment && composer.hidden && nativeOnly && !!wake && prompt === wake.prompt;
                if (!composer || composer.attachment || (composer.hidden && !ownSplit)) {
                    residueDecision(wake, `held: ${!composer ? "the Codex composer is unreadable or unsettled" : composer.attachment ? "an attachment is in the composer"
                        : !nativeOnly ? "a hidden paste in legacy terminal-input mode" : !wake || prompt !== wake.prompt ? "a hidden paste and no own wake text to compare it with" : "a hidden paste"}; nothing typed`);
                    dispatch.evidence.recovery = "retired_input_export_unavailable";
                    return;
                }
                if (composer.empty) {
                    if (same()) {
                        residueDecision(wake, "retired: the composer is empty; nothing typed");
                        finish();
                    }
                    else
                        residueDecision(wake, "waiting: the composer is empty but the terminal or transcript changed while read");
                    return;
                }
                if (nativeOnly) {
                    if (wake && prompt === wake.prompt) {
                        const outcome = await clearOwnResidue(wake, "retire", same);
                        if (outcome === "recovered" && same() && runtime.idle(pane.id, profile.harness)) {
                            finish();
                            dispatch.evidence.recovery = "own_residue_cleared";
                            return;
                        }
                        if (outcome === "recovered")
                            residueDecision(wake, "held: our text was removed but the terminal changed or the composer is not idle; nothing more typed");
                    }
                    else
                        residueDecision(wake, `held: ${wake ? "the retired input is not this wake's text" : "no own wake text recorded"}; nothing typed`);
                    dispatch.evidence.recovery = "legacy_residue_held";
                    error("An unsent Earmark wake may still be in Resident's Codex composer. Nothing more is typed or entered until it is cleared in Resident's pane.");
                    return;
                }
                if (!runtime.composerContains(pane.id, prompt)) {
                    dispatch.evidence.recovery = "retired_input_changed";
                    return;
                }
            }
            const preserved = await draftRecovery.clearStale(runtime, pane.id, recoveryIdentity, same, options.sleep);
            dispatch.evidence.recovery = draftRecovery.reason;
            if (preserved && same() && runtime.idle(pane.id, profile.harness))
                finish();
        };
        if (profile.runtime_wake_uncertain) {
            gate("wake_ack_pending");
            const intent = pendingWake(db);
            const finishWake = () => {
                if (!identityUnchanged() || pendingWake(db)?.id !== intent?.id)
                    return;
                db.transaction(() => {
                    patch({ runtime_wake_uncertain: false, ...clearError() });
                    db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
                    gate("wake_confirmed", true);
                })();
            };
            if (!intent) {
                if (legacyWakeAccepted(file, profile.harness, RESIDENT_WAKE_PROMPT, profile.runtime_last_wake_at))
                    finishWake();
                else
                    error("The previous resident prompt was not confirmed. Inspect the pane before retrying.");
                return;
            }
            const watermark = store.getProfile().runtime_last_wake_request_id;
            const original = intent.sessionUuid === profile.session_uuid && intent.launchId === launch.id &&
                intent.paneId === pane.id && intent.panePid === pane.pid && intent.nativePid === pids[0] &&
                intent.target === target && intent.checkpoint.file === file && (intent.requestId === watermark ||
                (profile.harness === "claude-code" && claudeHookAdvancedWake(db, profile.session_uuid, intent.createdAt, intent.requestId, watermark)));
            if (!original || !identityUnchanged()) {
                error("The previous wake identity changed. Its input was left alone.");
                return;
            }
            const observeWake = () => {
                const latest = pendingWake(db);
                if (!latest || latest.id !== intent.id)
                    return "unavailable";
                intent.phase = latest.phase;
                intent.recoveries = Math.max(intent.recoveries, latest.recoveries);
                const result = observeSteering(intent.checkpoint, intent.prompt, profile.harness);
                intent.checkpoint = result.checkpoint;
                saveWake(db, intent);
                return result.status;
            };
            if (observeWake() === "accepted") {
                finishWake();
                return;
            }
            const intentPrompt = agy ? withoutAntigravityInbox(intent.prompt) : intent.prompt;
            const stillPending = () => intent.watchdog ? watchdogWork(intent.watchdog, "outstanding") : Boolean(db.prepare("SELECT 1 FROM resident_requests WHERE status='pending' AND id<=? LIMIT 1")
                .get(intent.newestRequestId));
            if (!stillPending() || !residentOwnerPromptCurrent(db, intentPrompt)) {
                await retireInput(intent.prompt, () => pendingWake(db)?.id === intent.id &&
                    (!stillPending() || !residentOwnerPromptCurrent(db, intentPrompt)), () => {
                    db.transaction(() => {
                        if (pendingWake(db)?.id !== intent.id)
                            return;
                        db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
                        patch({ runtime_wake_uncertain: false, ...clearError() });
                        gate("wake_retired");
                    })();
                }, intent);
                return;
            }
            if (intent.watchdog?.responseRecovery && !watchdogWork(intent.watchdog)) {
                gate("response_progress_observed");
                return;
            }
            if (agy && intent.phase === "pasting" && intent.recoveries === 0 && now() - intent.createdAt >= WAKE_COOLDOWN_MS &&
                runtime.idle(pane.id, profile.harness)) {
                await retireInput(intent.prompt, () => pendingWake(db)?.id === intent.id && pendingWake(db)?.phase === "pasting", () => {
                    db.transaction(() => {
                        if (pendingWake(db)?.id !== intent.id)
                            return;
                        db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
                        patch({ runtime_wake_uncertain: false, ...clearError() });
                        gate("wake_retired");
                    })();
                });
                return;
            }
            if (nativeOnly && profile.harness === "codex" && now() - (intent.enteredAt ?? intent.createdAt) >= WAKE_COOLDOWN_MS) {
                await retireInput(intent.prompt, () => pendingWake(db)?.id === intent.id, () => {
                    db.transaction(() => {
                        if (pendingWake(db)?.id !== intent.id)
                            return;
                        db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
                        patch({ runtime_wake_uncertain: false, ...clearError() });
                        gate("wake_retired");
                    })();
                }, intent);
                return;
            }
            if (nativeOnly && profile.harness === "claude-code" && intent.phase === "pasting" && intent.recoveries === 0 &&
                now() - intent.createdAt >= WAKE_COOLDOWN_MS) {
                const screen = (() => { try {
                    return (options.claudeSteerScreen ?? readClaudeSteerScreen)(runtime, pane.id);
                }
                catch {
                    return null;
                } })();
                const guards = () => identityUnchanged() && pendingWake(db)?.id === intent.id && pendingWake(db)?.phase === "pasting" &&
                    pendingWake(db)?.recoveries === 0 && stillPending() && residentOwnerPromptCurrent(db, intent.prompt) &&
                    isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) && !pairOwnsInputRoute(db);
                if (screen && screen.working === false && guards() &&
                    (() => { try {
                        return runtime.composerState(pane.id, intent.prompt) === "complete";
                    }
                    catch {
                        return false;
                    } })() && guards()) {
                    const claimed = db.transaction(() => !guards() ? 0 : db.prepare(`UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=?
            AND json_extract(v,'$.phase')='pasting' AND json_extract(v,'$.recoveries')=0`)
                        .run(JSON.stringify({ ...intent, recoveries: 1, phase: "entering", enteredAt: now() }), WAKE_PENDING, intent.id).changes)();
                    if (!claimed)
                        return;
                    intent.recoveries = 1;
                    intent.phase = "entering";
                    intent.enteredAt = now();
                    runtime.run(["send-keys", "-t", pane.id, "Enter"]);
                    intent.phase = "awaiting_ack";
                    saveWake(db, intent);
                    dispatch.evidence.recovery = "unsent_own_wake_entered";
                    gate("wake_ack_pending");
                    if (observeWake() === "accepted")
                        finishWake();
                    return;
                }
                if (screen && screen.working === false && screen.composer === "empty") {
                    await retireInput(intent.prompt, () => pendingWake(db)?.id === intent.id && pendingWake(db)?.phase === "pasting", () => {
                        db.transaction(() => {
                            if (pendingWake(db)?.id !== intent.id)
                                return;
                            db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
                            patch({ runtime_wake_uncertain: false, ...clearError() });
                            gate("wake_retired");
                        })();
                    });
                    return;
                }
            }
            if (nativeOnly && profile.harness === "claude-code" && !intent.resubmitted && !(intent.phase === "pasting" && intent.recoveries === 0) &&
                now() - (intent.enteredAt ?? intent.createdAt) >= WAKE_COOLDOWN_MS) {
                const screen = readScreen();
                const guards = () => identityUnchanged() && pendingWake(db)?.id === intent.id && !pendingWake(db)?.resubmitted &&
                    stillPending() && residentOwnerPromptCurrent(db, intent.prompt) && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) &&
                    !pairOwnsInputRoute(db) && !pendingSteering(db) && !claudeHookRewakeRecent(db, profile.session_uuid!, now());
                if (screen?.working === false && screen.composer !== "empty" && guards()) {
                    const outcome = await clearOwnResidue(intent, "resubmit", () => guards() && readScreen()?.working === false);
                    if (outcome === "recovered") {
                        const claimed = db.transaction(() => !guards() ? 0 : db.prepare(`UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=?
              AND json_extract(v,'$.resubmitted') IS NULL`).run(JSON.stringify({ ...intent, recoveries: 1, resubmitted: true, phase: "pasting" }), WAKE_PENDING, intent.id).changes)();
                        if (!claimed) {
                            residueLog(`earmark resident-residue: resubmit wake ${intent.id}: cleared, not retyped: the work or identity changed`);
                            error("Earmark cleared its own unsent wake from Resident's composer; the work changed before it was typed again. Nothing more was typed.");
                            return;
                        }
                        intent.recoveries = 1;
                        intent.resubmitted = true;
                        intent.phase = "pasting";
                        const retyping = () => identityUnchanged() && pendingWake(db)?.id === intent.id && pendingWake(db)?.resubmitted === true &&
                            stillPending() && residentOwnerPromptCurrent(db, intent.prompt) && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) &&
                            !pairOwnsInputRoute(db) && !pendingSteering(db) && readScreen()?.working !== true;
                        const result = await submitHeartbeat(runtime, pane.id, intent.prompt, { unchanged: retyping,
                            accepted: (options.watchSubmission ?? watchSubmission)(file, profile.harness, intent.prompt, nativeNow()), sleep: options.sleep,
                            beforeEnter: () => {
                                const current = pendingWake(db);
                                if (!identityUnchanged() || current?.id !== intent.id || current.phase !== "pasting" || !current.resubmitted ||
                                    !stillPending() || !residentOwnerPromptCurrent(db, intent.prompt) || pairOwnsInputRoute(db))
                                    return false;
                                intent.phase = "entering";
                                intent.enteredAt = now();
                                saveWake(db, intent);
                                return true;
                            },
                            afterEnter: () => { intent.phase = "awaiting_ack"; saveWake(db, intent); } });
                        residueLog(`earmark resident-residue: resubmit wake ${intent.id} pane ${pane.id}: ${result}`);
                        dispatch.evidence.recovery = "own_residue_resubmitted_" + result;
                        if (result === "submitted" || observeWake() === "accepted") {
                            finishWake();
                            return;
                        }
                        error("Earmark cleared its own unsent wake from Resident's composer and typed it once more, but the submission was not confirmed (" + result +
                            "). Nothing more is typed or entered until Resident's pane is checked.");
                        return;
                    }
                }
            }
            const recoverable = () => identityUnchanged() && residentOwnerPromptCurrent(db, intent.prompt) && stillPending() && pendingWake(db)?.id === intent.id &&
                intent.recoveries === 0 && pendingWake(db)?.recoveries === 0 &&
                isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) && unchangedWakeTranscript(intent.checkpoint) &&
                runtime.composerContains(pane.id, intent.prompt) && !pairOwnsInputRoute(db);
            if (!nativeOnly && !agy && !intent.recoveries && now() - intent.createdAt >= WAKE_COOLDOWN_MS && recoverable()) {
                const screen = runtime.screen(pane.id);
                await (options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(800);
                if (observeWake() === "accepted") {
                    finishWake();
                    return;
                }
                if (screen === runtime.screen(pane.id) && recoverable()) {
                    intent.recoveries = 1;
                    intent.phase = "entering";
                    const claimed = db.transaction(() => pairOwnsInputRoute(db) ? 0 : db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=? AND json_extract(v,'$.recoveries')=0")
                        .run(JSON.stringify(intent), WAKE_PENDING, intent.id).changes)();
                    if (!claimed || pairOwnsInputRoute(db))
                        return;
                    runtime.run(["send-keys", "-t", pane.id, "Enter"]);
                    intent.phase = "awaiting_ack";
                    saveWake(db, intent);
                    if (observeWake() === "accepted") {
                        finishWake();
                        return;
                    }
                }
            }
            error("The previous resident prompt was not confirmed. Inspect the pane before retrying.");
            return;
        }
        const discardSteering = (intent: PendingSteering) => db.prepare("DELETE FROM meta WHERE k=? AND json_extract(v,'$.id')=?")
            .run(STEERING_PENDING, intent.id);
        const observe = (intent: PendingSteering) => {
            if (intent.sessionUuid !== profile.session_uuid || store.getProfile().session_uuid !== intent.sessionUuid || intent.checkpoint.file !== file)
                return "unavailable" as const;
            const result = observeSteering(intent.checkpoint, intent.prompt);
            if (result.status === "accepted") {
                db.transaction(() => {
                    if (pendingSteering(db)?.id !== intent.id)
                        return;
                    patch({ runtime_last_wake_request_id: Math.max(store.getProfile().runtime_last_wake_request_id ?? 0, intent.requestId), ...clearError() });
                    discardSteering(intent);
                    gate("steering_confirmed", true);
                })();
                return "accepted" as const;
            }
            const latest = pendingSteering(db);
            if (!latest || latest.id !== intent.id)
                return "unavailable" as const;
            intent.phase = latest.phase;
            intent.recoveries = Math.max(intent.recoveries ?? 0, latest.recoveries ?? 0);
            intent.checkpoint = result.checkpoint;
            db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=? AND json_extract(v,'$.phase')=?")
                .run(JSON.stringify(intent), STEERING_PENDING, intent.id, intent.phase);
            return result.status;
        };
        const deliverSteering = async (intent: PendingSteering, resumeDraft = false) => {
            gate("steering_submission");
            const outcome = await submitResidentSteering(runtime, pane.id, intent.prompt, {
                unchanged: () => identityUnchanged() && residentOwnerPromptCurrent(db, intent.prompt),
                mode: () => {
                    const currentTurn = activeTurn(file!);
                    if (currentTurn?.completed)
                        return "idle";
                    return currentTurn?.key === intent.turn.key ? "working" : null;
                },
                beforeEnter: () => {
                    if (!identityUnchanged() || !residentOwnerPromptCurrent(db, intent.prompt))
                        return false;
                    const currentTurn = activeTurn(file!);
                    if (!currentTurn || (!currentTurn.completed && currentTurn.key !== intent.turn.key))
                        return false;
                    const entering = { ...intent, phase: "entering" as const };
                    const changed = db.transaction(() => pairOwnsInputRoute(db) ? 0 : db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=? AND json_extract(v,'$.phase')='pasting'")
                        .run(JSON.stringify(entering), STEERING_PENDING, intent.id).changes)();
                    if (changed)
                        intent.phase = "entering";
                    return changed > 0 && !pairOwnsInputRoute(db);
                },
                afterEnter: () => {
                    intent.phase = "awaiting_ack";
                    db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=? AND json_extract(v,'$.phase')='entering'")
                        .run(JSON.stringify(intent), STEERING_PENDING, intent.id);
                },
                resumeDraft, allowIdleStart: true, sleep: options.sleep,
            });
            if (pairOwnsInputRoute(db)) {
                gate("native_pair_input_conflict");
                return;
            }
            if (outcome === "not_sent") {
                gate("steering_changed");
                discardSteering(intent);
                patch(clearError());
            }
            else {
                const observation = observe(intent);
                if (observation === "unavailable")
                    error("Steering acknowledgement is unavailable because the transcript changed. Inspect Resident before using Retry.");
                else if (outcome === "draft_pending" && observation !== "accepted")
                    error("Resident's steering draft could not be verified. Leave any typed text untouched; clear or finish the draft before retrying.");
                else
                    patch(clearError());
            }
        };
        const steerScreen = (site: ResidentTmuxRead, expected?: string) => residentSyncWork("dispatch_tmux", () => residentTmuxRead(site, () => { try {
            return (options.claudeSteerScreen ?? readClaudeSteerScreen)(runtime, pane.id, expected);
        }
        catch {
            return null;
        } }));
        const steerWait = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
        const steerHeld = "A follow-up typed into Resident's running turn is unconfirmed. It was not resent; inspect Resident's terminal.";
        const finishClaudeSteer = (intent: PendingSteering, state: ClaudeSteerState, gateName: string, active = false) => db.transaction(() => {
            if (pendingSteering(db)?.id !== intent.id)
                return;
            db.prepare("DELETE FROM meta WHERE k=? AND json_extract(v,'$.id')=?").run(STEERING_PENDING, intent.id);
            recordClaudeSteer(db, intent.id, state, now());
            gate(gateName, active);
        })();
        const reconcileClaudeSteer = (intent: PendingSteering) => {
            if (claudeSteerSubmitting.has(intent.id)) {
                gate("steering_submission", true);
                return;
            }
            gate("steering_ack_pending", true);
            if (intent.sessionUuid !== profile.session_uuid || intent.launchId !== launch.id || intent.paneId !== pane.id || intent.panePid !== pane.pid ||
                intent.nativePid !== pids[0] || intent.target !== target || intent.checkpoint.file !== file || !identityUnchanged()) {
                error(steerHeld);
                gate("claude_steer_held");
                return;
            }
            const seen = observeClaudeSteer(intent.checkpoint, intent.prompt, intent.queuedAt !== undefined);
            if (seen.status === "observed") {
                finishClaudeSteer(intent, "observed", "steering_confirmed", true);
                patch(clearError());
                return;
            }
            if (seen.status === "withdrawn") {
                finishClaudeSteer(intent, "withdrawn", "steer_withdrawn");
                patch(clearError());
                return;
            }
            if (seen.status === "unavailable") {
                error(steerHeld);
                gate("claude_steer_held");
                return;
            }
            const next: PendingSteering = { ...intent, checkpoint: seen.checkpoint,
                ...(seen.status === "queued" && intent.queuedAt === undefined ? { queuedAt: seen.at ?? now() } : {}) };
            if (JSON.stringify(next) !== JSON.stringify(intent))
                db.transaction(() => {
                    if (!db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=?").run(JSON.stringify(next), STEERING_PENDING, intent.id).changes)
                        return;
                    if (next.queuedAt !== undefined && intent.queuedAt === undefined)
                        recordClaudeSteer(db, intent.id, "queued", now());
                })();
            const stillPending = (intent.requestIds ?? [intent.requestId]).some(id => store.request(id)?.status === "pending");
            if (intent.phase === "pasting") {
                if (steerScreen("steer_reconcile_empty")?.composer === "empty") {
                    finishClaudeSteer(intent, "not_sent", "steering_changed");
                    patch(clearError());
                    return;
                }
                error("A follow-up was typed into Resident's terminal but not sent. Leave it or clear it; it will not be retyped.");
                gate("claude_steer_held");
                return;
            }
            if (steerScreen("steer_reconcile_running")?.working) {
                patch(clearError());
                return;
            }
            if (!stillPending) {
                finishClaudeSteer(intent, "retired", "steering_retired");
                patch(clearError());
                return;
            }
            if (now() - (intent.createdAt ?? 0) < 30000 || !isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS))
                return;
            if (store.getProfile().last_error !== ERROR_PREFIX + steerHeld)
                recordClaudeSteer(db, intent.id, "held", now());
            error(steerHeld);
            gate("claude_steer_held");
        };
        const claudeSteering = profile.harness === "claude-code" ? pendingSteering(db) : null;
        if (claudeSteering?.transport === "claude-steer") {
            reconcileClaudeSteer(claudeSteering);
            return;
        }
        const waitingSteer = pendingSteering(db);
        if (waitingSteer) {
            gate("steering_ack_pending");
            const observation = observe(waitingSteer);
            if (observation === "accepted")
                return;
            const originalPane = waitingSteer.sessionUuid === profile.session_uuid && waitingSteer.launchId === launch.id &&
                waitingSteer.paneId === pane.id && waitingSteer.panePid === pane.pid && waitingSteer.nativePid === pids[0] && waitingSteer.target === target;
            if (!originalPane) {
                if (nativeOnly) {
                    error("An earlier terminal steering intent belongs to another binding and remains held for explicit reconciliation.");
                    gate("legacy_steering_held");
                    return;
                }
                discardSteering(waitingSteer);
            }
            else {
                const steerStillPending = () => waitingSteer.watchdog ? watchdogWork(waitingSteer.watchdog, "outstanding") : Boolean(db.prepare(`SELECT 1 FROM resident_requests WHERE status='pending' AND id>? AND id<=? AND created_at>?
          AND guest_access_token_id IS NULL
          AND ((source='earmark' AND sender_id='human') OR (source='telegram' AND sender_id=? AND chat_id=?)) LIMIT 1`)
                    .get(waitingSteer.afterRequestId ?? 0, waitingSteer.requestId, waitingSteer.turn.startedAt, profile.telegram_user_id, profile.telegram_chat_id));
                if (!steerStillPending() || !residentOwnerPromptCurrent(db, waitingSteer.prompt)) {
                    const noLongerCurrent = () => !residentOwnerPromptCurrent(db, waitingSteer.prompt) || !steerStillPending();
                    await retireInput(waitingSteer.prompt, () => pendingSteering(db)?.id === waitingSteer.id && noLongerCurrent(), () => {
                        discardSteering(waitingSteer);
                        patch(clearError());
                        gate("steering_retired");
                    });
                    return;
                }
                if (waitingSteer.watchdog?.responseRecovery && !watchdogWork(waitingSteer.watchdog)) {
                    gate("response_progress_observed");
                    return;
                }
                if (observation === "unavailable") {
                    error("Steering acknowledgement is unavailable because the transcript changed. Inspect Resident before using Retry.");
                    return;
                }
                if (nativeOnly) {
                    error("An earlier terminal steering intent is unconfirmed. Native-only dispatch preserves it without keys or replay.");
                    gate("legacy_steering_held");
                    return;
                }
                const currentTurn = activeTurn(file);
                const emptyComposer = currentTurn && codexSteeringComposer(runtime, pane.id, "", !currentTurn.completed);
                if (waitingSteer.phase === "pasting" && emptyComposer && identityUnchanged()) {
                    db.transaction(() => {
                        db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                            .run(STEERING_CANCELLED, JSON.stringify({ sessionUuid: profile.session_uuid, turnKey: currentTurn.key, requestId: waitingSteer.requestId }));
                        discardSteering(waitingSteer);
                    })();
                    patch(clearError());
                    return;
                }
                if (waitingSteer.phase === "pasting")
                    await deliverSteering(waitingSteer, true);
                else {
                    const stat = fs.statSync(file);
                    const caughtUp = stat.dev === waitingSteer.checkpoint.dev && stat.ino === waitingSteer.checkpoint.ino &&
                        stat.size === waitingSteer.checkpoint.cursor;
                    if (currentTurn?.completed && caughtUp && waitingSteer.createdAt && !waitingSteer.recoveries &&
                        now() - waitingSteer.createdAt >= WAKE_COOLDOWN_MS && identityUnchanged() && residentOwnerPromptCurrent(db, waitingSteer.prompt) &&
                        codexSteeringComposer(runtime, pane.id, waitingSteer.prompt, false)) {
                        const screen = runtime.screen(pane.id), bytes = stat.size;
                        await (options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(800);
                        if (observe(waitingSteer) === "accepted")
                            return;
                        const latest = fs.statSync(file);
                        if (identityUnchanged() && residentOwnerPromptCurrent(db, waitingSteer.prompt) && pendingSteering(db)?.id === waitingSteer.id &&
                            !waitingSteer.recoveries && !(pendingSteering(db)?.recoveries ?? 0) &&
                            latest.dev === stat.dev && latest.ino === stat.ino && latest.size === bytes &&
                            activeTurn(file)?.completed && screen === runtime.screen(pane.id) &&
                            codexSteeringComposer(runtime, pane.id, waitingSteer.prompt, false) &&
                            (waitingSteer.watchdog ? watchdogWork(waitingSteer.watchdog) : db.prepare("SELECT 1 FROM resident_requests WHERE status='pending' AND id>? AND id<=? LIMIT 1")
                                .get(waitingSteer.afterRequestId, waitingSteer.requestId))) {
                            waitingSteer.recoveries = 1;
                            waitingSteer.phase = "entering";
                            const claimed = db.transaction(() => pairOwnsInputRoute(db) ? 0 : db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=? AND COALESCE(json_extract(v,'$.recoveries'),0)=0")
                                .run(JSON.stringify(waitingSteer), STEERING_PENDING, waitingSteer.id).changes)();
                            if (!claimed || pairOwnsInputRoute(db))
                                return;
                            runtime.run(["send-keys", "-t", pane.id, "Enter"]);
                            waitingSteer.phase = "awaiting_ack";
                            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(waitingSteer), STEERING_PENDING);
                            observe(waitingSteer);
                            return;
                        }
                    }
                    if (currentTurn?.completed && caughtUp)
                        error("Codex finished without recording the steering input. Inspect Resident and use Retry if the pending request still needs delivery.");
                    else {
                        gate("steering_ack_pending", currentTurn?.completed === false);
                        patch(clearError());
                    }
                }
                return;
            }
        }
        if (residentHandoverFenced(db, now())) {
            gate("handover_fenced");
            return;
        }
        if (options.watchdogReconcileOnly || (watchdog && !watchdogWork())) {
            gate("watchdog_read");
            patch(clearError());
            return;
        }
        residentPhase("dispatch_decision");
        const humanRequests = db.prepare(`SELECT MAX(id) newest FROM resident_requests
      WHERE status='pending' AND id>? AND created_at>?
      AND guest_access_token_id IS NULL
      AND ((source='earmark' AND sender_id='human') OR
        (source='telegram' AND sender_id=? AND chat_id=?))`);
        const newestHumanSince = (since: string, after = profile.runtime_last_wake_request_id ?? 0) => residentSyncWork("request_load", () => (humanRequests.get(after, since, profile.telegram_user_id, profile.telegram_chat_id) as {
            newest: number | null;
        }).newest);
        const terminalPromptLimit = () => residentSyncWork("dispatch_tmux", () => residentTmuxRead("prompt_limit", () => {
            try {
                const width = Number(runtime.run(["display-message", "-p", "-t", pane.id, "#{pane_width}"]));
                return Number.isSafeInteger(width) && width >= 40 && width <= 1000 ? Math.min(profile.harness === "claude-code" ? CLAUDE_TYPED_PROMPT_LIMIT : 8000, (width - 4) * 8) : 0;
            }
            catch {
                return 0;
            }
        }));
        const hookLive = nativeOnly && profile.harness === "claude-code" &&
            residentSyncWork("dispatch_hook", () => claudeHookDeliveryLive(db, profile, now(), () => runningExecutable(pids[0])));
        dispatch.evidence.claude_hook = hookLive;
        if (nativeOnly && profile.harness === "claude-code" && !watchdog && !hookLive &&
            now() - Date.parse(launch.done_at ?? launch.created_at) >= SETTLE_MS &&
            residentSyncWork("dispatch_qualification", () => residentClaudeSteerAllowed(db, profile, () => runningExecutable(pids[0])))) {
            ensureResidentReadState(db);
            const watermark = profile.runtime_last_wake_request_id ?? 0;
            const alreadyRead = db.prepare("SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?");
            const candidates = () => residentSyncWork("dispatch_work", () => residentSyncWork("request_load", () => store.pendingRequests(1000)).filter(r => r.id > watermark && isResidentOwnerRequest(r, profile) &&
                !alreadyRead.get(r.id, profile.session_uuid, residentRequestRevision(r)) &&
                !claudeSteerUsed(db, profile.session_uuid!, r.id, residentRequestRevision(r))).slice(-4));
            const key = (rows: {
                id: number;
            }[]) => JSON.stringify(rows.map(r => [r.id, residentRequestRevision(store.request(r.id)!)]));
            const chosen = candidates();
            const first = chosen.length ? steerScreen("steer_pick") : null;
            if (first?.working) {
                dispatch.evidence.turn = "active";
                if (first.composer !== "empty") {
                    gate("steer_composer_busy", true);
                    return;
                }
                const ids = chosen.map(r => r.id), newest = Math.max(...ids);
                const prompt = ownerPrompt(db, CLAUDE_STEER_PROMPT, { newest, after: watermark, ids, steering: true, maxLength: terminalPromptLimit() });
                if (/[^\x20-\x7e]/.test(prompt) || prompt !== prompt.trim()) {
                    gate("steer_prompt_unavailable");
                    return;
                }
                const intent: PendingSteering = { id: randomUUID(), transport: "claude-steer", requestId: newest, afterRequestId: watermark, requestIds: ids,
                    sessionUuid: profile.session_uuid, launchId: launch.id, paneId: pane.id, panePid: pane.pid, nativePid: pids[0], target, prompt,
                    turn: { key: "claude-steer", id: "claude-steer", startedAt: new Date(now()).toISOString(), completed: false },
                    checkpoint: steeringCheckpoint(file, nativeNow()), phase: "pasting", createdAt: now(), recoveries: 0 };
                if (!identityUnchanged()) {
                    gate("steering_changed");
                    return;
                }
                let claimed = false;
                try {
                    claimed = db.transaction(() => {
                        const current = store.getProfile();
                        if (pairOwnsInputRoute(db) || !sameOwner(profile, current) || stopped() || current.runtime_wake_uncertain ||
                            current.runtime_last_wake_request_id !== profile.runtime_last_wake_request_id || pendingSteering(db) || pendingWake(db) ||
                            !residentOwnerPromptCurrent(db, prompt) || key(candidates()) !== key(chosen))
                            return false;
                        db.prepare("INSERT INTO meta(k,v) VALUES (?,?)").run(STEERING_PENDING, JSON.stringify(intent));
                        recordClaudeSteer(db, intent.id, "pasting", now(), { sessionUuid: profile.session_uuid!, launchId: launch.id,
                            promptSha256: createHash("sha256").update(prompt).digest("hex"), requests: chosen.map(r => ({ id: r.id, revision: residentRequestRevision(r) })) });
                        return true;
                    })();
                }
                catch {
                    claimed = false;
                }
                if (!claimed) {
                    gate("steering_claim_changed");
                    return;
                }
                gate("steering_submission", true);
                const unchanged = () => identityUnchanged() && residentOwnerPromptCurrent(db, prompt) && pendingSteering(db)?.id === intent.id;
                const before = steerScreen("steer_before_paste");
                if (!unchanged() || !before?.working || before.composer !== "empty") {
                    finishClaudeSteer(intent, "not_sent", "steering_changed");
                    return;
                }
                recordClaudeHookFallback(db, profile, "steer", ids, "not_live", now());
                sending = true;
                claudeSteerSubmitting.add(intent.id);
                try {
                    runtime.run(["send-keys", "-t", pane.id, "-l", "--", prompt]);
                    await steerWait(800);
                    let ready = false;
                    for (let settle = 0; settle <= SUBMIT_SETTLE_POLLS && unchanged(); settle++) {
                        const state = steerScreen("steer_settle", prompt)?.composer;
                        if (state === "complete") {
                            ready = true;
                            break;
                        }
                        if (state !== "prefix")
                            break;
                        await steerWait(250);
                    }
                    const entered = ready && db.transaction(() => {
                        const current = store.getProfile();
                        if (pairOwnsInputRoute(db) || !unchanged() || current.runtime_wake_uncertain ||
                            current.runtime_last_wake_request_id !== profile.runtime_last_wake_request_id)
                            return false;
                        if (!db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=? AND json_extract(v,'$.phase')='pasting'")
                            .run(JSON.stringify({ ...intent, phase: "entering" }), STEERING_PENDING, intent.id).changes)
                            return false;
                        patch({ runtime_last_wake_request_id: Math.max(current.runtime_last_wake_request_id ?? 0, newest) });
                        recordClaudeSteer(db, intent.id, "entered", now());
                        return true;
                    })();
                    if (!entered) {
                        sending = false;
                        claudeSteerSubmitting.delete(intent.id);
                        reconcileClaudeSteer(pendingSteering(db) ?? intent);
                        return;
                    }
                    runtime.run(["send-keys", "-t", pane.id, "Enter"]);
                    intent.phase = "awaiting_ack";
                    db.prepare("UPDATE meta SET v=? WHERE k=? AND json_extract(v,'$.id')=?").run(JSON.stringify(intent), STEERING_PENDING, intent.id);
                }
                finally {
                    claudeSteerSubmitting.delete(intent.id);
                }
                sending = false;
                await steerWait(1000);
                const latest = pendingSteering(db);
                if (latest?.id === intent.id)
                    reconcileClaudeSteer(latest);
                return;
            }
        }
        const turn = profile.harness === "codex" ? activeTurn(file) : null;
        dispatch.evidence.turn = turn ? (turn.completed ? "complete" : "active") : "unknown";
        if (profile.harness === "codex" && !options.activeCodexTurn)
            for (const [key, value] of Object.entries(codexTurnObservation(file)))
                dispatch.evidence["observer_" + key] = value;
        if (nativeOnly && turn?.completed === false && options.activeSteering?.enabled === true) {
            const owner = residentSyncWork("request_load", () => store.pendingRequests(1000)).find(r => isResidentOwnerRequest(r, profile) && Date.parse(r.created_at) >= Date.parse(turn.startedAt) &&
                !activeSteerBlocksRequest(db, r.id, residentRequestRevision(r)) && !workAlreadyDispatched(db, profile, "owner", r.id, residentRequestRevision(r)));
            if (owner) {
                const steer = await runActiveSteeringPass(db, store, nativeOptions, { requestId: owner.id, revision: residentRequestRevision(owner) });
                if (steer.handled) {
                    dispatch.evidence.turn = steer.turn ?? 'unknown';
                    gate(steer.gate, steer.active);
                    return;
                }
            }
        }
        if (turn && !turn.completed && Date.parse(turn.startedAt) <= now()) {
            const cancelledRow = db.prepare("SELECT v FROM meta WHERE k=?").get(STEERING_CANCELLED) as {
                v: string;
            } | undefined;
            const cancelled = cancelledRow ? JSON.parse(cancelledRow.v) : null;
            const cancelledWatermark = cancelled?.sessionUuid === profile.session_uuid && cancelled?.turnKey === turn.key &&
                Number.isSafeInteger(cancelled.requestId) ? cancelled.requestId : 0;
            const newestHuman = () => newestHumanSince(turn.startedAt, Math.max(profile.runtime_last_wake_request_id ?? 0, cancelledWatermark));
            const newest = watchdog ? (watchdog.ownerNewest ?? profile.runtime_last_wake_request_id ?? 0) : newestHuman();
            if (!nativeOnly && !watchdog?.workerResult && (watchdog || newest) && codexSteeringComposer(runtime, pane.id)) {
                const prompt = ownerPrompt(db, watchdog ? RESIDENT_WAKE_PROMPT : residentSteeringPrompt(newest!), { newest: newest ?? 0, after: profile.runtime_last_wake_request_id ?? 0, ids: watchdog?.ownerRequestIds, steering: true, maxLength: terminalPromptLimit() });
                const intent: PendingSteering = { id: randomUUID(), requestId: newest ?? 0, afterRequestId: profile.runtime_last_wake_request_id ?? 0, sessionUuid: profile.session_uuid,
                    launchId: launch.id, paneId: pane.id, panePid: pane.pid, nativePid: pids[0], target,
                    prompt, turn, checkpoint: steeringCheckpoint(file, nativeNow()), phase: "pasting", createdAt: now(), recoveries: 0,
                    ...(watchdog ? { watchdog } : {}) };
                if (!identityUnchanged() || !codexSteeringComposer(runtime, pane.id)) {
                    gate("steering_changed");
                    return;
                }
                const claimed = db.transaction(() => {
                    const current = store.getProfile();
                    if (pairOwnsInputRoute(db) || !sameOwner(profile, current) || current.runtime_wake_uncertain || stopped() ||
                        current.runtime_last_wake_request_id !== profile.runtime_last_wake_request_id ||
                        (watchdog ? !watchdogWork() : newestHuman() !== newest) || !residentOwnerPromptCurrent(db, prompt) || pendingSteering(db) || pendingWake(db))
                        return false;
                    db.prepare("INSERT INTO meta(k,v) VALUES (?,?)").run(STEERING_PENDING, JSON.stringify(intent));
                    return true;
                })();
                if (!claimed) {
                    gate("steering_claim_changed");
                    return;
                }
                sending = true;
                await deliverSteering(intent);
                sending = false;
                return;
            }
        }
        if (nativeOnly && profile.harness === "codex" && turn?.completed !== true) {
            gate(turn?.completed === false ? "active_turn" : "native_turn_unconfirmed", turn?.completed === false);
            return;
        }
        let turnEnded = profile.harness === "codex" && turn?.completed === true;
        if (!watchdog && profile.harness === "claude-code") {
            const stop = residentSyncWork("dispatch_hook", () => claudeStopIdle(db, profile, now()));
            dispatch.evidence.claude_stop = stop.idle ? new Date(stop.stopAt).toISOString() : stop.reason;
            turnEnded = stop.idle;
        }
        if (!watchdog && turnEnded) {
            const result = freshWorkerResult(db, profile, now());
            if (result) {
                watchdog = { ownerRequestIds: [], ownerNewest: null, workerId: result.ref.id, oldestAt: result.oldestAt,
                    fingerprint: result.ref.revision, workerResult: result.ref };
                dispatch.evidence.worker_result = result.ref.id;
                const last = Date.parse(profile.runtime_last_wake_at ?? "");
                if (now() - result.oldestAt < WORKER_RESULT_SETTLE_MS ||
                    (Number.isFinite(last) && now() - last < WORKER_RESULT_SPACING_MS)) {
                    gate("worker_result_coalescing");
                    return;
                }
            }
        }
        const readPending = () => residentSyncWork("request_load", () => readPendingResidentWork(db, store));
        const pending = readPending();
        const newest = pending.newest ?? 0;
        if (!newest && !watchdog) {
            gate("no_pending", turn?.completed === false);
            patch(clearError());
            return;
        }
        const ownerWakeRequestId = pending.owner_newest == null && profile.runtime_last_wake_request_id == null ? null
            : Math.max(pending.owner_newest ?? 0, profile.runtime_last_wake_request_id ?? 0);
        const workerMessage = watchdog?.workerId ?? residentSyncWork("worker_selection", () => latestResidentWorkerMessage(db, profile.handle, pending.oldest, profile.session_uuid));
        const lastWake = profile.runtime_last_wake_at ? Date.parse(profile.runtime_last_wake_at) : null;
        const newOwnerRequest = newestHumanSince("") !== null;
        if (now() - Date.parse(launch.done_at ?? launch.created_at) < SETTLE_MS ||
            (!watchdog && !newOwnerRequest && lastWake != null && now() - lastWake < WAKE_COOLDOWN_MS)) {
            gate("cooldown", turn?.completed === false);
            return;
        }
        if (!watchdog && (pending.owner_newest ?? 0) <= (profile.runtime_last_wake_request_id ?? 0) &&
            pending.guest_newest <= guestHighWater(db) && workerMessage <= workerHighWater(db)) {
            const currentTurn = profile.harness === "codex" ? activeTurn(file) : null;
            gate(currentTurn?.completed === false ? "active_turn" : "awaiting_result", currentTurn?.completed === false);
            patch(clearError());
            return;
        }
        if (hookLive && (!watchdog || !residentSyncWork("dispatch_hook", () => claudeHookExhausted(db, profile, now()))) &&
            pending.guest_newest <= guestHighWater(db) && workerMessage <= workerHighWater(db)) {
            gate("claude_hook", turn?.completed === false);
            patch(clearError());
            return;
        }
        if (!isIdle(profile.harness, profile.session_uuid, TRANSCRIPT_IDLE_MS)) {
            const currentTurn = profile.harness === "codex" ? activeTurn(file) : null;
            dispatch.evidence.saved_idle = false;
            gate(currentTurn?.completed === false ? "active_turn" : "transcript_not_idle", currentTurn?.completed === false);
            if (profile.harness === "codex" && activeTurn(file)?.completed === false &&
                profile.last_error?.startsWith(ERROR_PREFIX + "Pending requests are waiting for Resident's terminal"))
                patch(clearError());
            return;
        }
        dispatch.evidence.saved_idle = true;
        const novelWork = (ownDispatchId?: string) => residentSyncWork("dispatch_work", () => {
            if (!nativeOnly)
                return true;
            const since = Number((db.prepare("SELECT v FROM meta WHERE k='resident_reliability_since'").get() as {
                v: string;
            }).v);
            const requests = residentSyncWork("request_load", () => store.pendingRequests(1000)).some(r => r.id <= newest && Date.parse(r.created_at) >= since &&
                !activeSteerBlocksRequest(db, r.id, residentRequestRevision(r)) &&
                !workAlreadyDispatched(db, profile, isResidentOwnerRequest(r, profile) ? "owner" : "request", r.id, residentRequestRevision(r), ownDispatchId));
            const worker = workerMessage ? db.prepare("SELECT ts FROM ledger_messages WHERE id=?").get(workerMessage) as {
                ts: string;
            } | undefined : undefined;
            return requests || Boolean(worker && Date.parse(worker.ts) >= since && !workAlreadyDispatched(db, profile, "worker", workerMessage, undefined, ownDispatchId));
        });
        if (!novelWork()) {
            gate("native_work_held");
            dispatch.evidence.reason = "Existing or pre-tracking work is not automatically replayed.";
            return;
        }
        const settled = newest !== 0 && !residentSyncWork("dispatch_work", () => unsettledResidentWork(db, store, profile, now()));
        const workerOnly = newest === 0 || settled;
        const workerPrompt = settled ? residentSettledWorkerWakePrompt(workerMessage, pendingGuestRequests(store)) : residentWorkerWakePrompt(workerMessage);
        const queuePrompt = workerOnly ? workerPrompt + NATIVE_WAKE_SUFFIX
            : ownerPrompt(db, NATIVE_RESIDENT_WAKE_PROMPT, { newest, after: profile.runtime_last_wake_request_id ?? 0, ids: watchdog?.ownerRequestIds });
        if (!agy && readResidentNativeQueueCanary(db).config?.enabled) {
            const nativeTiming = profile.runtime_last_wake_at, nativeWatermark = profile.runtime_last_wake_request_id;
            const nativeWorker = workerHighWater(db), nativeGuest = guestHighWater(db);
            const native = await handoffResidentNativeRuntime(db, nativeOptions, {
                intent: { sessionUuid: profile.session_uuid, launchId: launch.id, paneId: pane.id, panePid: pane.pid,
                    nativePid: pids[0], target, prompt: queuePrompt, requestId: ownerWakeRequestId, newestRequestId: newest,
                    checkpoint: steeringCheckpoint(file, nativeNow()) }, worker: workerMessage, guest: pending.guest_newest,
                proof: (ownDispatchId) => {
                    cancelInvalidGuestRequests(db);
                    const p = store.getProfile(), current = readPending(), wake = pendingWake(db);
                    const timing = wake?.transport === "native-queue"
                        ? p.runtime_last_wake_at === new Date(wake.createdAt).toISOString() && p.runtime_last_wake_request_id === wake.requestId
                        : p.runtime_last_wake_at === nativeTiming && p.runtime_last_wake_request_id === nativeWatermark;
                    return !pendingActiveSteer(db, store.getProfile()) && identityUnchanged() && residentOwnerPromptCurrent(db, queuePrompt) && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) && timing && novelWork(ownDispatchId) &&
                        !pendingSteering(db) && workerHighWater(db) === nativeWorker && guestHighWater(db) === nativeGuest &&
                        (!watchdog?.workerResult || nativeWorker === watchdog.workerResult.previousWorker) &&
                        (!watchdog || watchdogWork()) && JSON.stringify(current) === JSON.stringify(pending);
                }
            });
            if (native.handled) {
                gate(native.gate, native.active);
                return;
            }
            const afterNative = store.getProfile();
            if (!sameOwner(profile, afterNative) || stopped() || afterNative.last_error !== profile.last_error ||
                afterNative.runtime_wake_uncertain !== profile.runtime_wake_uncertain || pendingWake(db) || pendingSteering(db) ||
                ignoresPath(db, afterNative.machine, afterNative.cwd) || db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(afterNative.machine, afterNative.session_uuid) ||
                afterNative.runtime_last_wake_at !== nativeTiming || afterNative.runtime_last_wake_request_id !== nativeWatermark) {
                gate("native_preclaim_changed");
                return;
            }
        }
        if (nativeOnly && !(agy ? residentAntigravityWakeAllowed(profile) : profile.harness === "codex" ? residentCodexWakeAllowed(profile) : residentSyncWork("dispatch_qualification", () => residentClaudeWakeAllowed(db, profile, () => runningExecutable(pids[0]))))) {
            error("Native queue delivery is unavailable or unqualified. Work remains saved; no composer fallback or action replay was attempted.");
            gate("native_transport_unavailable");
            return;
        }
        if (nativeOnly && profile.harness === "claude-code" && steerScreen("wake_running")?.working) {
            gate("active_turn", true);
            return;
        }
        const rewakeRecent = () => profile.harness === "claude-code" && residentSyncWork("dispatch_hook", () => claudeHookRewakeRecent(db, profile.session_uuid, now()));
        if (rewakeRecent()) {
            gate("claude_hook_rewake", true);
            return;
        }
        const agyInbox = agy ? antigravityInboxSuffix(profile.session_uuid).length : 0;
        const wakePrompt = workerOnly ? workerPrompt : ownerPrompt(db, RESIDENT_WAKE_PROMPT, { newest, after: profile.runtime_last_wake_request_id ?? 0, ids: watchdog?.ownerRequestIds,
            maxLength: agy ? Math.min(terminalPromptLimit(), ANTIGRAVITY_TYPED_PROMPT_LIMIT) - agyInbox : terminalPromptLimit() });
        const typed = wakeTextFor(profile.harness, profile.session_uuid, wakePrompt);
        if (!residentSyncWork("dispatch_tmux", () => residentTmuxRead("wake_idle", () => runtime.idle(pane.id, profile.harness)))) {
            dispatch.evidence.composer_idle = false;
            const stat = fs.statSync(file);
            const recoveryIdentity = { machine: profile.machine, harness: profile.harness, session_uuid: profile.session_uuid,
                launch_id: launch.id, native_pid: pids[0], pane_pid: pane.pid, transcript_dev: stat.dev,
                transcript_ino: stat.ino, transcript_bytes: stat.size };
            const recoveryUnchanged = () => {
                const current = fs.statSync(file);
                return identityUnchanged() && isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS) &&
                    current.dev === stat.dev && current.ino === stat.ino && current.size === stat.size &&
                    (watchdog ? watchdogWork() : Boolean(readPending().newest)) && !pendingWake(db) && !pendingSteering(db);
            };
            try {
                dispatch.evidence.capture = captureResidentComposer(options.captureDirectory ?? path.join(EARMARK_DIR, "resident-captures"), runtime, pane.id, recoveryIdentity, "composer_blocked");
            }
            catch {
                dispatch.evidence.capture_error = "capture_unavailable";
            }
            try {
                const draft = composerDraft(runtime.screen(pane.id), runtime.run(["display-message", "-p", "-t", pane.id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"]));
                if (draft !== null)
                    Object.assign(dispatch.evidence, residentDraftEvidence(db, draft, dispatch.checked_at));
            }
            catch { }
            let draftCleared = false;
            const staleDrafts = options.staleDrafts === undefined ? residentStaleDrafts : options.staleDrafts;
            if (profile.harness === "claude-code" && staleDrafts) {
                const draftLog = options.residueLog ?? ((line: string) => console.error(line));
                const identity = `${profile.session_uuid}|${pids[0]}|${pane.id}|${pane.pid}`;
                const idleFor = (ms: number) => isIdle(profile.harness, profile.session_uuid!, ms);
                const work = () => Boolean(readPending().newest) || workerMessage > workerHighWater(db) || pending.guest_newest > guestHighWater(db);
                let step = "none";
                try {
                    step = staleDrafts.observe(runtime, pane.id, { identity, minutes: STALE_DRAFT_MINUTES, idleFor }).action;
                }
                catch {
                    step = "unreadable";
                }
                dispatch.evidence.stale_draft = step;
                if (step === "ready") {
                    let text = "";
                    try {
                        text = runtime.composerDraftText(pane.id)?.text ?? "";
                    }
                    catch { }
                    const held = ownerCredentialShaped(text) ? "credential-shaped" : liveCallGeneration(db, now()) !== null ? "voice call" : !work() ? "no waiting work" : null;
                    if (held) {
                        dispatch.evidence.stale_draft = "kept";
                        draftLog(`earmark resident-draft: kept Resident's ${STALE_DRAFT_MINUTES}-minute draft in ${pane.id}: ${held}`);
                    }
                    else {
                        const result = await staleDrafts.clear(runtime, pane.id, { identity, handle: profile.handle, minutes: STALE_DRAFT_MINUTES, idleFor,
                            unchanged: () => identityUnchanged() && !pairOwnsInputRoute(db) && !stopped() && liveCallGeneration(db, now()) === null,
                            authorized: async () => work(), sleep: options.sleep });
                        dispatch.evidence.stale_draft = result.action;
                        if (result.action === "cleared" || result.action === "interrupted") {
                            draftLog(`earmark resident-draft: ${result.action} Resident's draft in ${pane.id}: ${result.chars} characters, ${result.lines} line(s), held ${result.heldMinutes} min, saved to ${result.file}`);
                            dispatch.evidence.stale_draft_file = result.file;
                            try {
                                const body = `Earmark saved the unsent text that sat in your input box for ${result.heldMinutes} min (${result.chars} characters) to ${result.file} on ${profile.machine}` +
                                    (result.action === "cleared" ? ", then cleared it so waiting work could reach you." : "; clearing it stopped part way, so check your input box.") + " Nothing was sent.";
                                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority,ts) VALUES ('earmark',?,'note',?,'message','normal',?)")
                                    .run(profile.handle, body, new Date(now()).toISOString()).lastInsertRowid);
                                try {
                                    recordMessage(db, id, []);
                                }
                                catch { }
                            }
                            catch (e) {
                                draftLog(`earmark resident-draft: note to Resident failed: ${(e as Error)?.message ?? e}`);
                            }
                            draftCleared = result.action === "cleared" && residentSyncWork("dispatch_tmux", () => residentTmuxRead("wake_idle", () => runtime.idle(pane.id, profile.harness)));
                        }
                    }
                }
            }
            if (!draftCleared && (profile.harness !== "codex" || nativeOnly || !await draftRecovery.clearStale(runtime, pane.id, recoveryIdentity, recoveryUnchanged, options.sleep))) {
                dispatch.evidence.recovery = draftRecovery.reason;
                if (hookLive && profile.harness === "claude-code" &&
                    (workerMessage > workerHighWater(db) || pending.guest_newest > guestHighWater(db))) {
                    try {
                        armClaudeHookWork(db, profile, { worker: workerMessage, guest: pending.guest_newest }, now());
                        dispatch.evidence.hook_work = "armed";
                    }
                    catch {
                        dispatch.evidence.hook_work = "arm_failed";
                    }
                }
                let copyMode = false;
                try {
                    copyMode = runtime.run(["display-message", "-p", "-t", pane.id, "#{pane_in_mode}"]) === "1";
                }
                catch { }
                error("Pending requests are waiting for Resident's terminal: " + (copyMode ? "it is in scroll/copy mode."
                    : "the composer is not empty or its layout could not be verified.") + " No request was submitted; finish or clear the draft, or return to the live terminal.");
                gate(copyMode ? "copy_mode" : "composer_blocked");
                return;
            }
        }
        dispatch.evidence.composer_idle = true;
        const unchanged = () => residentSyncWork("dispatch_identity", () => residentIdentityWork("checks", () => {
            if (pairOwnsInputRoute(db) || !residentOwnerPromptCurrent(db, wakePrompt))
                return false;
            cancelInvalidGuestRequests(db);
            const current = store.getProfile();
            if (!sameOwner(profile, current) || stopped() ||
                !(watchdog ? watchdogWork() : db.prepare("SELECT 1 FROM resident_requests WHERE status='pending' LIMIT 1").get()))
                return false;
            const matching = residentIdentityWork("panes", () => runtime.panes(true)).filter(p => !p.dead && p.harness === profile.harness && p.session_uuid === profile.session_uuid);
            if (matching.length !== 1 || matching[0].id !== pane.id || matching[0].pid !== pane.pid ||
                matching[0].launch_id !== pane.launch_id || matching[0].managed === false || residentIdentityWork("target", () => runtime.target(pane.id)) !== target)
                return false;
            if (!runtimeReported(db, profile, target, pane.created_at))
                return false;
            const currentPids = residentIdentityWork("processes", () => processes(profile.harness, profile.session_uuid!, file));
            return currentPids.length === 1 && currentPids[0] === pids[0] && residentIdentityWork("ancestry", () => belongsToPane(currentPids[0], pane.pid)) &&
                residentIdentityWork("transcript", () => fileFor(profile.harness, profile.session_uuid!)) === file &&
                residentIdentityWork("transcript", () => isIdle(profile.harness, profile.session_uuid!, TRANSCRIPT_IDLE_MS)) && !pairOwnsInputRoute(db);
        }));
        const accepted = (options.watchSubmission ?? watchSubmission)(file, profile.harness, typed, nativeNow());
        const wake: PendingWake = { id: randomUUID(), sessionUuid: profile.session_uuid, launchId: launch.id,
            paneId: pane.id, panePid: pane.pid, nativePid: pids[0], target, prompt: typed,
            requestId: ownerWakeRequestId, newestRequestId: newest, createdAt: now(), checkpoint: steeringCheckpoint(file, nativeNow()), phase: "pasting", recoveries: 0,
            ...(watchdog ? { watchdog } : {}) };
        if (!unchanged()) {
            gate("identity_or_transcript_changed");
            return;
        }
        if (!residentSyncWork("dispatch_tmux", () => residentTmuxRead("wake_final_idle", () => runtime.idle(pane.id, profile.harness)))) {
            gate("composer_changed");
            return;
        }
        residentPhase("writes");
        const claimed = db.transaction(() => {
            cancelInvalidGuestRequests(db);
            const currentPending = readPending();
            const current = store.getProfile();
            if (pairOwnsInputRoute(db) || !sameOwner(profile, current) || stopped() || current.runtime_wake_uncertain || pendingWake(db) || pendingSteering(db) ||
                rewakeRecent() || current.runtime_last_wake_at !== profile.runtime_last_wake_at || current.runtime_last_wake_request_id !== profile.runtime_last_wake_request_id ||
                (watchdog && !watchdogWork()) || !residentOwnerPromptCurrent(db, wakePrompt) ||
                (watchdog?.workerResult && workerHighWater(db) !== watchdog.workerResult.previousWorker) ||
                (currentPending.newest ?? 0) !== newest || currentPending.oldest !== pending.oldest ||
                currentPending.owner_newest !== pending.owner_newest || currentPending.guest_newest !== pending.guest_newest)
                return false;
            db.prepare("INSERT INTO meta(k,v) VALUES ('resident_last_worker_message',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                .run(String(Math.max(workerMessage, workerHighWater(db))));
            if (pending.guest_newest > guestHighWater(db))
                db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                    .run(GUEST_WAKE_WATERMARK, String(pending.guest_newest));
            patch({ runtime_last_wake_at: new Date(now()).toISOString(),
                runtime_last_wake_request_id: ownerWakeRequestId, runtime_wake_uncertain: true });
            saveWake(db, wake);
            return true;
        })();
        if (!claimed) {
            gate(rewakeRecent() ? "claude_hook_rewake" : "queue_changed", rewakeRecent());
            return;
        }
        if (profile.harness === "claude-code")
            recordClaudeHookFallback(db, profile, "wake", () => unreadResidentOwnerRequests(db, profile).map(r => r.id), !hookLive ? "not_live" : watchdog && residentSyncWork("dispatch_hook", () => claudeHookExhausted(db, profile, now())) ? "exhausted" : "other_work", now());
        gate("wake_submission");
        sending = true;
        residentPhase("dispatch_decision");
        const outcome = await submitHeartbeat(runtime, pane.id, typed, { unchanged, accepted, sleep: options.sleep, ...(agy || profile.harness === "codex" ? { harness: profile.harness } : {}),
            beforeEnter: () => {
                const current = pendingWake(db);
                if (!unchanged() || current?.id !== wake.id || current.phase !== "pasting" || current.recoveries !== wake.recoveries)
                    return false;
                wake.phase = "entering";
                saveWake(db, wake);
                return true;
            },
            afterEnter: () => { wake.phase = "awaiting_ack"; saveWake(db, wake); },
        });
        sending = false;
        residentPhase("writes");
        const current = store.getProfile();
        if (!sameOwner(profile, current) || current.runtime_last_wake_request_id !== ownerWakeRequestId)
            return;
        if (pendingWake(db)?.id !== wake.id)
            return;
        if (outcome === "submitted") {
            gate("wake_confirmed", true);
            patch({ runtime_wake_uncertain: false, ...clearError() });
            db.prepare("DELETE FROM meta WHERE k=?").run(WAKE_PENDING);
        }
        else
            error("The previous resident prompt was not confirmed. Inspect the pane before retrying.");
    }
    catch {
        error(dispatch.evidence.recovery === "response_state_unknown"
            ? "Response supervision could not be verified. Existing input uncertainty is retained; no recovery input was sent. The daemon will recheck."
            : sending ? "The resident prompt may have been pasted. Inspect the pane before retrying."
                : "The resident terminal or saved conversation could not be verified. No new input was sent.");
    }
    finally {
        residentPhase("writes");
        try {
            if (initial.machine === options.machine) {
                const pending = db.prepare("SELECT COUNT(*) n,MAX(id) newest FROM resident_requests WHERE status='pending'").get() as {
                    n: number;
                    newest: number | null;
                };
                dispatch.pending = pending.n;
                dispatch.newest_request_id = pending.newest;
                dispatch.wake_request_id = store.getProfile().runtime_last_wake_request_id;
                dispatch.checked_at = new Date(now()).toISOString();
                const oldestUndelivered = db.prepare(`SELECT MIN(created_at) oldest FROM resident_requests
          WHERE status='pending' AND guest_access_token_id IS NULL AND id>?`)
                    .get(dispatch.wake_request_id ?? 0) as {
                    oldest: string | null;
                };
                if (initial.enabled && !dispatch.active && oldestUndelivered.oldest &&
                    now() - Date.parse(oldestUndelivered.oldest) >= WAKE_COOLDOWN_MS &&
                    ["transcript_not_idle", "identity_or_transcript_changed", "composer_changed", "queue_changed", "steering_changed", "steering_claim_changed"].includes(dispatch.gate)) {
                    patch({ last_error: ERROR_PREFIX + "Pending requests could not pass the dispatch check: " + dispatch.gate + ". No new input was submitted; the daemon will recheck." });
                }
                recordResidentDispatch(db, dispatch);
            }
        }
        finally {
            if (!nativeReconciled)
                releaseResidentNativeReader(db);
            guard.delete(db);
        }
    }
}
