import type { AccessToken } from "./api";
type GuestSetupGrant = Pick<AccessToken, "peers" | "scopes">;
export function guestSetupOrigin(address: string): {
    hub: string;
    warning: string;
} {
    if (!address.trim())
        return { hub: "", warning: "" };
    try {
        const url = new URL(address);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
            throw new Error();
        const loopback = ["localhost", "[::1]"].includes(url.hostname) ||
            /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname);
        if (url.protocol === "http:" && !loopback)
            return {
                hub: "", warning: "This address uses unencrypted HTTP. Use HTTPS for a guest on another computer. Setup copying is disabled.",
            };
        return { hub: url.origin, warning: url.protocol === "http:"
                ? "This local HTTP address works only on this computer. A guest on another computer needs an HTTPS address." : "" };
    }
    catch {
        return { hub: "", warning: "Enter an HTTPS hub address, or a local HTTP address for this computer." };
    }
}
export function guestSetup(grant: GuestSetupGrant | null, address: string): string {
    const { hub } = guestSetupOrigin(address);
    if (!grant || !hub || !grant.peers[0])
        return "";
    return [
        `Earmark URL: ${hub}`,
        "Guest key: supplied separately. Keep it private.",
        `Contact @${grant.peers[0]}. Your Earmark contact handles internal delegation.`,
        "Use Authorization: Bearer <guest-key> on each request. Replace <guest-key> with the separately supplied key.",
        ...(grant.scopes.includes("messages:write") ? [`Send: POST ${hub}/api/v1/ledger/messages with ${JSON.stringify({ to: grant.peers[0], body: "Your request" })}. Add reply_to:<message id> to continue a thread.`] : []),
        ...(grant.scopes.includes("messages:read") ? [`Read the thread: GET ${hub}/api/v1/ledger/messages/<message id>. New replies: GET ${hub}/api/v1/ledger/inbox?consume=1.`] : []),
    ].join("\n");
}
