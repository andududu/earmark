export type SignInCredential = "present" | "absent" | "pending" | "expired" | "unknown";
export interface SignInFacts {
    credential: SignInCredential;
    expires_at: string | null;
}
export interface CheckedSignIn extends SignInFacts {
    checkedAt: number;
    location: string;
    fileMtime?: number | null;
}
export const SIGN_IN_CHECK_MS = 3600000;
export function signInFacts(provider: "claude" | "codex", text: string | undefined, now: number): SignInFacts {
    if (text === undefined)
        return { credential: "absent", expires_at: null };
    try {
        const data = JSON.parse(text);
        if (!data || typeof data !== "object" || Array.isArray(data))
            return { credential: "unknown", expires_at: null };
        const tokens = provider === "claude" ? data.claudeAiOauth : data.tokens;
        const nonempty = (v: unknown) => typeof v === "string" && !!v.trim();
        const ready = provider === "claude" ? nonempty(tokens?.refreshToken) || nonempty(tokens?.accessToken)
            : nonempty(tokens?.refresh_token) || nonempty(tokens?.access_token);
        let expires_at: string | null = null;
        const raw = provider === "claude" ? tokens?.refreshTokenExpiresAt : undefined;
        const expiry = typeof raw === "number" || typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (Number.isFinite(expiry) && expiry > 0 && expiry <= 8.64e15)
            expires_at = new Date(expiry).toISOString();
        return { credential: !ready ? "pending" : expires_at && Date.parse(expires_at) <= now ? "expired" : "present", expires_at };
    }
    catch {
        return { credential: "unknown", expires_at: null };
    }
}
