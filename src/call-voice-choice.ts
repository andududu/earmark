import type { Hono } from "hono";
import type { DB } from "./db.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
export type VoiceProvider = string;
export const NEXT_CALL_UNUSED_MS = 3 * 60 * 60 * 1000;
const CHOICE = /^(elevenlabs|local(:[a-z0-9_.-]{1,32}(:[A-Za-z0-9_.-]{1,64})?)?)$/;
export const validVoiceChoice = (v: unknown): v is VoiceProvider => typeof v === "string" && CHOICE.test(v);
export function localSelection(choice: VoiceProvider): {
    model: string | null;
    voice: string | null;
} | null {
    if (!validVoiceChoice(choice) || !choice.startsWith("local"))
        return null;
    const [, model, voice] = choice.split(":");
    return { model: model ?? null, voice: voice ?? null };
}
export function ensureVoiceChoiceSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS call_voice_choice (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    default_provider TEXT NOT NULL DEFAULT 'elevenlabs',
    next_provider TEXT, next_set_at INTEGER, next_client TEXT, next_generation INTEGER,
    set_by TEXT, updated_at INTEGER)`);
    db.prepare("INSERT OR IGNORE INTO call_voice_choice(id) VALUES (1)").run();
}
interface Row {
    default_provider: string;
    next_provider: string | null;
    next_set_at: number | null;
    next_client: string | null;
    next_generation: number | null;
    set_by: string | null;
    updated_at: number | null;
}
const row = (db: DB) => { ensureVoiceChoiceSchema(db); return db.prepare("SELECT * FROM call_voice_choice WHERE id=1").get() as Row; };
const provider = (v: unknown): VoiceProvider => (validVoiceChoice(v) ? v : "elevenlabs");
export interface VoiceChoice {
    defaultProvider: VoiceProvider;
    nextCall: {
        provider: VoiceProvider;
        setAt: number;
        inUse: boolean;
    } | null;
    setBy: string | null;
    updatedAt: number | null;
}
export function readVoiceChoice(db: DB, now = Date.now()): VoiceChoice {
    const r = row(db);
    const live = r.next_provider && r.next_set_at !== null && (r.next_client !== null || now - r.next_set_at <= NEXT_CALL_UNUSED_MS);
    return { defaultProvider: provider(r.default_provider),
        nextCall: live ? { provider: provider(r.next_provider), setAt: r.next_set_at!, inUse: r.next_client !== null } : null,
        setBy: r.set_by, updatedAt: r.updated_at };
}
export function providerForCall(db: DB, lease: {
    clientInstanceId: string;
    generation: number;
}, now = Date.now()): VoiceProvider {
    return db.transaction(() => {
        const r = row(db);
        if (r.next_provider) {
            if (r.next_client === lease.clientInstanceId && r.next_generation === lease.generation)
                return provider(r.next_provider);
            if (r.next_client === null && r.next_set_at !== null && now - r.next_set_at <= NEXT_CALL_UNUSED_MS) {
                db.prepare("UPDATE call_voice_choice SET next_client=?, next_generation=? WHERE id=1").run(lease.clientInstanceId, lease.generation);
                return provider(r.next_provider);
            }
            db.prepare("UPDATE call_voice_choice SET next_provider=NULL,next_set_at=NULL,next_client=NULL,next_generation=NULL WHERE id=1").run();
        }
        return provider(r.default_provider);
    })();
}
export const CALL_VOICE_PATH = "/api/v1/ledger/resident/call-voice";
export type VoiceChoiceInput = {
    default?: unknown;
    nextCall?: unknown;
};
export function setVoiceChoice(db: DB, input: VoiceChoiceInput, by: string, now: number, localConfigured: boolean): {
    ok: true;
    choice: VoiceChoice;
} | {
    ok: false;
    status: 400 | 409;
    error: string;
} {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => k !== "default" && k !== "nextCall")
        || (input.default === undefined && input.nextCall === undefined))
        return { ok: false, status: 400, error: 'Send {"default": <voice>} and/or {"nextCall": <voice> or null}; a voice is "elevenlabs", "local" or "local:<model>[:<voice>]".' };
    const shape = '"elevenlabs", "local", "local:<model>" or "local:<model>:<voice>" (e.g. "local:kokoro:af_heart")';
    if (input.default !== undefined && !validVoiceChoice(input.default))
        return { ok: false, status: 400, error: `default must be ${shape}.` };
    if (input.nextCall !== undefined && input.nextCall !== null && !validVoiceChoice(input.nextCall))
        return { ok: false, status: 400, error: `nextCall must be ${shape}, or null.` };
    if (!localConfigured && (localSelection(input.default as string) || localSelection(input.nextCall as string)))
        return { ok: false, status: 409, error: "No local voice server is configured on the hub (audio.local.url)." };
    db.transaction(() => {
        ensureVoiceChoiceSchema(db);
        if (input.default !== undefined)
            db.prepare("UPDATE call_voice_choice SET default_provider=? WHERE id=1").run(input.default);
        if (input.nextCall !== undefined)
            db.prepare("UPDATE call_voice_choice SET next_provider=?,next_set_at=?,next_client=NULL,next_generation=NULL WHERE id=1")
                .run(input.nextCall, input.nextCall === null ? null : now);
        db.prepare("UPDATE call_voice_choice SET set_by=?, updated_at=? WHERE id=1").run(by, now);
    })();
    return { ok: true, choice: readVoiceChoice(db, now) };
}
export function mountVoiceChoice(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, local: () => {
    voice: string | null;
} | null, now: () => number = Date.now): void {
    const path = CALL_VOICE_PATH;
    const view = () => { const l = local(); return { ...readVoiceChoice(db, now()), localConfigured: !!l, localVoice: l?.voice ?? null }; };
    app.get(path, c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        return c.json(view());
    });
    app.put(path, async (c) => {
        const who = auth(c), session = c.req.header("x-earmark-resident-session");
        if (!who.ok)
            return c.json({ error: "Authentication required." }, 401);
        const bound = who.machine && session !== undefined
            ? residentSessionBound(db, who.machine, session, (machine, uuid) => ignoredSession(db, machine, uuid)) : { ok: false, reason: "no_resident_session" };
        if (!bound.ok)
            return c.json({ error: "The call voice is set by the resident: the hub's machine token with x-earmark-resident-session.", reason: bound.reason }, 403);
        let body: any = null;
        try {
            body = await c.req.json();
        }
        catch {
            body = null;
        }
        const result = setVoiceChoice(db, body, `resident:${session}`, now(), !!local());
        if (!result.ok)
            return c.json({ error: result.error }, result.status);
        return c.json({ ok: true, ...view() });
    });
}
