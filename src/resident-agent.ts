#!/usr/bin/env node
import { residentStatePaths, ensureResidentStateDirectory, checkPrivateResidentFile, readPrivateResidentRecord, writePrivateResidentRecord, migrateResidentRecord, retireLegacyResidentRecord, verifyResidentBindingWithHub } from "../scripts/resident-state.mjs";
import { readResidentBindClaim, removeResidentBindClaim } from "./resident-bind-claim.js";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { diagnosticText } from "../scripts/diagnostic-text.mjs";
import { enrolledHub } from "../scripts/enrolled-hub.mjs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { findBin } from "./bin.js";
import { coalescedReplyInput, PROGRESS_FILE_ERROR } from "./resident-replies.js";
export async function readAcknowledgedInbox(request: (route: string, body?: unknown, session?: string) => Promise<any>, session: string): Promise<any> {
    const inbox = await request("/inbox", undefined, session);
    if (inbox.requests.length) {
        try {
            await request("/inbox/ack", { requests: inbox.requests.map((r: any) => ({ id: r.id, revision: r.revision })) }, session);
        }
        catch {
            inbox.acknowledgement_warning = "Inbox received; receipt confirmation unavailable. The received requests remain below.";
        }
    }
    return inbox;
}
export async function explicitHandlingReceipt(request: (route: string, body?: unknown, session?: string) => Promise<any>, id: string, binding: string, session: string): Promise<any> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) || !/^[a-f0-9]{64}$/.test(binding))
        throw Error("Supply the exact dispatch ID and binding received in the inbox.");
    return request("/runtime/receipt", { dispatch_id: id, binding_sha256: binding }, session);
}
export async function readSavedResidentReply(request: (route: string, body?: unknown, session?: string) => Promise<any>, id: number, session: string): Promise<any> {
    if (!Number.isSafeInteger(id) || id < 1)
        throw new Error("Usage: resident-agent saved-reply <outbox-id>");
    return request(`/outbox/${id}/saved-reply`, undefined, session);
}
export const checkResidentBindingDestination = (file: string): void => {
    try {
        checkPrivateResidentFile(file);
    }
    catch {
        throw new Error("Unsafe private resident binding destination.");
    }
};
export const saveResidentBinding = (file: string, state: Record<string, unknown>): void => {
    try {
        writePrivateResidentRecord(file, state);
    }
    catch {
        throw new Error("The private resident binding could not be saved safely. Inspect its local state before retrying.");
    }
};
export async function residentAgentCommand(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
    let config;
    try {
        config = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".earmark", "config.json"), "utf8"));
    }
    catch {
        throw new Error("The local Earmark machine configuration is unavailable or invalid.");
    }
    const token = config.hub?.token;
    if (!token)
        throw new Error("The local Earmark machine is not configured.");
    const hub = enrolledHub(config);
    const statePaths = residentStatePaths(process.cwd()), stateFile = statePaths.session;
    const migrationAllowed = config.residentState?.allowWorkspaceMigration === true;
    const readSession = () => {
        let state;
        try {
            state = readPrivateResidentRecord(stateFile);
        }
        catch {
            throw new Error("The private resident binding is unavailable or invalid. Bind the current launch first.");
        }
        if (state.pane_id !== env.TMUX_PANE)
            throw new Error("This Resident session belongs to another terminal pane. Bind the current launch first.");
        if (env.CODEX_THREAD_ID && state.session_uuid !== env.CODEX_THREAD_ID)
            throw new Error("This is not the bound Resident conversation.");
        if (env.CLAUDE_CODE_SESSION_ID && state.session_uuid !== env.CLAUDE_CODE_SESSION_ID)
            throw new Error("This is not the bound Resident conversation.");
        return state.session_uuid;
    };
    const savedSecret = (session: string) => {
        try {
            const state = readPrivateResidentRecord(stateFile);
            return state.session_uuid === session && typeof state.secret === "string" ? state.secret : null;
        }
        catch {
            return null;
        }
    };
    const request = async (route: string, body?: unknown, session?: string, extra: Record<string, string> = {}) => {
        const secret = session ? savedSecret(session) : null;
        let response: Response;
        try {
            response = await fetch(`${hub}/api/v1/ledger/resident${route}`, { method: body === undefined ? "GET" : "POST", redirect: "error",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(session ? { "x-earmark-resident-session": session, "x-earmark-resident-client": "resident-agent" } : {}),
                    ...(secret ? { "x-earmark-resident-secret": secret } : {}), ...extra },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000) });
        }
        catch {
            throw new Error("The resident hub transport failed. Check the private enrollment and network.");
        }
        let result: any;
        try {
            result = await response.json();
        }
        catch {
            throw new Error("The resident hub response is invalid.");
        }
        if (!response.ok) {
            const error = new Error(`${diagnosticText(result.error, [token, secret]) || "Resident request refused"} (HTTP ${response.status}).`) as Error & {
                status?: number;
            };
            error.status = response.status;
            throw error;
        }
        return result;
    };
    const verifyBinding = async (state: Record<string, any>) => {
        if (!env.TMUX_PANE || state.pane_id !== env.TMUX_PANE ||
            (env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID) && state.session_uuid !== (env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID) ||
            typeof state.secret !== "string")
            throw new Error("The legacy binding does not belong to this session.");
        return verifyResidentBindingWithHub(state, statePaths, config);
    };
    const readCurrentState = (file: string) => { ensureResidentStateDirectory(statePaths, false); return readPrivateResidentRecord(file); };
    let transition: {
        migrated: boolean;
        state: Record<string, any>;
    } | undefined;
    const boundCommands = new Set(["inbox", "receipt", "dictation-status", "delivery", "saved-reply", "reply-many", "follow-up", "progress", "reply", "pin", "unpin", "guidance-shared", "dismiss", "guest-addendum", "guest-attachment-purge", "guest-request", "confirm-destructive", "guest-status", "notify", "notification", "notify-files", "attachment-notification", "migrate-state", "retire-workspace-state"]);
    if (boundCommands.has(args[0])) {
        transition = fs.lstatSync(stateFile, { throwIfNoEntry: false }) && args[0] !== "migrate-state"
            ? { migrated: false, state: readCurrentState(stateFile) }
            : await migrateResidentRecord(statePaths, "session", verifyBinding, { allowed: migrationAllowed,
                expected: { pane_id: env.TMUX_PANE, session_uuid: env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID } });
    }
    const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1] ?? null; };
    const fileFlag = (arg: string) => arg === "--file" || arg.startsWith("--file=");
    const attachments = () => {
        const files: string[] = [];
        for (const [i, arg] of args.entries()) {
            if (!fileFlag(arg))
                continue;
            const file = args[i + 1];
            if (arg !== "--file" || !file?.trim() || file.startsWith("--"))
                throw new Error("Use --file PATH for each attachment. Use ./--name for a filename starting with two dashes.");
            files.push(path.resolve(file));
        }
        return files;
    };
    const correction = () => {
        const raw = flag("--corrects"), reason = flag("--correction-reason");
        if (raw === null) {
            if (reason !== null)
                throw new Error("--correction-reason needs --corrects <ledger message id>.");
            return {};
        }
        const id = Number(raw);
        if (!/^\d{1,15}$/.test(raw) || !Number.isSafeInteger(id) || id < 1)
            throw new Error("--corrects must be the ledger message id being corrected.");
        return { corrects: id, ...(reason !== null ? { correction_reason: reason } : {}) };
    };
    switch (args[0]) {
        case "migrate-state": return { ok: true, migrated: transition?.migrated === true, legacy_kept: true };
        case "retire-workspace-state": {
            if (!migrationAllowed)
                throw new Error("Enable the documented workspace transition before retiring its old state.");
            const result = await retireLegacyResidentRecord(statePaths, "session", verifyBinding);
            return { ok: true, legacy_retired: result.retired };
        }
        case "bind": {
            const launch = flag("--launch");
            if (launch !== null && (!/^[1-9][0-9]*$/.test(launch) || flag("--nonce") !== null))
                throw new Error("Give one resident launch ID.");
            const nonce = launch === null ? flag("--nonce") : readResidentBindClaim(Number(launch), hub);
            if (!nonce || !env.TMUX_PANE || !/^%\d+$/.test(env.TMUX_PANE))
                throw new Error("Bind must run inside the new resident pane with its private launch proof.");
            ensureResidentStateDirectory(statePaths);
            checkResidentBindingDestination(stateFile);
            const tmux = findBin("tmux");
            if (!tmux)
                throw new Error("tmux is unavailable.");
            const pane = execFileSync(tmux, ["display-message", "-p", "-t", env.TMUX_PANE, "#{pane_id}"], { encoding: "utf8" }).trim();
            if (pane !== env.TMUX_PANE)
                throw new Error("Resident's terminal identity is unavailable.");
            let result: any;
            for (let attempt = 0; attempt < 100; attempt++) {
                try {
                    result = await request("/bind", { nonce, pane_id: pane, session_uuid: env.CODEX_THREAD_ID || undefined });
                    break;
                }
                catch (e: any) {
                    if (e.status !== 409 || attempt === 99)
                        throw e;
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }
            }
            const secret = typeof result.secret === "string" ? result.secret : savedSecret(result.session_uuid);
            if (launch !== null && (typeof secret !== "string" || !/^[A-Za-z0-9_-]{40,128}$/.test(secret)))
                throw new Error("The binding secret is unavailable. The private launch proof and prior state were kept for recovery.");
            saveResidentBinding(stateFile, { pane_id: pane, session_uuid: result.session_uuid, ...(launch !== null ? { launch_id: Number(launch) } : result.launch_id ? { launch_id: result.launch_id } : {}), ...(secret ? { secret } : {}) });
            if (launch !== null)
                removeResidentBindClaim(Number(launch));
            const { secret: _secret, ...shown } = result;
            return { ...shown, secret_saved: Boolean(secret) };
        }
        case "inbox": {
            return readAcknowledgedInbox(request, readSession());
        }
        case "receipt": {
            const binding = flag("--binding");
            if (args.length !== 4 || args[2] !== "--binding" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(args[1]) || !/^[a-f0-9]{64}$/.test(binding ?? ""))
                throw Error("Usage: resident-agent receipt <dispatch-id> --binding <digest>, only after reading the actual inbox contents.");
            return explicitHandlingReceipt(request, args[1], binding!, readSession());
        }
        case "dictation-status":
            return request("/dictation-status", undefined, readSession());
        case "delivery": {
            const id = Number(args[1]);
            if (!Number.isSafeInteger(id) || id < 1)
                throw new Error("Usage: resident-agent delivery <request-id>");
            return request(`/requests/${id}/delivery`, undefined, readSession());
        }
        case "saved-reply": return readSavedResidentReply(request, Number(args[1]), readSession());
        case "reply-many": {
            if (args.some(fileFlag))
                throw new Error("reply-many is text only. Use a separate reply or follow-up for attachments.");
            const requestsFile = flag("--requests-file"), bodyFile = flag("--body-file"), text = flag("--text");
            if (!requestsFile || (!bodyFile && text === null))
                throw new Error("Usage: resident-agent reply-many --requests-file <saved-requests.json> --body-file <reply.txt> (or --text <text>). Reuse the same files when retrying.");
            const input = coalescedReplyInput(JSON.parse(fs.readFileSync(requestsFile, "utf8")), bodyFile ? fs.readFileSync(bodyFile, "utf8") : text);
            return request("/reply-many", input, readSession());
        }
        case "follow-up": {
            const id = Number(args[1]), uuid = flag("--uuid"), bodyFile = flag("--body-file"), text = flag("--text");
            if (!Number.isSafeInteger(id) || id < 1 || !uuid || (!bodyFile && text === null))
                throw new Error("Usage: resident-agent follow-up <request-id> --uuid <saved-uuid> --body-file <file> [--file <attachment>] [--corrects <message-id> [--correction-reason <text>]] (or --text <text>)");
            const body = bodyFile ? fs.readFileSync(bodyFile, "utf8") : text!;
            const files = attachments();
            return request("/follow-up", { request_id: id, client_request_id: uuid, body, files, ...correction() }, readSession());
        }
        case "progress": {
            if (args.some(fileFlag))
                throw new Error(PROGRESS_FILE_ERROR);
            const id = Number(args[1]), bodyFile = flag("--body-file"), text = flag("--text");
            if (!Number.isSafeInteger(id) || id < 1 || (!bodyFile && text === null))
                throw new Error("Usage: resident-agent progress <request-id> --body-file <file> (or --text <text>)");
            const body = bodyFile ? fs.readFileSync(bodyFile, "utf8") : text!;
            return request("/progress", { request_id: id, body }, readSession());
        }
        case "reply": {
            const id = Number(args[1]), bodyFile = flag("--body-file"), text = flag("--text");
            if (!Number.isSafeInteger(id) || id < 1 || (!bodyFile && text === null))
                throw new Error("Usage: resident-agent reply <request-id> --body-file <file> [--file <attachment>] [--corrects <message-id> [--correction-reason <text>]] [--force] (or --text <text>)");
            const body = bodyFile ? fs.readFileSync(bodyFile, "utf8") : text!;
            const files = attachments();
            return request("/reply", { request_id: id, body, files, ...correction(),
                ...(args.includes("--force") ? { force: true } : {}) }, readSession());
        }
        case "pin":
        case "unpin": {
            const launch = flag("--launch"), note = flag("--note");
            if (args[0] === "pin" && launch !== null) {
                if (!/^[1-9]\d*$/.test(launch))
                    throw new Error("Usage: resident-agent pin --launch <launch-id> [--note <text>]");
                return request("/agent-pins", { action: "add", launch_id: Number(launch), ...(note ? { note } : {}) }, readSession());
            }
            const handle = args[1];
            if (!handle)
                throw new Error(`Usage: resident-agent ${args[0]} <handle> | pin --launch <launch-id> [--note <text>]`);
            return request("/agent-pins", { action: args[0] === "pin" ? "add" : "remove", handle }, readSession());
        }
        case "guidance-shared": {
            const bodyFile = flag("--body-file"), base = flag("--base-revision"), summary = flag("--summary");
            if (!bodyFile || !summary?.trim() || !(base === "null" || /^[1-9]\d*$/.test(base ?? "") && Number.isSafeInteger(Number(base))))
                throw new Error("Usage: resident-agent guidance-shared --body-file <file> --base-revision <revision|null> --summary <text>");
            return request("/guidance/shared", { body: fs.readFileSync(bodyFile, "utf8"), base_revision: base === "null" ? null : Number(base),
                summary }, readSession());
        }
        case "dismiss": {
            const reason = flag("--reason"), at = args.indexOf("--reason");
            const ids = args.slice(1, at < 0 ? undefined : at).map(Number);
            if (!ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0) || !reason?.trim())
                throw new Error('Usage: resident-agent dismiss <request-id> [<request-id> …] --reason "<short reason>"');
            return request("/dismiss", ids.length === 1 ? { request_id: ids[0], reason } : { request_ids: ids, reason }, readSession());
        }
        case "guest-addendum": {
            const id = Number(args[1]), uuid = flag("--uuid"), revision = flag("--revision"), bodyFile = flag("--body-file"), text = flag("--text");
            const files = attachments();
            if (!Number.isSafeInteger(id) || id < 1 || !uuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid) ||
                !/^[a-f0-9]{64}$/.test(revision ?? "") || !files.length)
                throw new Error("Usage: resident-agent guest-addendum <request-id> --revision <from guest-request> --uuid <saved-uuid> --file <attachment> [--file …] [--body-file <file> | --text <text>]");
            return request("/guest-addendum", { request_id: id, revision, client_request_id: uuid,
                body: bodyFile ? fs.readFileSync(bodyFile, "utf8") : text ?? "", files }, readSession());
        }
        case "guest-attachment-purge": {
            const id = args[1] ?? "";
            if (args.length !== 2 || !/^[0-9a-f]{32}$/.test(id))
                throw new Error("Usage: resident-agent guest-attachment-purge <attachment-id>");
            return request(`/guest-attachments/${id}/purge`, {}, readSession());
        }
        case "guest-request": {
            const id = Number(args[1]);
            if (!Number.isSafeInteger(id) || id < 1)
                throw new Error("Usage: resident-agent guest-request <request-id>");
            return request(`/guest-requests/${id}`, undefined, readSession());
        }
        case "confirm-destructive": {
            const since = flag("--since");
            if (!(args.length === 1 || (args.length === 3 && args[1] === "--since" && /^\d{1,15}$/.test(since ?? ""))))
                throw new Error("Usage: resident-agent confirm-destructive [--since <request-id>]");
            const result = await request(`/confirm-destructive${since ? `?since=${since}` : ""}`, undefined, readSession());
            if (!result.allowed)
                throw new Error(result.summary);
            return result;
        }
        case "guest-status": {
            const handle = args[1];
            if (args.length !== 2 || !handle || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(handle))
                throw new Error("Usage: resident-agent guest-status <guest-handle>");
            return request(`/guests/${handle}/status`, undefined, readSession());
        }
        case "status": return request("");
        case "handover-packet":
        case "handover-ack":
        case "retire-handover-workspace-state":
        case "adopt": {
            if (!env.TMUX_PANE || !/^%\d+$/.test(env.TMUX_PANE))
                throw new Error("Run this inside the target session's own pane.");
            const tmux = findBin("tmux");
            if (!tmux)
                throw new Error("tmux is unavailable.");
            const tag = (name: string) => execFileSync(tmux, ["show-options", "-p", "-qv", "-t", env.TMUX_PANE!, name], { encoding: "utf8" }).trim();
            const wait = args.includes("--wait"), deadline = Date.now() + 25 * 60000;
            const pause = (ms = 5000) => new Promise(resolve => setTimeout(resolve, ms));
            const identity = () => env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID ||
                (tag("@earmark_harness") === "antigravity" && tag("@earmark_managed") === "1" ? tag("@earmark_uuid") : "");
            let own = identity(), tries = 0;
            while (wait && (!own || tag("@earmark_uuid") !== own) && Date.now() < deadline) {
                if (++tries === 1)
                    console.error("resident-agent: this pane's Earmark tag does not name this conversation yet; waiting for the launcher.");
                await pause(2000);
                own = identity();
            }
            if (!own)
                throw new Error("Run this inside the target session's own pane.");
            if (tag("@earmark_uuid") !== own)
                throw new Error("This pane does not belong to this conversation.");
            if (tries)
                console.error(`resident-agent: pane tag matched after ${tries} retr${tries === 1 ? "y" : "ies"}.`);
            const nonceFile = statePaths.handover;
            const readNonce = async () => fs.lstatSync(nonceFile, { throwIfNoEntry: false })
                ? { migrated: false, state: readCurrentState(nonceFile) }
                : migrateResidentRecord(statePaths, "handover", async (saved) => {
                    const value = await request(`/handover/${encodeURIComponent(saved.handover_id)}/local-state`, { nonce: saved.nonce }, undefined, { "x-earmark-handover-session": own });
                    if (value.session_uuid !== own || value.pane_id !== env.TMUX_PANE || String(value.launch_id) !== tag("@earmark_launch"))
                        throw new Error("The handover target could not be verified; both records were kept.");
                    return { ...value, workspace: fs.realpathSync(value.cwd) };
                }, { allowed: migrationAllowed });
            if (args[0] === "retire-handover-workspace-state") {
                if (!migrationAllowed)
                    throw new Error("Enable the documented workspace transition before retiring its old state.");
                await readNonce();
                const retired = await retireLegacyResidentRecord(statePaths, "handover", async (saved) => {
                    const value = await request(`/handover/${encodeURIComponent(saved.handover_id)}/local-state`, { nonce: saved.nonce }, undefined, { "x-earmark-handover-session": own });
                    if (value.session_uuid !== own || value.pane_id !== env.TMUX_PANE || String(value.launch_id) !== tag("@earmark_launch"))
                        throw new Error("Handover target verification failed.");
                    return { ...value, workspace: fs.realpathSync(value.cwd) };
                });
                return { ok: true, legacy_retired: retired.retired };
            }
            if (args[0] === "adopt") {
                let status: any;
                for (;;) {
                    status = await request("");
                    if (status.profile.session_uuid === own && String(status.profile.launch_id) === tag("@earmark_launch") && path.resolve(status.profile.cwd) === process.cwd())
                        break;
                    if (!wait || Date.now() > deadline)
                        throw new Error("Resident's binding is not this session yet. Nothing was written.");
                    await pause();
                }
                ensureResidentStateDirectory(statePaths);
                if (fs.lstatSync(stateFile, { throwIfNoEntry: false })) {
                    const old = readPrivateResidentRecord(stateFile);
                    if (old.session_uuid !== own || old.launch_id !== undefined && old.launch_id !== status.profile.launch_id)
                        throw new Error("A different Resident binding exists here. Nothing was written.");
                }
                let saved: any;
                try {
                    saved = (await readNonce()).state;
                }
                catch {
                    throw new Error("The handover file is missing here, so the binding's secret cannot be fetched. Nothing was written.");
                }
                checkResidentBindingDestination(stateFile);
                const adopted = await request(`/handover/${encodeURIComponent(saved.handover_id)}/adopt`, { nonce: saved.nonce }, undefined, { "x-earmark-handover-session": own });
                if (typeof adopted.secret !== "string")
                    throw new Error("The hub returned no secret. Nothing was written.");
                saveResidentBinding(stateFile, { pane_id: env.TMUX_PANE, session_uuid: own, launch_id: status.profile.launch_id, secret: adopted.secret });
                fs.rmSync(nonceFile, { force: true });
                return { ok: true, handle: status.profile.handle, session_uuid: own, secret_saved: true };
            }
            const legacyNonce = path.join(statePaths.workspace, ".resident-handover.json");
            while (args[0] === "handover-packet" && wait && !fs.lstatSync(nonceFile, { throwIfNoEntry: false }) &&
                !(migrationAllowed && fs.lstatSync(legacyNonce, { throwIfNoEntry: false })) && Date.now() < deadline)
                await pause();
            const saved = (await readNonce()).state;
            const headers = { "x-earmark-handover-session": own };
            if (args[0] === "handover-packet")
                return request(`/handover/${encodeURIComponent(saved.handover_id)}/packet`, undefined, undefined, headers);
            const digest = flag("--packet-sha256");
            if (!/^[a-f0-9]{64}$/.test(digest ?? ""))
                throw new Error("Usage: resident-agent handover-ack --packet-sha256 <hash of the packet you read>");
            return request(`/handover/${encodeURIComponent(saved.handover_id)}/ack`, { nonce: saved.nonce, packet_sha256: digest }, undefined, headers);
        }
        case "notify": {
            if (args.some(fileFlag))
                throw new Error("notify is text only. Send files to Earmark chat with POST /api/v1/ledger/agent-files.");
            const id = flag("--request-id"), bodyFile = flag("--body-file"), text = flag("--text");
            const urgent = args.includes("--urgent");
            if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || (!bodyFile && text === null))
                throw new Error("Usage: resident-agent notify --request-id <saved-uuid> --body-file <file> [--urgent] (reuse the same UUID and flag when retrying; --urgent sends to Telegram, for burning issues and the approvals Owner's standing rules send there)");
            const session = readSession(), status = await request("");
            const sent = await request("/notify", { from: status.profile.handle, request_id: id,
                body: bodyFile ? fs.readFileSync(bodyFile, "utf8") : text, ...(urgent ? { urgent: true } : {}) }, session);
            if (!urgent || !sent || typeof sent !== "object" || sent.ok !== true)
                return sent;
            const capped = sent.urgent === false;
            return { ...sent, delivery_channel: sent.delivery_channel ?? (capped ? "earmark" : "telegram"),
                urgent_outcome: capped ? `not sent to Telegram: ${sent.reason ?? "urgent refused"}` : "queued for Telegram" };
        }
        case "notification": {
            const id = Number(args[1]);
            if (!Number.isSafeInteger(id) || id < 1)
                throw new Error("Usage: resident-agent notification <notification-id>");
            return request(`/notify/${id}`, undefined, readSession());
        }
        case "notify-files": {
            const id = flag("--request-id"), bodyFile = flag("--body-file"), text = flag("--text");
            const files = attachments();
            if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) || !files.length || files.length > 10)
                throw Error("Usage: resident-agent notify-files --request-id <saved-uuid> --file <file> [--file …] [--body-file <caption> | --text <caption>]. Reuse the saved UUID and exact files for retries.");
            return request("/notify-files", { request_id: id, body: bodyFile ? fs.readFileSync(bodyFile, "utf8") : text ?? "", files }, readSession());
        }
        case "attachment-notification": {
            const id = Number(args[1]);
            if (!Number.isSafeInteger(id) || id < 1)
                throw Error("Usage: resident-agent attachment-notification <id>");
            return request(`/notify-files/${id}`, undefined, readSession());
        }
        default: throw new Error("Usage: resident-agent migrate-state|retire-workspace-state|retire-handover-workspace-state|bind|inbox|handover-packet|handover-ack|adopt|saved-reply|dictation-status|delivery|progress|reply|follow-up|reply-many|guest-request|guest-addendum|guest-attachment-purge|guest-status|confirm-destructive|notify [--urgent]|notification|notify-files|attachment-notification|status");
    }
}
if (process.argv[1] && /resident-agent\.(?:js|ts)$/.test(process.argv[1])) {
    residentAgentCommand(process.argv.slice(2)).then(value => process.stdout.write(JSON.stringify(value, null, 2) + "\n"))
        .catch(error => { console.error(error instanceof Error ? error.message : "Resident command failed."); process.exitCode = 1; });
}
