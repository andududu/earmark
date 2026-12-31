import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
export const VAULT_ENVELOPE_VERSION = 1;
const ALG = "AES-256-GCM", KDF = "HKDF-SHA256";
export const VAULT_KEY_BYTES = 32;
const SALT_BYTES = 16, NONCE_BYTES = 12, TAG_BYTES = 16;
export const VAULT_MAX_SECRET_BYTES = 4096;
const FIELD = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export interface VaultRef {
    scope: string;
    recordId: string;
    purpose: string;
}
export interface SealedEnvelope {
    v: number;
    alg: string;
    kdf: string;
    keyVersion: number;
    salt: string;
    nonce: string;
    ct: string;
    tag: string;
}
export class VaultCryptoError extends Error {
    constructor(message: string, readonly kind: "invalid" | "authentication" = "invalid") {
        super(message);
        this.name = "VaultCryptoError";
    }
}
export function vaultRef(ref: VaultRef): VaultRef {
    for (const [name, value] of [["scope", ref?.scope], ["recordId", ref?.recordId], ["purpose", ref?.purpose]] as const) {
        if (typeof value !== "string" || !FIELD.test(value))
            throw new VaultCryptoError(`vault ${name} must be a lowercase slug`);
    }
    return { scope: ref.scope, recordId: ref.recordId, purpose: ref.purpose };
}
export function vaultAad(ref: VaultRef, header: {
    v: number;
    alg: string;
    kdf: string;
    keyVersion: number;
    schemaVersion: number;
}): Buffer {
    const { scope, recordId, purpose } = vaultRef(ref);
    if (!Number.isSafeInteger(header.schemaVersion) || header.schemaVersion < 1)
        throw new VaultCryptoError("schema version must be a positive integer");
    if (!Number.isSafeInteger(header.keyVersion) || header.keyVersion < 1)
        throw new VaultCryptoError("key version must be a positive integer");
    return Buffer.from(`earmark-vault/v${header.v}|record=${scope}:${recordId}|purpose=${purpose}` +
        `|schema=${header.schemaVersion}|key=${header.keyVersion}|alg=${header.alg}|kdf=${header.kdf}`, "utf8");
}
function masterKey(key: Buffer): Buffer {
    if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES)
        throw new VaultCryptoError(`the vault master key must be ${VAULT_KEY_BYTES} bytes`);
    return key;
}
function decodeExact(value: unknown, bytes: number | null, field: string): Buffer {
    if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value))
        throw new VaultCryptoError(`envelope ${field} is not base64`);
    const raw = Buffer.from(value, "base64");
    if (raw.toString("base64") !== value)
        throw new VaultCryptoError(`envelope ${field} is not canonical base64`);
    if (bytes === null ? raw.length < 1 : raw.length !== bytes)
        throw new VaultCryptoError(`envelope ${field} has the wrong length`);
    return raw;
}
export function sealSecret(key: Buffer, ref: VaultRef, schemaVersion: number, keyVersion: number, secret: string): SealedEnvelope {
    masterKey(key);
    if (typeof secret !== "string")
        throw new VaultCryptoError("a secret must be a string");
    const plaintext = Buffer.from(secret, "utf8");
    if (!plaintext.length)
        throw new VaultCryptoError("a secret must not be empty");
    if (plaintext.length > VAULT_MAX_SECRET_BYTES)
        throw new VaultCryptoError("secret is too large for the vault envelope");
    const header = { v: VAULT_ENVELOPE_VERSION, alg: ALG, kdf: KDF, keyVersion, schemaVersion };
    const aad = vaultAad(ref, header);
    const salt = randomBytes(SALT_BYTES), nonce = randomBytes(NONCE_BYTES);
    const subkey = Buffer.from(hkdfSync("sha256", key, salt, aad, VAULT_KEY_BYTES));
    try {
        const cipher = createCipheriv("aes-256-gcm", subkey, nonce, { authTagLength: TAG_BYTES });
        cipher.setAAD(aad);
        const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return { v: header.v, alg: ALG, kdf: KDF, keyVersion, salt: salt.toString("base64"), nonce: nonce.toString("base64"),
            ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
    }
    finally {
        subkey.fill(0);
        plaintext.fill(0);
    }
}
export function openSealedSecret(key: Buffer, ref: VaultRef, schemaVersion: number, keyVersion: number, envelope: unknown): string {
    masterKey(key);
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope))
        throw new VaultCryptoError("envelope must be an object");
    const e = envelope as Record<string, unknown>;
    if (e.v !== VAULT_ENVELOPE_VERSION)
        throw new VaultCryptoError("unsupported envelope version");
    if (e.alg !== ALG || e.kdf !== KDF)
        throw new VaultCryptoError("unsupported envelope algorithm");
    if (!Number.isSafeInteger(e.keyVersion) || (e.keyVersion as number) < 1)
        throw new VaultCryptoError("envelope key version is invalid");
    if (e.keyVersion !== keyVersion)
        throw new VaultCryptoError("envelope key version does not match the stored record");
    const header = { v: VAULT_ENVELOPE_VERSION, alg: ALG, kdf: KDF, keyVersion, schemaVersion };
    const aad = vaultAad(ref, header);
    const salt = decodeExact(e.salt, SALT_BYTES, "salt"), nonce = decodeExact(e.nonce, NONCE_BYTES, "nonce");
    const tag = decodeExact(e.tag, TAG_BYTES, "tag"), ct = decodeExact(e.ct, null, "ciphertext");
    const subkey = Buffer.from(hkdfSync("sha256", key, salt, aad, VAULT_KEY_BYTES));
    try {
        const decipher = createDecipheriv("aes-256-gcm", subkey, nonce, { authTagLength: TAG_BYTES });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    }
    catch {
        throw new VaultCryptoError("the stored ciphertext failed authentication", "authentication");
    }
    finally {
        subkey.fill(0);
    }
}
export function vaultKeyFingerprint(key: Buffer): string {
    return createHmac("sha256", masterKey(key)).update("earmark-vault-key-id/v1").digest("hex").slice(0, 32);
}
export function sameFingerprint(left: string, right: string): boolean {
    const a = Buffer.from(String(left)), b = Buffer.from(String(right));
    return a.length === b.length && timingSafeEqual(a, b);
}
