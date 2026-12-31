import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { openSealedSecret, sameFingerprint, sealSecret, vaultKeyFingerprint, vaultRef, VaultCryptoError, VAULT_MAX_SECRET_BYTES, type SealedEnvelope, type VaultRef } from "./vault-crypto.js";
import { VaultKeyError, type VaultKeyProvider, type VaultKeyState, type VaultKeychainClass } from "./vault-key-provider.js";
export const VAULT_SCHEMA_VERSION = 1;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS vault_secrets (
  scope TEXT NOT NULL,
  record_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  envelope TEXT NOT NULL,          -- sealed JSON: salt, nonce, ciphertext, tag
  revision INTEGER NOT NULL,       -- compare-and-set token for replace/delete
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, record_id, purpose)
);




CREATE TABLE IF NOT EXISTS vault_secret_revisions (
  scope TEXT NOT NULL,
  record_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  high_water INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, record_id, purpose)
);

CREATE TABLE IF NOT EXISTS vault_key_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_version INTEGER NOT NULL,
  provider TEXT NOT NULL,
  locator TEXT NOT NULL,
  keychain TEXT,
  fingerprint TEXT NOT NULL,
  bootstrapped_at TEXT NOT NULL
);
`;
export function ensureVaultSchema(db: DB): void {
    db.exec(SCHEMA);
}
export interface SecretMetadata {
    revision: number;
    updatedAt: string;
    keyVersion: number;
}
export interface SealedWrite {
    ref: VaultRef;
    keyVersion: number;
    envelope: SealedEnvelope;
    custody: {
        fingerprint: string;
        keyVersion: number;
    };
}
export type CasExpect = {
    revision: number | null;
} | undefined;
export interface WriteOptions {
    expect?: CasExpect;
    guard: () => boolean;
}
export interface VaultKeyStatus {
    state: VaultKeyState;
    observedAt: string | null;
    reason: string | null;
    provider: string;
    locator: string;
    enrolled: boolean;
    keyVersion: number | null;
    keychain: VaultKeychainClass | null;
}
function decided(value: unknown): boolean {
    if (value && typeof (value as {
        then?: unknown;
    }).then === "function")
        throw new VaultStateError("revoked", "the authorization guard returned a promise; it must decide synchronously");
    if (typeof value !== "boolean")
        throw new VaultStateError("revoked", "the authorization guard must return a boolean");
    return value;
}
export class VaultStateError extends Error {
    constructor(readonly kind: "revoked" | "conflict" | "absent" | "key-mismatch", message: string) {
        super(message);
        this.name = "VaultStateError";
    }
}
export class VaultStorageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "VaultStorageError";
    }
}
export class VaultBootstrapError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "VaultBootstrapError";
    }
}
export const VAULT_SECRET_READERS: ReadonlyArray<{
    module: string;
    scope: string;
}> = [
    { module: "provider-credential-vault.ts", scope: "provider_credential" },
    { module: "vault-logins.ts", scope: "login" },
    { module: "push-vault.ts", scope: "push_vapid" },
];
export interface VaultSecretReader {
    readonly scope: string;
    open(ref: {
        recordId: string;
        purpose: string;
    }): Promise<string>;
}
export interface EncryptedFieldStore {
    keyStatus(): VaultKeyStatus;
    metadata(ref: VaultRef): SecretMetadata | null;
    seal(ref: VaultRef, value: string): Promise<SealedWrite>;
    commit(sealed: SealedWrite, options: WriteOptions): SecretMetadata;
    remove(ref: VaultRef, options: WriteOptions): boolean;
    openSecret(ref: VaultRef): Promise<string>;
    readerFor(scope: string): VaultSecretReader;
}
interface SecretRow {
    schema_version: number;
    key_version: number;
    envelope: string;
    revision: number;
    created_at: string;
    updated_at: string;
}
interface KeyStateRow {
    key_version: number;
    provider: string;
    locator: string;
    keychain: string | null;
    fingerprint: string;
    bootstrapped_at: string;
}
export class VaultStore implements EncryptedFieldStore {
    private observation: {
        state: VaultKeyState;
        at: string;
        reason: string | null;
    } | null = null;
    constructor(private readonly db: DB, private readonly provider: VaultKeyProvider, private readonly now: () => number = Date.now) {
        ensureVaultSchema(db);
    }
    private stamp(): string {
        return new Date(this.now()).toISOString();
    }
    private row(ref: VaultRef): SecretRow | undefined {
        const { scope, recordId, purpose } = vaultRef(ref);
        return this.db.prepare("SELECT schema_version, key_version, envelope, revision, created_at, updated_at FROM vault_secrets WHERE scope=? AND record_id=? AND purpose=?")
            .get(scope, recordId, purpose) as SecretRow | undefined;
    }
    private keyStateRow(): KeyStateRow | undefined {
        return this.db.prepare("SELECT key_version, provider, locator, keychain, fingerprint, bootstrapped_at FROM vault_key_state WHERE id=1").get() as KeyStateRow | undefined;
    }
    metadata(ref: VaultRef): SecretMetadata | null {
        const row = this.row(ref);
        return row ? { revision: row.revision, updatedAt: row.updated_at, keyVersion: row.key_version } : null;
    }
    keyStatus(): VaultKeyStatus {
        const state = this.keyStateRow();
        const base = { provider: state?.provider ?? this.provider.id, locator: state?.locator ?? this.provider.locator,
            enrolled: !!state, keyVersion: state?.key_version ?? null, keychain: (state?.keychain as VaultKeychainClass | null) ?? null };
        if (this.observation)
            return { ...base, state: this.observation.state, observedAt: this.observation.at, reason: this.observation.reason };
        if (!state)
            return { ...base, state: "missing", observedAt: null, keyVersion: null,
                reason: "no vault key has been bootstrapped on this host, so nothing can be encrypted yet" };
        return { ...base, state: "ready", observedAt: state.bootstrapped_at,
            reason: "last observed when this host's key was recorded; not re-checked since this process started" };
    }
    private async key(): Promise<{
        version: number;
        key: Buffer;
    }> {
        try {
            const material = await this.provider.load();
            this.observation = { state: "ready", at: this.stamp(), reason: null };
            return material;
        }
        catch (e) {
            if (e instanceof VaultKeyError) {
                this.observation = { state: e.state, at: this.stamp(), reason: e.message };
                throw e;
            }
            this.observation = { state: "unavailable", at: this.stamp(), reason: "the key provider failed" };
            throw new VaultKeyError("unavailable", "the vault key provider failed");
        }
    }
    private async enrolledKey(): Promise<{
        version: number;
        key: Buffer;
    }> {
        const enrolled = this.keyStateRow();
        const material = await this.key();
        if (!enrolled) {
            material.key.fill(0);
            throw new VaultKeyError("missing", "no vault key has been bootstrapped on this host");
        }
        if (enrolled.key_version !== material.version || !sameFingerprint(enrolled.fingerprint, vaultKeyFingerprint(material.key))) {
            material.key.fill(0);
            this.observation = { state: "mismatched", at: this.stamp(),
                reason: "the key in this host's keychain is not the key this vault was set up with" };
            throw new VaultStateError("key-mismatch", "the key available on this host is not the key this vault was set up with");
        }
        return material;
    }
    async seal(ref: VaultRef, value: string): Promise<SealedWrite> {
        const target = vaultRef(ref);
        if (typeof value !== "string")
            throw new VaultCryptoError("a secret must be a string");
        const material = await this.enrolledKey();
        try {
            const envelope = sealSecret(material.key, target, VAULT_SCHEMA_VERSION, material.version, value);
            return { ref: target, keyVersion: material.version, envelope,
                custody: { fingerprint: vaultKeyFingerprint(material.key), keyVersion: material.version } };
        }
        finally {
            material.key.fill(0);
        }
    }
    commit(sealed: SealedWrite, options: WriteOptions): SecretMetadata {
        const { scope, recordId, purpose } = vaultRef(sealed.ref);
        const at = this.stamp(), envelope = JSON.stringify(sealed.envelope);
        const write = this.db.transaction((): SecretMetadata => {
            if (!decided(options.guard()))
                throw new VaultStateError("revoked", "the request is no longer authorized, so nothing was written");
            const enrolled = this.keyStateRow();
            if (!enrolled || enrolled.key_version !== sealed.custody.keyVersion || !sameFingerprint(enrolled.fingerprint, sealed.custody.fingerprint))
                throw new VaultStateError("key-mismatch", "this host's enrolled key changed while the write was in flight, so nothing was written");
            const current = this.db.prepare("SELECT revision, created_at FROM vault_secrets WHERE scope=? AND record_id=? AND purpose=?")
                .get(scope, recordId, purpose) as {
                revision: number;
                created_at: string;
            } | undefined;
            if (options.expect !== undefined && (options.expect.revision ?? null) !== (current?.revision ?? null))
                throw new VaultStateError("conflict", "this secret changed since it was read, so nothing was written");
            const spent = this.db.prepare("SELECT high_water FROM vault_secret_revisions WHERE scope=? AND record_id=? AND purpose=?")
                .get(scope, recordId, purpose) as {
                high_water: number;
            } | undefined;
            const revision = Math.max(current?.revision ?? 0, spent?.high_water ?? 0) + 1;
            this.db.prepare(`INSERT INTO vault_secrets (scope, record_id, purpose, schema_version, key_version, envelope, revision, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(scope, record_id, purpose) DO UPDATE SET
          schema_version=excluded.schema_version, key_version=excluded.key_version,
          envelope=excluded.envelope, revision=excluded.revision, updated_at=excluded.updated_at`)
                .run(scope, recordId, purpose, VAULT_SCHEMA_VERSION, sealed.keyVersion, envelope, revision, current?.created_at ?? at, at);
            this.db.prepare(`INSERT INTO vault_secret_revisions (scope, record_id, purpose, high_water, updated_at)
        VALUES (?,?,?,?,?)
        ON CONFLICT(scope, record_id, purpose) DO UPDATE SET high_water=excluded.high_water, updated_at=excluded.updated_at
          WHERE excluded.high_water > vault_secret_revisions.high_water`)
                .run(scope, recordId, purpose, revision, at);
            return { revision, updatedAt: at, keyVersion: sealed.keyVersion };
        });
        return this.guarded(write);
    }
    remove(ref: VaultRef, options: WriteOptions): boolean {
        const { scope, recordId, purpose } = vaultRef(ref);
        const write = this.db.transaction((): boolean => {
            if (!decided(options.guard()))
                throw new VaultStateError("revoked", "the request is no longer authorized, so nothing was deleted");
            const current = this.db.prepare("SELECT revision FROM vault_secrets WHERE scope=? AND record_id=? AND purpose=?")
                .get(scope, recordId, purpose) as {
                revision: number;
            } | undefined;
            if (options.expect !== undefined && (options.expect.revision ?? null) !== (current?.revision ?? null))
                throw new VaultStateError("conflict", "this secret changed since it was read, so nothing was deleted");
            if (!current)
                return false;
            this.db.prepare("DELETE FROM vault_secrets WHERE scope=? AND record_id=? AND purpose=?").run(scope, recordId, purpose);
            return true;
        });
        return this.guarded(write);
    }
    private guarded<T>(write: () => T): T {
        try {
            return write();
        }
        catch (e) {
            if (e instanceof VaultStateError || e instanceof VaultCryptoError)
                throw e;
            throw new VaultStorageError("the vault could not write to its storage, so nothing changed");
        }
    }
    async openSecret(ref: VaultRef): Promise<string> {
        const target = vaultRef(ref);
        const row = this.row(target);
        if (!row)
            throw new VaultStateError("absent", "no secret is stored for this record");
        const material = await this.enrolledKey();
        try {
            if (row.key_version !== material.version)
                throw new VaultStateError("key-mismatch", "this ciphertext names a key version this host does not hold");
            return openSealedSecret(material.key, target, row.schema_version, row.key_version, JSON.parse(row.envelope));
        }
        finally {
            material.key.fill(0);
        }
    }
    readerFor(scope: string): VaultSecretReader {
        const bound = vaultRef({ scope, recordId: "bound", purpose: "bound" }).scope;
        return { scope: bound, open: (ref) => this.openSecret({ scope: bound, recordId: ref.recordId, purpose: ref.purpose }) };
    }
    async bootstrap(): Promise<VaultKeyStatus> {
        if (this.keyStateRow())
            throw new VaultBootstrapError("a vault key is already recorded for this host");
        let material: {
            version: number;
            key: Buffer;
            keychain?: VaultKeychainClass | null;
        };
        let adopted = true;
        try {
            material = await this.provider.load();
        }
        catch (e) {
            if (!(e instanceof VaultKeyError))
                throw e;
            if (e.state !== "missing")
                throw new VaultBootstrapError(`${e.message} (${e.state}), so no key was created; resolve that first`);
            if (this.db.prepare("SELECT 1 FROM vault_secrets LIMIT 1").get())
                throw new VaultBootstrapError("ciphertext is already stored but this host's key is missing; a replacement key is never created over existing ciphertext");
            material = await this.provider.create();
            adopted = false;
        }
        try {
            this.db.prepare("INSERT INTO vault_key_state (id, key_version, provider, locator, keychain, fingerprint, bootstrapped_at) VALUES (1,?,?,?,?,?,?)")
                .run(material.version, this.provider.id, this.provider.locator, material.keychain ?? null, vaultKeyFingerprint(material.key), this.stamp());
            this.observation = { state: "ready", at: this.stamp(), reason: adopted ? "adopted the key already present in this host's keychain" : "created during attended bootstrap" };
            return this.keyStatus();
        }
        finally {
            material.key.fill(0);
        }
    }
    async selfTest(): Promise<{
        ok: boolean;
        reason: string | null;
        keyVersion: number | null;
        keychain: string | null;
    }> {
        const state = this.keyStateRow();
        if (!state)
            return { ok: false, reason: "no vault key is enrolled on this host yet; run `earmark vault bootstrap` first", keyVersion: null, keychain: null };
        const ref: VaultRef = { scope: "vault_selftest", recordId: randomBytes(8).toString("hex"), purpose: "readback" };
        const probe = `readback-${randomBytes(16).toString("hex")}`;
        try {
            const sealed = await this.seal(ref, probe);
            this.commit(sealed, { guard: () => true });
            const readBack = await this.openSecret(ref);
            if (readBack !== probe)
                return { ok: false, reason: "the value read back did not match the value written; do not store secrets on this host", keyVersion: state.key_version, keychain: state.keychain };
            return { ok: true, reason: null, keyVersion: state.key_version, keychain: state.keychain };
        }
        catch (e) {
            const why = e instanceof Error ? e.message : "the readback failed";
            return { ok: false, reason: why, keyVersion: state.key_version, keychain: state.keychain };
        }
        finally {
            try {
                this.remove(ref, { guard: () => true });
            }
            catch { }
        }
    }
}
export { VAULT_MAX_SECRET_BYTES, type VaultRef };
