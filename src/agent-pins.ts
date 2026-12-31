import { resolveTrustedInternalActor, recheckTrustedInternalActor, type InternalActorAuth, type TrustedInternalActor } from "./trusted-internal-actor.js";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { launchParentEdge } from "./launch-parents.js";
import { residentHandles } from "./owner-conversation.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
export const AGENT_PINS_API = "/api/v1/ledger/agent-pins";
export const MAX_AGENT_PINS = 40;
export const AGENT_NOTES_API = `${AGENT_PINS_API}/notes`;
export const MAX_AGENT_NOTE = 120;
export const MAX_AGENT_LABEL = 80;
const MAX_AGENT_NOTES = 1000;
const HANDLE = /^[A-Za-z0-9._:-]{1,64}$/;
const OWNER = "human";
export function ensureAgentPinsSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_agent_pins (
    user_id INTEGER NOT NULL, handle TEXT NOT NULL, position INTEGER NOT NULL,
    pinned_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (user_id, handle));
  CREATE TABLE IF NOT EXISTS owner_agent_notes (
    user_id INTEGER NOT NULL, handle TEXT NOT NULL, note TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (user_id, handle));
  CREATE TABLE IF NOT EXISTS owner_agent_pin_changes (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, handle TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('add','remove','note')),
    by_handle TEXT NOT NULL, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
    const columns = db.prepare("PRAGMA table_info(owner_agent_pin_changes)").all() as {
        name: string;
    }[];
    for (const column of ["by_session", "by_machine", "by_harness", "actor_kind", "previous_note"])
        if (!columns.some(c => c.name === column))
            db.exec(`ALTER TABLE owner_agent_pin_changes ADD COLUMN ${column} TEXT`);
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='owner_agent_pin_changes'").get() as {
        sql: string;
    };
    if (!schema.sql.includes("'note'"))
        db.transaction(() => {
            db.exec(`CREATE TABLE owner_agent_pin_changes_next (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, handle TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('add','remove','note')), by_handle TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      by_session TEXT, by_machine TEXT, by_harness TEXT, actor_kind TEXT, previous_note TEXT);
      INSERT INTO owner_agent_pin_changes_next SELECT id,user_id,handle,action,by_handle,at,by_session,by_machine,by_harness,actor_kind,previous_note FROM owner_agent_pin_changes;
      DROP TABLE owner_agent_pin_changes;
      ALTER TABLE owner_agent_pin_changes_next RENAME TO owner_agent_pin_changes`);
        })();
    db.exec(`CREATE TABLE IF NOT EXISTS launch_pin_requests (
    launch_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, note TEXT,
    by_handle TEXT NOT NULL, by_session TEXT, by_machine TEXT, by_harness TEXT, actor_kind TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    resolved_at TEXT, outcome TEXT, handle TEXT)`);
}
export const LAUNCH_PIN_WAIT_MS = 24 * 3600000;
export function pinAddRefusal(db: DB, user: number, handle: string, resident: readonly string[]): {
    error: string;
    status: number;
} | null {
    if (resident.includes(handle))
        return { error: "Resident is always at the top of the sidebar; it cannot be pinned.", status: 400 };
    const known = db.prepare("SELECT external FROM ledger_agents WHERE handle=?").get(handle) as {
        external: number;
    } | undefined;
    const guest = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_tokens'").get() &&
        db.prepare("SELECT 1 FROM access_tokens WHERE agent_handle=? LIMIT 1").get(handle);
    if (!known || known.external !== 0 || guest)
        return { error: `No internal agent is registered as ${handle}.`, status: 404 };
    if (!agentPins(db, user).includes(handle) && agentPins(db, user).length >= MAX_AGENT_PINS)
        return { error: `At most ${MAX_AGENT_PINS} pinned agents.`, status: 400 };
    return null;
}
function launchPinTarget(db: DB, launchId: number): {
    handle: string | null;
} | {
    error: string;
    status: number;
} {
    const launch = db.prepare("SELECT status FROM launches WHERE id=?").get(launchId) as {
        status: string;
    } | undefined;
    const incognito = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get() &&
        db.prepare("SELECT 1 FROM incognito_chats WHERE launch_id=?").get(launchId);
    if (!launch || incognito)
        return { error: `No launch ${launchId}.`, status: 404 };
    const handle = launchParentEdge(db, launchId)?.child.handle ?? null;
    if (!handle && launch.status === "failed")
        return { error: `Launch ${launchId} failed; there is no agent to pin.`, status: 409 };
    return { handle };
}
export function applyLaunchPins(db: DB, now = Date.now()): number {
    ensureAgentPinsSchema(db);
    const rows = db.prepare("SELECT * FROM launch_pin_requests WHERE outcome IS NULL ORDER BY launch_id").all() as Array<{
        launch_id: number;
        user_id: number;
        note: string | null;
        by_handle: string;
        by_session: string | null;
        by_machine: string | null;
        by_harness: string | null;
        actor_kind: string;
        created_at: string;
    }>;
    let done = 0;
    for (const row of rows) {
        const result = db.transaction(() => {
            const target = launchPinTarget(db, row.launch_id);
            let outcome: string, handle: string | null = null;
            if ("error" in target)
                outcome = target.status === 409 ? "launch_failed" : "launch_missing";
            else if (!target.handle) {
                if (now - Date.parse(row.created_at) < LAUNCH_PIN_WAIT_MS)
                    return null;
                outcome = "expired";
            }
            else {
                handle = target.handle;
                const resident = residentHandles(db);
                const stillAsker = row.actor_kind === "resident" ? resident.includes(row.by_handle.toLowerCase())
                    : !!db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND external=0 AND lower(session_uuid)=lower(?) AND lower(machine)=lower(?)")
                        .get(row.by_handle, row.by_session ?? "", row.by_machine ?? "");
                const refusal = stillAsker ? pinAddRefusal(db, row.user_id, handle, resident) : { error: "the asker is no longer the agent that asked", status: 403 };
                const log = (action: "add" | "note", previous: string | null = null) => db.prepare(`INSERT INTO owner_agent_pin_changes(user_id,handle,action,by_handle,by_session,by_machine,by_harness,actor_kind,previous_note)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(row.user_id, handle, action, row.by_handle, row.by_session, row.by_machine, row.by_harness, row.actor_kind, previous);
                if (refusal)
                    outcome = `refused: ${refusal.error}`;
                else if (agentPins(db, row.user_id).includes(handle))
                    outcome = "already_pinned";
                else {
                    db.prepare(`INSERT INTO owner_agent_pins(user_id,handle,position)
            VALUES (?,?,(SELECT COALESCE(MAX(position),-1)+1 FROM owner_agent_pins WHERE user_id=?))`).run(row.user_id, handle, row.user_id);
                    log("add");
                    outcome = "pinned";
                }
                if (!refusal && row.note && !db.prepare("SELECT 1 FROM owner_agent_notes WHERE user_id=? AND handle=?").get(row.user_id, handle)) {
                    setAgentNote(db, row.user_id, handle, row.note);
                    log("note");
                }
            }
            db.prepare("UPDATE launch_pin_requests SET outcome=?,handle=?,resolved_at=? WHERE launch_id=? AND outcome IS NULL")
                .run(outcome, handle, new Date(now).toISOString(), row.launch_id);
            return { outcome, handle };
        }).immediate();
        if (!result)
            continue;
        done++;
        console.info(`earmark launch pin: launch ${row.launch_id} -> ${result.handle ?? "-"}: ${result.outcome} (asked by ${row.by_handle})`);
    }
    return done;
}
const logPinChange = (db: DB, userId: number, handle: string, action: "add" | "remove" | "note", by: string, previous: string | null = null) => db.prepare("INSERT INTO owner_agent_pin_changes(user_id,handle,action,by_handle,previous_note) VALUES (?,?,?,?,?)").run(userId, handle, action, by, previous);
export function pinnedBy(db: DB, userId: number): Record<string, string> {
    const rows = db.prepare(`SELECT c.handle, c.by_handle FROM owner_agent_pin_changes c JOIN owner_agent_pins p ON p.user_id=c.user_id AND p.handle=c.handle
    WHERE c.user_id=? AND c.id=(SELECT MAX(id) FROM owner_agent_pin_changes l WHERE l.user_id=c.user_id AND l.handle=c.handle AND l.action IN ('add','remove'))
      AND c.action='add' AND c.by_handle<>?`).all(userId, OWNER) as {
        handle: string;
        by_handle: string;
    }[];
    return Object.fromEntries(rows.map(row => [row.handle, row.by_handle]));
}
export function agentNotes(db: DB, userId: number): Record<string, string> {
    return Object.fromEntries((db.prepare("SELECT handle, note FROM owner_agent_notes WHERE user_id=? ORDER BY handle").all(userId) as {
        handle: string;
        note: string;
    }[])
        .map(row => [row.handle, row.note]));
}
export function setAgentNote(db: DB, userId: number, handle: string, note: string): Record<string, string> {
    const text = normalizeNote(note);
    if (text)
        db.prepare(`INSERT INTO owner_agent_notes(user_id,handle,note) VALUES (?,?,?)
    ON CONFLICT(user_id,handle) DO UPDATE SET note=excluded.note, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(userId, handle, text);
    else
        db.prepare("DELETE FROM owner_agent_notes WHERE user_id=? AND handle=?").run(userId, handle);
    return agentNotes(db, userId);
}
const normalizeNote = (note: string): string => note.replace(/\s+/g, " ").trim();
export function agentPins(db: DB, userId: number): string[] {
    return (db.prepare("SELECT handle FROM owner_agent_pins WHERE user_id=? ORDER BY position, handle").all(userId) as {
        handle: string;
    }[])
        .map(row => row.handle);
}
export function setAgentPins(db: DB, userId: number, handles: string[]): string[] {
    const unique = [...new Set(handles)];
    db.transaction(() => {
        const before = agentPins(db, userId);
        db.prepare("DELETE FROM owner_agent_pins WHERE user_id=?").run(userId);
        const insert = db.prepare("INSERT INTO owner_agent_pins(user_id,handle,position) VALUES (?,?,?)");
        unique.forEach((handle, position) => insert.run(userId, handle, position));
        for (const handle of unique)
            if (!before.includes(handle))
                logPinChange(db, userId, handle, "add", OWNER);
        for (const handle of before)
            if (!unique.includes(handle))
                logPinChange(db, userId, handle, "remove", OWNER);
    })();
    return agentPins(db, userId);
}
const bearerPresent = (c: any): boolean => /^Bearer\s+\S/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any): boolean => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
export function ownerPreferenceWriter(c: any, db: DB, policy: BrowserOriginPolicy): {
    user: {
        id: number;
    };
} | {
    refused: Response;
} {
    if (bearerPresent(c))
        return { refused: c.json({ error: "Only Owner changes these. Device and guest tokens cannot." }, 403) };
    if (hasSessionCookie(c)) {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return { refused: c.json({ error: "Your session ended. Sign in again." }, 401) };
        const origin = verifiedBrowserOrigin(c, policy);
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return { refused: c.json({ error: "Change this from the signed-in Earmark page." }, 403) };
        const user = cookieUser(c, db);
        return user ? { user } : { refused: c.json({ error: "Sign in to Earmark." }, 401) };
    }
    const user = basicUser(c, db);
    if (!user)
        return { refused: c.json({ error: "Sign in to Earmark." }, 401) };
    if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
        return { refused: c.json({ error: "Send a JSON body." }, 400) };
    return { user };
}
export const ownerPreferenceReader = (c: any, db: DB) => bearerPresent(c) ? null : cookieUser(c, db) || basicUser(c, db);
export function ownerPreferenceCsrf(c: any, db: DB, policy: BrowserOriginPolicy): string | null {
    const principal = cookieUser(c, db) ? ownerBrowserSession(c, db) : null;
    return principal && verifiedBrowserOrigin(c, policy) ? browserCsrf(principal) : null;
}
export function mountAgentPins(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
}): void {
    ensureAgentPinsSchema(db);
    const owner = (c: any) => ownerPreferenceReader(c, db);
    const csrf = (c: any) => ownerPreferenceCsrf(c, db, options.originPolicy());
    app.get(AGENT_PINS_API, c => {
        const user = owner(c);
        if (!user)
            return c.json({ error: "Sign in to Earmark." }, 403);
        c.header("Cache-Control", "no-store");
        return c.json({ pins: agentPins(db, user.id), notes: agentNotes(db, user.id), pinned_by: pinnedBy(db, user.id), csrf_token: csrf(c) });
    });
    const ownerWriter = (c: any) => ownerPreferenceWriter(c, db, options.originPolicy());
    app.put(AGENT_NOTES_API, async (c) => {
        const writer = ownerWriter(c);
        if ("refused" in writer)
            return writer.refused;
        const { user } = writer;
        c.header("Cache-Control", "no-store");
        const body = await c.req.json().catch(() => null) as {
            handle?: unknown;
            note?: unknown;
        } | null;
        if (!body || typeof body.handle !== "string" || !HANDLE.test(body.handle) || typeof body.note !== "string")
            return c.json({ error: "Send handle and note." }, 400);
        if (body.note.length > MAX_AGENT_NOTE)
            return c.json({ error: `A note is at most ${MAX_AGENT_NOTE} characters.` }, 400);
        const known = db.prepare("SELECT 1 FROM owner_agent_notes WHERE user_id=? AND handle=?").get(user.id, body.handle);
        const count = (db.prepare("SELECT COUNT(*) n FROM owner_agent_notes WHERE user_id=?").get(user.id) as {
            n: number;
        }).n;
        if (!known && count >= MAX_AGENT_NOTES)
            return c.json({ error: "Too many notes." }, 400);
        const notes = db.transaction(() => {
            const before = (db.prepare("SELECT note FROM owner_agent_notes WHERE user_id=? AND handle=?").get(user.id, body.handle as string) as {
                note: string;
            } | undefined)?.note;
            const notes = setAgentNote(db, user.id, body.handle as string, body.note as string);
            if ((before ?? "") !== normalizeNote(body.note as string))
                logPinChange(db, user.id, body.handle as string, "note", OWNER, before ?? null);
            return notes;
        })();
        return c.json({ notes, csrf_token: csrf(c) });
    });
    app.put(AGENT_PINS_API, async (c) => {
        const writer = ownerWriter(c);
        if ("refused" in writer)
            return writer.refused;
        const { user } = writer;
        c.header("Cache-Control", "no-store");
        const body = await c.req.json().catch(() => null) as {
            pins?: unknown;
        } | null;
        if (!body || !Array.isArray(body.pins) || body.pins.some(h => typeof h !== "string" || !HANDLE.test(h)))
            return c.json({ error: "Send pins as a list of agent handles." }, 400);
        if (new Set(body.pins).size > MAX_AGENT_PINS)
            return c.json({ error: `At most ${MAX_AGENT_PINS} pinned agents.` }, 400);
        return c.json({ pins: setAgentPins(db, user.id, body.pins as string[]), csrf_token: csrf(c) });
    });
}
export function mountPinCheck(app: Hono, db: DB, options: {
    machine: (c: any) => boolean;
}): void {
    ensureAgentPinsSchema(db);
    app.get("/api/v1/ledger/pinned/:handle", c => {
        if (!options.machine(c))
            return c.json({ error: "A machine token is required." }, 401);
        const handle = c.req.param("handle").trim().replace(/^@/, "").toLowerCase();
        if (!HANDLE.test(handle))
            return c.json({ error: "Name one handle." }, 400);
        c.header("Cache-Control", "no-store");
        const users = db.prepare("SELECT id FROM users LIMIT 2").all() as {
            id: number;
        }[];
        return c.json({ handle, pinned: users.length === 1 && agentPins(db, users[0].id).includes(handle) });
    });
}
export function mountResidentAgentPins(app: Hono, db: DB, options: {
    agent: (c: any) => boolean;
    operator: (c: any) => boolean;
    resident: () => {
        handle: string;
        session_uuid: string | null;
        machine: string;
        harness: string;
    };
    auth: (c: any) => InternalActorAuth;
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
}): void {
    ensureAgentPinsSchema(db);
    const PATH = "/api/v1/ledger/resident/agent-pins";
    const ownerId = (): number | null => {
        const users = db.prepare("SELECT id FROM users LIMIT 2").all() as {
            id: number;
        }[];
        return users.length === 1 ? users[0].id : null;
    };
    const revision = (user: number): number => (db.prepare("SELECT COALESCE(MAX(id),0) revision FROM owner_agent_pin_changes WHERE user_id=?").get(user) as {
        revision: number;
    }).revision;
    const resolve = (c: any, claim: {
        from?: unknown;
        session?: unknown;
    }) => resolveTrustedInternalActor(db, options.auth(c), options.ownDevices(), claim, options.systemSenders());
    app.get(PATH, c => {
        const query = c.req.query();
        if (Object.keys(query).some(k => !["from", "session"].includes(k)))
            return c.json({ error: "Send only from and session." }, 400);
        const claimed = Object.keys(query).length > 0;
        if (claimed ? !resolve(c, { from: query.from, session: query.session }).ok : !options.agent(c) && !options.operator(c))
            return c.json({ error: "Hub operator, Resident's bound session or a qualified internal actor required." }, 403);
        c.header("Cache-Control", "no-store");
        const user = ownerId();
        if (user === null)
            return c.json({ error: "There is not exactly one owner account." }, 409);
        return c.json({ pins: agentPins(db, user), revision: revision(user), changes: db.prepare("SELECT handle,action,by_handle,by_session,by_machine,by_harness,actor_kind,at FROM owner_agent_pin_changes WHERE user_id=? ORDER BY id DESC LIMIT 50").all(user) });
    });
    app.post(PATH, async (c) => {
        c.header("Cache-Control", "no-store");
        const parsed = await c.req.json().catch(() => null);
        const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
        const claimed = !!body && ("from" in body || "session" in body);
        const resolved = resolve(c, { from: body?.from, session: body?.session });
        const actor: TrustedInternalActor | null = claimed && resolved.ok ? resolved.actor : null;
        if (claimed ? !actor : !options.agent(c))
            return c.json({ error: "Resident's bound session or a qualified internal actor required." }, 403);
        if (!body || Array.isArray(body) || Object.keys(body).some(k => !["action", "handle", "launch_id", "note", "from", "session", "expected_revision"].includes(k)))
            return c.json({ error: "Send one pin operation and its actor, not a list." }, 400);
        const launchId = body.launch_id;
        if (launchId !== undefined && (body.action !== "add" || "handle" in body || !Number.isSafeInteger(launchId) || (launchId as number) < 1))
            return c.json({ error: "Pin a launch with action add and launch_id (no handle)." }, 400);
        const action = body.action;
        let handle = typeof body.handle === "string" ? body.handle.trim().replace(/^@/, "").toLowerCase() : "";
        if ((action !== "add" && action !== "remove" && action !== "note") || (launchId === undefined && !HANDLE.test(handle)))
            return c.json({ error: "Send action add, remove or note, and handle." }, 400);
        const hasNote = "note" in body;
        if ((action === "note" && !hasNote) || (hasNote && (action === "remove" || typeof body.note !== "string")))
            return c.json({ error: "Send note as text with add or note." }, 400);
        if (hasNote && (body.note as string).length > MAX_AGENT_LABEL)
            return c.json({ error: `A note is at most ${MAX_AGENT_LABEL} characters.` }, 400);
        const note = hasNote ? normalizeNote(body.note as string) : undefined;
        const expected = body.expected_revision;
        if ((actor || expected !== undefined) && (!Number.isSafeInteger(expected) || (expected as number) < 0))
            return c.json({ error: "Send a nonnegative expected_revision from the pin-list read." }, 400);
        return db.transaction(() => {
            if (actor ? !recheckTrustedInternalActor(db, () => options.auth(c), options.ownDevices, actor, options.systemSenders).ok : !options.agent(c))
                return c.json({ error: "The acting agent's binding or authorization changed." }, 403);
            const user = ownerId();
            if (user === null)
                return c.json({ error: "There is not exactly one owner account." }, 409);
            if (expected !== undefined && expected !== revision(user))
                return c.json({ error: "Pin list changed; read it again.", revision: revision(user) }, 409);
            const resident = options.resident();
            const by = actor?.handle ?? resident.handle;
            if (launchId !== undefined) {
                const target = launchPinTarget(db, launchId as number);
                if ("error" in target)
                    return c.json({ error: target.error }, target.status as 404 | 409);
                if (!target.handle) {
                    db.prepare(`INSERT INTO launch_pin_requests(launch_id,user_id,note,by_handle,by_session,by_machine,by_harness,actor_kind)
            VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(launch_id) DO UPDATE SET user_id=excluded.user_id,note=COALESCE(excluded.note,launch_pin_requests.note),
            by_handle=excluded.by_handle,by_session=excluded.by_session,by_machine=excluded.by_machine,by_harness=excluded.by_harness,actor_kind=excluded.actor_kind,
            created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),outcome=NULL,resolved_at=NULL,handle=NULL`)
                        .run(launchId, user, note || null, by, actor?.session ?? resident.session_uuid, actor?.machine ?? resident.machine, actor?.harness ?? resident.harness, actor ? "internal" : "resident");
                    console.info(`earmark launch pin: launch ${launchId} queued by ${by}; pinned when its agent registers`);
                    return c.json({ ok: true, changed: false, pending: true, launch_id: launchId, pins: agentPins(db, user), revision: revision(user) });
                }
                handle = target.handle;
            }
            const pinned = agentPins(db, user).includes(handle);
            if (action === "note" && !pinned)
                return c.json({ error: "Only pinned agents can receive a note." }, 400);
            if (action === "add") {
                const refusal = pinAddRefusal(db, user, handle, [resident.handle]);
                if (refusal)
                    return c.json({ error: refusal.error }, refusal.status as 400 | 404);
            }
            const beforeNote = (db.prepare("SELECT note FROM owner_agent_notes WHERE user_id=? AND handle=?").get(user, handle) as {
                note: string;
            } | undefined)?.note;
            if (note && beforeNote === undefined && (db.prepare("SELECT COUNT(*) n FROM owner_agent_notes WHERE user_id=?").get(user) as {
                n: number;
            }).n >= MAX_AGENT_NOTES)
                return c.json({ error: "Too many notes." }, 400);
            const pinChanged = action === "add" ? !pinned : action === "remove" && pinned;
            const noteChanged = note !== undefined && note !== (beforeNote ?? "");
            if (note !== undefined && beforeNote !== undefined) {
                const last = db.prepare("SELECT actor_kind FROM owner_agent_pin_changes WHERE user_id=? AND handle=? AND action='note' ORDER BY id DESC LIMIT 1").get(user, handle) as {
                    actor_kind: string | null;
                } | undefined;
                if (last?.actor_kind !== "resident" && last?.actor_kind !== "internal")
                    return c.json({ error: "Owner wrote this note; ask them to change it." }, 409);
            }
            const log = (operation: "add" | "remove" | "note") => db.prepare("INSERT INTO owner_agent_pin_changes(user_id,handle,action,by_handle,by_session,by_machine,by_harness,actor_kind,previous_note) VALUES (?,?,?,?,?,?,?,?,?)")
                .run(user, handle, operation, by, actor?.session ?? resident.session_uuid, actor?.machine ?? resident.machine, actor?.harness ?? resident.harness, actor ? "internal" : "resident", operation === "note" ? beforeNote ?? null : null);
            if (pinChanged) {
                if (action === "add")
                    db.prepare(`INSERT INTO owner_agent_pins(user_id,handle,position)
          VALUES (?,?,(SELECT COALESCE(MAX(position),-1)+1 FROM owner_agent_pins WHERE user_id=?))`).run(user, handle, user);
                else
                    db.prepare("DELETE FROM owner_agent_pins WHERE user_id=? AND handle=?").run(user, handle);
                log(action as "add" | "remove");
            }
            if (noteChanged) {
                setAgentNote(db, user, handle, note!);
                log("note");
            }
            return c.json({ ok: true, changed: pinChanged || noteChanged, ...(launchId !== undefined ? { launch_id: launchId, handle } : {}), pins: agentPins(db, user), revision: revision(user) });
        })();
    });
}
