export type RestartHold = {
    reason: string;
    since?: number;
    count?: number;
    oldest_id?: number | null;
    missing?: string[];
};
export type ClaudeImage = {
    version: string;
    sha: string;
};
export type RestartReadBack = {
    idle_held_by: RestartHold | null;
    update_held_by: RestartHold | null;
    running: ClaudeImage | null;
    installed: ClaudeImage | null;
    images_at: number | null;
    update_state: "held" | "restarting" | "done" | null;
    last_restart: {
        at: number;
        kind: "idle" | "update";
        reason: string;
    } | null;
};
export function holdText(h: RestartHold): string {
    switch (h.reason) {
        case "not_idle": return "Waiting: Resident isn't idle over an empty composer.";
        case "transcript_quiet": return "Waiting: Resident's transcript hasn't been quiet for 2 minutes.";
        case "unsettled_pending": {
            const n = h.count ?? 0;
            return `Waiting: ${n} ${n === 1 ? "request" : "requests"} still need Resident${h.oldest_id ? ` (oldest #${h.oldest_id})` : ""}.`;
        }
        case "background": return "Waiting: background work is running in Resident's terminal.";
        case "action_spacing": return "Waiting: another recovery step ran in the last 10 minutes.";
        case "update_in_progress": return "Waiting: an update restart is under way.";
        case "not_qualified": return h.missing?.length
            ? `Held: the new version has no passed check for the ${h.missing.join(" and ")} switch${h.missing.length > 1 ? "es" : ""}.`
            : "Held: no wake or steer switch is on, so the new version can't be checked.";
        default: return `Waiting: ${h.reason.replace(/_/g, " ")}`;
    }
}
const image = (i: ClaudeImage) => `${i.version} (${i.sha.slice(0, 8)})`;
export function imagesText(running: ClaudeImage | null, installed: ClaudeImage | null): string | null {
    if (!running && !installed)
        return null;
    if (running && installed && running.sha === installed.sha)
        return `Running ${image(running)}, the installed version.`;
    return [running ? `Running ${image(running)}` : "Running version unknown", installed ? `installed ${image(installed)}` : "installed version unknown"].join("; ") + ".";
}
export function lastRestartText(r: RestartReadBack["last_restart"]): string | null {
    if (!r || !Number.isFinite(r.at))
        return null;
    const when = new Date(r.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    return `Last restart: ${r.kind === "idle" ? "planned" : "Claude update"}, ${when}.`;
}
