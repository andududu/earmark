import { createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv, type KeyObject } from "node:crypto";
export const b64url = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString("base64url");
export const fromB64url = (value: string): Buffer => Buffer.from(value, "base64url");
const RECORD_SIZE = 4096;
export const MAX_PUSH_PLAINTEXT = 3800;
export interface PushKeys {
    p256dh: string;
    auth: string;
}
export interface EncryptOverrides {
    salt?: Buffer;
    serverPrivateKey?: Buffer;
}
function concat(...parts: (Buffer | string)[]): Buffer {
    return Buffer.concat(parts.map(p => typeof p === "string" ? Buffer.from(p, "utf8") : p));
}
export function validPushKeys(keys: unknown): keys is PushKeys {
    if (!keys || typeof keys !== "object")
        return false;
    const { p256dh, auth } = keys as Record<string, unknown>;
    if (typeof p256dh !== "string" || typeof auth !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(p256dh) || !/^[A-Za-z0-9_-]+={0,2}$/.test(auth))
        return false;
    const pub = fromB64url(p256dh), secret = fromB64url(auth);
    if (pub.length !== 65 || pub[0] !== 4 || secret.length !== 16)
        return false;
    try {
        createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) }, format: "jwk" });
        return true;
    }
    catch {
        return false;
    }
}
export function encryptPushPayload(plaintext: Buffer | string, keys: PushKeys, overrides: EncryptOverrides = {}): Buffer {
    const payload = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
    if (payload.length > MAX_PUSH_PLAINTEXT)
        throw new Error("Push payload is too large.");
    const uaPublic = fromB64url(keys.p256dh), authSecret = fromB64url(keys.auth);
    const ecdh = createECDH("prime256v1");
    if (overrides.serverPrivateKey)
        ecdh.setPrivateKey(overrides.serverPrivateKey);
    else
        ecdh.generateKeys();
    const asPublic = ecdh.getPublicKey();
    const shared = ecdh.computeSecret(uaPublic);
    const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, concat("WebPush: info\0", uaPublic, asPublic), 32));
    const salt = overrides.salt ?? randomBytes(16);
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));
    const cipher = createCipheriv("aes-128-gcm", cek, nonce);
    const body = Buffer.concat([cipher.update(concat(payload, Buffer.from([2]))), cipher.final(), cipher.getAuthTag()]);
    const header = Buffer.alloc(21);
    salt.copy(header, 0);
    header.writeUInt32BE(RECORD_SIZE, 16);
    header.writeUInt8(asPublic.length, 20);
    return Buffer.concat([header, asPublic, body]);
}
export interface VapidKeys {
    publicKey: string;
    privateJwk: string;
}
export function generateVapidKeys(): VapidKeys {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = privateKey.export({ format: "jwk" });
    return { publicKey: vapidPublicFromJwk(JSON.stringify(jwk)), privateJwk: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }) };
}
export function vapidPublicFromJwk(privateJwk: string): string {
    const jwk = JSON.parse(privateJwk);
    return b64url(Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)]));
}
export function vapidPrivateKey(privateJwk: string): KeyObject {
    return createPrivateKey({ key: JSON.parse(privateJwk), format: "jwk" });
}
export function vapidAuthorization(endpoint: string, subject: string, key: KeyObject, publicKey: string, now = Date.now()): string {
    const aud = new URL(endpoint).origin;
    const claims = { aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
    const unsigned = `${b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })))}.${b64url(Buffer.from(JSON.stringify(claims)))}`;
    const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
    return `vapid t=${unsigned}.${b64url(signature)}, k=${publicKey}`;
}
