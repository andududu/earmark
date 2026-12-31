import type { DB } from "./db.js";
import { generateVapidKeys, vapidPublicFromJwk } from "./push-crypto.js";
import type { EncryptedFieldStore } from "./vault.js";
const REF = { scope: "push_vapid", recordId: "hub", purpose: "private_jwk" } as const;
const PUBLIC_META = "push_vapid_public_key";
export interface PushVault {
    publicKey(): string | null;
    ensure(guard: () => boolean): Promise<string>;
    openPrivate(): Promise<string>;
}
export function pushVault(db: DB, store: EncryptedFieldStore): PushVault {
    const reader = store.readerFor("push_vapid");
    const publicKey = () => {
        if (!store.metadata(REF))
            return null;
        const row = db.prepare("SELECT v FROM meta WHERE k=?").get(PUBLIC_META) as {
            v: string;
        } | undefined;
        return row?.v ?? null;
    };
    let pending: Promise<string> | null = null;
    return {
        publicKey,
        ensure(guard) {
            const existing = publicKey();
            if (existing)
                return Promise.resolve(existing);
            return pending ??= (async () => {
                try {
                    const keys = generateVapidKeys();
                    const sealed = await store.seal(REF, keys.privateJwk);
                    db.transaction(() => {
                        store.commit(sealed, { guard, expect: { revision: null } });
                        db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(PUBLIC_META, keys.publicKey);
                    })();
                    return keys.publicKey;
                }
                finally {
                    pending = null;
                }
            })();
        },
        async openPrivate() {
            const jwk = await reader.open({ recordId: REF.recordId, purpose: REF.purpose });
            if (vapidPublicFromJwk(jwk) !== publicKey())
                throw new Error("push_vapid_public_key_mismatch");
            return jwk;
        },
    };
}
