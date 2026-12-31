import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CONFIG_PATH } from "./config.js";
type PolicySource = "explicit config" | "safe default";
type Choices = {
    bypassToolApprovals: boolean;
    destructiveNo: boolean;
};
export type AgentApprovalPolicy = Choices & {
    warnings: string[];
    ready: boolean;
    sources: Record<keyof Choices, PolicySource>;
};
export function agentApprovalPolicy(configPath = CONFIG_PATH, options: {
    initialize?: boolean;
} = {}): AgentApprovalPolicy {
    const dir = path.dirname(configPath), cachePath = path.join(dir, "agent-approval-policy.json");
    let raw: any = {}, validConfig = true, cached: Choices | null = null;
    const warnings: string[] = [];
    try {
        raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            validConfig = false;
    }
    catch {
        validConfig = !fs.existsSync(configPath);
    }
    const hadCache = fs.existsSync(cachePath);
    try {
        const value = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (value.schema === 1 && typeof value.bypassToolApprovals === "boolean" && typeof value.destructiveNo === "boolean")
            cached = value;
    }
    catch { }
    if (hadCache && !cached)
        warnings.push("Agent approval policy cache is invalid; only explicit private config fields can enable automation.");
    const sources = {} as Record<keyof Choices, PolicySource>;
    const choose = (field: keyof Choices, value: unknown): boolean => {
        if (validConfig && typeof value === "boolean") {
            sources[field] = "explicit config";
            return value;
        }
        sources[field] = "safe default";
        if (validConfig && value !== undefined) {
            warnings.push(`${field} is not a boolean; using the safe default. Fix the private config field.`);
            return false;
        }
        if (!validConfig)
            warnings.push(`${field}: configuration could not be read; using the safe default. Restore the private config.`);
        else if (cached?.[field])
            warnings.push(`${field} is missing; the saved local policy cannot grant permission. Set the private config field explicitly to enable automation.`);
        else if (raw?.role === "agent")
            warnings.push(`${field} is unset; using the safe default. Set the private config field explicitly to enable automation.`);
        return false;
    };
    const choices: Choices = {
        bypassToolApprovals: choose("bypassToolApprovals", raw?.launch?.bypassToolApprovals),
        destructiveNo: choose("destructiveNo", raw?.stuckPrompts?.destructiveNo),
    };
    let ready = true;
    if (options.initialize && (!cached || Object.keys(choices).some(k => choices[k as keyof Choices] !== cached![k as keyof Choices]))) {
        const temporary = path.join(dir, ".agent-approval-policy-" + randomUUID() + ".tmp");
        try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(temporary, JSON.stringify({ schema: 1, ...choices }) + "\n", { flag: "wx", mode: 0o600 });
            fs.renameSync(temporary, cachePath);
        }
        catch {
            ready = false;
            warnings.push("Could not save the private agent approval policy; new launches are held. Make the config directory owner-writable and retry.");
        }
        finally {
            try {
                fs.unlinkSync(temporary);
            }
            catch { }
        }
    }
    return { ...choices, warnings, ready, sources };
}
export function bypassToolApprovals(configPath = CONFIG_PATH): boolean {
    return agentApprovalPolicy(configPath).bypassToolApprovals;
}
export function approvalPolicyLines(policy: AgentApprovalPolicy): string[] {
    return [
        `Agent startup: ${policy.bypassToolApprovals ? "tool approval bypass ENABLED" : "tool approvals ON (safe mode)"} — ${policy.sources.bypassToolApprovals}.`,
        `Automatic dangerous-command answers: ${policy.destructiveNo ? "ENABLED (guarded Yes or No policy)" : "OFF (no answer keys sent)"} — ${policy.sources.destructiveNo}.`,
        ...policy.warnings,
    ];
}
