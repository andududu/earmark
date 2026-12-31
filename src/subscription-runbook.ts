import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import type { DeclaredAccount } from "./subscription-owner-alerts.js";
import type { DeviceStatus, Provider } from "./subscription-usage.js";
export interface RunbookDevice {
    machine: string;
    provider: Provider;
    sign_in: string;
    alias: string | null;
    plan: string | null;
    state: string;
    account_key: string | null;
    declared_ref: string | null;
    platform: "mac" | "linux" | "unknown";
}
export interface RunbookAccount {
    key: string;
    provider: Provider;
    alias: string | null;
    plan: string | null;
    state: string;
    next_reset_at: string | null;
    machines: string[];
    declared_ref: string | null;
    declared_period_end: string | null;
    observed_period_end: string | null;
}
export interface SwapStep {
    text: string;
    command?: string;
}
export interface SwapGuide {
    provider: Provider;
    machine: string;
    platform: RunbookDevice["platform"];
    steps: SwapStep[];
}
export interface Runbook {
    accounts: RunbookAccount[];
    devices: RunbookDevice[];
    guides: SwapGuide[];
    automatic_swap: {
        available: false;
        reason: string;
    };
}
export interface SwapExecutor {
    swap(request: {
        machine: string;
        provider: Provider;
        target_account_ref: string;
        requested_by: string;
    }): Promise<{
        status: "done" | "refused" | "failed";
        reason: string | null;
    }>;
}
export const AUTOMATIC_SWAP = { available: false as const,
    reason: "Account authentication is managed through the provider’s own coding tool." };
const SEVERITY: Record<string, number> = { ok: 0, unknown: 1, warning: 2, exhausted: 3 };
const VENDOR_PROVIDER: Record<string, Provider> = { anthropic: "claude", openai: "codex" };
const key = (provider: string, fingerprint: string) => `${provider}:${createHash("sha256").update(fingerprint).digest("hex").slice(0, 12)}`;
export function machinePlatforms(db: DB): Map<string, RunbookDevice["platform"]> {
    const out = new Map<string, RunbookDevice["platform"]>();
    for (const row of db.prepare("SELECT name, info_json FROM machines").all() as Array<{
        name: string;
        info_json: string | null;
    }>) {
        let platform = "";
        try {
            platform = String(JSON.parse(row.info_json ?? "{}").platform ?? "");
        }
        catch { }
        out.set(row.name, platform.startsWith("darwin") ? "mac" : platform.startsWith("linux") ? "linux" : "unknown");
    }
    return out;
}
export function swapSteps(provider: Provider, machine: string, platform: RunbookDevice["platform"]): SwapStep[] {
    const where = platform === "mac"
        ? `On ${machine}, open a terminal in its own desktop session (Terminal, or a tmux pane started there). A plain ssh session may not be able to unlock the login keychain.`
        : platform === "linux"
            ? `On ${machine}, open a shell as the user the agents run as (ssh is fine). It has no browser: sign-in prints a link or code to finish on another device.`
            : `On ${machine}, open a shell as the user the agents run as.`;
    const steps: SwapStep[] = [
        { text: "Choose the account to move to. Pick one with room left in its windows above, and not one that is already spent." },
        { text: where },
    ];
    if (provider === "antigravity")
        steps.push({ text: "Quit every Antigravity (agy) session on this device, start agy, and sign in with the other account on its first screen." });
    else if (provider === "claude")
        steps.push({ text: "Sign out of the current account.", command: "claude auth logout" }, { text: "Sign in with the other account and finish the sign-in in the browser. Add --email <address> to pre-fill it.", command: "claude auth login --claudeai" }, { text: "Check which account is signed in now.", command: "claude auth status --json" });
    else
        steps.push({ text: "Sign out of the current account.", command: "codex logout" }, platform === "linux"
            ? { text: "Sign in with the other account. Device sign-in shows a code to enter on another device's browser.", command: "codex login --device-auth" }
            : { text: "Sign in with the other account and finish the sign-in in the browser.", command: "codex login" }, { text: "Check that it is signed in.", command: "codex login status" });
    steps.push({ text: `Running ${provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : "Antigravity"} agents on ${machine} may keep the old sign-in until they restart. If one reports a sign-in or limit error, exit it and revive it; its saved conversation is kept.` }, { text: `Within about ten minutes this page shows the new account on ${machine}, and Owner gets a switch notice if alerts are on.` });
    return steps;
}
export function subscriptionRunbook(devices: DeviceStatus[], accounts: DeclaredAccount[], platforms: Map<string, RunbookDevice["platform"]>, opts: {
    operator: boolean;
}): Runbook {
    const groups = new Map<string, RunbookAccount>();
    const rows: RunbookDevice[] = [];
    for (const d of devices) {
        const named = d.identity_attributed && d.account_fingerprint && d.account.auth_mode === "subscription" && d.account.alias;
        const k = named ? key(d.provider, d.account_fingerprint!) : null;
        rows.push({ machine: d.machine, provider: d.provider, sign_in: d.telemetry === "none" ? "none" : d.account.auth_mode,
            alias: opts.operator ? d.account.alias : null, plan: d.account.plan, state: d.state, account_key: k,
            declared_ref: d.account.ref, platform: platforms.get(d.machine) ?? "unknown" });
        if (!k)
            continue;
        const resets = d.windows.map(w => w.resets_at).filter((r): r is string => !!r).sort();
        const g = groups.get(k);
        if (!g)
            groups.set(k, { key: k, provider: d.provider, alias: opts.operator ? d.account.alias : null, plan: d.account.plan,
                state: d.state, next_reset_at: resets[0] ?? null, machines: [d.machine], declared_ref: d.account.ref, declared_period_end: null,
                observed_period_end: d.account.observed_period_end ?? null });
        else {
            g.machines.push(d.machine);
            if ((SEVERITY[d.state] ?? 1) > (SEVERITY[g.state] ?? 1))
                g.state = d.state;
            if (resets[0] && (!g.next_reset_at || resets[0] < g.next_reset_at))
                g.next_reset_at = resets[0];
            g.declared_ref ??= d.account.ref;
            g.observed_period_end ??= d.account.observed_period_end ?? null;
        }
    }
    for (const g of groups.values()) {
        g.machines.sort();
        const declared = accounts.find(a => a.account_ref === g.declared_ref && VENDOR_PROVIDER[a.provider] === g.provider);
        g.declared_period_end = declared?.declared_period_end ?? null;
    }
    const guides: SwapGuide[] = [];
    for (const r of rows)
        if (r.sign_in !== "none")
            guides.push({ provider: r.provider, machine: r.machine, platform: r.platform, steps: swapSteps(r.provider, r.machine, r.platform) });
    return { accounts: [...groups.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.key.localeCompare(b.key)),
        devices: rows.sort((a, b) => a.machine.localeCompare(b.machine) || a.provider.localeCompare(b.provider)),
        guides, automatic_swap: AUTOMATIC_SWAP };
}
