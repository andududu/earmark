export type Provider = "anthropic" | "openai" | "google";
export const PROVIDER_LABEL: Record<Provider, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google" };
const HARNESS_NAMES: Record<string, string> = {
    "claude-code": "Claude Code", claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", gemini: "Gemini CLI",
    opencode: "OpenCode", openclaw: "OpenClaw", api: "Direct API",
};
export interface ModelFacts {
    harness?: string | null;
    session_harness?: string | null;
    model?: string | null;
    model_source?: "session" | "launch" | null;
    effort?: string | null;
    effort_source?: "launch" | null;
}
const clean = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
export function modelProvider(harness: string | null | undefined, model: string | null | undefined): Provider | null {
    const id = clean(model)?.toLowerCase() ?? "";
    if (/^(?:anthropic\/|us\.anthropic\.)?claude-/.test(id))
        return "anthropic";
    if (/^(?:openai\/)?(?:gpt-|o\d|codex-|chatgpt-)/.test(id))
        return "openai";
    if (/^(?:google\/)?gemini-/.test(id))
        return "google";
    const h = clean(harness)?.toLowerCase();
    if (h === "claude-code" || h === "claude")
        return "anthropic";
    if (h === "codex")
        return "openai";
    if (h === "antigravity" || h === "gemini")
        return "google";
    return null;
}
const titleWord = (word: string) => word ? word[0].toUpperCase() + word.slice(1) : word;
export function modelName(model: string | null | undefined): string | null {
    const id = clean(model);
    if (!id)
        return null;
    const bare = id.replace(/^(?:anthropic|openai|google)\//, "");
    const longContext = /\[1m\]$/i.test(bare) ? " (1M context)" : "";
    const core = bare.replace(/\[1m\]$/i, "");
    let m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(core);
    if (m)
        return `Claude ${titleWord(m[1].toLowerCase())} ${m[2]}${m[3] ? `.${m[3]}` : ""}${longContext}`;
    m = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?$/i.exec(core);
    if (m)
        return `Claude ${titleWord(m[3].toLowerCase())} ${m[1]}${m[2] ? `.${m[2]}` : ""}${longContext}`;
    m = /^gemini-(\d+(?:\.\d+)?)((?:-[a-z]+)*)$/i.exec(core);
    if (m)
        return `Gemini ${m[1]}${m[2].split("-").filter(Boolean).map(w => ` ${titleWord(w.toLowerCase())}`).join("")}${longContext}`;
    m = /^gpt-(\d+(?:\.\d+)?)((?:-[a-z0-9]+)*)$/i.exec(core);
    if (m)
        return `GPT-${m[1]}${m[2].split("-").filter(Boolean).map(w => ` ${titleWord(w.toLowerCase())}`).join("")}${longContext}`;
    return id;
}
export function harnessName(harness: string | null | undefined): string | null {
    const h = clean(harness);
    return h ? HARNESS_NAMES[h.toLowerCase()] ?? h : null;
}
export interface ModelSummary {
    provider: Provider | null;
    lines: {
        label: string;
        value: string;
    }[];
    text: string;
}
export function modelSummary(agent: ModelFacts): ModelSummary {
    const harness = clean(agent.session_harness) ?? clean(agent.harness);
    const model = clean(agent.model);
    const provider = modelProvider(harness, model);
    const name = modelName(model);
    const effort = clean(agent.effort)?.toLowerCase() ?? null;
    const lines = [
        { label: "Model", value: name ? `${name}${agent.model_source === "launch" ? ", as launched" : ""}` : "unknown" },
        { label: "Effort", value: effort ? `${effort}${agent.effort_source === "launch" ? ", as launched" : ""}` : "unknown" },
        { label: "Harness", value: harnessName(harness) ?? "unknown" },
    ];
    const text = [provider ? PROVIDER_LABEL[provider] : null, ...lines.map(line => `${line.label}: ${line.value}`)].filter(Boolean).join(", ");
    return { provider, lines, text };
}
export function headerModelLabel(agent: ModelFacts): {
    model: string;
    effort: string | null;
    text: string;
    title: string;
} | null {
    const name = modelName(agent.model);
    if (!name)
        return null;
    const effort = clean(agent.effort)?.toLowerCase() ?? null;
    const tier = effort ? ` ${titleWord(effort)}` : null;
    const short = name.replace(/^Claude (?=(?:Opus|Sonnet|Haiku|Fable) )/, "").replace(/ \S+$/, last => last === tier ? "" : last);
    const text = effort ? `${short} · ${effort}` : short;
    const title = [
        `Model: ${name}${agent.model_source === "launch" ? ", as launched" : ""}`,
        effort ? `Effort: ${effort}${agent.effort_source === "launch" ? ", as launched" : ""}` : null,
    ].filter(Boolean).join(" · ");
    return { model: short, effort, text, title };
}
