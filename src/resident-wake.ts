import { assertLegacyInputRoute } from "./resident-input-state.js";
import fs from "node:fs";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { isHeartbeatInput } from "./heartbeat-input.js";
import type { SteeringCheckpoint } from "./resident-steering.js";
import type { WatchdogDemand } from "./resident-watchdog.js";
export const WAKE_PENDING = "resident_wake_pending";
export interface NativeWakeQueue {
    machine: string;
    acceptanceKey: string;
    previousWakeAt: string | null;
    previousWakeRequestId: number | null;
    clientId: string;
    promptSha256: string;
    bindingSha256: string;
    state: "reserved" | "submitting" | "accepted" | "held" | "consumed";
    nativeQueueId?: string;
    nativeItemId?: string;
    nativeTurnId?: string;
    heldReason?: string;
    deletion?: {
        state: "claimed" | "removed" | "absent" | "unknown" | "conflict";
        queueId: string;
        at: number;
    };
}
export interface PendingWake {
    id: string;
    sessionUuid: string;
    launchId: number;
    paneId: string;
    panePid: number;
    nativePid: number;
    target: string;
    prompt: string;
    requestId: number | null;
    newestRequestId: number;
    createdAt: number;
    checkpoint: SteeringCheckpoint;
    phase: "pasting" | "entering" | "awaiting_ack";
    recoveries: number;
    enteredAt?: number;
    resubmitted?: true;
    transport?: "tmux" | "native-queue";
    queue?: NativeWakeQueue;
    watchdog?: WatchdogDemand;
}
export const nativeWakeMarker = (clientId: string): string => `[earmark-native-queue:${clientId}]`;
export const wakeDigest = (text: string): string => createHash("sha256").update(text).digest("hex");
export function nativeWakeBindingDigest(v: PendingWake): string {
    const c = v.checkpoint;
    return wakeDigest(JSON.stringify([v.id, v.sessionUuid, v.launchId, v.paneId, v.panePid,
        v.nativePid, v.target, v.prompt, v.requestId, v.newestRequestId, v.createdAt,
        c.file, c.dev, c.ino, c.offset, c.cursor, c.skipping, c.nativeSince ?? null,
        v.queue?.clientId, v.queue?.promptSha256, v.queue?.machine, v.queue?.acceptanceKey,
        v.queue?.previousWakeAt, v.queue?.previousWakeRequestId]));
}
export function validateNativeWake(v: PendingWake): void {
    const fail = () => { throw new Error("Invalid pending native queue wake."); };
    if (v.transport !== undefined && !["tmux", "native-queue"].includes(v.transport))
        fail();
    if (v.transport !== "native-queue") {
        if (v.queue !== undefined)
            fail();
        return;
    }
    const q = v.queue, c = v.checkpoint;
    const uuid = (s: unknown) => typeof s === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(s);
    const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
    const nonnegative = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
    if (!q || typeof q !== "object" || Array.isArray(q) ||
        Object.keys(q).some(k => !["machine", "acceptanceKey", "previousWakeAt", "previousWakeRequestId", "clientId", "promptSha256", "bindingSha256", "state", "nativeQueueId", "nativeItemId", "nativeTurnId", "heldReason", "deletion"].includes(k)) ||
        typeof q.machine !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(q.machine) ||
        typeof q.acceptanceKey !== "string" || !/^[a-f0-9]{64}$/.test(q.acceptanceKey) ||
        !(q.previousWakeAt === null || (typeof q.previousWakeAt === "string" && Number.isFinite(Date.parse(q.previousWakeAt)))) ||
        !(q.previousWakeRequestId === null || nonnegative(q.previousWakeRequestId)) ||
        !uuid(v.id) || !uuid(v.sessionUuid) || !uuid(q.clientId) || v.id !== q.clientId ||
        !positive(v.launchId) || !positive(v.panePid) || !positive(v.nativePid) ||
        typeof v.paneId !== "string" || !v.paneId || typeof v.target !== "string" || !v.target ||
        typeof v.prompt !== "string" || !v.prompt.endsWith(`\n\n${nativeWakeMarker(q.clientId)}`) ||
        v.prompt.split("[earmark-native-queue:").length !== 2 ||
        q.promptSha256 !== wakeDigest(v.prompt) || !positive(v.createdAt) ||
        (v.requestId !== null && !positive(v.requestId)) || !nonnegative(v.newestRequestId) ||
        !c || typeof c.file !== "string" || !c.file || !nonnegative(c.dev) || !nonnegative(c.ino) ||
        !nonnegative(c.offset) || !nonnegative(c.cursor) || typeof c.skipping !== "boolean" ||
        !positive(c.nativeSince) ||
        v.phase !== "awaiting_ack" || v.recoveries !== 0 || v.watchdog !== undefined ||
        !["reserved", "submitting", "accepted", "held", "consumed"].includes(q.state) ||
        (q.nativeQueueId !== undefined && !uuid(q.nativeQueueId)) ||
        (q.state === "consumed" && (!uuid(q.nativeItemId) || !uuid(q.nativeTurnId))) ||
        ((q.nativeItemId !== undefined || q.nativeTurnId !== undefined) &&
            (!["consumed", "held"].includes(q.state) || !uuid(q.nativeItemId) || !uuid(q.nativeTurnId))) ||
        (q.state === "accepted" && !q.nativeQueueId) ||
        (["reserved", "submitting"].includes(q.state) && q.nativeQueueId !== undefined) ||
        (q.state === "held" ? typeof q.heldReason !== "string" || !/^[a-z-]{1,80}$/.test(q.heldReason) : q.heldReason !== undefined))
        fail();
    if (q!.deletion) {
        const d = q!.deletion;
        if (typeof d !== "object" || Array.isArray(d) || Object.keys(d).sort().join(",") !== "at,queueId,state" ||
            !["claimed", "removed", "absent", "unknown", "conflict"].includes(d.state) || !uuid(d.queueId) || d.queueId !== q!.nativeQueueId || !positive(d.at) || d.at < v.createdAt)
            fail();
    }
    if (q!.bindingSha256 !== nativeWakeBindingDigest(v))
        fail();
}
export function pendingWake(db: DB): PendingWake | null {
    const row = db.prepare("SELECT v FROM meta WHERE k=?").get(WAKE_PENDING) as {
        v: string;
    } | undefined;
    if (!row)
        return null;
    const value = JSON.parse(row.v) as PendingWake;
    if (!value || typeof value.id !== "string" || typeof value.prompt !== "string" || !value.checkpoint ||
        !Number.isSafeInteger(value.checkpoint.offset) || !Number.isSafeInteger(value.checkpoint.cursor) ||
        !Number.isSafeInteger(value.newestRequestId) || !Number.isFinite(value.createdAt) ||
        ![0, 1].includes(value.recoveries) || !["pasting", "entering", "awaiting_ack"].includes(value.phase))
        throw new Error("Invalid pending resident wake.");
    validateNativeWake(value);
    return value;
}
export function saveWake(db: DB, value: PendingWake): void {
    validateNativeWake(value);
    db.transaction(() => {
        assertLegacyInputRoute(db);
        const current = pendingWake(db);
        if (current && (current.transport === "native-queue" || value.transport === "native-queue") &&
            JSON.stringify(current) !== JSON.stringify(value))
            throw new Error("Native wake requires an exact CAS.");
        db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
            .run(WAKE_PENDING, JSON.stringify(value));
    })();
}
export function typedWakeTerminalGone(v: PendingWake, panes: readonly {
    id: string;
    pid: number;
    dead?: boolean;
}[]): boolean {
    return v.transport !== "native-queue" && !panes.some(p => !p.dead && p.id === v.paneId && p.pid === v.panePid);
}
export function unchangedWakeTranscript(checkpoint: SteeringCheckpoint): boolean {
    const stat = fs.statSync(checkpoint.file);
    return stat.dev === checkpoint.dev && stat.ino === checkpoint.ino && stat.size === checkpoint.offset;
}
export function legacyWakeAccepted(file: string, harness: string, prompt: string, since: string | null): boolean {
    const time = Date.parse(since ?? "");
    if (!Number.isFinite(time))
        return false;
    const fd = fs.openSync(file, "r");
    try {
        const stat = fs.fstatSync(fd), length = Math.min(stat.size, 8 * 1024 * 1024);
        const bytes = Buffer.alloc(length), offset = stat.size - length;
        fs.readSync(fd, bytes, 0, length, offset);
        const lines = bytes.toString("utf8").split("\n").slice(0, -1);
        if (offset)
            lines.shift();
        return lines.some(line => {
            let row: any;
            try {
                row = JSON.parse(line);
            }
            catch {
                return false;
            }
            return Date.parse(row.timestamp) >= time && isHeartbeatInput(row, harness, prompt);
        });
    }
    finally {
        fs.closeSync(fd);
    }
}
