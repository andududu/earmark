import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { RETRY_PIECE_BYTES, RETRY_PIECES, type RecordingRetry } from "./meeting-retry.js";
import type { MeetingLiveStreams } from "./meeting-live-stream.js";
export const MEETING_APP_NAME = "Earmark Meeting.app";
export const meetingAppPath = (home = os.homedir()) => path.join(home, ".earmark", MEETING_APP_NAME);
export const meetingsRoot = (home = os.homedir()) => path.join(home, ".earmark-private", "meetings");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHUNK = /^(me|others)-(\d{6})\.pcm$/;
const ORPHAN_MS = 7 * 86400000;
const START_BUDGET_S = 90;
export const keptMeetingsRoot = (home = os.homedir()) => path.join(meetingsRoot(home), "kept-recordings");
export interface HelperState {
    id?: string;
    pid?: number;
    status?: string;
    started_at?: string;
    stopped_at?: string;
    reason?: string;
    chunks?: number;
    heartbeat_at?: string;
}
interface Sync {
    refused?: boolean;
    noticeUnavailable?: boolean;
    noticeShown?: boolean;
    reported?: string;
    origin?: "menu" | "hub";
    completed?: boolean;
    retryId?: string;
    retryNotice?: string;
}
interface RefusalReply {
    protocol?: number;
    refusal?: {
        id?: string;
        choice?: string;
        visible_at?: string | null;
        delete_after?: string | null;
        delete_reason?: string;
        retry?: RecordingRetry;
        retry_transcribed?: boolean;
        retry_removed?: number;
        retry_missing?: number;
        retry_loss_id?: string | null;
        retry_uploaded?: number;
        retry_error?: string | null;
    };
}
function retryPieces(dir: string, ending = false): {
    pieces: {
        track: string;
        seq: number;
        file?: string;
        bytes: number;
    }[];
    bytes: number;
    error?: "invalid_audio" | "too_large";
} {
    const groups = new Map<number, Map<string, {
        file: string;
        bytes: number;
    }>>();
    for (const name of fs.readdirSync(dir)) {
        const match = /^(me|others)-(\d{6})\.pcm(?:\.part)?$/.exec(name);
        if (!match)
            continue;
        const file = path.join(dir, name), stat = fs.lstatSync(file), number = Number(match[2]);
        const bytes = stat.size - (name.endsWith(".part") ? stat.size % 2 : 0);
        if (!stat.isFile() || stat.isSymbolicLink() || !number || number > RETRY_PIECES || bytes % 2 || bytes > RETRY_PIECE_BYTES)
            return { pieces: [], bytes: 0, error: "invalid_audio" };
        if (!bytes)
            continue;
        const group = groups.get(number) ?? new Map();
        if (group.has(match[1]))
            return { pieces: [], bytes: 0, error: "invalid_audio" };
        group.set(match[1], { file, bytes });
        groups.set(number, group);
    }
    const pieces: {
        track: string;
        seq: number;
        file?: string;
        bytes: number;
    }[] = [];
    let seq = 0, bytes = 0;
    for (const [original, group] of [...groups].sort(([a], [b]) => a - b)) {
        seq = ending ? seq + 1 : original;
        for (const track of ["me", "others"]) {
            const piece = group.get(track), size = piece?.bytes ?? Math.max(...[...group.values()].map(p => p.bytes));
            pieces.push({ track, seq, file: piece?.file, bytes: size });
            bytes += size;
        }
    }
    return pieces.length ? { pieces, bytes } : { pieces: [], bytes: 0, error: "invalid_audio" };
}
export interface MeetingDeviceOptions {
    home?: string;
    fetch?: typeof fetch;
    now?: () => number;
    monotonic?: () => number;
    launch?: (app: string, args: string[]) => Promise<void>;
    isHelper?: (pid: number) => Promise<boolean>;
    signal?: (pid: number) => void;
    log?: (line: string) => void;
    live?: Pick<MeetingLiveStreams, "sync" | "holds">;
}
const defaultLaunch = (app: string, args: string[]) => new Promise<void>((resolve, reject) => execFile("/usr/bin/open", ["-n", "-g", "-a", app, "--args", ...args], { timeout: 10000 }, e => e ? reject(e) : resolve()));
const defaultIsHelper = (pid: number) => new Promise<boolean>(resolve => execFile("/bin/ps", ["-p", String(pid), "-o", "command="], { timeout: 5000 }, (e, out) => resolve(!e && String(out).includes(`${MEETING_APP_NAME}/Contents/MacOS/`))));
const readJson = <T,>(file: string): T | null => { try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}
catch {
    return null;
} };
const writeJson = (file: string, value: unknown) => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(tmp, file); };
const writeNotice = (dir: string, text: string) => {
    const file = path.join(dir, "RECORDING-NOT-UPLOADED.txt");
    try {
        if (fs.readFileSync(file, "utf8") === text)
            return;
    }
    catch { }
    fs.writeFileSync(file, text, { mode: 0o600 });
};
const privateDir = (dir: string) => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700); };
export function confirmText(origin: string, title: string): string {
    const who = origin === "assistant" ? "Requested through Resident." : "Requested from the Earmark dashboard.";
    return title ? `${who} "${title}"` : who;
}
let running = false;
export async function runMeetingPass(hubUrl: string, token: string, options: MeetingDeviceOptions = {}): Promise<{
    started: string[];
    uploaded: number;
    completed: string[];
}> {
    const result = { started: [] as string[], uploaded: 0, completed: [] as string[] };
    if (running)
        return result;
    running = true;
    const home = options.home ?? os.homedir(), root = meetingsRoot(home), now = options.now ?? Date.now, mono = options.monotonic ?? (() => performance.now());
    const isHelper = options.isHelper ?? defaultIsHelper, launch = options.launch ?? defaultLaunch;
    const signal = options.signal ?? ((pid: number) => { try {
        process.kill(pid, "SIGTERM");
    }
    catch { } });
    const call = (url: string, init: RequestInit = {}, timeout = 15000) => (options.fetch ?? fetch)(`${hubUrl}/api/v1/ledger/meetings${url}`, { ...init, signal: AbortSignal.timeout(timeout),
        headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined ?? {}) } });
    const post = (url: string, body: unknown) => call(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    const receiptFile = path.join(root, "refused-deletion-receipts.json");
    const storedReceipts = readJson<unknown>(receiptFile);
    const receipts: Record<string, boolean> = storedReceipts && typeof storedReceipts === "object" && !Array.isArray(storedReceipts)
        ? Object.fromEntries(Object.keys(storedReceipts).filter(id => UUID.test(id)).map(id => [id, true])) : {};
    const acknowledgeDelete = async (id: string) => {
        if (fs.existsSync(path.join(root, id)) || fs.existsSync(path.join(keptMeetingsRoot(home), id)))
            return;
        const res = await post("/device/refused", { protocol: 1, id, applied: "delete" }).catch(() => null);
        const reply = res?.ok ? await res.json().catch(() => null) as {
            protocol?: number;
            refusal?: {
                applied?: number;
            };
        } | null : null;
        if (reply?.protocol === 1 && reply.refusal?.applied === 1) {
            delete receipts[id];
            if (fs.existsSync(root))
                writeJson(receiptFile, receipts);
        }
    };
    try {
        for (const id of Object.keys(receipts))
            await acknowledgeDelete(id);
        const validFolders = new Map<string, string[]>();
        const active: string[] = [], pids = new Map<string, number>(), streaming: {
            id: string;
            dir: string;
        }[] = [];
        const kept = keptMeetingsRoot(home);
        const folders = [root, kept].flatMap(base => fs.existsSync(base) ? fs.readdirSync(base).filter(n => UUID.test(n)).map(id => ({ id, dir: path.join(base, id), saved: base === kept })) : []);
        let untracked = 0;
        for (const { id, dir, saved } of folders) {
            if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink())
                continue;
            const state = readJson<HelperState>(path.join(dir, "state.json")), sync = readJson<Sync>(path.join(dir, "sync.json")) ?? {};
            const save = () => writeJson(path.join(dir, "sync.json"), sync);
            const age = now() - fs.statSync(dir).mtimeMs;
            if (!state || typeof state !== "object" || !["recording", "stopped"].includes(state.status ?? "")) {
                if (age > ORPHAN_MS)
                    untracked++;
                continue;
            }
            validFolders.set(id, [...validFolders.get(id) ?? [], dir]);
            const alive = state.status === "recording" && Number.isSafeInteger(state.pid) && await isHelper(state.pid!);
            const status = state.status === "recording" && !alive ? "stopped" : state.status;
            const reason = state.status === "recording" && !alive ? "error" : state.reason ?? "error";
            if (alive) {
                active.push(id);
                pids.set(id, state.pid!);
            }
            const handleRefusal = async () => {
                try {
                    sync.refused = true;
                    save();
                    if (alive) {
                        signal(state.pid!);
                        return;
                    }
                    const ends = { me: 0, others: 0 }, partials = { me: 0, others: 0 };
                    let audioBytes = 0;
                    for (const name of fs.readdirSync(dir)) {
                        const match = /^(me|others)-(\d{6})\.pcm(?:\.part)?$/.exec(name);
                        if (match && fs.lstatSync(path.join(dir, name)).isFile()) {
                            const track = match[1] as "me" | "others";
                            const bytes = fs.statSync(path.join(dir, name)).size;
                            audioBytes += bytes;
                            ends[track] = Math.max(ends[track], (Number(match[2]) - 1) * 30000 + bytes / 32);
                            if (name.endsWith(".part"))
                                partials[track] += bytes / 32;
                        }
                    }
                    if (!audioBytes) {
                        await post("/device/refused", { protocol: 1, id, empty: true }).catch(() => null);
                        fs.rmSync(dir, { recursive: true, force: true });
                        return;
                    }
                    const started = Date.parse(state.started_at ?? ""), stopped = Date.parse(state.stopped_at ?? state.heartbeat_at ?? "");
                    const elapsed = stopped - started;
                    const duration = sync.completed ? Math.max(partials.me, partials.others)
                        : Math.max(ends.me, ends.others, Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 6 * 3600000 ? elapsed : 0);
                    const plan = retryPieces(dir, sync.completed === true);
                    const metadata = { protocol: 1, id, retry_protocol: 1, retry_notice_seen: sync.retryNotice, retry_id: sync.retryId, retry_bytes: plan.bytes, retry_chunks: Math.max(0, ...plan.pieces.map(p => p.seq)), retry_error: plan.error, recorded_at: new Date(Number.isFinite(started) ? started : fs.statSync(path.join(dir, "state.json")).mtimeMs).toISOString(),
                        duration_ms: Math.ceil(duration), location: dir, kept: saved, partial_only: sync.completed === true,
                        retry: !saved && sync.reported !== "recording" && sync.reported !== "stopped" && sync.origin !== "hub" };
                    const res = await post("/device/refused", metadata).catch(() => null);
                    const reply = res?.ok ? await res.json().catch(() => null) as RefusalReply | null : null;
                    if (reply?.protocol !== 1 || reply.refusal?.id !== id) {
                        if (!sync.noticeUnavailable) {
                            options.log?.(`meetings: refused recording at ${dir}; ${sync.noticeShown ? "hub unavailable, files stay until its choice can be checked" : "dashboard notice unavailable, deletion countdown has not started"}`);
                            sync.noticeUnavailable = true;
                            save();
                        }
                        return;
                    }
                    const choice = reply.refusal.choice;
                    if (choice === "retry" && !saved) {
                        delete sync.refused;
                        delete sync.noticeUnavailable;
                        delete sync.noticeShown;
                        delete sync.reported;
                        save();
                        return;
                    }
                    if (reply.refusal.visible_at || choice === "keep" || choice === "delete") {
                        sync.noticeShown = true;
                        save();
                    }
                    if (choice === "pending" && reply.refusal.delete_after && Number.isFinite(Date.parse(reply.refusal.delete_after))) {
                        const deadline = new Date(Math.ceil(Date.parse(reply.refusal.delete_after) / 60000) * 60000).toISOString();
                        writeNotice(dir, (reply.refusal.retry_removed ? "This meeting was removed from the hub. The recording is still on this computer. Automatic retry has stopped.\n" : reply.refusal.retry_missing ? reply.refusal.retry_transcribed ? "The transcript is on the hub. This is the only copy of the audio.\n" : "The hub no longer has this recording. This is the only copy.\n" : "") +
                            `${reply.refusal.retry_uploaded ? "This recording was uploaded after retry. Local copy" : "This recording was refused by the hub"}. Latest automatic deletion date: ${deadline}.\n` +
                            (reply.refusal.visible_at ? "The dashboard notice was shown; you have seven full days from that notice.\n" : "If the dashboard notice is shown before expiry, you get seven full days from then.\n") +
                            "Choose Keep or Delete in Earmark Meetings. Keep prevents automatic deletion.\n" +
                            "Clock uncertainty or hub downtime may postpone deletion.\n");
                    }
                    if (sync.noticeUnavailable) {
                        delete sync.noticeUnavailable;
                        save();
                    }
                    if (choice === "keep") {
                        writeNotice(dir, (reply.refusal.retry_removed ? "This meeting was removed from the hub. The recording is still on this computer. Automatic retry has stopped.\n" : reply.refusal.retry_missing ? reply.refusal.retry_transcribed ? "The transcript is on the hub. This is the only copy of the audio.\n" : "The hub no longer has this recording. This is the only copy.\n" : "") + "This recording is kept. Only you can delete it. There is no automatic deletion date.\n");
                    }
                    if (reply.refusal.retry_missing && reply.refusal.retry_loss_id) {
                        sync.retryNotice = reply.refusal.retry_loss_id;
                        save();
                    }
                    let retryDir = dir;
                    if (choice === "keep" && !saved) {
                        privateDir(kept);
                        const destination = path.join(kept, id);
                        if (fs.existsSync(destination)) {
                            options.log?.(`meetings: Keep could not move ${dir}; destination already exists`);
                            return;
                        }
                        fs.renameSync(dir, destination);
                        retryDir = destination;
                        options.log?.(`meetings: recording kept at ${destination}; only you delete it`);
                        await post("/device/refused", { ...metadata, location: destination, applied: "keep" }).catch(() => null);
                    }
                    else if (choice === "keep" && saved) {
                        await post("/device/refused", { ...metadata, applied: "keep" }).catch(() => null);
                    }
                    else if (choice === "delete" && (!saved || ["owner", "meeting_deleted"].includes(reply.refusal.delete_reason ?? ""))) {
                        receipts[id] = true;
                        writeJson(receiptFile, receipts);
                        fs.rmSync(dir, { recursive: true, force: true });
                        options.log?.("meetings: deleted refused recording after retention choice or expiry");
                        await acknowledgeDelete(id);
                    }
                    const grant = reply.refusal.retry;
                    if ((choice === "pending" || choice === "keep") && grant?.allowed && grant.id && UUID.test(grant.id) && grant.attempt && UUID.test(grant.attempt) && !plan.error) {
                        sync.retryId = grant.id;
                        writeJson(path.join(retryDir, "sync.json"), sync);
                        const currentMetadata = { ...metadata, location: retryDir, kept: saved || choice === "keep", retry_id: grant.id, retry_attempt: grant.attempt };
                        const permitted = async () => {
                            const res = await post("/device/refused", currentMetadata).catch(() => null);
                            const fresh = res?.ok ? await res.json().catch(() => null) as RefusalReply | null : null;
                            return fresh?.refusal?.retry?.allowed === true && fresh.refusal.retry.id === grant.id && fresh.refusal.retry.attempt === grant.attempt;
                        };
                        for (const piece of plan.pieces) {
                            if (!await permitted())
                                return;
                            const file = piece.file ? path.join(retryDir, path.basename(piece.file)) : null;
                            const raw = file ? fs.readFileSync(file) : Buffer.alloc(piece.bytes);
                            const body = file?.endsWith(".part") && raw.length === piece.bytes + 1 ? raw.subarray(0, piece.bytes) : raw;
                            if (body.length !== piece.bytes) {
                                await post("/device/refused", { ...currentMetadata, retry_error: "changed_audio" }).catch(() => null);
                                return;
                            }
                            const res = await call(`/${grant.id}/chunks/${piece.track}/${piece.seq}`, { method: "PUT", body,
                                headers: { "content-type": "application/octet-stream", "x-earmark-sha256": createHash("sha256").update(body).digest("hex"), ...(piece.file ? {} : { "x-earmark-retry-silence": "1" }) } }, 60000).catch(() => null);
                            if (!res?.ok) {
                                if (res?.status === 413 || res?.status === 400)
                                    await post("/device/refused", { ...currentMetadata, retry_error: res.status === 413 ? "too_large" : "invalid_audio" }).catch(() => null);
                                else if (res?.status === 409 && (await res.json().catch(() => null) as {
                                    error?: string;
                                } | null)?.error === "A different piece is already stored under that number.")
                                    await post("/device/refused", { ...currentMetadata, retry_error: "changed_audio" }).catch(() => null);
                                return;
                            }
                            result.uploaded++;
                        }
                        if (await permitted()) {
                            const complete = await post(`/${grant.id}/complete`, { chunks: grant.chunks ?? Math.max(...plan.pieces.map(p => p.seq)) }).catch(() => null);
                            if (complete?.status === 409 && (await complete.json().catch(() => null) as {
                                error?: string;
                            } | null)?.error === "Some pieces have not arrived.")
                                await post("/device/refused", { ...currentMetadata, retry_error: "incomplete_audio" }).catch(() => null);
                        }
                    }
                }
                catch {
                    options.log?.(`meetings: could not apply recording choice; files remain at ${dir}`);
                }
            };
            if (saved || sync.refused) {
                await handleRefusal();
                continue;
            }
            if (status === "stopped" && (reason === "declined" || reason === "expired")) {
                if (sync.origin === "hub")
                    await post("/device/report", { id, event: reason }).catch(() => null);
                fs.rmSync(dir, { recursive: true, force: true });
                continue;
            }
            if (status !== "recording" && status !== "stopped")
                continue;
            if (sync.reported !== "recording" && sync.reported !== "stopped") {
                const res = await post("/device/report", { id, event: "recording", origin: sync.origin === "hub" ? "hub" : "menu" }).catch(() => null);
                if (!res?.ok)
                    continue;
                const reply = await res.json().catch(() => ({})) as {
                    stop?: boolean;
                };
                if (reply.stop) {
                    await handleRefusal();
                    continue;
                }
                sync.reported = "recording";
                save();
            }
            if (alive && sync.reported === "recording")
                streaming.push({ id, dir });
            if (status === "stopped" && sync.reported === "recording") {
                const res = await post("/device/report", { id, event: "stopped", reason }).catch(() => null);
                if (!res || (!res.ok && res.status !== 409))
                    continue;
                sync.reported = "stopped";
                save();
            }
            let refused = false;
            for (const name of fs.readdirSync(dir).filter(n => CHUNK.test(n)).sort((a, b) => a.slice(-10).localeCompare(b.slice(-10)))) {
                const [, track, seq] = CHUNK.exec(name)!, file = path.join(dir, name);
                if (options.live?.holds(id, track, Number(seq)))
                    break;
                const body = fs.readFileSync(file);
                if (!body.byteLength) {
                    fs.rmSync(file, { force: true });
                    continue;
                }
                const res = await call(`/${id}/chunks/${track}/${Number(seq)}`, { method: "PUT", body, headers: { "content-type": "application/octet-stream",
                        "x-earmark-sha256": createHash("sha256").update(body).digest("hex") } }, 60000).catch(() => null);
                if (res?.ok) {
                    fs.rmSync(file, { force: true });
                    result.uploaded++;
                    continue;
                }
                refused = res?.status === 404 || res?.status === 409;
                break;
            }
            if (refused) {
                await handleRefusal();
                continue;
            }
            if (status === "stopped" && sync.reported === "stopped" && !fs.readdirSync(dir).some(n => CHUNK.test(n))) {
                const partial = fs.readdirSync(dir).some(n => /^(me|others)-\d{6}\.pcm\.part$/.test(n) && fs.statSync(path.join(dir, n)).size > 0);
                const res = await post(`/${id}/complete`, { chunks: Number.isSafeInteger(state.chunks) ? state.chunks : 0 }).catch(() => null);
                if (res?.ok) {
                    if (partial) {
                        sync.completed = (Number(state.chunks) || 0) > 0;
                        save();
                        await handleRefusal();
                    }
                    else
                        fs.rmSync(dir, { recursive: true, force: true });
                    result.completed.push(id);
                }
                else if (res?.status === 404)
                    await handleRefusal();
            }
        }
        if (untracked)
            options.log?.(`meetings: preserved ${untracked} folder(s) with missing or unreadable state for inspection`);
        const asked = mono();
        const res = await post("/device/poll", { active }).catch(() => null);
        if (!res?.ok)
            return result;
        const work = await res.json() as {
            starts?: {
                id: string;
                title: string;
                origin: string;
                max_seconds: number;
                ttl_ms: number;
            }[];
            stops?: string[];
            deletes?: string[];
            expired?: string[];
            live?: string;
        };
        options.live?.sync(streaming.filter(s => !work.deletes?.includes(s.id)), work.live === "stream");
        for (const id of work.stops ?? []) {
            const pid = pids.get(id);
            if (pid)
                signal(pid);
        }
        for (const id of work.deletes ?? []) {
            if (!UUID.test(id))
                continue;
            const pid = pids.get(id);
            if (pid) {
                signal(pid);
                continue;
            }
            try {
                for (const dir of validFolders.get(id) ?? [])
                    if (fs.existsSync(dir)) {
                        receipts[id] = true;
                        writeJson(receiptFile, receipts);
                        fs.rmSync(dir, { recursive: true, force: true });
                    }
                await acknowledgeDelete(id);
            }
            catch {
                options.log?.(`meetings: could not apply requested deletion for ${id}; will retry`);
            }
        }
        for (const id of work.expired ?? [])
            if (UUID.test(id))
                await acknowledgeDelete(id);
        for (const s of work.starts ?? []) {
            if (!UUID.test(s.id))
                continue;
            const fail = (error: string) => post("/device/report", { id: s.id, event: "failed", error }).catch(() => null);
            if (!Number.isFinite(s.ttl_ms) || mono() - asked >= s.ttl_ms) {
                await post("/device/report", { id: s.id, event: "expired" }).catch(() => null);
                continue;
            }
            const app = meetingAppPath(home);
            if (!fs.existsSync(app)) {
                await fail("Earmark Meeting is not installed on this Mac (earmark meeting install).");
                continue;
            }
            if (active.length) {
                await fail("This Mac is already recording a meeting.");
                continue;
            }
            const dir = path.join(root, s.id);
            try {
                privateDir(path.join(home, ".earmark-private"));
                privateDir(root);
                privateDir(dir);
                writeJson(path.join(dir, "sync.json"), { origin: "hub" } satisfies Sync);
                await launch(app, ["--out", dir, "--id", s.id, "--max-seconds", String(Math.max(60, Math.min(21600, Math.floor(s.max_seconds) || 10800))),
                    "--confirm", confirmText(s.origin, String(s.title ?? "")), "--start-by", String(Math.floor(now() / 1000) + START_BUDGET_S)]);
                result.started.push(s.id);
                options.log?.(`meetings: asked Earmark Meeting to confirm ${s.id}`);
            }
            catch {
                fs.rmSync(dir, { recursive: true, force: true });
                await fail("Earmark Meeting could not be opened on this Mac.");
            }
        }
        return result;
    }
    catch (e) {
        options.log?.(`meetings: pass failed (${(e as Error).message})`);
        return result;
    }
    finally {
        running = false;
    }
}
