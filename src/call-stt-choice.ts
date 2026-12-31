import type { Hono } from "hono";
import type { DB } from "./db.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
export type SttProvider = string;
export const STT_NEXT_CALL_UNUSED_MS = 3 * 60 * 60 * 1000;
const CHOICE = /^(elevenlabs|local(:(parakeet|whisper))?)$/;
export const validSttChoice = (v: unknown): v is SttProvider => typeof v === "string" && CHOICE.test(v);
export function localSttModel(choice: SttProvider): string | null | undefined {
    if (!validSttChoice(choice) || !choice.startsWith("local"))
        return undefined;
    return choice.split(":")[1] ?? null;
}
export function ensureSttChoiceSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS call_stt_choice (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    default_provider TEXT NOT NULL DEFAULT 'elevenlabs',
    next_provider TEXT, next_set_at INTEGER, next_client TEXT, next_generation INTEGER,
    set_by TEXT, updated_at INTEGER)`);
    db.prepare("INSERT OR IGNORE INTO call_stt_choice(id) VALUES (1)").run();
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
const row = (db: DB) => { ensureSttChoiceSchema(db); return db.prepare("SELECT * FROM call_stt_choice WHERE id=1").get() as Row; };
const provider = (v: unknown): SttProvider => (validSttChoice(v) ? v : "elevenlabs");
export interface SttChoice {
    defaultProvider: SttProvider;
    nextCall: {
        provider: SttProvider;
        setAt: number;
        inUse: boolean;
    } | null;
    setBy: string | null;
    updatedAt: number | null;
}
export function readSttChoice(db: DB, now = Date.now()): SttChoice {
    const r = row(db);
    const live = r.next_provider && r.next_set_at !== null && (r.next_client !== null || now - r.next_set_at <= STT_NEXT_CALL_UNUSED_MS);
    return { defaultProvider: provider(r.default_provider),
        nextCall: live ? { provider: provider(r.next_provider), setAt: r.next_set_at!, inUse: r.next_client !== null } : null,
        setBy: r.set_by, updatedAt: r.updated_at };
}
export function sttProviderForCall(db: DB, lease: {
    clientInstanceId: string;
    generation: number;
}, now = Date.now()): SttProvider {
    return db.transaction(() => {
        const r = row(db);
        if (r.next_provider) {
            if (r.next_client === lease.clientInstanceId && r.next_generation === lease.generation)
                return provider(r.next_provider);
            if (r.next_client === null && r.next_set_at !== null && now - r.next_set_at <= STT_NEXT_CALL_UNUSED_MS) {
                db.prepare("UPDATE call_stt_choice SET next_client=?, next_generation=? WHERE id=1").run(lease.clientInstanceId, lease.generation);
                return provider(r.next_provider);
            }
            db.prepare("UPDATE call_stt_choice SET next_provider=NULL,next_set_at=NULL,next_client=NULL,next_generation=NULL WHERE id=1").run();
        }
        return provider(r.default_provider);
    })();
}
export const CALL_STT_PATH = "/api/v1/ledger/resident/call-stt";
export type SttChoiceInput = {
    default?: unknown;
    nextCall?: unknown;
};
export function setSttChoice(db: DB, input: SttChoiceInput, by: string, now: number, localConfigured: boolean): {
    ok: true;
    choice: SttChoice;
} | {
    ok: false;
    status: 400 | 409;
    error: string;
} {
    const shape = '"elevenlabs", "local", "local:parakeet" or "local:whisper"';
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => k !== "default" && k !== "nextCall")
        || (input.default === undefined && input.nextCall === undefined))
        return { ok: false, status: 400, error: `Send {"default": <stt>} and/or {"nextCall": <stt> or null}; an stt is ${shape}.` };
    if (input.default !== undefined && !validSttChoice(input.default))
        return { ok: false, status: 400, error: `default must be ${shape}.` };
    if (input.nextCall !== undefined && input.nextCall !== null && !validSttChoice(input.nextCall))
        return { ok: false, status: 400, error: `nextCall must be ${shape}, or null.` };
    if (!localConfigured && (localSttModel(input.default as string) !== undefined || localSttModel(input.nextCall as string) !== undefined))
        return { ok: false, status: 409, error: "No local speech-to-text server is configured on the hub (audio.stt.local.url)." };
    db.transaction(() => {
        ensureSttChoiceSchema(db);
        if (input.default !== undefined)
            db.prepare("UPDATE call_stt_choice SET default_provider=? WHERE id=1").run(input.default);
        if (input.nextCall !== undefined)
            db.prepare("UPDATE call_stt_choice SET next_provider=?,next_set_at=?,next_client=NULL,next_generation=NULL WHERE id=1")
                .run(input.nextCall, input.nextCall === null ? null : now);
        db.prepare("UPDATE call_stt_choice SET set_by=?, updated_at=? WHERE id=1").run(by, now);
    })();
    return { ok: true, choice: readSttChoice(db, now) };
}
export function mountSttChoice(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, localConfigured: () => boolean, now: () => number = Date.now): void {
    const view = () => ({ ...readSttChoice(db, now()), localConfigured: localConfigured() });
    app.get(CALL_STT_PATH, c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        return c.json(view());
    });
    app.put(CALL_STT_PATH, async (c) => {
        const who = auth(c), session = c.req.header("x-earmark-resident-session");
        if (!who.ok)
            return c.json({ error: "Authentication required." }, 401);
        const bound = who.machine && session !== undefined
            ? residentSessionBound(db, who.machine, session, (machine, uuid) => ignoredSession(db, machine, uuid)) : { ok: false, reason: "no_resident_session" };
        if (!bound.ok)
            return c.json({ error: "Call speech-to-text is set by the resident: the hub's machine token with x-earmark-resident-session.", reason: bound.reason }, 403);
        let body: any = null;
        try {
            body = await c.req.json();
        }
        catch {
            body = null;
        }
        const result = setSttChoice(db, body, `resident:${session}`, now(), localConfigured());
        if (!result.ok)
            return c.json({ error: result.error }, result.status);
        return c.json({ ok: true, ...view() });
    });
}
