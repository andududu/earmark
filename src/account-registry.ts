import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomBytes } from "node:crypto";
import { basicUser, cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import type { DB } from "./db.js";
import { canonicalMachine, initMachineAliases } from "./machines.js";
import type { Harness } from "./types.js";
import type { AccountRegistry } from "./subscription-usage.js";
const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const HARNESSES = new Set<Harness>(["claude-code", "codex", "opencode", "openclaw", "api"]);
const DECLARED_STATES = new Set(["active", "suspended", "retired"]);
const ACCOUNT_REF = /^acct_[0-9a-f]{12}$/;
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
export type DeclaredState = "active" | "suspended" | "retired";
export type DeclaredStatus = DeclaredState | "expired";
export type Agreement = "agreed" | "mismatch" | "unknown";
export type AgreementReason = "agreed" | "no_declaration" | "no_observed_alias" | "no_declared_alias" | "different_account" | "unregistered_alias" | "provider";
type AccountRow = {
    id: number;
    account_ref: string;
    provider: string;
    label: string;
    alias_fingerprint: string | null;
    plan: string | null;
    declared_state: DeclaredState;
    declared_period_end: string | null;
    notes: string | null;
    declared_at: string;
    revision: number;
    created_at: string;
    updated_at: string;
};
type AssociationRow = {
    id: number;
    account_ref: string;
    machine: string;
    harness: Harness;
    epoch: number;
    declared_at: string;
    notes: string | null;
};
const SCHEMA = `
CREATE TABLE IF NOT EXISTS registry_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,


  account_ref TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL COLLATE NOCASE UNIQUE,


  alias_fingerprint TEXT UNIQUE,
  plan TEXT,
  declared_state TEXT NOT NULL CHECK (declared_state IN ('active','suspended','retired')),
  declared_period_end TEXT,
  notes TEXT,
  declared_at TEXT NOT NULL,

  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS account_associations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_ref TEXT NOT NULL REFERENCES registry_accounts(account_ref),
  machine TEXT NOT NULL,
  harness TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  declared_at TEXT NOT NULL,
  notes TEXT,
  UNIQUE (machine, harness)
);








CREATE TABLE IF NOT EXISTS account_association_epochs (
  machine TEXT NOT NULL,
  harness TEXT NOT NULL,
  high_water INTEGER NOT NULL,
  PRIMARY KEY (machine, harness)
);
CREATE INDEX IF NOT EXISTS idx_account_assoc_ref ON account_associations(account_ref);
`;
export class AccountRegistryError extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}
const bad = (message: string, status = 400): never => { throw new AccountRegistryError(message, status); };
export function initAccountRegistry(db: DB): void {
    initMachineAliases(db);
    db.exec(SCHEMA);
}
export const aliasFingerprint = (alias: string): string => createHash("sha256").update("earmark-account-alias:" + alias.normalize("NFC").trim().toLowerCase()).digest("hex");
const text = (value: unknown, field: string, max: number): string => {
    if (typeof value !== "string")
        bad(`${field} must be a string.`);
    const trimmed = (value as string).trim();
    if (!trimmed)
        bad(`${field} cannot be empty.`);
    if (trimmed.length > max)
        bad(`${field} is longer than ${max} characters.`);
    if (CONTROL_CHARS.test(trimmed))
        bad(`${field} cannot contain control characters.`);
    return trimmed;
};
const optionalText = (value: unknown, field: string, max: number): string | null => value === null || value === undefined || value === "" ? null : text(value, field, max);
function calendarDate(value: unknown): string | null {
    if (value === null || value === undefined || value === "")
        return null;
    const raw = text(value, "declared_period_end", 10);
    if (!CALENDAR_DATE.test(raw))
        bad("declared_period_end must be a YYYY-MM-DD date.");
    const parsed = new Date(raw + "T00:00:00Z");
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw)
        bad("declared_period_end is not a real date.");
    return raw;
}
const harnessName = (value: unknown): Harness => {
    const raw = text(value, "harness", 40).toLowerCase();
    if (!HARNESSES.has(raw as Harness))
        bad(`harness must be one of ${[...HARNESSES].join(", ")}. Add a new one to the Harness union first.`);
    return raw as Harness;
};
const accountRef = (value: unknown): string => {
    const raw = text(value, "account_ref", 32);
    if (!ACCOUNT_REF.test(raw))
        bad("account_ref is not an Earmark account reference.");
    return raw;
};
type Expect = {
    stated: false;
} | {
    stated: true;
    value: number | null;
};
function expectation(body: Record<string, unknown>, key: string): Expect {
    if (!(key in body))
        return { stated: false };
    const value = body[key];
    if (value === null)
        return { stated: true, value: null };
    if (!Number.isSafeInteger(value) || (value as number) < 1)
        bad(`${key} must be a positive integer or null.`);
    return { stated: true, value: value as number };
}
const conflict = (expect: Expect, live: number | null, what: string): void => {
    if (expect.stated && (expect.value ?? null) !== live)
        bad(`This ${what} changed since you read it; nothing was saved.`, 409);
};
const today = (now: number): string => new Date(now).toISOString().slice(0, 10);
export function declaredStatus(row: Pick<AccountRow, "declared_state" | "declared_period_end">, now = Date.now()): DeclaredStatus {
    if (row.declared_state !== "active")
        return row.declared_state;
    if (row.declared_period_end && row.declared_period_end < today(now))
        return "expired";
    return "active";
}
const associationsOf = (db: DB, ref: string) => (db.prepare("SELECT * FROM account_associations WHERE account_ref=? ORDER BY machine, harness").all(ref) as AssociationRow[])
    .map(a => ({ id: a.id, machine: a.machine, harness: a.harness, epoch: a.epoch, declared_at: a.declared_at, notes: a.notes }));
export function ownerAccount(db: DB, row: AccountRow, now = Date.now()) {
    return {
        account_ref: row.account_ref, provider: row.provider, label: row.label, plan: row.plan,
        declared_state: row.declared_state, status: declaredStatus(row, now),
        declared_period_end: row.declared_period_end,
        alias_declared: row.alias_fingerprint !== null,
        notes: row.notes, declared_at: row.declared_at, revision: row.revision, updated_at: row.updated_at,
        associations: associationsOf(db, row.account_ref),
    };
}
export function fleetAccount(db: DB, row: AccountRow, now = Date.now()) {
    return {
        account_ref: row.account_ref, provider: row.provider,
        declared_state: row.declared_state, status: declaredStatus(row, now),
        associations: associationsOf(db, row.account_ref).map(a => ({ machine: a.machine, harness: a.harness, epoch: a.epoch, declared_at: a.declared_at })),
    };
}
const allAccounts = (db: DB) => db.prepare("SELECT * FROM registry_accounts ORDER BY id").all() as AccountRow[];
export const ownerAccounts = (db: DB, now = Date.now()) => allAccounts(db).map(row => ownerAccount(db, row, now));
export const fleetAccounts = (db: DB, now = Date.now()) => allAccounts(db).map(row => fleetAccount(db, row, now));
const accountByRef = (db: DB, ref: string): AccountRow => (db.prepare("SELECT * FROM registry_accounts WHERE account_ref=?").get(ref) as AccountRow | undefined)
    ?? bad("No such account.", 404);
export interface WriteCredential {
    principal: string;
    recheck: () => string;
}
function stillHeld(credential: WriteCredential): void {
    const now = credential.recheck();
    if (typeof now !== "string" || !now || now !== credential.principal)
        throw new AccountRegistryError("Your session ended before anything was saved.", 401);
}
export function declareAccount(db: DB, input: Record<string, unknown>, credential: WriteCredential): AccountRow {
    const label = text(input.label, "label", 80);
    const provider = text(input.provider, "provider", 40).toLowerCase();
    if (!PROVIDER.test(provider))
        bad("provider must be a short lowercase slug, e.g. anthropic.");
    const state = input.declared_state === undefined ? "active" : text(input.declared_state, "declared_state", 20);
    if (!DECLARED_STATES.has(state))
        bad("declared_state must be active, suspended or retired.");
    const plan = optionalText(input.plan, "plan", 60);
    const periodEnd = calendarDate(input.declared_period_end);
    const notes = optionalText(input.notes, "notes", 500);
    const alias = optionalText(input.sign_in_alias, "sign_in_alias", 254);
    const fingerprint = alias === null ? null : aliasFingerprint(alias);
    const at = new Date().toISOString();
    return db.transaction(() => {
        stillHeld(credential);
        if (db.prepare("SELECT 1 FROM registry_accounts WHERE label=? COLLATE NOCASE").get(label))
            bad("An account with that name is already registered.", 409);
        if (fingerprint && db.prepare("SELECT 1 FROM registry_accounts WHERE alias_fingerprint=?").get(fingerprint))
            bad("Another account already declares that sign-in alias.", 409);
        for (let attempt = 0;; attempt++) {
            const ref = "acct_" + randomBytes(6).toString("hex");
            if (db.prepare("SELECT 1 FROM registry_accounts WHERE account_ref=?").get(ref)) {
                if (attempt < 4)
                    continue;
                bad("Could not mint an account reference.", 503);
            }
            db.prepare(`INSERT INTO registry_accounts
        (account_ref,provider,label,alias_fingerprint,plan,declared_state,declared_period_end,notes,declared_at,revision)
        VALUES (?,?,?,?,?,?,?,?,?,1)`).run(ref, provider, label, fingerprint, plan, state, periodEnd, notes, at);
            return accountByRef(db, ref);
        }
    })();
}
export function updateAccount(db: DB, ref: string, input: Record<string, unknown>, credential: WriteCredential): AccountRow {
    const wanted = accountRef(ref);
    const expect = expectation(input, "expect_revision");
    const patch: Record<string, string | null> = {};
    if ("label" in input)
        patch.label = text(input.label, "label", 80);
    if ("plan" in input)
        patch.plan = optionalText(input.plan, "plan", 60);
    if ("notes" in input)
        patch.notes = optionalText(input.notes, "notes", 500);
    if ("declared_period_end" in input)
        patch.declared_period_end = calendarDate(input.declared_period_end);
    if ("declared_state" in input) {
        const state = text(input.declared_state, "declared_state", 20);
        if (!DECLARED_STATES.has(state))
            bad("declared_state must be active, suspended or retired.");
        patch.declared_state = state;
    }
    const aliasStated = "sign_in_alias" in input;
    if (aliasStated) {
        const alias = optionalText(input.sign_in_alias, "sign_in_alias", 254);
        patch.alias_fingerprint = alias === null ? null : aliasFingerprint(alias);
    }
    if (!Object.keys(patch).length)
        bad("Nothing to change.");
    const at = new Date().toISOString();
    return db.transaction(() => {
        stillHeld(credential);
        const live = accountByRef(db, wanted);
        conflict(expect, live.revision, "account");
        if (patch.label && db.prepare("SELECT 1 FROM registry_accounts WHERE label=? COLLATE NOCASE AND account_ref<>?").get(patch.label, wanted))
            bad("An account with that name is already registered.", 409);
        if (patch.alias_fingerprint && db.prepare("SELECT 1 FROM registry_accounts WHERE alias_fingerprint=? AND account_ref<>?").get(patch.alias_fingerprint, wanted))
            bad("Another account already declares that sign-in alias.", 409);
        const sets = Object.keys(patch).map(key => `${key}=?`).join(",");
        db.prepare(`UPDATE registry_accounts SET ${sets}, revision=revision+1, declared_at=?, updated_at=? WHERE account_ref=?`)
            .run(...Object.values(patch), at, at, wanted);
        return accountByRef(db, wanted);
    })();
}
function nextEpoch(db: DB, machine: string, harness: Harness): number {
    const spent = db.prepare("SELECT high_water FROM account_association_epochs WHERE machine=? AND harness=?")
        .get(machine, harness) as {
        high_water: number;
    } | undefined;
    const live = db.prepare("SELECT epoch FROM account_associations WHERE machine=? AND harness=?")
        .get(machine, harness) as {
        epoch: number;
    } | undefined;
    const next = Math.max(spent?.high_water ?? 0, live?.epoch ?? 0) + 1;
    db.prepare(`INSERT INTO account_association_epochs(machine,harness,high_water) VALUES (?,?,?)
    ON CONFLICT(machine,harness) DO UPDATE SET high_water=excluded.high_water
    WHERE excluded.high_water>account_association_epochs.high_water`).run(machine, harness, next);
    return next;
}
export function declareAssociation(db: DB, input: Record<string, unknown>, credential: WriteCredential): AssociationRow {
    const ref = accountRef(input.account_ref);
    const harness = harnessName(input.harness);
    const machineName = text(input.machine, "machine", 100);
    const notes = optionalText(input.notes, "notes", 500);
    const expect = expectation(input, "expect_epoch");
    const at = new Date().toISOString();
    return db.transaction(() => {
        stillHeld(credential);
        const machine = canonicalMachine(db, machineName);
        const account = accountByRef(db, ref);
        if (account.declared_state === "retired")
            bad("That account is retired; re-activate it before declaring a lane for it.", 409);
        const live = db.prepare("SELECT * FROM account_associations WHERE machine=? AND harness=?")
            .get(machine, harness) as AssociationRow | undefined;
        conflict(expect, live?.epoch ?? null, "lane");
        const epoch = nextEpoch(db, machine, harness);
        db.prepare(`INSERT INTO account_associations(account_ref,machine,harness,epoch,declared_at,notes)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(machine,harness) DO UPDATE SET
        account_ref=excluded.account_ref, epoch=excluded.epoch, declared_at=excluded.declared_at, notes=excluded.notes`)
            .run(ref, machine, harness, epoch, at, notes);
        return db.prepare("SELECT * FROM account_associations WHERE machine=? AND harness=?").get(machine, harness) as AssociationRow;
    })();
}
export function removeAssociation(db: DB, machineName: unknown, harnessValue: unknown, credential: WriteCredential): boolean {
    const harness = harnessName(harnessValue);
    const name = text(machineName, "machine", 100);
    return db.transaction(() => {
        stillHeld(credential);
        const machine = canonicalMachine(db, name);
        return db.prepare("DELETE FROM account_associations WHERE machine=? AND harness=?").run(machine, harness).changes > 0;
    })();
}
export interface ObservedContext {
    machine?: unknown;
    harness?: unknown;
    provider?: unknown;
    observedAlias?: unknown;
}
export interface DeclaredBinding {
    accountRef: string;
    associationId: number;
    epoch: number;
    provider: string;
    declaredState: DeclaredState;
    status: DeclaredStatus;
}
export interface AccountResolution {
    declared: DeclaredBinding | null;
    observedAccountRef: string | null;
    agreement: Agreement;
    reason: AgreementReason;
}
export function resolveAccountRef(db: DB, observation: ObservedContext, now = Date.now()): AccountResolution {
    const unresolved = (reason: AgreementReason, declared: DeclaredBinding | null = null, observedAccountRef: string | null = null, agreement: Agreement = "unknown"): AccountResolution => ({ declared, observedAccountRef, agreement, reason });
    if (typeof observation.machine !== "string" || !observation.machine.trim())
        return unresolved("no_declaration");
    if (typeof observation.harness !== "string" || !HARNESSES.has(observation.harness as Harness))
        return unresolved("no_declaration");
    const machine = canonicalMachine(db, observation.machine.trim());
    const harness = observation.harness as Harness;
    const row = db.prepare(`SELECT a.*, r.provider AS acct_provider, r.declared_state, r.declared_period_end, r.alias_fingerprint
      FROM account_associations a JOIN registry_accounts r ON r.account_ref=a.account_ref
      WHERE a.machine=? AND a.harness=?`).get(machine, harness) as (AssociationRow & {
        acct_provider: string;
        declared_state: DeclaredState;
        declared_period_end: string | null;
        alias_fingerprint: string | null;
    }) | undefined;
    const declared: DeclaredBinding | null = row ? {
        accountRef: row.account_ref, associationId: row.id, epoch: row.epoch, provider: row.acct_provider,
        declaredState: row.declared_state, status: declaredStatus(row, now),
    } : null;
    const aliasGiven = typeof observation.observedAlias === "string" && observation.observedAlias.trim() !== "";
    const observedAccountRef = aliasGiven
        ? (db.prepare("SELECT account_ref FROM registry_accounts WHERE alias_fingerprint=?")
            .get(aliasFingerprint(observation.observedAlias as string)) as {
            account_ref: string;
        } | undefined)?.account_ref ?? null
        : null;
    if (!declared)
        return unresolved("no_declaration", null, observedAccountRef);
    if (!aliasGiven)
        return unresolved("no_observed_alias", declared);
    if (observedAccountRef && observedAccountRef !== declared.accountRef)
        return { declared, observedAccountRef, agreement: "mismatch", reason: "different_account" };
    if (!row!.alias_fingerprint)
        return unresolved("no_declared_alias", declared, observedAccountRef);
    if (!observedAccountRef)
        return { declared, observedAccountRef: null, agreement: "mismatch", reason: "unregistered_alias" };
    if (typeof observation.provider === "string" && observation.provider.trim().toLowerCase() !== declared.provider)
        return { declared, observedAccountRef, agreement: "mismatch", reason: "provider" };
    return { declared, observedAccountRef, agreement: "agreed", reason: "agreed" };
}
export interface MeasuredBinding {
    accountRef: string | null;
    epoch: number;
}
export type BindingVerdict = "current" | "superseded" | "withdrawn" | "unissued" | "mixed";
export interface BindingCheck {
    verdict: BindingVerdict;
    declared: DeclaredBinding | null;
    measured: MeasuredBinding;
}
export function bindingStillCurrent(db: DB, lane: {
    machine?: unknown;
    harness?: unknown;
}, measured: MeasuredBinding, now = Date.now()): BindingCheck {
    const stated = (measured ?? {}).accountRef;
    if (stated !== null && typeof stated !== "string")
        bad("A measured accountRef must be an account reference, or an explicit null to say there was none.");
    const ref = stated === null ? null : accountRef(stated);
    const epoch = (measured ?? {}).epoch;
    if (!Number.isSafeInteger(epoch) || epoch < 1)
        bad("A measured epoch must be a positive integer.");
    const harness = harnessName(lane.harness);
    const machine = canonicalMachine(db, text(lane.machine, "machine", 100));
    const declared = resolveAccountRef(db, { machine, harness }, now).declared;
    const spent = db.prepare("SELECT high_water FROM account_association_epochs WHERE machine=? AND harness=?")
        .get(machine, harness) as {
        high_water: number;
    } | undefined;
    const issued = Math.max(spent?.high_water ?? 0, declared?.epoch ?? 0);
    const record: MeasuredBinding = { accountRef: ref, epoch };
    if (epoch > issued)
        return { verdict: "unissued", declared, measured: record };
    if (!declared)
        return { verdict: "withdrawn", declared: null, measured: record };
    if (epoch < declared.epoch)
        return { verdict: "superseded", declared, measured: record };
    if (ref === null)
        return { verdict: "current", declared, measured: record };
    return { verdict: declared.accountRef === ref ? "current" : "mixed", declared, measured: record };
}
export type WorkGateVerdict = "blocked" | "no_declared_obstacle" | "unknown";
export interface WorkGate {
    verdict: WorkGateVerdict;
    reason: "suspended" | "retired" | "no_declaration" | "declaration_expired" | "none";
    accountRef: string | null;
    epoch: number | null;
}
export function declaredWorkGate(db: DB, lane: {
    machine?: unknown;
    harness?: unknown;
}, now = Date.now()): WorkGate {
    const resolution = resolveAccountRef(db, { machine: lane.machine, harness: lane.harness }, now);
    const declared = resolution.declared;
    if (!declared)
        return { verdict: "unknown", reason: "no_declaration", accountRef: null, epoch: null };
    const common = { accountRef: declared.accountRef, epoch: declared.epoch };
    if (declared.status === "suspended" || declared.status === "retired")
        return { verdict: "blocked", reason: declared.status, ...common };
    if (declared.status === "expired")
        return { verdict: "unknown", reason: "declaration_expired", ...common };
    return { verdict: "no_declared_obstacle", reason: "none", ...common };
}
type Account = {
    id: number;
    username: string;
};
const bearerPresent = (c: any): boolean => /^Bearer\s+\S/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any): boolean => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
function ownerRead(c: any, db: DB): Account | null {
    if (bearerPresent(c))
        return null;
    return cookieUser(c, db) ?? basicUser(c, db);
}
function ownerWrite(c: any, db: DB, policy: () => BrowserOriginPolicy): Account | Response {
    if (bearerPresent(c))
        return c.json({ error: "A device or guest token cannot manage accounts. Sign in to Earmark." }, 401);
    if (hasSessionCookie(c)) {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Your session ended. Sign in to manage accounts." }, 401);
        const origin = verifiedBrowserOrigin(c, policy());
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return c.json({ error: "Managing accounts needs the signed-in same-origin dashboard, a JSON body and its CSRF token." }, 403);
        const account = cookieUser(c, db);
        return account ?? c.json({ error: "Sign in to manage accounts." }, 401);
    }
    const account = basicUser(c, db);
    if (!account)
        return c.json({ error: "Sign in to manage accounts." }, 401);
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
    if (error instanceof AccountRegistryError)
        return c.json({ error: error.message }, error.status);
    throw error;
}
export function accountRegistry(db: DB): AccountRegistry {
    initAccountRegistry(db);
    return {
        resolveAccountRef: query => resolveAccountRef(db, query),
        declaredWorkGate: lane => declaredWorkGate(db, lane),
        bindingStillCurrent: (lane, measured) => bindingStillCurrent(db, lane, measured),
    };
}
export function mountAccountRegistry(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
}): void {
    initAccountRegistry(db);
    const limit = bodyLimit({ maxSize: 32768, onError: c => c.json({ error: "Account request is too large." }, 413) });
    const owner = "/api/v1/accounts";
    const fleet = "/api/v1/ledger/accounts";
    const held = (c: any, account: Account): string => ownerBrowserSession(c, db) ?? `user:${account.id}`;
    const credentialFor = (c: any, account: Account): WriteCredential => ({
        principal: held(c, account),
        recheck: () => {
            const again = ownerWrite(c, db, options.originPolicy);
            return again instanceof Response ? "" : held(c, again);
        },
    });
    const quiet = (c: any) => { c.header("Cache-Control", "private, no-store"); };
    app.get(owner, c => {
        quiet(c);
        if (!ownerRead(c, db))
            return c.json({ error: "Sign in to read accounts." }, 401);
        const principal = ownerBrowserSession(c, db);
        return c.json({
            accounts: ownerAccounts(db),
            harnesses: [...HARNESSES],
            csrf_token: principal && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(principal) : null,
        });
    });
    const mutate = (handler: (c: any, body: Record<string, unknown>, credential: WriteCredential) => Response | Promise<Response>) => async (c: any) => {
        quiet(c);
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
            return await handler(c, body as Record<string, unknown>, credentialFor(c, after));
        }
        catch (error) {
            return failed(c, error);
        }
    };
    app.post(owner, limit, mutate((c, body, credential) => c.json({ account: ownerAccount(db, declareAccount(db, body, credential)) }, 201)));
    app.patch(`${owner}/:ref`, limit, mutate((c, body, credential) => c.json({ account: ownerAccount(db, updateAccount(db, c.req.param("ref"), body, credential)) })));
    app.post(`${owner}/associations`, limit, mutate((c, body, credential) => {
        const association = declareAssociation(db, body, credential);
        return c.json({ association, account: ownerAccount(db, accountByRef(db, association.account_ref)) }, 201);
    }));
    app.delete(`${owner}/associations`, limit, mutate((c, body, credential) => c.json({ removed: removeAssociation(db, body.machine, body.harness, credential) })));
    app.get(fleet, c => {
        quiet(c);
        if (!reportingMachine(c, db) && !ownerRead(c, db))
            return c.json({ error: "Use this machine's own credential, or sign in to Earmark." }, 403);
        return c.json({ accounts: fleetAccounts(db) });
    });
}
