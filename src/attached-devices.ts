import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomUUID } from "node:crypto";
import { basicUser, cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import type { DB } from "./db.js";
import { canonicalMachine, initMachineAliases } from "./machines.js";
export const OBSERVATION_TTL_SECONDS = 600;
const FUTURE_SKEW_MS = 60000, MAX_REPORT_AGE_MS = 86400000;
const KINDS = new Set(["tablet", "watch", "peripheral"]);
const OBSERVED_STATES = new Set(["present", "absent", "unknown"]);
const EVIDENCE_KINDS = new Set(["host_link", "host_pairing", "host_manual"]);
const HOST_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const PRIVATE_KEY = /^[a-z0-9_]{1,40}$/;
const REFUSED_KEY = /token|secret|password|passwd|credential|api_?key|bearer|cookie|private_?key|seed|otp|phone|number|msisdn|contact|\bsim\b|sim_|iccid|imei|imsi|serial|puk|\bpin\b|\beid\b/i;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const HISTORY_PAGE = 20;
export type DeviceKind = "phone" | "tablet" | "watch" | "peripheral";
export type HostState = "attached" | "planned" | "none";
export type ObservedState = "present" | "absent" | "unknown";
export type EvidenceKind = "host_link" | "host_pairing" | "host_manual";
type DeviceRow = {
    id: number;
    device_uuid: string;
    kind: DeviceKind;
    label: string;
    revision: number;
    machine: string | null;
    planned_host: string | null;
    configured_at: string;
    private_json: string;
    notes: string | null;
    created_at: string;
    updated_at: string;
};
type ObservationRow = {
    device_uuid: string;
    machine: string;
    state: ObservedState;
    source: "host_report";
    evidence: EvidenceKind;
    observed_at: string;
    received_at: string;
};
type HostDeclaration = {
    state: "attached";
    machine: string;
} | {
    state: "planned";
    planned: string;
} | {
    state: "none";
};
const SCHEMA = `
CREATE TABLE IF NOT EXISTS attached_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_uuid TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('phone','tablet','watch','peripheral')),
  label TEXT NOT NULL COLLATE NOCASE UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  machine TEXT,
  planned_host TEXT,
  configured_at TEXT NOT NULL,
  private_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (machine IS NULL OR planned_host IS NULL)
);
CREATE TABLE IF NOT EXISTS attached_device_hosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_uuid TEXT NOT NULL REFERENCES attached_devices(device_uuid),
  state TEXT NOT NULL CHECK (state IN ('attached','planned','none')),
  machine TEXT,
  planned_host TEXT,
  revision INTEGER NOT NULL,
  configured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attached_device_hosts ON attached_device_hosts(device_uuid, id);
CREATE TABLE IF NOT EXISTS attached_device_observations (
  device_uuid TEXT PRIMARY KEY REFERENCES attached_devices(device_uuid),
  machine TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('present','absent','unknown')),
  source TEXT NOT NULL CHECK (source IN ('host_report')),
  evidence TEXT NOT NULL CHECK (evidence IN ('host_link','host_pairing','host_manual')),
  observed_at TEXT NOT NULL,
  received_at TEXT NOT NULL
);
`;
export class AttachedDeviceError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) { super(message); }
}
function invalid(message: string, status: 400 | 403 | 404 | 409 = 400): never { throw new AttachedDeviceError(message, status); }
export function initAttachedDevices(db: DB): void {
    initMachineAliases(db);
    db.exec(SCHEMA);
}
function deviceLabel(value: unknown): string {
    const label = typeof value === "string" ? value.trim() : "";
    if (!label || label.length > 60 || CONTROL_CHARS.test(label))
        invalid("Give the device a label of up to 60 characters.");
    return label;
}
function deviceKind(value: unknown): DeviceKind {
    const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!KINDS.has(kind))
        invalid("kind must be tablet, watch or peripheral.");
    return kind as DeviceKind;
}
export function hostDeclaration(db: DB, value: unknown): HostDeclaration {
    if (value === null)
        return { state: "none" };
    if (!value || typeof value !== "object" || Array.isArray(value))
        invalid('configured_host must be {"machine":"<name>"}, {"planned":"<name>"} or null.');
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length !== 1 || !["machine", "planned"].includes(keys[0]))
        invalid('Declare exactly one of {"machine":"<name>"} or {"planned":"<name>"}.');
    const raw = (value as Record<string, unknown>)[keys[0]];
    if (typeof raw !== "string" || !HOST_NAME.test(raw.trim().toLowerCase()))
        invalid("Use a valid device name.");
    const name = raw.trim().toLowerCase();
    if (keys[0] === "machine") {
        const machine = db.prepare("SELECT name FROM machines WHERE name=?").get(canonicalMachine(db, name)) as {
            name: string;
        } | undefined;
        if (!machine)
            invalid("That device is not registered. Declare it as a planned host until it is.", 409);
        return { state: "attached", machine: machine.name };
    }
    if (db.prepare("SELECT 1 FROM machines WHERE name=? COLLATE NOCASE").get(name) ||
        db.prepare("SELECT 1 FROM machine_aliases WHERE alias=? COLLATE NOCASE").get(name))
        invalid('That device is already registered — declare it with {"machine":"<name>"}.', 409);
    return { state: "planned", planned: name };
}
function privateMetadata(value: unknown): string {
    if (value === null || value === undefined)
        return "{}";
    if (typeof value !== "object" || Array.isArray(value))
        invalid("private must be an object of short text values.");
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 20)
        invalid("private holds at most 20 values.");
    const out: Record<string, string> = {};
    for (const [key, item] of entries) {
        if (!PRIVATE_KEY.test(key))
            invalid("private keys use a-z, 0-9 and underscores, up to 40 characters.");
        if (REFUSED_KEY.test(key))
            invalid("The registry holds no credentials, contact numbers or SIM identifiers. Keep those in Owner's declaration, not in a backed-up column.", 403);
        if (typeof item !== "string" || item.length > 500 || CONTROL_CHARS.test(item))
            invalid("Each private value is text of up to 500 characters.");
        out[key] = item;
    }
    return JSON.stringify(out);
}
function deviceNotes(value: unknown): string | null {
    if (value === null || value === undefined)
        return null;
    if (typeof value !== "string" || value.length > 2000 || CONTROL_CHARS.test(value))
        invalid("notes is text of up to 2000 characters.");
    return value.trim() || null;
}
function reportTimestamp(value: unknown, now: number): string {
    if (typeof value !== "string")
        invalid("observed_at must be an ISO timestamp.");
    const at = Date.parse(value as string);
    if (!Number.isFinite(at))
        invalid("observed_at must be an ISO timestamp.");
    if (at > now + FUTURE_SKEW_MS)
        invalid("observed_at is in the future.");
    if (at < now - MAX_REPORT_AGE_MS)
        invalid("observed_at is too old to report.");
    return new Date(at).toISOString();
}
const deviceRow = (db: DB, uuid: string) => db.prepare("SELECT * FROM attached_devices WHERE device_uuid=? AND kind!='phone'").get(uuid) as DeviceRow | undefined;
function hostView(db: DB, machine: string | null, planned: string | null, since: string) {
    const state: HostState = machine ? "attached" : planned ? "planned" : "none";
    const row = machine ? db.prepare("SELECT id FROM machines WHERE name=?").get(machine) as {
        id: number;
    } | undefined : undefined;
    return { state, machine: machine ?? null, machine_id: row?.id ?? null, planned_name: planned ?? null, since };
}
function observedView(db: DB, device: DeviceRow, now: number) {
    const row = db.prepare("SELECT * FROM attached_device_observations WHERE device_uuid=?").get(device.device_uuid) as ObservationRow | undefined;
    if (!row)
        return { state: "unknown" as ObservedState, reported_state: null, freshness: "none" as const, host_match: "none" as const,
            source: null, evidence: null, reported_host: null, observed_at: null, received_at: null, age_seconds: null };
    const age = now - Date.parse(row.observed_at);
    const match = row.machine === device.machine;
    const fresh = Number.isFinite(age) && age < OBSERVATION_TTL_SECONDS * 1000;
    return {
        state: (match && fresh ? row.state : "unknown") as ObservedState,
        reported_state: row.state,
        freshness: fresh ? ("fresh" as const) : ("stale" as const),
        host_match: match ? ("match" as const) : ("mismatch" as const),
        source: row.source, evidence: row.evidence, reported_host: row.machine,
        observed_at: row.observed_at, received_at: row.received_at,
        age_seconds: Number.isFinite(age) ? Math.max(0, Math.round(age / 1000)) : null,
    };
}
function attachmentHistory(db: DB, uuid: string) {
    const rows = db.prepare("SELECT state,machine,planned_host,revision,configured_at FROM attached_device_hosts WHERE device_uuid=? ORDER BY id DESC LIMIT ?")
        .all(uuid, HISTORY_PAGE) as {
        state: HostState;
        machine: string | null;
        planned_host: string | null;
        revision: number;
        configured_at: string;
    }[];
    return rows.map(r => ({ state: r.state, machine: r.machine, planned_name: r.planned_host, revision: r.revision, configured_at: r.configured_at }));
}
export function attachedDevice(db: DB, device: DeviceRow, now = Date.now()) {
    const history = attachmentHistory(db, device.device_uuid);
    const count = (db.prepare("SELECT COUNT(*) n FROM attached_device_hosts WHERE device_uuid=?").get(device.device_uuid) as {
        n: number;
    }).n;
    return {
        device_uuid: device.device_uuid, kind: device.kind, label: device.label, revision: device.revision,
        created_at: device.created_at, updated_at: device.updated_at,
        configured_host: hostView(db, device.machine, device.planned_host, device.configured_at),
        observed: observedView(db, device, now),
        attachment_history: history, history_count: count, history_truncated: count > history.length,
    };
}
export function ownerAttachedDevice(db: DB, device: DeviceRow, now = Date.now()) {
    let saved: Record<string, string> = {};
    try {
        saved = JSON.parse(device.private_json);
    }
    catch { }
    return { ...attachedDevice(db, device, now), private: saved, notes: device.notes ?? null };
}
export function attachedDevices(db: DB, now = Date.now()) {
    return (db.prepare("SELECT * FROM attached_devices WHERE kind!='phone' ORDER BY id").all() as DeviceRow[]).map(d => attachedDevice(db, d, now));
}
function onlyKeys(input: Record<string, unknown>, allowed: string[]): void {
    const unknown = Object.keys(input).filter(key => !allowed.includes(key));
    if (unknown.length)
        invalid(`Unexpected field: ${unknown.sort()[0]}. Use ${allowed.join(", ")}.`);
}
function recordHost(db: DB, uuid: string, host: HostDeclaration, revision: number, at: string): void {
    db.prepare("INSERT INTO attached_device_hosts(device_uuid,state,machine,planned_host,revision,configured_at) VALUES (?,?,?,?,?,?)")
        .run(uuid, host.state, host.state === "attached" ? host.machine : null, host.state === "planned" ? host.planned : null, revision, at);
}
export function registerAttachedDevice(db: DB, input: {
    label: unknown;
    kind: unknown;
    configured_host?: unknown;
    private?: unknown;
    notes?: unknown;
}, options: {
    now?: () => string;
    recheck?: () => void;
} = {}): DeviceRow {
    onlyKeys(input as Record<string, unknown>, ["label", "kind", "configured_host", "private", "notes"]);
    const label = deviceLabel(input.label), kind = deviceKind(input.kind);
    const host = hostDeclaration(db, input.configured_host === undefined ? null : input.configured_host);
    const metadata = privateMetadata(input.private), notes = deviceNotes(input.notes);
    const at = options.now?.() ?? new Date().toISOString();
    return db.transaction(() => {
        options.recheck?.();
        if (db.prepare("SELECT 1 FROM attached_devices WHERE label=? COLLATE NOCASE").get(label))
            invalid("A device with that label is already registered.", 409);
        const uuid = randomUUID();
        db.prepare(`INSERT INTO attached_devices(device_uuid,kind,label,revision,machine,planned_host,configured_at,private_json,notes,created_at,updated_at)
      VALUES (?,?,?,1,?,?,?,?,?,?,?)`).run(uuid, kind, label, host.state === "attached" ? host.machine : null, host.state === "planned" ? host.planned : null, at, metadata, notes, at, at);
        recordHost(db, uuid, host, 1, at);
        return deviceRow(db, uuid)!;
    })();
}
export function updateAttachedDevice(db: DB, uuid: string, input: Record<string, unknown>, options: {
    now?: () => string;
    recheck?: () => void;
} = {}): DeviceRow {
    onlyKeys(input, ["revision", "label", "kind", "configured_host", "private", "notes"]);
    const expected = input.revision as number;
    if (!Number.isSafeInteger(expected) || expected < 1)
        invalid("Send the revision you read.");
    const label = "label" in input ? deviceLabel(input.label) : null;
    const kind = "kind" in input ? deviceKind(input.kind) : null;
    const host = "configured_host" in input ? hostDeclaration(db, input.configured_host) : null;
    const metadata = "private" in input ? privateMetadata(input.private) : null;
    const notes = "notes" in input ? deviceNotes(input.notes) : null;
    if (label === null && kind === null && host === null && metadata === null && !("notes" in input))
        invalid("Nothing to change.");
    const at = options.now?.() ?? new Date().toISOString();
    return db.transaction(() => {
        options.recheck?.();
        const current = deviceRow(db, uuid);
        if (!current)
            invalid("Attached device not found.", 404);
        if (current.revision !== expected)
            invalid("The device changed. Read it again before saving.", 409);
        if (label !== null && db.prepare("SELECT 1 FROM attached_devices WHERE label=? COLLATE NOCASE AND device_uuid!=?").get(label, uuid))
            invalid("A device with that label is already registered.", 409);
        const revision = current.revision + 1;
        const moved = host !== null && (host.state === "attached" ? host.machine !== current.machine
            : host.state === "planned" ? host.planned !== current.planned_host : !!(current.machine || current.planned_host));
        db.prepare(`UPDATE attached_devices SET label=?,kind=?,machine=?,planned_host=?,configured_at=?,private_json=?,notes=?,revision=?,updated_at=?
      WHERE device_uuid=?`).run(label ?? current.label, kind ?? current.kind, host === null ? current.machine : host.state === "attached" ? host.machine : null, host === null ? current.planned_host : host.state === "planned" ? host.planned : null, moved ? at : current.configured_at, metadata ?? current.private_json, "notes" in input ? notes : current.notes, revision, at, uuid);
        if (moved)
            recordHost(db, uuid, host!, revision, at);
        return deviceRow(db, uuid)!;
    })();
}
export function recordObservation(db: DB, uuid: string, machine: string, input: {
    host: unknown;
    state: unknown;
    evidence: unknown;
    observed_at: unknown;
}, options: {
    now?: number;
    recheck?: () => void;
} = {}): DeviceRow {
    const now = options.now ?? Date.now();
    onlyKeys(input as unknown as Record<string, unknown>, ["host", "state", "evidence", "observed_at"]);
    if (typeof input.host !== "string" || !HOST_NAME.test(input.host.trim().toLowerCase()) ||
        canonicalMachine(db, input.host.trim().toLowerCase()) !== machine)
        invalid("A device credential can report only its own configured host.", 403);
    if (typeof input.state !== "string" || !OBSERVED_STATES.has(input.state))
        invalid("state must be present, absent or unknown.");
    if (typeof input.evidence !== "string" || !EVIDENCE_KINDS.has(input.evidence))
        invalid("evidence must be host_link, host_pairing or host_manual.");
    const observedAt = reportTimestamp(input.observed_at, now);
    return db.transaction(() => {
        options.recheck?.();
        const current = deviceRow(db, uuid);
        if (!current)
            invalid("Attached device not found.", 404);
        if (!current.machine)
            invalid("That device has no registered host, so there is nothing to report from.", 409);
        if (current.machine !== machine)
            invalid("That device is configured to another host.", 403);
        const stored = db.prepare("SELECT observed_at FROM attached_device_observations WHERE device_uuid=?").get(uuid) as {
            observed_at: string;
        } | undefined;
        if (stored && Date.parse(observedAt) <= Date.parse(stored.observed_at))
            invalid("A newer observation is already recorded.", 409);
        db.prepare(`INSERT INTO attached_device_observations(device_uuid,machine,state,source,evidence,observed_at,received_at)
      VALUES (?,?,?,'host_report',?,?,?)
      ON CONFLICT(device_uuid) DO UPDATE SET machine=excluded.machine,state=excluded.state,source=excluded.source,
        evidence=excluded.evidence,observed_at=excluded.observed_at,received_at=excluded.received_at`)
            .run(uuid, machine, input.state as string, input.evidence as string, observedAt, new Date(now).toISOString());
        return current!;
    })();
}
type Account = {
    id: number;
    username: string;
};
const SESSION_CHANGED = Symbol("earmark-attached-devices-session-changed");
const bearerPresent = (c: any) => /^Bearer(?:\s|$)/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any) => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
function ownerRead(c: any, db: DB): Account | null {
    if (bearerPresent(c))
        return null;
    return cookieUser(c, db) ?? basicUser(c, db);
}
function ownerWrite(c: any, db: DB, policy: () => BrowserOriginPolicy): Account | Response {
    if (bearerPresent(c))
        return c.json({ error: "A device or guest token cannot manage attached devices. Sign in to Earmark." }, 401);
    if (hasSessionCookie(c)) {
        const principal = ownerBrowserSession(c, db), origin = verifiedBrowserOrigin(c, policy());
        if (!principal || !origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return c.json({ error: "Managing attached devices needs the signed-in same-origin dashboard, a JSON body and its CSRF token." }, 403);
        const account = cookieUser(c, db);
        return account ?? c.json({ error: "Sign in to manage attached devices." }, 401);
    }
    const account = basicUser(c, db);
    if (!account)
        return c.json({ error: "Sign in to manage attached devices." }, 401);
    if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
        return c.json({ error: "Send a JSON body." }, 400);
    return account;
}
function reportingMachine(c: any, db: DB): {
    id: number;
    name: string;
} | null {
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("authorization") ?? "");
    if (!bearer)
        return null;
    return (db.prepare("SELECT id,name FROM machines WHERE token_hash=?")
        .get(createHash("sha256").update(bearer[1]).digest("hex")) as {
        id: number;
        name: string;
    } | undefined) ?? null;
}
function failed(c: any, error: unknown) {
    if (error instanceof AttachedDeviceError)
        return c.json({ error: error.message }, error.status);
    throw error;
}
export function mountAttachedDevices(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
    observationReports?: boolean;
}): void {
    initAttachedDevices(db);
    const limit = bodyLimit({ maxSize: 32768, onError: c => c.json({ error: "Attached device request is too large." }, 413) });
    const owner = "/api/v1/attached-devices";
    const fleet = "/api/v1/ledger/attached-devices";
    app.get(owner, c => {
        c.header("Cache-Control", "no-store");
        if (!ownerRead(c, db))
            return c.json({ error: "Sign in to read attached devices." }, 401);
        const principal = ownerBrowserSession(c, db);
        return c.json({
            devices: (db.prepare("SELECT * FROM attached_devices WHERE kind!='phone' ORDER BY id").all() as DeviceRow[])
                .map(d => ownerAttachedDevice(db, d)),
            csrf_token: principal && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(principal) : null,
            observation_ttl_seconds: OBSERVATION_TTL_SECONDS,
        });
    });
    app.post(owner, limit, async (c) => {
        c.header("Cache-Control", "no-store");
        const gate = ownerWrite(c, db, options.originPolicy);
        if (gate instanceof Response)
            return gate;
        const body = await c.req.json().catch(() => null);
        const after = ownerWrite(c, db, options.originPolicy);
        if (after instanceof Response)
            return after;
        if (!body || typeof body !== "object" || Array.isArray(body))
            return c.json({ error: "JSON object required" }, 400);
        try {
            const device = registerAttachedDevice(db, body, { recheck: () => { if (ownerWrite(c, db, options.originPolicy) instanceof Response)
                    throw SESSION_CHANGED; } });
            return c.json({ device: ownerAttachedDevice(db, device) }, 201);
        }
        catch (error) {
            if (error === SESSION_CHANGED)
                return c.json({ error: "Your session ended before anything was saved." }, 401);
            return failed(c, error);
        }
    });
    app.patch(`${owner}/:uuid`, limit, async (c) => {
        c.header("Cache-Control", "no-store");
        const gate = ownerWrite(c, db, options.originPolicy);
        if (gate instanceof Response)
            return gate;
        const body = await c.req.json().catch(() => null);
        const after = ownerWrite(c, db, options.originPolicy);
        if (after instanceof Response)
            return after;
        if (!body || typeof body !== "object" || Array.isArray(body))
            return c.json({ error: "JSON object required" }, 400);
        try {
            const device = updateAttachedDevice(db, c.req.param("uuid"), body, { recheck: () => { if (ownerWrite(c, db, options.originPolicy) instanceof Response)
                    throw SESSION_CHANGED; } });
            return c.json({ device: ownerAttachedDevice(db, device) });
        }
        catch (error) {
            if (error === SESSION_CHANGED)
                return c.json({ error: "Your session ended before anything was saved." }, 401);
            return failed(c, error);
        }
    });
    app.get(fleet, c => {
        c.header("Cache-Control", "no-store");
        if (!reportingMachine(c, db) && !ownerRead(c, db))
            return c.json({ error: "Use this device's own machine credential, or sign in to Earmark." }, 403);
        return c.json({ devices: attachedDevices(db), observation_ttl_seconds: OBSERVATION_TTL_SECONDS });
    });
    if (options.observationReports !== true)
        return;
    app.post(`${fleet}/:uuid/observations`, limit, async (c) => {
        c.header("Cache-Control", "no-store");
        const machine = reportingMachine(c, db);
        if (!machine)
            return c.json({ error: "Use this device's own machine credential." }, 403);
        const body = await c.req.json().catch(() => null);
        const after = reportingMachine(c, db);
        if (!after || after.id !== machine.id)
            return c.json({ error: "Use this device's own machine credential." }, 403);
        if (!body || typeof body !== "object" || Array.isArray(body))
            return c.json({ error: "JSON object required" }, 400);
        try {
            const device = recordObservation(db, c.req.param("uuid"), machine.name, body, {
                recheck: () => { const still = reportingMachine(c, db); if (!still || still.id !== machine.id)
                    throw SESSION_CHANGED; },
            });
            return c.json({ device: attachedDevice(db, device) });
        }
        catch (error) {
            if (error === SESSION_CHANGED)
                return c.json({ error: "That credential changed before anything was saved." }, 403);
            return failed(c, error);
        }
    });
}
