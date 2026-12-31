import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { browserSessionExists } from "./browser-security.js";
import { speechLeaseHeld } from "./resident-speech-relay.js";
export const SCREEN_MAX_CHARS = 2000;
export const SCREEN_MIN_INTERVAL_MS = 1500;
export const SCREEN_STALE_MS = 60000;
export function ensureScreenContextSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_speech_screen (
    principal TEXT NOT NULL, client_instance_id TEXT NOT NULL, generation INTEGER NOT NULL,
    text TEXT NOT NULL, chars INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
    captured_at INTEGER, updated_at INTEGER NOT NULL,
    PRIMARY KEY(principal,client_instance_id));
    CREATE TABLE IF NOT EXISTS resident_speech_screen_fence (
    principal TEXT NOT NULL, client_instance_id TEXT NOT NULL, generation INTEGER NOT NULL,
    epoch INTEGER NOT NULL, cleared_at INTEGER NOT NULL,
    PRIMARY KEY(principal,client_instance_id,generation));`);
}
export interface ScreenShareFence {
    epoch: number;
    clearedAt: number | null;
}
export function screenShareFence(db: DB, caller: {
    principal: string;
    clientInstanceId: string;
    generation: number;
}): ScreenShareFence {
    try {
        ensureScreenContextSchema(db);
        const row = db.prepare(`SELECT epoch,cleared_at FROM resident_speech_screen_fence
      WHERE principal=? AND client_instance_id=? AND generation=?`)
            .get(caller.principal, caller.clientInstanceId, caller.generation) as {
            epoch: number;
            cleared_at: number;
        } | undefined;
        return { epoch: row?.epoch ?? 1, clearedAt: row?.cleared_at ?? null };
    }
    catch {
        return { epoch: 1, clearedAt: null };
    }
}
const CONTROL_AND_FORMAT = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F"
    + "\\u200B-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]", "g");
export function sanitizeScreenText(raw: unknown): {
    text: string;
    chars: number;
    truncated: boolean;
} | null {
    if (typeof raw !== "string" || !raw)
        return null;
    const flattened = raw
        .replace(/\r\n?/g, "\n")
        .replace(CONTROL_AND_FORMAT, " ")
        .replace(/\t/g, " ")
        .replace(/ {2,}/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .split("\n").map(line => line.trim()).join("\n")
        .trim();
    if (!flattened)
        return null;
    const glyphs = Array.from(flattened);
    const truncated = glyphs.length > SCREEN_MAX_CHARS;
    const text = truncated ? glyphs.slice(0, SCREEN_MAX_CHARS).join("").trimEnd() : flattened;
    return text ? { text, chars: Array.from(text).length, truncated } : null;
}
export type ScreenShareResult = {
    accepted: true;
    chars: number;
    truncated: boolean;
    updatedAt: number;
    epoch: number;
    clearedAt: number | null;
} | {
    accepted: false;
    reason: "unauthorised" | "unusable_text" | "too_frequent" | "stale_share_epoch" | "share_epoch_required";
    retryInMs: number;
    epoch: number;
    clearedAt: number | null;
};
export function shareScreenContext(db: DB, input: {
    principal: string;
    clientInstanceId: string;
    generation: number;
    text: unknown;
    shareEpoch?: number | null;
    capturedAt?: number | null;
}, now = Date.now()): ScreenShareResult {
    const fence = screenShareFence(db, input);
    const refuse = (reason: Exclude<ScreenShareResult, {
        accepted: true;
    }>["reason"], retryInMs = 0) => ({ accepted: false as const, reason, retryInMs, epoch: fence.epoch, clearedAt: fence.clearedAt });
    if (!speechLeaseHeld(db, input.principal, input.clientInstanceId, input.generation, now))
        return refuse("unauthorised");
    if (!Number.isSafeInteger(input.shareEpoch as number) || (input.shareEpoch as number) < 1)
        return refuse("share_epoch_required");
    if (input.shareEpoch !== fence.epoch)
        return refuse("stale_share_epoch");
    const clean = sanitizeScreenText(input.text);
    if (!clean)
        return refuse("unusable_text");
    ensureScreenContextSchema(db);
    const prior = db.prepare("SELECT updated_at FROM resident_speech_screen WHERE principal=? AND client_instance_id=?")
        .get(input.principal, input.clientInstanceId) as {
        updated_at: number;
    } | undefined;
    if (prior && now - prior.updated_at < SCREEN_MIN_INTERVAL_MS)
        return refuse("too_frequent", SCREEN_MIN_INTERVAL_MS - (now - prior.updated_at));
    const capturedAt = Number.isSafeInteger(input.capturedAt as number) ? input.capturedAt! : null;
    db.prepare(`INSERT INTO resident_speech_screen
    (principal,client_instance_id,generation,text,chars,truncated,captured_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(principal,client_instance_id) DO UPDATE SET
    generation=excluded.generation,text=excluded.text,chars=excluded.chars,
    truncated=excluded.truncated,captured_at=excluded.captured_at,updated_at=excluded.updated_at`)
        .run(input.principal, input.clientInstanceId, input.generation, clean.text, clean.chars, clean.truncated ? 1 : 0, capturedAt, now);
    return { accepted: true, chars: clean.chars, truncated: clean.truncated, updatedAt: now,
        epoch: fence.epoch, clearedAt: fence.clearedAt };
}
export interface ScreenContextSummary {
    shared: boolean;
    chars: number;
    truncated: boolean;
    updatedAt: number | null;
    capturedAt: number | null;
    stale: boolean;
    epoch: number;
    clearedAt: number | null;
    digest: string | null;
}
export function readScreenContext(db: DB, caller: {
    principal: string;
    clientInstanceId: string;
    generation: number;
}, now = Date.now()): ScreenContextSummary {
    const fence = screenShareFence(db, caller);
    const absent: ScreenContextSummary = { shared: false, chars: 0, truncated: false, updatedAt: null,
        capturedAt: null, stale: false, epoch: fence.epoch, clearedAt: fence.clearedAt, digest: null };
    if (!speechLeaseHeld(db, caller.principal, caller.clientInstanceId, caller.generation, now))
        return absent;
    ensureScreenContextSchema(db);
    const row = db.prepare(`SELECT text,chars,truncated,captured_at,updated_at FROM resident_speech_screen
    WHERE principal=? AND client_instance_id=? AND generation=?`)
        .get(caller.principal, caller.clientInstanceId, caller.generation) as {
        text: string;
        chars: number;
        truncated: number;
        captured_at: number | null;
        updated_at: number;
    } | undefined;
    if (!row)
        return absent;
    return { shared: true, chars: row.chars, truncated: Boolean(row.truncated), updatedAt: row.updated_at,
        capturedAt: row.captured_at, stale: now - row.updated_at > SCREEN_STALE_MS,
        epoch: fence.epoch, clearedAt: fence.clearedAt,
        digest: createHash("sha256").update(row.text).digest("hex").slice(0, 16) };
}
export interface ScreenClearResult {
    cleared: boolean;
    alreadyFenced: boolean;
    epoch: number;
    clearedAt: number | null;
}
export function clearScreenContext(db: DB, principal: string, clientInstanceId: string, generation: number, options: {
    expectedEpoch?: number | null;
    now?: number;
} = {}): ScreenClearResult {
    const now = options.now ?? Date.now();
    if (!Number.isSafeInteger(generation) || generation < 1)
        return { cleared: false, alreadyFenced: false, epoch: 1, clearedAt: null };
    ensureScreenContextSchema(db);
    const fence = screenShareFence(db, { principal, clientInstanceId, generation });
    const expected = options.expectedEpoch;
    if (expected !== undefined && expected !== null && expected !== fence.epoch)
        return { cleared: false, alreadyFenced: true, epoch: fence.epoch, clearedAt: fence.clearedAt };
    const removed = db.prepare(`DELETE FROM resident_speech_screen
    WHERE principal=? AND client_instance_id=? AND generation=?`)
        .run(principal, clientInstanceId, generation).changes > 0;
    db.prepare(`INSERT INTO resident_speech_screen_fence(principal,client_instance_id,generation,epoch,cleared_at)
    VALUES (?,?,?,2,?) ON CONFLICT(principal,client_instance_id,generation) DO UPDATE SET
    epoch=epoch+1,cleared_at=excluded.cleared_at`)
        .run(principal, clientInstanceId, generation, now);
    return { cleared: removed, alreadyFenced: false, epoch: fence.epoch + 1, clearedAt: now };
}
export function sweepScreenContext(db: DB, now = Date.now(), limit = 50): number {
    let removed = 0;
    try {
        ensureScreenContextSchema(db);
        const rows = db.prepare(`SELECT principal,client_instance_id,generation,updated_at
      FROM resident_speech_screen ORDER BY updated_at LIMIT ?`).all(Math.max(1, limit)) as {
            principal: string;
            client_instance_id: string;
            generation: number;
            updated_at: number;
        }[];
        for (const row of rows) {
            const unusable = now - row.updated_at > SCREEN_STALE_MS ||
                !browserSessionExists(db, row.principal) ||
                !speechLeaseHeld(db, row.principal, row.client_instance_id, row.generation, now);
            if (!unusable)
                continue;
            if (clearScreenContext(db, row.principal, row.client_instance_id, row.generation, { now }).cleared)
                removed++;
        }
        const fences = db.prepare(`SELECT principal,client_instance_id,generation
      FROM resident_speech_screen_fence ORDER BY cleared_at LIMIT ?`).all(Math.max(1, limit)) as {
            principal: string;
            client_instance_id: string;
            generation: number;
        }[];
        for (const fence of fences) {
            if (browserSessionExists(db, fence.principal) &&
                speechLeaseHeld(db, fence.principal, fence.client_instance_id, fence.generation, now))
                continue;
            db.prepare(`DELETE FROM resident_speech_screen_fence
        WHERE principal=? AND client_instance_id=? AND generation=?`)
                .run(fence.principal, fence.client_instance_id, fence.generation);
        }
    }
    catch { }
    return removed;
}
export function screenContextForUtterance(db: DB, caller: {
    principal: string;
    clientInstanceId: string;
    generation: number;
}, now = Date.now()): string | null {
    try {
        ensureScreenContextSchema(db);
        const row = db.prepare(`SELECT text,updated_at FROM resident_speech_screen
      WHERE principal=? AND client_instance_id=? AND generation=?`)
            .get(caller.principal, caller.clientInstanceId, caller.generation) as {
            text: string;
            updated_at: number;
        } | undefined;
        if (!row || now - row.updated_at > SCREEN_STALE_MS)
            return null;
        return row.text || null;
    }
    catch {
        return null;
    }
}
