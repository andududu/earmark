import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { EarmarkConfig } from "./types.js";
export function firstAccountSetup(hasAccount: () => boolean, options: {
    announce?: (code: string) => void;
    now?: () => number;
} = {}) {
    const now = options.now ?? Date.now;
    const created = now();
    let digest: Buffer | null = null;
    if (!hasAccount()) {
        const code = randomBytes(24).toString("base64url");
        digest = createHash("sha256").update(code).digest();
        (options.announce ?? (value => console.log(`earmark first account setup code: ${value}\nEnter this code in the local dashboard within 30 minutes. Restart the hub for a new code.`)))(code);
    }
    return {
        valid(value: unknown): boolean {
            if (!digest || hasAccount() || now() - created >= 30 * 60000 || typeof value !== "string" || value.length > 128)
                return false;
            return timingSafeEqual(digest, createHash("sha256").update(value.trim()).digest());
        },
        close() { digest = null; },
    };
}
export type FirstAccountSetup = ReturnType<typeof firstAccountSetup>;
export function firstAccountHub(hub: EarmarkConfig["hub"], hasAccount: boolean, inherited: ReadonlyMap<string, number>): EarmarkConfig["hub"] {
    if (hasAccount)
        return hub;
    if (inherited.size)
        throw new Error("First account setup requires a manual start without inherited systemd sockets. Stop socket activation, start the hub locally, create the account, then restore the service.");
    return { ...hub, host: "127.0.0.1", tailscale: false, publicGuest: undefined, publicOrigin: null, extraOrigins: [], trustLoopbackProxy: false };
}
