import type { DB } from "./db.js";
import { VaultStore, type EncryptedFieldStore, type VaultKeyStatus } from "./vault.js";
import { VaultKeyError, hostVaultKeyProvider, type VaultKeyProvider } from "./vault-key-provider.js";
import { VaultStateError, VaultStorageError } from "./vault.js";
import { VaultCryptoError } from "./vault-crypto.js";
import type { CredentialProvider, OpenRouterVaultSource } from "./provider-credentials.js";
import type { CallAudioKeySource } from "./resident-call-audio.js";
export const VAULT_SCOPE = "provider_credential";
const PURPOSE = "api_key";
const ref = (provider: CredentialProvider) => ({ scope: VAULT_SCOPE, recordId: provider, purpose: PURPOSE });
export interface ProviderVault {
    saved(provider: CredentialProvider): {
        revision: number;
        updatedAt: string;
        keyVersion: number;
    } | null;
    keyStatus(): VaultKeyStatus;
    open(provider: CredentialProvider): Promise<string>;
    put(provider: CredentialProvider, value: string, options: {
        expectRevision?: number | null;
        guard: () => boolean;
    }): Promise<{
        revision: number;
        updatedAt: string;
    }>;
    remove(provider: CredentialProvider, options: {
        expectRevision?: number | null;
        guard: () => boolean;
    }): boolean;
}
export type VaultUsability = "last_observed_ready" | "unknown" | "unusable";
export function vaultUsability(status: VaultKeyStatus): VaultUsability {
    if (!status.enrolled)
        return "unusable";
    switch (status.state) {
        case "ready": return "last_observed_ready";
        case "missing":
        case "locked":
        case "denied":
        case "mismatched": return "unusable";
        default: return "unknown";
    }
}
export function providerVault(db: DB, options: {
    keyProvider?: VaultKeyProvider;
    store?: EncryptedFieldStore;
} = {}): ProviderVault {
    const store = options.store ?? new VaultStore(db, options.keyProvider ?? hostVaultKeyProvider());
    const reader = store.readerFor("provider_credential");
    return {
        saved: (provider) => store.metadata(ref(provider)),
        keyStatus: () => store.keyStatus(),
        open: (provider) => reader.open({ recordId: provider, purpose: PURPOSE }),
        async put(provider, value, { expectRevision, guard }) {
            const sealed = await store.seal(ref(provider), value);
            const saved = store.commit(sealed, { guard, ...(expectRevision === undefined ? {} : { expect: { revision: expectRevision } }) });
            return { revision: saved.revision, updatedAt: saved.updatedAt };
        },
        remove: (provider, { expectRevision, guard }) => store.remove(ref(provider), { guard, ...(expectRevision === undefined ? {} : { expect: { revision: expectRevision } }) }),
    };
}
export function callAudioKeySource(vault: ProviderVault): CallAudioKeySource {
    if (!vault.saved("elevenlabs"))
        return { kind: "file" };
    return { kind: "vault", saved: true, usable: vaultUsability(vault.keyStatus()),
        open: () => vault.open("elevenlabs") };
}
export function openRouterKeySource(vault: ProviderVault): OpenRouterVaultSource {
    return { saved: vault.saved("openrouter") !== null, usable: vaultUsability(vault.keyStatus()), open: () => vault.open("openrouter") };
}
let classifierVault: ProviderVault | null = null;
export function useClassifierVault(vault: ProviderVault | null): void { classifierVault = vault; }
export function classifierKeySource(db?: DB): OpenRouterVaultSource | null {
    if (classifierVault)
        return openRouterKeySource(classifierVault);
    if (!db)
        return null;
    const saved = providerVault(db).saved("openrouter") !== null;
    return { saved, usable: "unknown", open: async () => { throw new Error("vault_not_available_in_this_process"); } };
}
export function doctorKeySource(db?: DB): OpenRouterVaultSource | null {
    if (classifierVault) {
        const vault = classifierVault;
        return { saved: vault.saved("openrouter-doctor") !== null, usable: vaultUsability(vault.keyStatus()), open: () => vault.open("openrouter-doctor") };
    }
    if (!db)
        return null;
    const saved = providerVault(db).saved("openrouter-doctor") !== null;
    return { saved, usable: "unknown", open: async () => { throw new Error("vault_not_available_in_this_process"); } };
}
export function vaultRefusal(error: unknown): {
    status: number;
    reason: string;
} {
    if (error instanceof VaultKeyError)
        return { status: 503, reason: "This machine's encryption key is not available, so nothing was saved." };
    if (error instanceof VaultStateError)
        return error.kind === "conflict"
            ? { status: 409, reason: "This key changed in another window, so nothing was written. Reload and try again." }
            : error.kind === "key-mismatch"
                ? { status: 503, reason: "The key in this machine's keychain is not the one this vault was set up with, so nothing was saved." }
                : { status: 403, reason: "This session is no longer signed in, so nothing changed." };
    if (error instanceof VaultCryptoError)
        return { status: 400, reason: "This value cannot be stored safely." };
    if (error instanceof VaultStorageError)
        return { status: 503, reason: "Encrypted storage is unavailable, so nothing changed." };
    return { status: 503, reason: "This request could not be completed safely." };
}
