import { correctionRefusal, listCorrections, parseCorrection, recordCorrection } from "./corrections.js";
import { recoveryRuntimeBuild } from "./resident-recovery-build.js";
import { replyCaveatReminder } from "./report-caveats.js";
import { mountVoiceChoice, readVoiceChoice } from "./call-voice-choice.js";
import { mountSttChoice } from "./call-stt-choice.js";
import type { LocalSttProxy } from "./call-stt-local.js";
import { CallRecorder, mountCallRecorder } from "./call-recorder.js";
import { elevenClipTranscriber, mountDictate, type ClipTranscriber, type DictateMountOptions } from "./dictate.js";
import { elevenTranscriber, MEETING_LIVE_MODEL, mountMeetings, type MeetingsMountOptions, type Transcriber } from "./meetings.js";
import { liveLanguages } from "./meeting-live-stream.js";
import { dictationCleanupStatus } from "./dictation-status.js";
import { registeredNames } from "./dictation-runner.js";
import { CONFIG_PATH } from "./config.js";
import { chatDelivery } from "./resident-reply-delivery.js";
import { FollowUpError, followUpRefusal, priorFollowUp, recordFollowUp, type FollowUpPart } from "./resident-followup.js";
import { mountResidentAgentPins } from "./agent-pins.js";
import { mountResidentGuidance } from "./resident-guidance.js";
import { mountResidentRecoveryReports, recoveryOwnerSummary } from "./resident-recovery-report.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { mountResidentVoice, type ResidentVoiceApiOptions } from "./resident-voice-api.js";
import { isResidentOwnerRequest, visibleResidentRequests } from "./resident-wake-work.js";
import { recordDictation, startDictationCleanup, type PendingDictation } from "./owner-dictation.js";
import { pairOwnsInputRoute, residentInputState } from "./resident-input-state.js";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, timingSafeEqual } from "node:crypto";
import { ResidentStore, ResidentDismissError, residentDismissalPreview, type ResidentProfile, type ResidentRequest, type ResidentProfilePatch, type ResidentRequestInput, type ResidentOutboxPart } from "./resident-store.js";
import { recordMessage } from "./team-space.js";
import { ignoresPath, ignoredSession, withinFolder } from "./ignore.js";
import { launchPaneSession, reportedPanes } from "./launch-parents.js";
import { antigravityEffort } from "./launch-defaults.js";
import { retryResidentRuntime } from "./resident-runtime.js";
import { mountResidentNotifications } from "./resident-notifications.js";
import { mountOwnerAttachmentNotifications } from "./resident-owner-attachments.js";
import { mountNativeRuntimeAcceptance } from "./native-runtime-acceptance-api.js";
import { pendingWake } from "./resident-wake.js";
import { stopResidentNativeQueue } from "./resident-native-queue.js";
import { mountResidentNativeCanary, type ResidentNativeQueueInspection } from "./resident-native-canary-api.js";
import { cancelInvalidGuestRequests, guestReplyRecipient, GuestResidentError } from "./resident-guest.js";
import { mountResidentChat, recordResidentReplyFiles, residentChatAttachments } from "./resident-chat.js";
import { dictationKey, mintDictationToken, type DictationKey } from "./dictation.js";
import { messageSpeech } from "./message-speech.js";
import { callTurnContext } from "./resident-speech-relay.js";
import { readCallAudioKey } from "./resident-call-audio.js";
import { EARMARK_DIR } from "./config.js";
import { setGuestUploadDirectory } from "./guest-uploads.js";
import { discardGuestSnapshots, ensureGuestAttachmentSchema, GUEST_ATTACHMENT_FILES, purgeGuestAttachment, recordGuestAttachments, setGuestAttachmentDirectory, snapshotGuestAttachment, type GuestAttachmentSnapshot } from "./guest-attachments.js";
import { readResidentDispatch, dispatchHistory } from "./resident-dispatch.js";
import { coalescedReplyInput, PROGRESS_FILE_ERROR, residentRequestRevision } from "./resident-replies.js";
import { ensureWatchdogSchema, acknowledgeResidentInbox, watchdogDemand } from "./resident-watchdog.js";
import { recordResponseProgressDelivery, recordResponseFinalDeliveries } from "./resident-response-supervisor.js";
import { readResidentHealthGuard } from "./resident-health-guard.js";
import { recordHandoverReady, mountResidentHandover, defaultHandoverProbes } from "./resident-handover.js";
import { mountResidentMove } from "./resident-move.js";
import { mountResidentClaudeWake } from "./resident-claude-wake.js";
import { mountResidentClaudeSteer } from "./resident-claude-steer.js";
import { mountResidentClaudeHook } from "./resident-claude-hook.js";
import { checkResidentSecret, RESIDENT_SECRET_HEADER, issueResidentSecret, mountResidentSecret, residentSecretAllows } from "./resident-secret.js";
import { mountResidentRecovery } from "./resident-recovery.js";
import { confirmDestructive } from "./resident-destructive-guard.js";
import { guestStatus } from "./resident-guest-status.js";
import { agentOriginRefusal, agentOriginText, ensureOwnerInputSchema, ownerProvenance, recordOwnerInput } from "./owner-input.js";
import { ensureReliabilitySchema, reliabilitySnapshot, guardReliabilityResult, explicitDispatchRead, genuineHandling } from "./resident-reliability.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type Row = Record<string, any>;
export const RESIDENT_API = "/api/v1/ledger/resident";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const SAME_REPLY_WINDOW_MS = 5 * 60000;
export const SAME_REPLY_MIN_CHARS = 40;
export function sameRecentReply(db: DB, request: ResidentRequest, digest: string, body: string, now = Date.now()): {
    id: number;
    ago: string;
} | null {
    if (body.trim().length < SAME_REPLY_MIN_CHARS)
        return null;
    const row = db.prepare(`SELECT id,answered_at FROM resident_requests WHERE reply_hash=? AND id<>? AND status='answered'
    AND source=? AND sender_id IS ? AND chat_id IS ? AND guest_access_token_id IS ? AND answered_at>=? ORDER BY answered_at DESC LIMIT 1`)
        .get(digest, request.id, request.source, request.sender_id, request.chat_id, request.guest_access_token_id, new Date(now - SAME_REPLY_WINDOW_MS).toISOString()) as {
        id: number;
        answered_at: string;
    } | undefined;
    if (!row)
        return null;
    const seconds = Math.max(0, Math.round((now - Date.parse(row.answered_at)) / 1000));
    return { id: row.id, ago: seconds < 90 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago` };
}
const SESSION_CHANGED = new Error("Resident's bound session changed. Read the request again.");
export function residentLedgerMessage(db: DB, from: string, to: string, body: string, replyTo: number | null = null): number {
    const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,reply_to,body,topic,priority)
    VALUES (?,?,?,?,?,'message',?)`).run(from, to, from === "human" ? "instruction" : "answer", replyTo, body, from === "human" ? "attention" : "normal").lastInsertRowid);
    recordMessage(db, id, []);
    return id;
}
export function receiveResidentRequest(db: DB, input: ResidentRequestInput, nextOffset?: number) {
    if (input.guest_access_token_id != null)
        throw new Error("External requests must come through authenticated guest messaging.");
    const store = new ResidentStore(db);
    return db.transaction(() => {
        const old = db.prepare("SELECT id FROM resident_requests WHERE source=? AND source_event_id=?")
            .get(input.source, input.source_event_id) as Row | undefined;
        if (old) {
            if (nextOffset !== undefined)
                store.enqueueWithOffset(null, nextOffset);
            return { request: store.request(old.id)!, created: false };
        }
        const profile = store.getProfile();
        const attachments = input.attachments ?? [];
        const files = attachments.map((a: any) => typeof a?.fileName === "string" ? a.fileName : "attachment");
        const text = input.body + (files.length ? `\n\nAttachments: ${files.join(", ")}` : "");
        const ledgerId = input.ledger_message_id ?? residentLedgerMessage(db, "human", profile.handle, text);
        const request = { ...input, ledger_message_id: ledgerId };
        return nextOffset === undefined ? store.enqueue(request) : store.enqueueWithOffset(request, nextOffset)!;
    })();
}
export function splitResidentReply(body: string): string[] {
    const points = Array.from(body), parts: string[] = [];
    for (let i = 0; i < points.length; i += 4000)
        parts.push(points.slice(i, i + 4000).join(""));
    return parts;
}
export function captureResidentLedgerMessage(db: DB, id: number): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
        return;
    const store = new ResidentStore(db), p = store.getProfile();
    if (!p.cwd)
        return;
    const m = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(id) as Row | undefined;
    if (!m || m.topic === "status")
        return;
    if (m.from_handle === "human" && m.to_addr === p.handle) {
        store.enqueue({ source: "earmark", source_event_id: String(id), sender_id: "human", body: m.body, ledger_message_id: id,
            attachments: residentChatAttachments(db, id) });
    }
}
export function residentMachineStatus(status: ReturnType<typeof residentStatus>) {
    const { enabled, handle, name, machine, harness, telegram_enabled, telegram_configured } = status.profile;
    return { view: "machine" as const, profile: { enabled, handle, name, machine, harness, telegram_enabled, telegram_configured },
        pending_requests: status.pending_requests, outbox: status.outbox, uncertain_deliveries: status.uncertain_deliveries.length };
}
export function residentStatus(db: DB) {
    const store = new ResidentStore(db), p = store.getProfile();
    const { telegram_token_file, telegram_user_id, telegram_chat_id, telegram_offset, launch_bind_nonce_hash, takeover_handle, ...publicProfile } = p;
    let username: string | null = null;
    try {
        username = JSON.parse((db.prepare("SELECT v FROM meta WHERE k='resident_telegram_identity'").get() as Row | undefined)?.v ?? "null")?.username ?? null;
    }
    catch { }
    const history = db.prepare(`SELECT m.id,m.from_handle,m.body,m.ts,r.source FROM ledger_messages m
    LEFT JOIN resident_requests r ON r.ledger_message_id=m.id
    WHERE (m.from_handle='human' AND m.to_addr=?) OR (m.from_handle=? AND m.to_addr='human')
    ORDER BY m.id DESC LIMIT 100`).all(p.handle, p.handle).reverse();
    const transportError = (db.prepare("SELECT v FROM meta WHERE k='resident_telegram_error'").get() as Row | undefined)?.v || null;
    const failure = db.prepare(`SELECT id FROM resident_outbox WHERE status='failed' AND
    COALESCE(error,'') NOT IN ('Superseded response notice.','Withdrawn routine status notice.')
    ORDER BY id DESC LIMIT 1`).get() as {
        id: number;
    } | undefined;
    const deliveryError = failure ? `Telegram delivery #${failure.id} failed; inspect the saved outbox.` : null;
    const uncertain = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_response_supervision'").get()
        ? db.prepare(`SELECT DISTINCT o.id FROM resident_outbox o
        JOIN resident_response_supervision s ON (s.request_id=o.request_id OR s.receipt_outbox_id=o.id OR s.last_notice_outbox_id=o.id OR
          EXISTS(SELECT 1 FROM resident_response_finals f WHERE f.request_id=s.request_id AND f.revision=s.revision AND f.outbox_id=o.id) OR
          EXISTS(SELECT 1 FROM resident_response_progress g WHERE g.request_id=s.request_id AND g.revision=s.revision AND g.outbox_id=o.id))
        JOIN resident_requests r ON r.id=s.request_id
        WHERE o.status='uncertain' AND s.state='waiting' AND r.status!='cancelled' AND r.source='telegram' AND r.guest_access_token_id IS NULL
          AND r.sender_id=? AND r.chat_id=? AND o.chat_id=? ORDER BY o.id DESC LIMIT 20`)
            .all(p.telegram_user_id, p.telegram_chat_id, p.telegram_chat_id) as {
            id: number;
        }[] : [];
    const uncertainError = uncertain.length ? `Telegram delivery #${uncertain[0].id} has an unknown outcome; inspect before retrying.` : null;
    const supervision = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_response_supervision'").get()
        ? db.prepare(`SELECT COUNT(*) waiting,MIN(s.deadline_at) oldest_deadline,
        COALESCE(SUM(r.status='answered'),0) answers_awaiting_delivery
        FROM resident_response_supervision s JOIN resident_requests r ON r.id=s.request_id WHERE s.state='waiting'`).get() : null;
    const blocked: Record<string, unknown> = {};
    for (const source of ["supervision", "recovery"]) {
        try {
            blocked[source] = JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(`resident_response_${source}_blocked`) as Row | undefined)?.v ?? "null");
        }
        catch {
            blocked[source] = { reason: "inspection_error" };
        }
    }
    let watchdog: unknown = null;
    try {
        watchdog = JSON.parse((db.prepare("SELECT v FROM meta WHERE k='resident_watchdog_status'").get() as Row | undefined)?.v ?? "null");
    }
    catch {
        watchdog = { gate: "inspection_error" };
    }
    return { profile: { ...publicProfile, last_error: deliveryError || uncertainError || publicProfile.last_error || transportError, telegram_configured: Boolean(telegram_token_file && telegram_user_id && telegram_chat_id), telegram_username: username },
        uncertain_deliveries: uncertain.map(r => r.id),
        response_supervision: supervision ? { ...supervision, blocked } : null,
        daemon_guard: readResidentHealthGuard(),
        pending_requests: store.pendingRequests(1000).length, recent_dismissals: store.recentDismissals(20), typing: store.typingStatus(), dispatch: readResidentDispatch(db), watchdog, outbox: store.outboxCounts(), history,
        deliveries: store.recentOutbox(30).map(({ id, status, error, created_at }) => ({ id, status, error, created_at,
            diagnostic: store.deliveryDiagnostic(id), saved_reply_available: Boolean(store.savedOwnerReply(id)) })) };
}
export interface ResidentApiOptions {
    machine: string;
    storagePath: string;
    ownDevices?: () => string[];
    guestPinnedContacts?: () => string[];
    internalSystemSenders?: () => string[];
    outgoingRoots?: string[];
    captureDirectory?: string;
    browserOriginPolicy?: () => BrowserOriginPolicy;
    callAudio?: ResidentVoiceApiOptions["callAudio"];
    callRecorder?: CallRecorder;
    meetings?: Pick<MeetingsMountOptions, "config" | "dir" | "wiki" | "log" | "now"> & {
        transcriber?: Transcriber | null;
        realtimeToken?: (() => Promise<string>) | null;
    };
    dictate?: Pick<DictateMountOptions, "config" | "log" | "now" | "cleaner"> & {
        transcriber?: ClipTranscriber | null;
    };
    sttLocal?: LocalSttProxy;
    callResponder?: ResidentVoiceApiOptions["responder"];
    dictationCleanup?: () => unknown;
    configPath?: string;
    dictation?: DictationKey;
    dictationFetch?: typeof fetch;
    dictationAllowed?: () => boolean;
    speechFetch?: typeof fetch;
    speechCatalogFetch?: typeof fetch;
    speechCatalogAllowed?: () => boolean;
    speechAllowed?: () => boolean;
    speechFallbackAllowed?: () => boolean;
    transcriptionFallbackAllowed?: () => boolean;
    nativeQueueInspect?: () => Promise<ResidentNativeQueueInspection>;
    controllerDirectory?: string;
    uploadFreeBytes?: (directory: string) => number | null;
    handoverProbes?: () => import("./resident-handover.js").HandoverProbes;
}
export function mountResident(app: Hono, db: DB, auth: Auth, options: ResidentApiOptions): void {
    const store = new ResidentStore(db);
    const initialMachine = options.machine;
    if (!db.readonly && typeof initialMachine === "string" && initialMachine.trim().length > 0)
        db.prepare(`UPDATE resident_profile SET machine=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id='resident' AND machine='' AND enabled=0
      AND (session_uuid IS NULL OR session_uuid='') AND launch_id IS NULL
      AND (launch_bind_nonce_hash IS NULL OR launch_bind_nonce_hash='')`).run(initialMachine);
    ensureWatchdogSchema(db);
    ensureReliabilitySchema(db);
    const audio = options.callAudio;
    const dictation = options.dictation ?? (audio ? dictationKey(() => audio.keySource?.() ?? { kind: "file" }, () => audio.config?.()?.apiKeyFile ?? null, readCallAudioKey) : undefined);
    mountResidentVoice(app, db, { machine: options.machine, originPolicy: options.browserOriginPolicy, callAudio: options.callAudio,
        sttFallbackAllowed: options.transcriptionFallbackAllowed, stt: dictation ? { key: dictation, fetch: options.dictationFetch } : undefined, responder: options.callResponder, sttLocal: options.sttLocal });
    mountVoiceChoice(app, db, auth, () => audio?.local?.config() ?? null);
    mountSttChoice(app, db, auth, () => !!options.sttLocal?.configured());
    if (options.callRecorder)
        mountCallRecorder(app, db, auth, options.callRecorder, options.browserOriginPolicy ?? (() => ({ port: 4747 })));
    if (options.meetings)
        mountMeetings(app, db, auth, { ...options.meetings, ownDevices: options.ownDevices ?? (() => []), hubMachine: options.machine,
            originPolicy: options.browserOriginPolicy,
            transcriber: options.meetings.transcriber !== undefined ? options.meetings.transcriber : dictation ? elevenTranscriber(dictation, options.dictationFetch) : null,
            realtimeToken: options.meetings.realtimeToken !== undefined ? options.meetings.realtimeToken
                : dictation ? async () => mintDictationToken((await dictation.open()).trim(), options.dictationFetch) : null });
    if (options.dictate)
        mountDictate(app, auth, { ...options.dictate, ownDevices: options.ownDevices ?? (() => []), hubMachine: options.machine,
            transcriber: options.dictate.transcriber !== undefined ? options.dictate.transcriber : dictation ? elevenClipTranscriber(dictation, options.dictationFetch) : null });
    mountResidentNotifications(app, db, auth, { machine: options.machine });
    mountOwnerAttachmentNotifications(app, db, auth, options);
    const speech = messageSpeech(db, { key: dictation, defaultVoice: () => audio?.config?.()?.voiceId ?? null,
        model: () => audio?.config?.()?.model ?? null, cacheDir: path.join(options.storagePath, "speech-cache"),
        voiceChoice: () => readVoiceChoice(db).defaultProvider, local: audio?.local, log: m => console.log(m),
        fetch: options.speechFetch, catalogFetch: options.speechCatalogFetch, catalogAllowed: options.speechCatalogAllowed, allowed: options.speechAllowed, fallbackAllowed: options.speechFallbackAllowed });
    mountResidentChat(app, db, auth, { storagePath: options.storagePath, machine: options.machine, ownDevices: options.ownDevices, browserOriginPolicy: options.browserOriginPolicy,
        dictationLanguages: () => {
            const languages = liveLanguages(options.meetings?.config().languages);
            return languages.length ? { model_id: MEETING_LIVE_MODEL, languages } : undefined;
        },
        dictation, dictationFetch: options.dictationFetch, dictationAllowed: options.dictationAllowed, speech, uploadFreeBytes: options.uploadFreeBytes });
    db.exec(`CREATE TABLE IF NOT EXISTS resident_progress (
    request_id INTEGER NOT NULL REFERENCES resident_requests(id),progress_key TEXT NOT NULL,ledger_message_id INTEGER NOT NULL,
    PRIMARY KEY(request_id,progress_key))`);
    if (!(db.prepare("PRAGMA table_info(resident_progress)").all() as Row[]).some(c => c.name === "revision"))
        db.exec("ALTER TABLE resident_progress ADD COLUMN revision TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS resident_reply_batches (
    reply_hash TEXT PRIMARY KEY,request_ids_json TEXT NOT NULL,ledger_message_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
    ensureGuestAttachmentSchema(db);
    setGuestAttachmentDirectory(db, path.join(options.storagePath, "guest-attachments"));
    setGuestUploadDirectory(db, path.join(options.storagePath, "incoming", "guest"));
    const operator = (c: any) => { const a = auth(c); return a.ok && (!a.machine || a.machine === options.machine); };
    mountResidentRecoveryReports(app, db, { operator, machine: options.machine });
    mountNativeRuntimeAcceptance(app, db, { operator, machine: options.machine, residentSession: () => store.getProfile().session_uuid });
    mountResidentNativeCanary(app, db, { operator, machine: options.machine, profile: () => store.getProfile(), inspect: options.nativeQueueInspect });
    mountResidentHandover(app, db, auth, { machine: options.machine, browserOriginPolicy: options.browserOriginPolicy, stateDirectory: path.join(options.storagePath, "state"), probes: options.handoverProbes ?? (() => defaultHandoverProbes(db)) });
    mountResidentMove(app, db, auth, { machine: options.machine, browserOriginPolicy: options.browserOriginPolicy });
    mountResidentClaudeWake(app, db, { operator, machine: options.machine, profile: () => store.getProfile() });
    mountResidentClaudeSteer(app, db, { operator, machine: options.machine, profile: () => store.getProfile() });
    mountResidentRecovery(app, db, { operator, owner: c => { const a = auth(c); return a.ok && a.machine === null; }, originPolicy: options.browserOriginPolicy, profile: () => store.getProfile() });
    const agent = (c: any) => {
        const a = auth(c), p = store.getProfile(), session = c.req.header("x-earmark-resident-session");
        const allowed = a.ok && a.machine === p.machine && p.session_uuid && session === p.session_uuid && !ignoredSession(db, p.machine, p.session_uuid) &&
            residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), false);
        if (allowed)
            recordHandoverReady(db, p, c.req.header(RESIDENT_SECRET_HEADER));
        return allowed;
    };
    app.get(RESIDENT_API + "/runtime/binding", c => {
        c.header("Cache-Control", "no-store");
        const a = auth(c), p = store.getProfile();
        if (!a.ok || a.machine !== p.machine || !p.enabled || !p.session_uuid || p.launch_id == null ||
            c.req.header("x-earmark-resident-session") !== p.session_uuid || ignoredSession(db, p.machine, p.session_uuid) ||
            checkResidentSecret(db, p, c.req.header(RESIDENT_SECRET_HEADER)) !== "valid")
            return c.json({ error: "Current private resident binding required." }, 403);
        const launch = db.prepare("SELECT tmux_pane_id,cwd FROM launches WHERE id=? AND machine=? AND status='launched'").get(p.launch_id, p.machine) as Row | undefined;
        if (!launch?.tmux_pane_id || launch.cwd !== p.cwd)
            return c.json({ error: "Current resident launch unavailable." }, 409);
        return c.json({ session_uuid: p.session_uuid, launch_id: p.launch_id, pane_id: launch.tmux_pane_id, cwd: p.cwd });
    });
    mountResidentSecret(app, db, { operator, profile: () => store.getProfile() });
    const error = (c: any, text: string, code: 400 | 401 | 403 | 404 | 409 = 400) => c.json({ error: text }, code);
    mountResidentClaudeHook(app, db, { machine: options.machine, operator, profile: () => store.getProfile(),
        agent: c => !!agent(c) && residentSecretAllows(db, store.getProfile(), c.req.header(RESIDENT_SECRET_HEADER), true) });
    mountResidentAgentPins(app, db, { agent: c => !!agent(c) && residentSecretAllows(db, store.getProfile(), c.req.header(RESIDENT_SECRET_HEADER), true), operator, resident: () => store.getProfile(), auth,
        ownDevices: () => options.ownDevices?.() ?? [], systemSenders: () => options.internalSystemSenders?.() as string[] });
    mountResidentGuidance(app, db, {
        agent: c => !!agent(c) && residentSecretAllows(db, store.getProfile(), c.req.header(RESIDENT_SECRET_HEADER), true),
        resident: () => store.getProfile(), auth,
        ownDevices: () => options.ownDevices?.() ?? [], systemSenders: () => options.internalSystemSenders?.() as string[],
    });
    app.get(RESIDENT_API + "/outbox/:id/saved-reply", c => {
        if (c.req.header("x-earmark-resident-session") !== undefined ? !agent(c) : !operator(c))
            return error(c, "Use the hub operator or Resident's bound native session.", 403);
        const id = Number(c.req.param("id"));
        if (!Number.isSafeInteger(id) || id < 1)
            return error(c, "Invalid delivery ID.");
        const saved = store.savedOwnerReply(id);
        if (!saved)
            return error(c, "No unconfirmed owner reply is available at this destination.", 404);
        const p = store.getProfile();
        const parts = store.outboxForRequest(saved.request_id!).filter(r => r.chat_id === p.telegram_chat_id)
            .map(({ id, part_index, kind, body, status, created_at }) => ({ id, part_index, kind, body, status, created_at }));
        c.header("Cache-Control", "no-store");
        return c.json({ reply: saved, parts, delivery_confirmed: false, retry_performed: false });
    });
    app.get(RESIDENT_API + "/recovered-drafts", c => {
        if (!operator(c))
            return error(c, "Hub operator access required.", 403);
        const directory = path.join(EARMARK_DIR, "recovered-drafts");
        const names = fs.existsSync(directory) ? fs.readdirSync(directory).filter(n => /^[a-f0-9]{64}\.json$/.test(n)) : [];
        const drafts = names.slice(-100).flatMap(name => {
            try {
                return [{ id: name.slice(0, -5), ...JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")) }];
            }
            catch {
                return [];
            }
        });
        c.header("Cache-Control", "no-store");
        return c.json({ drafts, restore: "Copy the exact text into the same conversation when idle, after finishing queued work. Restoring a draft does not authorize submitting it." });
    });
    app.get(RESIDENT_API, c => {
        if (!auth(c).ok)
            return error(c, "Authentication required.", 401);
        const status = residentStatus(db);
        return c.json(operator(c) || agent(c) ? status : residentMachineStatus(status));
    });
    app.get(RESIDENT_API + "/runtime/dispatch", c => {
        if (!operator(c))
            return error(c, "Hub operator access required.", 403);
        c.header("Cache-Control", "no-store");
        return c.json({ current: readResidentDispatch(db), history: dispatchHistory(db) });
    });
    app.get(RESIDENT_API + "/runtime/watchdog", c => {
        if (!operator(c))
            return error(c, "Hub operator access required.", 403);
        c.header("Cache-Control", "no-store");
        return c.json({ watchdog: residentStatus(db).watchdog });
    });
    app.get(RESIDENT_API + "/runtime/reliability", c => {
        if (!operator(c))
            return error(c, "Local operator access required.", 403);
        c.header("Cache-Control", "no-store");
        const snapshot = reliabilitySnapshot(db, Date.now(), options.controllerDirectory ??
            (path.basename(options.storagePath) === "resident" ? path.join(path.dirname(options.storagePath), "resident-health-guard") : undefined));
        if (c.req.query("view") === "guard") {
            const result = guardReliabilityResult(Object.assign(snapshot, { recovery_owner: recoveryOwnerSummary(db, options.machine), runtime_build: recoveryRuntimeBuild }));
            return c.json(result.body, result.status);
        }
        return c.json(snapshot);
    });
    app.post(RESIDENT_API + "/runtime/receipt", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const b = await c.req.json().catch(() => null);
        if (!b || Object.keys(b).sort().join(',') !== "binding_sha256,dispatch_id" || !UUID.test(b.dispatch_id ?? "") || !/^[a-f0-9]{64}$/.test(b.binding_sha256 ?? ""))
            return error(c, "Supply the exact native dispatch ID and binding digest received in the inbox.");
        ensureReliabilitySchema(db);
        return explicitDispatchRead(db, store.getProfile(), b.dispatch_id, b.binding_sha256) ? c.json({ ok: true, dispatch_id: b.dispatch_id, read_acknowledged: true, task_complete: false })
            : error(c, "No canonical native USER receipt for this exact bound dispatch has been observed.", 409);
    });
    app.get(RESIDENT_API + "/runtime/captures/:id", c => {
        if (!operator(c))
            return error(c, "Hub operator access required.", 403);
        const id = c.req.param("id") ?? "";
        if (!/^[a-f0-9]{64}$/.test(id))
            return error(c, "Unknown capture.", 404);
        try {
            const file = path.join(options.captureDirectory ?? path.join(EARMARK_DIR, "resident-captures"), id + ".json"), stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2000000 || (stat.mode & 0o077))
                return error(c, "Capture unavailable.", 404);
            c.header("Cache-Control", "no-store");
            return c.json(JSON.parse(fs.readFileSync(file, "utf8")));
        }
        catch {
            return error(c, "Capture unavailable.", 404);
        }
    });
    app.patch(RESIDENT_API, async (c) => {
        if (!operator(c))
            return error(c, "Use the dashboard or the hub's own machine identity.", 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b))
            return error(c, "A settings object is required.");
        const allowed = new Set(["enabled", "name", "handle", "machine", "harness", "model", "reasoning_effort", "cwd", "telegram_enabled", "telegram_token_file", "telegram_user_id", "telegram_chat_id", "takeover_handle"]);
        if (Object.keys(b).some(k => !allowed.has(k)))
            return error(c, "Unknown Resident setting.");
        const p = store.getProfile(), proposed = { ...p, ...b } as ResidentProfile;
        const changesPairBinding = () => ["handle", "machine", "harness", "model", "reasoning_effort", "cwd", "takeover_handle"].some(k => b[k] !== undefined && b[k] !== (p as any)[k]);
        if (changesPairBinding() && pairOwnsInputRoute(db))
            return error(c, "Selected native pair identity cannot be changed through legacy settings.", 409);
        for (const field of ["enabled", "telegram_enabled", "takeover_handle"])
            if (b[field] !== undefined && typeof b[field] !== "boolean")
                return error(c, "Use true or false for switches.");
        if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(proposed.handle) || ["human", "earmark", "all"].includes(proposed.handle))
            return error(c, "Invalid Resident handle.");
        if (typeof proposed.name !== "string" || !proposed.name.trim() || proposed.name.length > 40 || /[\x00-\x1f\x7f]/.test(proposed.name))
            return error(c, "Use a short, single-line name.");
        if (proposed.machine !== options.machine)
            return error(c, "Resident runs on this hub's machine.");
        if (!["codex", "claude-code", "antigravity"].includes(proposed.harness))
            return error(c, "Choose Codex, Claude Code or Antigravity.");
        if (proposed.harness === "antigravity" && (antigravityEffort(proposed.model) === null || proposed.reasoning_effort !== antigravityEffort(proposed.model)))
            return error(c, "Choose an approved Antigravity model and the effort its id names.");
        if (proposed.model !== null && (typeof proposed.model !== "string" || !/^[A-Za-z0-9._\/:-]{1,64}(?:\[[A-Za-z0-9]{1,8}\])?$/.test(proposed.model)))
            return error(c, "Invalid model name.");
        if (proposed.reasoning_effort !== null && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(proposed.reasoning_effort))
            return error(c, "Invalid reasoning setting.");
        if (proposed.cwd && (typeof proposed.cwd !== "string" || !path.isAbsolute(proposed.cwd) || ignoresPath(db, proposed.machine, proposed.cwd)))
            return error(c, "Choose an available absolute workspace folder.");
        const identityChange = ["harness", "handle", "machine", "cwd"].some(k => (proposed as any)[k] !== (p as any)[k]);
        if (identityChange && (p.session_uuid || p.launch_id))
            return error(c, "Pause Resident and finish the current session handover before changing its identity or workspace.", 409);
        for (const field of ["telegram_user_id", "telegram_chat_id"]) {
            const value = (proposed as any)[field];
            if (value !== null && (typeof value !== "string" || !/^\d{1,20}$/.test(value)))
                return error(c, "Use a private Telegram user/chat ID.");
        }
        if (proposed.telegram_user_id && proposed.telegram_chat_id && proposed.telegram_user_id !== proposed.telegram_chat_id)
            return error(c, "Resident's Telegram chat must belong to its allowlisted owner.");
        if (proposed.telegram_token_file !== null && (typeof proposed.telegram_token_file !== "string" || !path.isAbsolute(proposed.telegram_token_file)))
            return error(c, "Use an absolute path to the private bot token file.");
        if (proposed.enabled) {
            try {
                if (!proposed.cwd || !fs.statSync(proposed.cwd).isDirectory())
                    return error(c, "Set up Resident's workspace before enabling it.");
            }
            catch {
                return error(c, "Resident's workspace is unavailable.");
            }
            if (proposed.telegram_enabled && !(proposed.telegram_token_file && proposed.telegram_user_id && proposed.telegram_chat_id))
                return error(c, "Configure Telegram before enabling its connection.");
        }
        if (b.enabled === true) {
            try {
                if (residentInputState(db).voice || residentInputState(db).lifecycle || residentInputState(db).pairPending || residentInputState(db).pairConflict)
                    return error(c, "Pending native pair input must be reconciled before enabling Resident.", 409);
                if (pendingWake(db)?.transport === "native-queue")
                    return error(c, "Native queued input must be reconciled and drained before enabling or resuming Resident.", 409);
            }
            catch {
                return error(c, "Pending native input needs inspection before enabling Resident.", 409);
            }
        }
        const laterKill = p.session_uuid ? db.prepare(`SELECT k.* FROM kills k WHERE k.machine=? AND k.session_uuid=?
      AND (k.harness=? OR k.harness IS NULL) AND k.status IN ('pending','claimed','done')
      AND k.created_at>COALESCE((SELECT created_at FROM launches WHERE id=?),'') ORDER BY k.created_at DESC LIMIT 1`)
            .get(p.machine, p.session_uuid, p.harness, p.launch_id) as Row | undefined : undefined;
        if (b.enabled === true && !p.enabled && laterKill && laterKill.status !== "done")
            return error(c, "Resident's stop is still in progress. Wait for it to finish before resuming.", 409);
        const collision = db.prepare("SELECT handle FROM ledger_agents WHERE display_name=? COLLATE NOCASE AND handle!=?").get(proposed.name, proposed.handle);
        if (collision)
            return error(c, "That display name belongs to another agent.", 409);
        const old = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(proposed.handle) as Row | undefined;
        const oldOwner = old && (old.machine !== proposed.machine || (old.harness && old.harness !== proposed.harness) ||
            (old.session_uuid && old.session_uuid !== p.session_uuid));
        if (oldOwner && !proposed.takeover_handle)
            return error(c, "Explicitly confirm the old Resident identity handover first.", 409);
        if (p.enabled && p.telegram_enabled && ["telegram_token_file", "telegram_user_id", "telegram_chat_id"].some(k => b[k] !== undefined && b[k] !== (p as any)[k]))
            return error(c, "Pause Resident before changing its Telegram connection.", 409);
        const applied = db.transaction(() => {
            if (pairOwnsInputRoute(db)) {
                const latest = store.getProfile();
                const fields = ["handle", "machine", "harness", "model", "reasoning_effort", "cwd", "takeover_handle", "session_uuid", "launch_id", "launch_bind_nonce_hash"];
                if (fields.some(k => (latest as any)[k] !== (p as any)[k] || b[k] !== undefined && b[k] !== (latest as any)[k]))
                    return false;
                if (b.enabled === true && ((!p.enabled && laterKill?.status === "done") || p.launch_id && db.prepare("SELECT 1 FROM launches WHERE id=? AND status='failed' AND error='Resident was paused before launch.'").get(p.launch_id)))
                    return false;
            }
            if (changesPairBinding() && pairOwnsInputRoute(db))
                return false;
            if (b.enabled === true) {
                try {
                    if (residentInputState(db).voice || residentInputState(db).lifecycle || residentInputState(db).pairPending || residentInputState(db).pairConflict || pendingWake(db)?.transport === "native-queue")
                        return false;
                }
                catch {
                    return false;
                }
            }
            store.patchProfile(b as ResidentProfilePatch);
            if (b.enabled === false) {
                if (residentInputState(db).pairPending)
                    store.patchProfile({ runtime_wake_uncertain: true, last_error: store.getProfile().last_error ?? "Pending native pair input is preserved while Resident is paused." });
                else
                    try {
                        const intent = pendingWake(db);
                        if (intent?.transport === "native-queue")
                            stopResidentNativeQueue({ db, store }, intent);
                    }
                    catch {
                        store.patchProfile({ runtime_wake_uncertain: true, last_error: "Pending native input needs inspection; Resident is paused." });
                    }
            }
            if (b.enabled === false && p.launch_id && !residentInputState(db).lifecycle && !residentInputState(db).voice)
                db.prepare("UPDATE launches SET status='failed',error='Resident was paused before launch.',done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'").run(p.launch_id);
            if (b.enabled === true && p.launch_id && db.prepare("SELECT 1 FROM launches WHERE id=? AND status='failed' AND error='Resident was paused before launch.'").get(p.launch_id))
                store.patchProfile({ launch_id: null, launch_bind_nonce_hash: null, last_error: null });
            if (b.enabled === true && !p.enabled && laterKill?.status === "done") {
                db.prepare("INSERT INTO meta(k,v) VALUES ('resident_resume_ack',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(new Date().toISOString());
                store.patchProfile({ launch_id: null, launch_bind_nonce_hash: null, runtime_wake_uncertain: false, runtime_last_wake_at: null, runtime_last_wake_request_id: null, last_error: null });
            }
            if (proposed.handle !== p.handle) {
                const queued = db.prepare("SELECT ledger_message_id id FROM resident_requests WHERE status='pending' AND ledger_message_id IS NOT NULL").all() as Row[];
                for (const row of queued) {
                    db.prepare("UPDATE ledger_messages SET to_addr=? WHERE id=? AND from_handle='human' AND to_addr=?").run(proposed.handle, row.id, p.handle);
                    recordMessage(db, row.id, []);
                }
            }
            return true;
        })();
        if (!applied)
            return error(c, "Pending native input changed; reconcile and drain it before enabling Resident.", 409);
        if (!old)
            db.prepare("INSERT INTO ledger_agents(handle,display_name,machine,harness,purpose,external) VALUES (?,?,?,?,?,0)")
                .run(proposed.handle, proposed.name, proposed.machine, proposed.harness, "Owner's resident assistant");
        return c.json(residentStatus(db));
    });
    ensureOwnerInputSchema(db);
    app.post(RESIDENT_API + "/requests", async (c) => {
        const a = auth(c);
        if (!a.ok || a.machine)
            return error(c, "Send a message from your signed-in dashboard.", 403);
        const b = await c.req.json().catch(() => null);
        if (!b || !UUID.test(b.request_id ?? "") || typeof b.body !== "string" || !b.body.trim() || b.body.length > 16000)
            return error(c, "A message and unique request ID are required (maximum 16,000 characters).");
        if (agentOriginText(b.body))
            return c.json(agentOriginRefusal(), 422);
        const owner = ownerProvenance(c, db, b.body, b.input, options.browserOriginPolicy);
        let dictation = null as PendingDictation | null;
        const result = db.transaction(() => {
            const received = receiveResidentRequest(db, { source: "earmark", source_event_id: b.request_id, sender_id: "human", body: b.body });
            if (received.created)
                recordOwnerInput(db, [received.request.ledger_message_id], "resident_request", owner, String(received.request.id));
            if (received.created && received.request.ledger_message_id != null)
                dictation = recordDictation(db, received.request.ledger_message_id, "resident_request", b.body, b.dictation, 0);
            return received;
        })();
        if (dictation)
            void startDictationCleanup(db, dictation, () => { });
        return c.json({ ok: true, ...result });
    });
    app.post(RESIDENT_API + "/bind", async (c) => {
        const a = auth(c), p = store.getProfile(), b = await c.req.json().catch(() => null);
        if (!a.ok || a.machine !== p.machine || !p.enabled || !p.launch_id)
            return error(c, "No Resident launch is awaiting this device's binding.", 403);
        let priorBinding: Row | null = null;
        try {
            priorBinding = JSON.parse((db.prepare("SELECT v FROM meta WHERE k='resident_binding_receipt'").get() as Row | undefined)?.v ?? "null");
        }
        catch { }
        const expectedHash = p.launch_bind_nonce_hash || (priorBinding?.launch_id === p.launch_id && priorBinding?.session_uuid === p.session_uuid ? priorBinding.nonce_hash : null);
        if (!b || typeof b.nonce !== "string" || b.nonce.length > 128 || typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash) || !timingSafeEqual(Buffer.from(hash(b.nonce)), Buffer.from(expectedHash)))
            return error(c, "Invalid launch binding.", 403);
        const launch = db.prepare("SELECT * FROM launches WHERE id=? AND machine=?").get(p.launch_id, p.machine) as Row | undefined;
        if (!launch || launch.status !== "launched" || !launch.tmux_target || launch.tmux_pane_id !== b.pane_id)
            return error(c, "Wait for this Resident launch to report its exact pane.", 409);
        const identities = p.harness === "antigravity"
            ? (launch.harness === "antigravity" ? [launchPaneSession(reportedPanes(db, p.machine), launch as {
                    id: number;
                    harness: string;
                    tmux_pane_id: string | null;
                })].filter(Boolean).map(session_uuid => ({ session_uuid })) : [])
            : db.prepare(`SELECT DISTINCT session_uuid FROM session_runtime WHERE machine=? AND harness=? AND tmux_target=? AND updated_at>=?`)
                .all(p.machine, p.harness, launch.tmux_target, launch.created_at) as Row[];
        if (identities.length !== 1 || !UUID.test(identities[0].session_uuid))
            return error(c, "Wait for Resident's native session identity report.", 409);
        const uuid = identities[0].session_uuid;
        if ((b.session_uuid && b.session_uuid !== uuid) || (p.session_uuid && p.session_uuid !== uuid) || ignoredSession(db, p.machine, uuid))
            return error(c, "This is not the expected Resident conversation.", 403);
        const previous = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(p.handle) as Row | undefined;
        const previousOwner = previous && (previous.machine !== p.machine || (previous.harness && previous.harness !== p.harness) ||
            (previous.session_uuid && previous.session_uuid !== uuid));
        if (previousOwner && !p.takeover_handle)
            return error(c, "The old Resident identity has not been handed over.", 409);
        const other = db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? AND handle!=?").get(uuid, p.handle) as Row | undefined;
        if (other)
            return error(c, "This native session already belongs to another agent.", 409);
        if (pairOwnsInputRoute(db))
            return error(c, "Selected native pair ownership cannot be replaced by a legacy launch binding.", 409);
        const firstBind = Boolean(p.launch_bind_nonce_hash);
        const bound = db.transaction(() => {
            if (pairOwnsInputRoute(db))
                return false;
            if (previousOwner)
                db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES ('resident_previous_identity',?)").run(JSON.stringify(previous));
            db.prepare(`INSERT INTO ledger_agents(handle,display_name,machine,harness,session_uuid,purpose,external,last_seen)
        VALUES (?,?,?,?,?,'Owner''s resident assistant',0,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ON CONFLICT(handle) DO UPDATE SET display_name=excluded.display_name,machine=excluded.machine,harness=excluded.harness,
          session_uuid=excluded.session_uuid,purpose=excluded.purpose,external=0,last_seen=excluded.last_seen`)
                .run(p.handle, p.name, p.machine, p.harness, uuid);
            try {
                const w = pendingWake(db);
                if (w && w.transport !== "native-queue" && w.launchId !== p.launch_id && w.sessionUuid === uuid)
                    db.prepare("DELETE FROM meta WHERE k='resident_wake_pending' AND json_extract(v,'$.id')=?").run(w.id);
            }
            catch { }
            store.patchProfile({ session_uuid: uuid, launch_bind_nonce_hash: null, takeover_handle: false, last_error: null, runtime_wake_uncertain: false });
            db.prepare("INSERT INTO meta(k,v) VALUES ('resident_binding_receipt',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                .run(JSON.stringify({ launch_id: p.launch_id, session_uuid: uuid, nonce_hash: expectedHash }));
            return { secret: issueResidentSecret(db, store.getProfile(), firstBind) };
        })();
        if (!bound)
            return error(c, "Native pair input changed while binding was verified.", 409);
        c.header("Cache-Control", "no-store");
        return c.json({ ok: true, handle: p.handle, session_uuid: uuid, launch_id: p.launch_id, ...(bound.secret ? { secret: bound.secret } : {}) });
    });
    app.get(RESIDENT_API + "/inbox", c => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        cancelInvalidGuestRequests(db);
        const profile = store.getProfile(), requests = visibleResidentRequests(db, store, profile);
        const status = residentStatus(db);
        const undelivered_replies = status.uncertain_deliveries.flatMap(id => {
            const saved = store.savedOwnerReply(id);
            return saved ? [{ outbox_id: id, request_id: saved.request_id, read_path: `${RESIDENT_API}/outbox/${id}/saved-reply`, read_command: `saved-reply ${id}`, delivery_confirmed: false }] : [];
        });
        const dispatch = db.prepare("SELECT id,binding_sha256 FROM resident_dispatch_receipts WHERE session_uuid=? AND launch_id=? ORDER BY created_at DESC LIMIT 1").get(profile.session_uuid, profile.launch_id) as {
            id: string;
            binding_sha256: string;
        } | undefined;
        const work = dispatch ? db.prepare("SELECT kind,ref_id AS id,revision FROM resident_dispatch_work WHERE dispatch_id=? ORDER BY kind,ref_id").all(dispatch.id) : [];
        return c.json({ profile: status.profile, undelivered_replies,
            handling_receipt: dispatch ? { dispatch_id: dispatch.id, binding_sha256: dispatch.binding_sha256, work_refs: work, command: `receipt ${dispatch.id} --binding ${dispatch.binding_sha256}`, automatic_inbox_ack_is_handling: false } : null,
            ...(undelivered_replies.length ? { recovery_note: "These answers are already composed; Telegram delivery is unknown. Read the saved reply before further action. Do not replay completed tools or resend an uncertain delivery." } : {}),
            requests: requests.map(request => ({ ...request,
                revision: residentRequestRevision(request),
                ...(callTurnContext(request) ? { live_call: callTurnContext(request) } : {}),
                origin: request.guest_access_token_id == null ? "owner" : "external_guest",
                reply_recipient: request.guest_access_token_id == null ? "human" : request.sender_id })) });
    });
    app.post(RESIDENT_API + "/inbox/ack", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const body = await c.req.json().catch(() => null);
        if (!body || Object.keys(body).some(key => key !== "requests") || !Array.isArray(body.requests) || body.requests.length > 50 ||
            body.requests.some((row: any) => !Number.isSafeInteger(row?.id) || row.id < 1 || !/^([a-f0-9]{64})$/.test(row?.revision ?? "")) ||
            new Set(body.requests.map((row: any) => row.id)).size !== body.requests.length)
            return error(c, "Supply the exact received inbox IDs and revisions.");
        try {
            return c.json(db.transaction(() => {
                if (!agent(c))
                    throw new Error("The native session changed.");
                const requests = body.requests.map((row: any) => {
                    const request = store.request(row.id);
                    if (!request || request.status === "cancelled" || residentRequestRevision(request) !== row.revision)
                        throw new Error("The request snapshot changed; read the inbox again.");
                    return request;
                });
                acknowledgeResidentInbox(db, store.getProfile(), requests);
                const current = store.getProfile();
                if (current.last_error?.startsWith("Resident watchdog: ") && !watchdogDemand(db, current))
                    store.patchProfile({ last_error: null });
                return { ok: true, acknowledged_request_ids: requests.filter((r: any) => Boolean(db.prepare("SELECT 1 FROM resident_request_reads WHERE request_id=? AND session_uuid=? AND revision=?")
                        .get(r.id, current.session_uuid, residentRequestRevision(r)))).map((r: any) => r.id) };
            })());
        }
        catch (e) {
            return error(c, e instanceof Error ? e.message : "Inbox receipt could not be saved.", 409);
        }
    });
    app.post(RESIDENT_API + "/reply-many", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const b = await c.req.json().catch(() => null);
        let input: ReturnType<typeof coalescedReplyInput>;
        try {
            if (!b || Object.keys(b).some(key => !["requests", "body"].includes(key)))
                throw new Error("Only request snapshots and reply text are supported.");
            input = coalescedReplyInput(b.requests, b.body);
        }
        catch (e) {
            return error(c, e instanceof Error ? e.message : "Invalid grouped reply.");
        }
        try {
            const saved = db.transaction(() => {
                if (!agent(c))
                    throw new Error("Resident's bound session changed. Read its inbox again.");
                const p = store.getProfile();
                const requests = input.requests.map(ref => {
                    const r = store.request(ref.id);
                    if (!r || r.status === "cancelled" || residentRequestRevision(r) !== ref.revision)
                        throw new Error("A request changed or is unavailable. Read the inbox again before replying.");
                    if (r.guest_access_token_id != null || !((r.source === "telegram" && r.sender_id === p.telegram_user_id &&
                        r.chat_id === p.telegram_chat_id && Boolean(p.telegram_chat_id)) || (r.source === "earmark" && r.sender_id === "human" && r.chat_id == null)))
                        throw new Error("Grouped replies support only verified Owner requests at the current destination.");
                    return r;
                });
                const anchor = requests[requests.length - 1];
                if (requests.some(r => r.source !== anchor.source || r.sender_id !== anchor.sender_id || r.chat_id !== anchor.chat_id))
                    throw new Error("Grouped replies cannot mix sources, senders or channels.");
                const digest = hash(JSON.stringify({ type: "resident-reply-many-v1", ...input }));
                const prior = db.prepare("SELECT ledger_message_id FROM resident_reply_batches WHERE reply_hash=?").get(digest) as {
                    ledger_message_id: number;
                } | undefined;
                if (prior) {
                    if (requests.some(r => r.status !== "answered" || r.reply_hash !== digest))
                        throw new Error("The prior grouped reply no longer matches these requests.");
                    return { ok: true, reused: true, request_ids: requests.map(r => r.id), ledger_message_id: prior.ledger_message_id, chat: chatAfterReply(anchor),
                        deliveries: store.outboxForRequest(anchor.id).map(({ id, status }) => ({ id, status })) };
                }
                if (requests.some(r => r.status !== "pending"))
                    throw new Error("A request already has a reply. No grouped reply was saved.");
                const ledgerId = residentLedgerMessage(db, p.handle, "human", input.body, anchor.ledger_message_id);
                let anchorFinalIds: number[] = [];
                for (const r of requests)
                    store.completeRequest(r.id, digest, r.id === anchor.id && r.source === "telegram"
                        ? [{ kind: "text", chat_id: p.telegram_chat_id!, body: input.body, reply_to_message_id: r.source_message_id }] : [], (_request, createdIds) => { if (r.id === anchor.id)
                        anchorFinalIds = createdIds; });
                if (anchor.source === "telegram")
                    for (const r of requests)
                        recordResponseFinalDeliveries(db, r, anchorFinalIds);
                db.prepare("INSERT INTO resident_reply_batches(reply_hash,request_ids_json,ledger_message_id) VALUES (?,?,?)")
                    .run(digest, JSON.stringify(requests.map(r => r.id)), ledgerId);
                for (const r of requests)
                    genuineHandling(db, p, r.id, residentRequestRevision(r), "final");
                return { ok: true, reused: false, request_ids: requests.map(r => r.id), ledger_message_id: ledgerId, chat: chatAfterReply(anchor),
                    deliveries: store.outboxForRequest(anchor.id).map(({ id, status }) => ({ id, status })) };
            })();
            const caveats = saved.reused ? null : replyCaveatReminder(db, store.getProfile().handle, saved.request_ids);
            return c.json({ ...saved, ...(caveats ?? {}) });
        }
        catch (e) {
            return error(c, e instanceof Error ? e.message : "Grouped reply could not be saved.", 409);
        }
    });
    app.post(RESIDENT_API + "/progress", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const b = await c.req.json().catch(() => null), p = store.getProfile();
        if (b?.files !== undefined && (!Array.isArray(b.files) || b.files.length !== 0))
            return error(c, PROGRESS_FILE_ERROR);
        if (!b || !Number.isSafeInteger(b.request_id) || typeof b.body !== "string" || !b.body.trim() || Array.from(b.body).length > 4000)
            return error(c, "Supply a request ID and a short progress update.");
        const r = store.request(b.request_id);
        if (!r || r.status !== "pending")
            return error(c, "This request is no longer pending.", 409);
        if (r.source === "telegram" && r.chat_id !== p.telegram_chat_id)
            return error(c, "This request belongs to a different Telegram configuration.", 409);
        let recipient: string;
        try {
            recipient = guestReplyRecipient(db, r) ?? "human";
        }
        catch (e) {
            if (!(e instanceof GuestResidentError))
                throw e;
            cancelInvalidGuestRequests(db);
            return error(c, e.message, e.status);
        }
        const key = hash(b.body);
        let result: {
            id: number;
            reused: boolean;
        };
        try {
            result = db.transaction(() => {
                const target = guestReplyRecipient(db, r) ?? recipient;
                const previous = db.prepare("SELECT ledger_message_id FROM resident_progress WHERE request_id=? AND progress_key=?").get(r.id, key) as Row | undefined;
                acknowledgeResidentInbox(db, p, [r]);
                if (p.last_error?.startsWith("Resident watchdog: ") && !watchdogDemand(db, store.getProfile()))
                    store.patchProfile({ last_error: null });
                if (previous)
                    return { id: previous.ledger_message_id, reused: true };
                const id = residentLedgerMessage(db, p.handle, target, b.body, r.ledger_message_id);
                if (r.source === "telegram") {
                    const delivery = db.prepare(`INSERT INTO resident_outbox(request_id,part_index,kind,body,chat_id,reply_to_message_id)
            VALUES (NULL,0,'text',?,?,?)`).run(b.body, r.chat_id, r.source_message_id);
                    recordResponseProgressDelivery(db, r, Number(delivery.lastInsertRowid));
                }
                db.prepare("INSERT INTO resident_progress(request_id,progress_key,ledger_message_id,revision) VALUES (?,?,?,?)").run(r.id, key, id, residentRequestRevision(r));
                genuineHandling(db, p, r.id, residentRequestRevision(r), "progress");
                return { id, reused: false };
            })();
        }
        catch (e) {
            if (!(e instanceof GuestResidentError))
                throw e;
            cancelInvalidGuestRequests(db);
            return error(c, e.message, e.status);
        }
        return c.json({ ok: true, ...result });
    });
    app.get(RESIDENT_API + "/corrections", c => {
        const ownerBrowser = () => {
            const a = auth(c);
            if (!a.ok || a.machine || c.req.header("x-earmark-resident-session") || c.req.header("authorization"))
                return false;
            const principal = ownerBrowserSession(c, db);
            if (!principal || !options.browserOriginPolicy)
                return false;
            const origin = verifiedBrowserOrigin(c, options.browserOriginPolicy());
            return Boolean(origin && sameBrowserOrigin(c, origin));
        };
        if (!agent(c) && !ownerBrowser())
            return error(c, "Use Resident's bound native session or the signed-in dashboard.", 403);
        const raw = c.req.query("since");
        if (raw !== undefined && (raw.length > 40 || !Number.isFinite(Date.parse(raw))))
            return error(c, "since must be an ISO date or time.");
        c.header("Cache-Control", "no-store");
        return c.json({ ok: true, since: raw ? new Date(Date.parse(raw)).toISOString() : null, ...listCorrections(db, raw ? new Date(Date.parse(raw)).toISOString() : null) });
    });
    const dismissalReasonForOwner = (reason: string) => /#\d|\d{3,}/.test(reason) ? "covered by an earlier message" : reason;
    app.post(RESIDENT_API + "/dismiss", async (c) => {
        const owner = () => {
            const a = auth(c);
            if (!a.ok || a.machine || c.req.header("x-earmark-resident-session") || c.req.header("authorization"))
                return false;
            const principal = ownerBrowserSession(c, db);
            if (!principal || !options.browserOriginPolicy)
                return false;
            const origin = verifiedBrowserOrigin(c, options.browserOriginPolicy());
            return Boolean(origin && sameBrowserOrigin(c, origin) && validBrowserCsrf(c, principal));
        };
        const resident = agent(c), by = resident ? `resident:${store.getProfile().session_uuid}` : owner() ? "owner" : null;
        if (!by)
            return error(c, "Use Resident's bound native session or the signed-in dashboard.", 403);
        const b = await c.req.json().catch(() => null);
        const ids: unknown[] = Array.isArray(b?.request_ids) ? b.request_ids : b?.request_id !== undefined ? [b.request_id] : [];
        const reason = typeof b?.reason === "string" ? b.reason.trim() : "";
        if (!ids.length || ids.length > 50 || !ids.every(id => Number.isSafeInteger(id) && (id as number) > 0) || new Set(ids).size !== ids.length ||
            !reason || Array.from(reason).length > 500 || /[\x00-\x1f\x7f]/.test(reason))
            return error(c, "Supply one to fifty request IDs and a short one-line reason.");
        try {
            const results = db.transaction(() => {
                const done = (ids as number[]).map(id => store.dismissRequest(id, by, reason));
                const fresh = done.filter(d => !d.already).map(d => d.request);
                if (resident && fresh.length)
                    residentLedgerMessage(db, store.getProfile().handle, "human", `Closed without replying (${fresh.length}): ${dismissalReasonForOwner(reason)}\n` +
                        fresh.map(r => r.guest_access_token_id != null ? "- an external guest request"
                            : `- ${r.source}: "${residentDismissalPreview(r).first_line}"`).join("\n"));
                return done;
            })();
            const p = store.getProfile();
            if (p.last_error?.startsWith("Resident watchdog: ") && !watchdogDemand(db, p))
                store.patchProfile({ last_error: null });
            const view = ({ request, already }: {
                request: ResidentRequest;
                already: boolean;
            }) => ({ request_id: request.id, already,
                status: request.status, dismissed_at: request.dismissed_at, dismissed_by: request.dismissed_by, dismissed_reason: request.dismissed_reason });
            return c.json(b.request_ids ? { ok: true, dismissed: results.map(view) } : { ok: true, ...view(results[0]) });
        }
        catch (e) {
            if (e instanceof ResidentDismissError)
                return error(c, e.message, e.status);
            throw e;
        }
    });
    const snapshotReplyFiles = (requestId: number, files: unknown[], p: ReturnType<typeof store.getProfile>): string[] => {
        const snapshots: string[] = [];
        const directory = path.join(options.storagePath, "outgoing", String(requestId));
        const roots = options.outgoingRoots ?? [path.join(os.homedir(), "Desktop"), path.join(os.homedir(), "Downloads"), path.join(p.cwd, "output")];
        for (const candidate of files) {
            if (typeof candidate !== "string" || !path.isAbsolute(candidate))
                throw new Error("Only absolute file paths are supported.");
            const real = fs.realpathSync(candidate);
            if (!roots.some(root => { try {
                return withinFolder(real, fs.realpathSync(root));
            }
            catch {
                return false;
            } }))
                throw new Error("Put outgoing files in Desktop, Downloads or Resident's output folder.");
            const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            let bytes: Buffer;
            try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile() || stat.size > 50000000)
                    throw new Error("Outgoing files must be regular files up to 50 MB.");
                bytes = fs.readFileSync(fd);
                if (bytes.length > 50000000)
                    throw new Error("Outgoing file is too large.");
            }
            finally {
                fs.closeSync(fd);
            }
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            const filename = path.basename(real).replace(/[\x00-\x1f\x7f]/g, "_");
            const frozen = path.join(directory, `${hash(bytes).slice(0, 16)}-${filename}`);
            try {
                fs.writeFileSync(frozen, bytes, { flag: "wx", mode: 0o600 });
            }
            catch (e: any) {
                if (e.code !== "EEXIST" || hash(fs.readFileSync(frozen)) !== hash(bytes))
                    throw e;
            }
            snapshots.push(frozen);
        }
        return snapshots;
    };
    const replyFilesDigest = (body: string, snapshots: string[]) => hash(JSON.stringify({ body, files: snapshots.map(f => ({ name: path.basename(f), hash: hash(fs.readFileSync(f)) })) }));
    const dictationNames = registeredNames(db);
    app.get(RESIDENT_API + "/dictation-status", c => {
        if (c.req.header("x-earmark-resident-session") !== undefined ? !agent(c) : !operator(c))
            return error(c, "Use the hub operator or Resident's bound native session.", 403);
        c.header("Cache-Control", "no-store");
        return c.json({ ok: true, ...dictationCleanupStatus(db, { running: options.dictationCleanup ?? (() => undefined),
                configPath: options.configPath ?? CONFIG_PATH, protectedNames: dictationNames }) });
    });
    const chatAfterReply = (request: {
        id: number;
        ledger_message_id: number | null;
    }) => {
        const d = chatDelivery(db, store.getProfile().handle, request);
        return { ...d, summary: `${d.summary} Check again with: resident-agent delivery ${request.id}` };
    };
    app.get(RESIDENT_API + "/requests/:id/delivery", c => {
        if (c.req.header("x-earmark-resident-session") !== undefined ? !agent(c) : !operator(c))
            return error(c, "Use the hub operator or Resident's bound native session.", 403);
        const request = store.request(Number(c.req.param("id")));
        if (!request || request.guest_access_token_id != null)
            return error(c, "Unknown request from Owner.", 404);
        c.header("Cache-Control", "no-store");
        return c.json({ ok: true, chat: chatDelivery(db, store.getProfile().handle, request),
            outbox: store.outboxForRequest(request.id).map(({ id, status }) => ({ id, status })) });
    });
    app.post(RESIDENT_API + "/reply", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const b = await c.req.json().catch(() => null), p = store.getProfile();
        if (!b || !Number.isSafeInteger(b.request_id) || typeof b.body !== "string" || b.body.length > 16000 || !Array.isArray(b.files ?? []) || (b.files ?? []).length > 10 || (!b.body.trim() && !(b.files ?? []).length))
            return error(c, "Supply a request ID, reply text and up to ten files.");
        const request = store.request(b.request_id);
        if (!request)
            return error(c, "Unknown Resident request.", 404);
        if (request.source === "telegram" && request.chat_id !== p.telegram_chat_id)
            return error(c, "This request belongs to a different Telegram configuration.", 409);
        let recipient: string;
        try {
            recipient = guestReplyRecipient(db, request) ?? "human";
        }
        catch (e) {
            if (!(e instanceof GuestResidentError))
                throw e;
            cancelInvalidGuestRequests(db);
            return error(c, e.message, e.status);
        }
        if (request.guest_access_token_id != null && (b.files ?? []).length)
            return error(c, "External guest replies are text only. Send files with guest-addendum on this request.");
        const correction = parseCorrection(b);
        if (typeof correction === "string")
            return error(c, correction);
        if (correction) {
            const refusal = correctionRefusal(db, p.handle, correction.corrects);
            if (refusal)
                return error(c, refusal);
        }
        if (b.force !== true && !(b.files ?? []).length && request.status === "pending") {
            const same = sameRecentReply(db, request, replyFilesDigest(b.body, []), b.body);
            if (same)
                return error(c, `This exact text answered request #${same.id} ${same.ago}; sent again it reaches ${recipient === "human" ? "Owner" : "the guest"} twice. ` +
                    `If it covers this request too: resident-agent dismiss ${request.id} --reason "covered by #${same.id}", or reply with a one-line pointer. ` +
                    `Next time answer several requests at once with reply-many. To send it anyway, add --force.`, 409);
        }
        let snapshots: string[];
        try {
            snapshots = snapshotReplyFiles(request.id, b.files ?? [], p);
        }
        catch (e: any) {
            return error(c, e instanceof Error && !e.message.includes("ENOENT") && !e.message.includes("EACCES") ? e.message : "An outgoing file is unavailable.");
        }
        const digest = replyFilesDigest(b.body, snapshots);
        const parts: ResidentOutboxPart[] = request.source === "telegram" ? [
            ...splitResidentReply(b.body).map(body => ({ kind: "text" as const, chat_id: request.chat_id!, body, reply_to_message_id: request.source_message_id })),
            ...snapshots.map(file_path => ({ kind: "file" as const, chat_id: request.chat_id!, file_path, reply_to_message_id: request.source_message_id })),
        ] : [];
        try {
            const outbox = store.completeRequest(request.id, digest, parts, () => {
                const target = guestReplyRecipient(db, request) ?? recipient;
                const sent = residentLedgerMessage(db, p.handle, target, b.body + (snapshots.length ? `\n\nFiles: ${snapshots.map(f => path.basename(f).slice(17)).join(", ")}` : ""), request.ledger_message_id);
                if (snapshots.length && target === "human")
                    recordResidentReplyFiles(db, sent, snapshots, f => path.basename(f).slice(17));
                if (correction)
                    recordCorrection(db, { correction: sent, original: correction.corrects, sender: p.handle, reason: correction.reason });
            });
            genuineHandling(db, p, request.id, residentRequestRevision(request), "final");
            const caveats = replyCaveatReminder(db, p.handle, [request.id]);
            return c.json({ ok: true, request_id: request.id, deliveries: outbox.map(({ id, status }) => ({ id, status })),
                ...(recipient === "human" ? { chat: chatAfterReply(request) } : {}), ...(caveats ?? {}) });
        }
        catch (e) {
            return error(c, e instanceof Error ? e.message : "Reply could not be saved.", 409);
        }
    });
    app.post(RESIDENT_API + "/follow-up", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const b = await c.req.json().catch(() => null), p = store.getProfile();
        if (!agent(c))
            return error(c, "Resident's bound session changed. Read the request again.", 403);
        if (!b || Object.keys(b).some(key => !["request_id", "client_request_id", "body", "files", "corrects", "correction_reason"].includes(key)) ||
            !Number.isSafeInteger(b.request_id) || typeof b.client_request_id !== "string" || !UUID.test(b.client_request_id) ||
            typeof b.body !== "string" || b.body.length > 16000 || !Array.isArray(b.files ?? []) || (b.files ?? []).length > 10 ||
            (!b.body.trim() && !(b.files ?? []).length))
            return error(c, "Supply an answered request ID, a saved client UUID, follow-up text and up to ten files.");
        const request = store.request(b.request_id);
        const refusal = followUpRefusal(request);
        const prior = request ? priorFollowUp(db, request.id, b.client_request_id) : null;
        if (refusal && !prior)
            return error(c, refusal.message, refusal.status);
        const correction = parseCorrection(b);
        if (typeof correction === "string")
            return error(c, correction);
        if (correction) {
            const wrong = correctionRefusal(db, p.handle, correction.corrects);
            if (wrong)
                return error(c, wrong);
        }
        if (request!.source === "telegram" && request!.chat_id !== p.telegram_chat_id)
            return error(c, "This request belongs to a different Telegram configuration.", 409);
        let snapshots: string[];
        try {
            snapshots = snapshotReplyFiles(request!.id, b.files ?? [], p);
        }
        catch (e: any) {
            return error(c, e instanceof Error && !e.message.includes("ENOENT") && !e.message.includes("EACCES") ? e.message : "An outgoing file is unavailable.");
        }
        const digest = hash(JSON.stringify({ type: "resident-follow-up-v1", reply: replyFilesDigest(b.body, snapshots) }));
        const parts: FollowUpPart[] = request!.source === "telegram" ? [
            ...(b.body.trim() ? splitResidentReply(b.body) : []).map(body => ({ kind: "text" as const, chat_id: request!.chat_id!, body, reply_to_message_id: request!.source_message_id })),
            ...snapshots.map(file_path => ({ kind: "file" as const, chat_id: request!.chat_id!, file_path, reply_to_message_id: request!.source_message_id })),
        ] : [];
        try {
            const result = db.transaction(() => {
                if (!agent(c))
                    throw new FollowUpError("Resident's bound session changed. Read the request again.", 409);
                const current = store.request(request!.id)!;
                return recordFollowUp(db, current, b.client_request_id, digest, parts, () => {
                    const sent = residentLedgerMessage(db, p.handle, "human", b.body + (snapshots.length ? `\n\nFiles: ${snapshots.map(f => path.basename(f).slice(17)).join(", ")}` : ""), current.ledger_message_id);
                    if (snapshots.length)
                        recordResidentReplyFiles(db, sent, snapshots, f => path.basename(f).slice(17));
                    if (correction)
                        recordCorrection(db, { correction: sent, original: correction.corrects, sender: p.handle, reason: correction.reason });
                    return sent;
                });
            })();
            const ids = JSON.parse(result.followUp.outbox_ids_json) as number[];
            return c.json({ ok: true, kind: "follow_up", reused: result.reused, request_id: request!.id, follow_up_id: result.followUp.id,
                ledger_message_id: result.followUp.ledger_message_id, chat: chatAfterReply(request!),
                deliveries: ids.map(id => db.prepare("SELECT id,status FROM resident_outbox WHERE id=?").get(id) as {
                    id: number;
                    status: string;
                } | undefined)
                    .filter(Boolean) });
        }
        catch (e) {
            if (e instanceof FollowUpError)
                return error(c, e.message, e.status);
            return error(c, e instanceof Error ? e.message : "Follow-up could not be saved.", 409);
        }
    });
    app.get(RESIDENT_API + "/confirm-destructive", c => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const raw = c.req.query("since"), since = raw === undefined ? null : Number(raw);
        if (since !== null && (!/^\d{1,15}$/.test(raw!) || !Number.isSafeInteger(since) || since < 1))
            return error(c, "since must be a request ID.");
        const authorising = since === null ? undefined : store.request(since);
        if (since !== null && !(authorising && isResidentOwnerRequest(authorising, store.getProfile())))
            return error(c, "since must be one of Owner's own requests: the one that authorised this step.");
        c.header("Cache-Control", "no-store");
        return c.json({ ok: true, ...confirmDestructive(db, store.getProfile(), since) });
    });
    app.get(RESIDENT_API + "/guests/:handle/status", c => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const handle = c.req.param("handle") ?? "";
        const status = /^[a-z0-9][a-z0-9._-]{0,63}$/.test(handle) ? guestStatus(db, handle, { pinnedContacts: options.guestPinnedContacts?.() ?? [], ownDevices: options.ownDevices?.() ?? [] }) : null;
        if (!status)
            return error(c, "Unknown external guest.", 404);
        c.header("Cache-Control", "no-store");
        return c.json({ ok: true, ...status });
    });
    app.get(RESIDENT_API + "/guest-requests/:id", c => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const request = store.request(Number(c.req.param("id")));
        if (!request || request.guest_access_token_id == null)
            return error(c, "Unknown external guest request.", 404);
        let recipient: string | null = null;
        try {
            recipient = request.status === "cancelled" ? null : guestReplyRecipient(db, request);
        }
        catch (e) {
            if (!(e instanceof GuestResidentError))
                throw e;
        }
        return c.json({ id: request.id, status: request.status, revision: residentRequestRevision(request), origin: "external_guest",
            sender: request.sender_id, reply_recipient: recipient, can_send_files: recipient !== null,
            ledger_message_id: request.ledger_message_id, created_at: request.created_at, answered_at: request.answered_at, body: request.body });
    });
    app.post(RESIDENT_API + "/guest-addendum", async (c) => {
        if (!agent(c))
            return error(c, "Use Resident's bound native session.", 403);
        const b = await c.req.json().catch(() => null), p = store.getProfile();
        if (!agent(c))
            return error(c, "Resident's bound session changed. Read the request again.", 403);
        if (!b || Object.keys(b).some(key => !["request_id", "client_request_id", "revision", "body", "files"].includes(key)) ||
            !Number.isSafeInteger(b.request_id) || typeof b.client_request_id !== "string" || !UUID.test(b.client_request_id) ||
            typeof b.revision !== "string" || !/^[a-f0-9]{64}$/.test(b.revision) || typeof (b.body ?? "") !== "string" || (b.body ?? "").length > 8000 ||
            !Array.isArray(b.files) || b.files.length < 1 || b.files.length > GUEST_ATTACHMENT_FILES || new Set(b.files).size !== b.files.length)
            return error(c, `Supply an external request ID and its revision, a saved client UUID, optional short text and one to ${GUEST_ATTACHMENT_FILES} files.`);
        const request = store.request(b.request_id);
        if (!request || request.guest_access_token_id == null)
            return error(c, "Unknown external guest request.", 404);
        if (request.status === "cancelled")
            return error(c, "This external request was cancelled.", 409);
        if (residentRequestRevision(request) !== b.revision)
            return error(c, "The request changed. Read it again before sending files.", 409);
        try {
            guestReplyRecipient(db, request);
        }
        catch (e) {
            if (!(e instanceof GuestResidentError))
                throw e;
            cancelInvalidGuestRequests(db);
            return error(c, e.message, e.status);
        }
        const snapshots: GuestAttachmentSnapshot[] = [];
        try {
            const roots = options.outgoingRoots ?? [path.join(os.homedir(), "Desktop"), path.join(os.homedir(), "Downloads"), path.join(p.cwd, "output")];
            for (const candidate of b.files)
                snapshots.push(snapshotGuestAttachment(db, candidate, roots));
        }
        catch (e: any) {
            discardGuestSnapshots(db, snapshots);
            return error(c, e instanceof Error && !/ENOENT|EACCES|ELOOP|EISDIR/.test(e.message) ? e.message : "An outgoing file is unavailable.");
        }
        const text = (b.body ?? "").trim(), names = snapshots.map(s => s.filename).join(", ");
        const digest = hash(JSON.stringify({ type: "guest-addendum-v2", revision: b.revision, body: b.body ?? "",
            files: snapshots.map(s => ({ name: s.filename, mime: s.mime, size: s.size, sha256: s.sha256 })) }));
        try {
            return c.json(db.transaction(() => {
                if (!agent(c))
                    throw SESSION_CHANGED;
                const current = store.request(request.id);
                if (!current || current.status === "cancelled")
                    throw new GuestResidentError("This external request was cancelled.", 409);
                if (residentRequestRevision(current) !== b.revision)
                    throw new GuestResidentError("The request changed. Read it again before sending files.", 409);
                const target = guestReplyRecipient(db, current)!;
                const prior = db.prepare("SELECT revision,content_hash,ledger_message_id FROM guest_addenda WHERE request_id=? AND client_request_id=?")
                    .get(request.id, b.client_request_id.toLowerCase()) as Row | undefined;
                if (prior) {
                    if (prior.revision !== b.revision)
                        throw new GuestResidentError("This client UUID was already used for another revision of the request.", 409);
                    if (prior.content_hash !== digest)
                        throw new GuestResidentError("This client UUID was already used for different files or text.", 409);
                    return { ok: true, reused: true, request_id: request.id, ledger_message_id: prior.ledger_message_id,
                        attachments: db.prepare("SELECT id,filename,mime,size,sha256 FROM guest_attachments WHERE message_id=? ORDER BY position").all(prior.ledger_message_id) };
                }
                const id = residentLedgerMessage(db, p.handle, target, (text ? text + "\n\n" : "") + "Attachments: " + names, current.ledger_message_id);
                const attachments = recordGuestAttachments(db, id, target, current.id, current.guest_access_token_id!, snapshots);
                db.prepare("INSERT INTO guest_addenda(request_id,client_request_id,revision,content_hash,ledger_message_id) VALUES (?,?,?,?,?)")
                    .run(current.id, b.client_request_id.toLowerCase(), b.revision, digest, id);
                return { ok: true, reused: false, request_id: current.id, ledger_message_id: id, attachments };
            })());
        }
        catch (e) {
            discardGuestSnapshots(db, snapshots);
            if (e === SESSION_CHANGED)
                return error(c, SESSION_CHANGED.message, 403);
            if (e instanceof GuestResidentError) {
                cancelInvalidGuestRequests(db);
                return error(c, e.message, e.status);
            }
            return error(c, e instanceof Error ? e.message : "Files could not be saved.", 409);
        }
    });
    app.post(RESIDENT_API + "/guest-attachments/:id/purge", c => {
        const id = c.req.param("id") ?? "", log = (outcome: string, extra = "") => console.log(`earmark guest-attachment purge: id=${/^[0-9a-f]{32}$/.test(id) ? id : "invalid"} outcome=${outcome}${extra}`);
        if (!agent(c) || !residentSecretAllows(db, store.getProfile(), c.req.header(RESIDENT_SECRET_HEADER), true)) {
            log("refused_auth");
            return error(c, "Use Resident's bound native session with its current binding secret.", 403);
        }
        if (!/^[0-9a-f]{32}$/.test(id)) {
            log("invalid_id");
            return error(c, "Supply a guest attachment ID (32 lowercase hex characters).");
        }
        const result = purgeGuestAttachment(db, id, store.getProfile().handle);
        log(result.outcome, result.blob ? ` blob=${result.blob} shared_with=${result.shared_with}` : "");
        c.header("Cache-Control", "no-store");
        if (result.outcome === "unknown")
            return error(c, "Unknown guest attachment.", 404);
        return c.json({ ok: true, ...result });
    });
    app.post(RESIDENT_API + "/outbox/:id/retry", async (c) => {
        if (!operator(c))
            return error(c, "Use the dashboard or hub operator.", 403);
        const b = await c.req.json().catch(() => null), id = Number(c.req.param("id"));
        if (!b?.confirm || !Number.isSafeInteger(id) || id < 1)
            return error(c, "Confirm that retrying may duplicate an already delivered message.");
        try {
            return c.json({ ok: true, delivery: store.retryUncertain(id) });
        }
        catch {
            return error(c, "This delivery is not awaiting an explicit retry.", 409);
        }
    });
    app.post(RESIDENT_API + "/runtime/retry", async (c) => {
        if (!operator(c))
            return error(c, "Use the dashboard or hub operator.", 403);
        const body = await c.req.json().catch(() => null);
        if (body?.confirm !== true)
            return error(c, "Check Resident's terminal and explicitly confirm the retry.");
        const result = retryResidentRuntime(db, { machine: options.machine, hubUrl: "", token: "", agentScript: path.join(path.dirname(new URL(import.meta.url).pathname), "resident-agent.js") });
        if (!result.ok)
            return error(c, result.error || "Resident cannot be retried safely yet.", 409);
        store.patchProfile({ enabled: true });
        return c.json({ ok: true, ...residentStatus(db) });
    });
}
