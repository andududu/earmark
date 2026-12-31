export const ANTIGRAVITY_LAUNCH_MODEL = "gemini-4-neon-high";
export const ANTIGRAVITY_LAUNCH_EFFORT = "high";
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const ANTIGRAVITY_MODELS = [
    ["gemini-4-neon-high", "high"], ["gemini-4-neon-medium", "medium"],
    ["claude-opus-5-5-high", "high"], ["claude-opus-5-5-medium", "medium"],
    ["claude-sonnet-5-5-medium", "medium"],
] as const;
export const antigravityEffort = (model: unknown): string | null => ANTIGRAVITY_MODELS.find(([name]) => name === model)?.[1] ?? null;
export const ANTIGRAVITY_CLAUDE_MODELS = ANTIGRAVITY_MODELS.map(([name]) => name).filter(name => name.startsWith("claude-"));
export const ANTIGRAVITY_EXECUTOR = 14;
export const HANDOVER_EXECUTOR = 18;


export const GOOGLE_AUTO_EXECUTOR = 15;
export const GOOGLE_REVIVE_EXECUTOR = 16;
export const RESIDENT_MOVE_REQUESTER = "resident:move";
export const CODEX_LAUNCH_MODEL = "gpt-6-astra";
export const CODEX_LAUNCH_EFFORT = "xhigh";
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export const CLAUDE_LAUNCH_MODEL = "claude-opus-5-5";
export const CLAUDE_LAUNCH_EFFORT = "medium";
export const CLAUDE_EFFORTS = ["medium", "high", "xhigh", "max"] as const;
export const CLAUDE_EFFORT_EXECUTOR = 9;
export const AUTO_EFFORT = "auto";
export const askedEffort = (effort: unknown): unknown => effort === AUTO_EFFORT ? null : effort;
export function validEffort(harness: string, effort: unknown): effort is string {
    const levels: readonly string[] = harness === "codex" ? REASONING_EFFORTS : harness === "claude-code" ? CLAUDE_EFFORTS : harness === "antigravity" ? ANTIGRAVITY_EFFORTS : [];
    return typeof effort === "string" && levels.includes(effort);
}
export const effortError = (harness: string) => harness === "codex" ? "invalid Codex reasoning effort"
    : harness === "antigravity" ? `invalid Antigravity effort: choose ${ANTIGRAVITY_EFFORTS.join(", ")}`
        : `invalid Claude effort: choose ${CLAUDE_EFFORTS.join(", ")}`;
export const SYSTEM_PROMPT_EXECUTOR = 12;
export const SYSTEM_PROMPT_ARGV_MAX = 8000, SYSTEM_PROMPT_FILE_EXECUTOR = 17, SYSTEM_PROMPT_MAX = 24000;
export const systemPromptExecutor = (systemPrompt: string | null | undefined) => !systemPrompt ? 0 : systemPrompt.length > SYSTEM_PROMPT_ARGV_MAX ? SYSTEM_PROMPT_FILE_EXECUTOR : SYSTEM_PROMPT_EXECUTOR;
export function systemPromptArguments(harness: string, systemPrompt: string | null | undefined): string[] {
    if (!systemPrompt)
        return [];
    if (harness === "antigravity")
        throw new Error("Antigravity standing instructions are not supported yet.");
    return harness === "codex" ? ["-c", `developer_instructions=${JSON.stringify(systemPrompt)}`] : [`--append-system-prompt=${systemPrompt}`];
}
export function systemPromptFileLaunch(harness: string, systemPrompt: string): {
    flag: string[];
    token: string;
} {
    const [first, second] = systemPromptArguments(harness, systemPrompt);
    return second === undefined ? { flag: [], token: first } : { flag: [first], token: second };
}
export const SYSTEM_PROMPT_FILE_SCRIPT = 'f=$1; shift; a=$(cat -- "$f" && printf x) || { rm -f -- "$f"; echo "earmark: could not read standing instructions" >&2; exit 1; }; rm -f -- "$f"; exec "$@" "${a%x}"';
export function updateCheckArguments(harness: string, resident: boolean): string[] {
    return harness === "codex" && !resident ? ["-c", "check_for_update_on_startup=false"] : [];
}
export const CLAUDE_FEEDBACK_SETTINGS = { feedbackDrafts: "off", feedbackSurveyRate: 0 } as const;
export function feedbackArguments(harness: string): string[] {
    return harness === "claude-code" ? ["--settings", JSON.stringify(CLAUDE_FEEDBACK_SETTINGS)] : [];
}
export function pastedPrompt(l: {
    harness: string;
    prompt: string;
    system_prompt?: string | null;
    resume_uuid?: string | null;
}): string {
    const prompt = l.prompt.replace(/\r\n?/g, "\n").trim();
    const standing = l.system_prompt?.replace(/\r\n?/g, "\n").trim();
    if (l.harness !== "codex" || !l.resume_uuid || !standing)
        return prompt;
    return `Standing instructions for this agent (Earmark repeats them here because a resumed Codex conversation does not receive them again):\n\n${standing}\n\n---\n\n${prompt}`;
}
export function systemPromptError(value: unknown): string | null {
    if (value === undefined || value === null)
        return null;
    if (typeof value !== "string" || !value.trim())
        return "system_prompt must be a non-empty string.";
    if (value.length > SYSTEM_PROMPT_MAX)
        return `system_prompt is ${value.length} characters; the limit is ${SYSTEM_PROMPT_MAX}.`;
    if (/\x00/.test(value))
        return "system_prompt cannot contain NUL.";
    return null;
}
export const launchExecutor = (harness: string, effort: string | null, base: number, mode?: string | null, resume = false) => harness === "antigravity" ? Math.max(base, resume ? GOOGLE_REVIVE_EXECUTOR : mode === "auto" ? GOOGLE_AUTO_EXECUTOR : ANTIGRAVITY_EXECUTOR) : harness === "claude-code" && effort ? Math.max(base, CLAUDE_EFFORT_EXECUTOR) : base;
export const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._\/:-]{0,63}(?:\[[0-9]+[km]\])?$/;
export const MODEL_ALIASES: Readonly<Record<string, {
    harness: "claude-code" | "codex";
    model: string;
}>> = {
    "fable-latest": { harness: "claude-code", model: "claude-fable-5-2" },
    "astra-latest": { harness: "codex", model: "gpt-6.3-astra" },
};
const aliasParts = (model: string) => /^(.*?)(\[[0-9]+[km]\])?$/.exec(model) as RegExpExecArray;
export function resolveModelAlias(model: string): string {
    const [, name, suffix] = aliasParts(model.trim());
    const alias = Object.prototype.hasOwnProperty.call(MODEL_ALIASES, name) ? MODEL_ALIASES[name] : undefined;
    return alias ? alias.model + (suffix ?? "") : model.trim();
}
export function modelAliasError(model: string, harness: string): string | null {
    const name = aliasParts(model.trim())[1];
    const alias = Object.prototype.hasOwnProperty.call(MODEL_ALIASES, name) ? MODEL_ALIASES[name] : undefined;
    return alias && alias.harness !== harness ? `${name} names a ${alias.harness} model; this is a ${harness} launch.` : null;
}
export const CLAUDE_WORK_FABLE = MODEL_ALIASES["fable-latest"].model;
export const CLAUDE_WORK_EFFORT = "high";
export const LAUNCH_PRESETS = [
    { label: "Codex · Astra 6", harness: "codex", model: CODEX_LAUNCH_MODEL },
    { label: "Codex · Sol 6.1", harness: "codex", model: "gpt-6.1-sol" },
    { label: "Codex · Astra 6.3", harness: "codex", model: "gpt-6.3-astra" },
    { label: "Codex · Astra 6.2", harness: "codex", model: "gpt-6.2-astra" },
    { label: "Claude · Opus 5.5", harness: "claude-code", model: CLAUDE_LAUNCH_MODEL },
    { label: "Claude · Opus 5.6", harness: "claude-code", model: "claude-opus-5-6" },
    { label: "Claude · Fable 5.2", harness: "claude-code", model: "claude-fable-5-2" },
    { label: "Claude · Fable 5.1", harness: "claude-code", model: "claude-fable-5-1" },
] as const;
export function launchFolderWarning(cwd: string | null): string | null {
    if (!cwd || !cwd.trim())
        return "No folder was given, so the launch runs in the device's home folder. Earmark answers the harness's trust question only for folders inside it, so unless the harness already trusts it the launch stops at that question. Give a project folder.";
    if (/^~\/?$/.test(cwd))
        return `${cwd} is the home folder. Earmark answers the harness's trust question only for folders inside it, so unless the harness already trusts it the launch stops at that question. Use a project folder inside it.`;
    if (cwd.startsWith("~/"))
        return null;
    const home = /^\/(?:Users|home)\/[^/]+\/?$|^\/root\/?$/;
    const inside = /^\/(?:Users|home)\/[^/]+\/./;
    if (home.test(cwd))
        return `${cwd} is a home folder. Earmark answers the harness's trust question only for folders inside it, so unless the harness already trusts this folder the launch stops at that question. Use a project folder inside it.`;
    if (!inside.test(cwd))
        return `${cwd} is outside the home folder. Earmark answers the harness's trust question only for folders inside the home folder or listed under launch.trustRoots in the device's config, so unless one of those covers it or the harness already trusts this folder the launch stops at that question.`;
    return null;
}
