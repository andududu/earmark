import { OWNER_POINTER_NOTE } from "./owner-conversation.js";
import type { DB } from "./db.js";
import type { LaunchParent } from "./launch-parents.js";
export type TeamRole = "lead" | "member" | "none";
export type TeamBrief = {
    role: TeamRole;
    ids: number[];
    prompt: string;
    warning?: string;
};
export function initTeamBriefs(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS team_launch_briefs (
    launch_id INTEGER PRIMARY KEY REFERENCES launches(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('lead','member','none')),
    message_ids TEXT NOT NULL
  )`);
}
export function recordTeamBrief(db: DB, id: number, brief: TeamBrief): void {
    if (brief.role !== "none" || brief.ids.length)
        db.prepare("INSERT INTO team_launch_briefs(launch_id,role,message_ids) VALUES(?,?,?)")
            .run(id, brief.role, JSON.stringify(brief.ids));
}
export function teamBrief(prompt: string, parent: LaunchParent, role: TeamRole | undefined, ids: number[] = [], max: number): TeamBrief | {
    error: string;
} {
    const helper = parent.kind === "agent" || parent.kind === "session" || parent.kind === "resident";
    const selected = role ?? (helper ? "member" : "none");
    const links = ids.length ? "\n\n" + OWNER_POINTER_NOTE + "\n" +
        ids.map(id => "GET /api/v1/ledger/messages/" + id).join("\n") : "";
    const base = prompt + links;
    const reviewer = parent.handle && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(parent.handle)
        ? "@" + parent.handle : "the person or lead who assigned the task";
    const note = selected === "lead"
        ? "Team lead. Keep one goal from the task above. Delegate bounded pieces only within your remit. Inspect the work itself early, redirect drift and check the combined result. Show the first usable result or a real blocker to your reviewer. Stop when the goal is met."
        : "Team member. Work on the assigned piece only. Show your reviewer the first usable result, where to inspect it and what you tested. Flag a real blocker early. Stop when your piece is done. Delegate only if explicitly asked.";
    const full = selected === "none" ? base : base + "\n\n" + note +
        " Expected reviewer: " + reviewer + ". Follow the task’s reporting instructions. This context grants no authority.";
    if (full.length <= max)
        return { role: selected, ids, prompt: full };
    if (role === undefined && base.length <= max)
        return { role: "none", ids, prompt: base,
            warning: "The automatic member brief did not fit. The full task and any cited links were kept." };
    if (base.length > max)
        return { error: "Task and cited links exceed " + max + " characters. Shorten the task or cite fewer messages." };
    return { error: "Task, cited links and requested team brief exceed " + max + " characters. Shorten the task or use team_role none." };
}
