import os from "node:os";
import path from "node:path";
export interface CodexLoginFacts {
    email: string | null;
    account_id: string | null;
    plan: string | null;
    period_end: string | null;
}
export interface ClaudeLoginFacts {
    plan: string | null;
    login_expires_at: string | null;
}
export interface LoginFiles {
    codexAuth: string | null;
    claudeCredentials: string | null;
}
export function defaultLoginFiles(): LoginFiles {
    const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
    const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
    return { codexAuth: path.join(codexHome, "auth.json"), claudeCredentials: path.join(claudeHome, ".credentials.json") };
}
const SHORT = /^[^\x00-\x1f\x7f]{1,320}$/;
const short = (v: unknown): string | null => typeof v === "string" && SHORT.test(v.trim()) ? v.trim() : null;
const json = (text: string | undefined): Record<string, unknown> | null => {
    if (!text)
        return null;
    try {
        const v = JSON.parse(text);
        return v && typeof v === "object" && !Array.isArray(v) ? v : null;
    }
    catch {
        return null;
    }
};
function jwtPayload(token: unknown): Record<string, unknown> | null {
    if (typeof token !== "string" || token.length > 16384)
        return null;
    const parts = token.split(".");
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]))
        return null;
    try {
        return json(Buffer.from(parts[1], "base64url").toString("utf8"));
    }
    catch {
        return null;
    }
}
const utcDate = (v: unknown): string | null => {
    if (typeof v !== "string")
        return null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
};
export function codexLoginFacts(text: string | undefined): CodexLoginFacts | null {
    const file = json(text);
    const tokens = file?.tokens && typeof file.tokens === "object" ? file.tokens as Record<string, unknown> : null;
    const claims = jwtPayload(tokens?.id_token);
    if (!claims)
        return null;
    const auth = claims["https://api.openai.com/auth"];
    const a = auth && typeof auth === "object" && !Array.isArray(auth) ? auth as Record<string, unknown> : {};
    return { email: short(claims.email), account_id: short(a.chatgpt_account_id), plan: short(a.chatgpt_plan_type),
        period_end: utcDate(a.chatgpt_subscription_active_until) };
}
export function claudeLoginFacts(text: string | undefined): ClaudeLoginFacts | null {
    const oauth = json(text)?.claudeAiOauth;
    if (!oauth || typeof oauth !== "object" || Array.isArray(oauth))
        return null;
    const o = oauth as Record<string, unknown>;
    const expires = typeof o.refreshTokenExpiresAt === "number" && Number.isFinite(o.refreshTokenExpiresAt)
        && o.refreshTokenExpiresAt > 0 && o.refreshTokenExpiresAt < 8.64e15
        ? new Date(o.refreshTokenExpiresAt).toISOString() : null;
    return { plan: short(o.subscriptionType), login_expires_at: expires };
}
export function codexPeriodEndFor(facts: CodexLoginFacts | null, alias: string | null, kind: "sign_in_alias" | "account_id" | null): string | null {
    if (!facts?.period_end)
        return null;
    if (!alias)
        return facts.period_end;
    const theirs = kind === "account_id" ? facts.account_id : facts.email;
    return theirs && theirs.toLowerCase() === alias.toLowerCase() ? facts.period_end : null;
}
