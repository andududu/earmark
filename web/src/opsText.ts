export function modelLabel(model: string): string {
    const context = /\[(\d+)([km])\]$/i.exec(model);
    const parts = model.replace(/\[[^\]]*\]$/, "").split(/[-_\s]+/).filter(Boolean);
    const words: string[] = [];
    for (const part of parts) {
        if (/^\d+(\.\d+)*$/.test(part) && words.length && /^\d+(\.\d+)*$/.test(words[words.length - 1]))
            words[words.length - 1] += `.${part}`;
        else
            words.push(/^(gpt|ai|llm)$/i.test(part) ? part.toUpperCase() : /^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1));
    }
    return words.join(" ") + (context ? ` (${context[1]}${context[2].toUpperCase()} context)` : "");
}
export const modelPhrase = (model: string, effort?: string | null) => `${modelLabel(model)}${effort ? `, ${effort} effort` : ""}`;
export function personLabel(handle: string, names: ReadonlyMap<string, string> = new Map()): string {
    if (handle === "human" || handle === "owner")
        return "Owner";
    return names.get(handle) ?? handle;
}
export function requesterLabel(actor: string, residentName = "Resident"): string {
    if (actor === "schedule")
        return "scheduled";
    if (actor === "owner" || actor.startsWith("user:"))
        return "by Owner";
    if (actor.startsWith("resident:"))
        return `by ${residentName}`;
    const machine = /^machine:(.+)$/.exec(actor);
    if (machine)
        return `from ${machine[1]}`;
    return actor.replace(/[_-]+/g, " ");
}
const TASK_KIND: Record<string, string> = { check: "Health check", update: "Update", restart: "Restart", job: "Job run", "harness-update": "Harness update" };
export const taskKindLabel = (kind: string) => TASK_KIND[kind] ?? kind.replace(/[_-]+/g, " ").replace(/^./, c => c.toUpperCase());
