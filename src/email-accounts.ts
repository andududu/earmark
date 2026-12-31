import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { VaultCryptoError } from "./vault-crypto.js";
import { VaultKeyError, hostVaultKeyProvider, type VaultKeyProvider } from "./vault-key-provider.js";
import { VaultStateError, VaultStorageError, VaultStore, type CasExpect, type EncryptedFieldStore } from "./vault.js";
const BASE = "/api/v1/email-account";
export const EMAIL_ACCOUNT_SCOPE = "email_account";
export const EMAIL_PASSWORD_PURPOSE = "password";
export const DEFAULT_EMAIL_RECORD = "resident";
const MAX_PASSWORD_CHARS = 1024;
const TLS_MODES = ["starttls", "implicit", "none"] as const;
const FIELDS = ["address", "host", "port", "username", "tls"] as const;
const ADDRESS = /^[^\s@,<>"'\;:]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS email_accounts (
  record_id TEXT PRIMARY KEY,
  address TEXT, host TEXT, port INTEGER, username TEXT, tls TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
export function ensureEmailAccountSchema(db: DB): void {
    db.exec(SCHEMA);
}
export interface EmailAccountRow {
    record_id: string;
    address: string | null;
    host: string | null;
    port: number | null;
    username: string | null;
    tls: string | null;
    created_at: string;
    updated_at: string;
}
export interface EmailAccountOptions {
    originPolicy?: () => BrowserOriginPolicy;
    keyProvider?: VaultKeyProvider;
    vault?: EncryptedFieldStore;
    now?: () => number;
    recordId?: string;
}
type Patch = Partial<Record<(typeof FIELDS)[number], string | number | null>>;
function parsePatch(body: unknown): Patch | string {
    if (!body || typeof body !== "object" || Array.isArray(body))
        return "Send a JSON object with the fields to change.";
    const b = body as Record<string, unknown>;
    const unknown = Object.keys(b).filter((key) => !(FIELDS as readonly string[]).includes(key));
    if (unknown.length)
        return `Unexpected field: ${safeName(unknown[0])}`;
    if (!Object.keys(b).length)
        return "Send at least one field to change.";
    const patch: Patch = {};
    for (const field of FIELDS) {
        if (!Object.hasOwn(b, field))
            continue;
        const value = b[field];
        if (value === null) {
            patch[field] = null;
            continue;
        }
        if (field === "port") {
            if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65535)
                return "port must be a whole number between 1 and 65535, or null.";
            patch.port = value as number;
            continue;
        }
        if (typeof value !== "string")
            return `${field} must be a string or null.`;
        const text = value.trim();
        if (!text)
            return `${field} must not be blank — send null to clear it.`;
        if (field === "address" && (text.length > 254 || !ADDRESS.test(text)))
            return "address must look like an email address. It is never checked against a server.";
        if (field === "host" && (text.length > 253 || !HOSTNAME.test(text)))
            return "host must be a hostname. It is never resolved or contacted.";
        if (field === "username" && (text.length > 255 || /[\x00-\x1f\x7f]/.test(text)))
            return "username must be plain text, at most 255 characters.";
        if (field === "tls" && !(TLS_MODES as readonly string[]).includes(text))
            return `tls must be one of ${TLS_MODES.join(", ")}.`;
        patch[field] = text;
    }
    return patch;
}
export function writeEmailAccount(db: DB, recordId: string, patch: Patch, guard: () => boolean, at: string): EmailAccountRow {
    const write = db.transaction((): EmailAccountRow => {
        const allowed: unknown = guard();
        if (allowed && typeof (allowed as {
            then?: unknown;
        }).then === "function")
            throw new VaultStateError("revoked", "the authorization guard returned a promise; it must decide synchronously");
        if (allowed !== true)
            throw new VaultStateError("revoked", "the request is no longer authorized, so nothing was written");
        const current = db.prepare("SELECT * FROM email_accounts WHERE record_id=?").get(recordId) as EmailAccountRow | undefined;
        const next: EmailAccountRow = { record_id: recordId, address: null, host: null, port: null, username: null, tls: null,
            created_at: current?.created_at ?? at, updated_at: at, ...(current ?? {}) };
        for (const field of FIELDS)
            if (Object.hasOwn(patch, field))
                (next as unknown as Record<string, unknown>)[field] = patch[field] ?? null;
        next.updated_at = at;
        db.prepare(`INSERT INTO email_accounts (record_id, address, host, port, username, tls, created_at, updated_at)
      VALUES (@record_id,@address,@host,@port,@username,@tls,@created_at,@updated_at)
      ON CONFLICT(record_id) DO UPDATE SET address=excluded.address, host=excluded.host, port=excluded.port,
        username=excluded.username, tls=excluded.tls, updated_at=excluded.updated_at`).run(next);
        return next;
    });
    try {
        return write();
    }
    catch (e) {
        if (e instanceof VaultStateError)
            throw e;
        throw new VaultStorageError("the email account could not be written, so nothing changed");
    }
}
function publicAccount(row: EmailAccountRow | undefined) {
    if (!row)
        return null;
    return { address: row.address, host: row.host, port: row.port, username: row.username, tls: row.tls, updated_at: row.updated_at };
}
const safeName = (name: string) => name.slice(0, 32).replace(/[^\x20-\x7e]/g, "");
function expectation(body: unknown, allowed: readonly string[] = []): CasExpect | string {
    if (!body || typeof body !== "object" || Array.isArray(body))
        return "Send a JSON object.";
    const unknown = Object.keys(body).filter((key) => key !== "expect_revision" && !allowed.includes(key));
    if (unknown.length)
        return `Unexpected field: ${safeName(unknown[0])}`;
    const raw = (body as Record<string, unknown>).expect_revision;
    if (raw === undefined)
        return undefined;
    if (raw === null)
        return { revision: null };
    if (!Number.isSafeInteger(raw) || (raw as number) < 1)
        return "expect_revision must be a positive whole number, null, or omitted.";
    return { revision: raw as number };
}
export function mountEmailAccounts(app: Hono, db: DB, options: EmailAccountOptions = {}): EncryptedFieldStore {
    ensureEmailAccountSchema(db);
    const now = options.now ?? Date.now;
    const vault = options.vault ?? new VaultStore(db, options.keyProvider ?? hostVaultKeyProvider(), now);
    const policy = options.originPolicy ?? (() => ({ port: 4747 }));
    const recordId = options.recordId ?? DEFAULT_EMAIL_RECORD;
    const ref = { scope: EMAIL_ACCOUNT_SCOPE, recordId, purpose: EMAIL_PASSWORD_PURPOSE };
    const accountRow = () => db.prepare("SELECT * FROM email_accounts WHERE record_id=?").get(recordId) as EmailAccountRow | undefined;
    app.use(BASE + "/*", bodyLimit({ maxSize: 8000, onError: (c) => c.json({ error: "Email account request too large." }, 413) }));
    app.use(BASE + "/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        c.header("X-Frame-Options", "DENY");
        const principal = ownerBrowserSession(c, db);
        if (typeof principal !== "string" || !principal)
            return c.json({ error: "Sign in to the owner dashboard to manage the email account." }, 403);
        const origin = verifiedBrowserOrigin(c, policy());
        if (!origin || typeof origin.origin !== "string")
            return c.json({ error: "Email account settings require a verified HTTPS or loopback browser origin." }, 403);
        if (sameBrowserOrigin(c, origin) !== true)
            return c.json({ error: "Same-origin dashboard access required." }, 403);
        if (c.req.method !== "GET" && validBrowserCsrf(c, principal) !== true)
            return c.json({ error: "Email account CSRF verification failed." }, 403);
        await next();
    });
    app.get(BASE, (c) => {
        const principal = ownerBrowserSession(c, db);
        if (typeof principal !== "string" || !principal)
            return c.json({ error: "Sign in to the owner dashboard to manage the email account." }, 403);
        const saved = vault.metadata(ref), key = vault.keyStatus();
        return c.json({
            account: publicAccount(accountRow()),
            password: saved
                ? { state: "saved" as const, revision: saved.revision, updated_at: saved.updatedAt, key_version: saved.keyVersion }
                : { state: "none" as const, revision: null, updated_at: null, key_version: null },
            key: { state: key.state, observed_at: key.observedAt, reason: key.reason,
                keychain: key.keychain, enrolled: key.enrolled },
            verification: null,
            capabilities: [] as string[],
            storage: { kind: "sqlite-aead-envelope", algorithm: "AES-256-GCM", encrypted: true, interim: false,
                key_provider: key.provider, key_custody: key.locator,
                ciphertext_in_application_backups: true, key_in_application_backups: false },
            csrf_token: browserCsrf(principal),
        });
    });
    app.put(BASE, async (c) => {
        const principal = ownerBrowserSession(c, db);
        if (typeof principal !== "string" || !principal)
            return c.json({ error: "Sign in to the owner dashboard to manage the email account." }, 403);
        const body = await c.req.json().catch(() => null);
        const patch = parsePatch(body);
        if (typeof patch === "string")
            return c.json({ error: patch }, 400);
        const guard = () => ownerBrowserSession(c, db) === principal;
        if (guard() !== true)
            return c.json({ error: "This session is no longer signed in, so nothing was written." }, 403);
        try {
            return c.json({ account: publicAccount(writeEmailAccount(db, recordId, patch, guard, new Date(now()).toISOString())) });
        }
        catch (e) {
            return refusal(c, e);
        }
    });
    app.put(BASE + "/password", async (c) => {
        const principal = ownerBrowserSession(c, db);
        if (typeof principal !== "string" || !principal)
            return c.json({ error: "Sign in to the owner dashboard to manage the email account." }, 403);
        const body = await c.req.json().catch(() => null);
        const expect = expectation(body, ["value"]);
        if (typeof expect === "string")
            return c.json({ error: expect }, 400);
        const value = (body as Record<string, unknown>).value;
        if (typeof value !== "string")
            return c.json({ error: "value must be a string." }, 400);
        if (!value.length)
            return c.json({ error: "value must not be empty." }, 400);
        if (value.length > MAX_PASSWORD_CHARS)
            return c.json({ error: `value must be at most ${MAX_PASSWORD_CHARS} characters.` }, 400);
        if (Buffer.from(value, "utf8").toString("utf8") !== value)
            return c.json({ error: "value must be valid text." }, 400);
        try {
            const sealed = await vault.seal(ref, value);
            const guard = () => ownerBrowserSession(c, db) === principal;
            if (guard() !== true)
                return c.json({ error: "This session is no longer signed in, so nothing was saved." }, 403);
            const saved = vault.commit(sealed, { expect, guard });
            return c.json({ ok: true, revision: saved.revision, updated_at: saved.updatedAt });
        }
        catch (e) {
            return refusal(c, e);
        }
    });
    app.delete(BASE + "/password", async (c) => {
        const principal = ownerBrowserSession(c, db);
        if (typeof principal !== "string" || !principal)
            return c.json({ error: "Sign in to the owner dashboard to manage the email account." }, 403);
        const text = await c.req.text();
        let body: unknown = {};
        if (text.length) {
            try {
                body = JSON.parse(text);
            }
            catch {
                return c.json({ error: "Send a JSON object with expect_revision, or no body at all." }, 400);
            }
        }
        const expect = expectation(body);
        if (typeof expect === "string")
            return c.json({ error: expect }, 400);
        const guard = () => ownerBrowserSession(c, db) === principal;
        if (guard() !== true)
            return c.json({ error: "This session is no longer signed in, so nothing was deleted." }, 403);
        try {
            return c.json({ ok: true, deleted: vault.remove(ref, { expect, guard }) });
        }
        catch (e) {
            return refusal(c, e);
        }
    });
    return vault;
}
function refusal(c: any, e: unknown) {
    if (e instanceof VaultStateError) {
        if (e.kind === "revoked")
            return c.json({ error: "This session is no longer signed in, so nothing changed." }, 403);
        if (e.kind === "conflict")
            return c.json({ error: "This setting changed in another window, so nothing was written. Reload and try again." }, 409);
        if (e.kind === "key-mismatch")
            return c.json({ error: keyRefusal("mismatched"), key_state: "mismatched" }, 503);
        return c.json({ error: "This secret is not available." }, 404);
    }
    if (e instanceof VaultKeyError)
        return c.json({ error: keyRefusal(e.state), key_state: e.state }, 503);
    if (e instanceof VaultCryptoError)
        return c.json({ error: "This value cannot be stored safely." }, 400);
    if (e instanceof VaultStorageError)
        return c.json({ error: "Encrypted storage is unavailable, so nothing changed." }, 503);
    return c.json({ error: "This request could not be completed safely." }, 503);
}
function keyRefusal(state: string): string {
    switch (state) {
        case "missing": return "This host has no vault encryption key yet, so nothing was saved. Attended setup is required first.";
        case "mismatched": return "The key in this host's keychain is not the one this vault was set up with, so nothing was saved. Any saved password is unchanged and stays unreadable until the right key is available.";
        case "locked": return "The keychain is locked, so the password could not be encrypted and nothing was saved.";
        case "denied": return "The keychain refused access to the vault key, so nothing was saved.";
        default: return "The vault encryption key is unavailable, so nothing was saved.";
    }
}
