import type { DB } from "./db.js";
import { deviceStatuses, type DeviceStatus } from "./subscription-usage.js";
import { CLAUDE_LAUNCH_MODEL, CLAUDE_WORK_EFFORT, CLAUDE_WORK_FABLE } from "./launch-defaults.js";
import { modelFamily } from "./harness-versions.js";
const WEEK_MS = 7 * 24 * 3600000;
export type ClaudeWorkChoice = {
    model: string;
    effort: string;
    reason: string;
    used_percent: number | null;
    elapsed_percent: number | null;
};
export function weekPace(d: DeviceStatus | undefined, now: number, isWeek: (w: {
    bucket_id: string;
    window_minutes: number | null;
}) => boolean, staleOk = false): {
    used: number;
    elapsed: number;
    stale?: true;
} | {
    unknown: string;
} {
    if (!d)
        return { unknown: "no_usage_report" };
    if (d.account.auth_mode !== "subscription")
        return { unknown: `auth_${d.account.auth_mode}` };
    const week = d.windows.find(isWeek);
    if (!week || week.used_percent === null)
        return { unknown: "no_weekly_figure" };
    if (week.stale && !staleOk)
        return { unknown: "stale_weekly_figure" };
    const reset = week.resets_at ? Date.parse(week.resets_at) : NaN;
    if (!Number.isFinite(reset) || reset <= now)
        return { unknown: "no_weekly_reset" };
    const minutes = week.window_minutes && week.window_minutes > 0 ? week.window_minutes * 60000 : WEEK_MS;
    const elapsed = Math.min(100, Math.max(0, 100 * (1 - (reset - now) / minutes)));
    return week.stale ? { used: week.used_percent, elapsed, stale: true } : { used: week.used_percent, elapsed };
}
export function claudeWeekPace(d: DeviceStatus | undefined, now: number): {
    used: number;
    elapsed: number;
    fableSpent: boolean;
    stale?: true;
} | {
    unknown: string;
} {
    const pace = weekPace(d, now, w => w.bucket_id === "seven_day", true);
    if ("unknown" in pace)
        return pace;
    const fableSpent = d!.model_windows.some(w => /fable/i.test(`${w.bucket_id} ${w.label ?? ""}`) && w.state === "exhausted");
    return { ...pace, fableSpent };
}
export function chooseClaudeWorkModel(db: DB, machine: string, otherwise: string, now = Date.now(), statuses: (db: DB, now: number) => DeviceStatus[] = deviceStatuses): ClaudeWorkChoice {
    let pace: ReturnType<typeof claudeWeekPace>;
    try {
        const d = statuses(db, now).find(s => s.provider === "claude" && s.machine.toLowerCase() === machine.toLowerCase());
        pace = claudeWeekPace(d, now);
    }
    catch {
        pace = { unknown: "usage_unreadable" };
    }
    const base = { effort: CLAUDE_WORK_EFFORT };
    if (modelFamily(otherwise) === "fable")
        otherwise = CLAUDE_LAUNCH_MODEL;
    if ("unknown" in pace)
        return { ...base, model: otherwise, reason: `unknown:${pace.unknown}`, used_percent: null, elapsed_percent: null };
    const figures = { used_percent: pace.used, elapsed_percent: Math.round(pace.elapsed) };
    if (pace.fableSpent)
        return { ...base, model: otherwise, reason: "fable_spent", ...figures };
    return pace.used < pace.elapsed
        ? { ...base, model: CLAUDE_WORK_FABLE, reason: pace.stale ? "under_pace_stale" : "under_pace", ...figures }
        : { ...base, model: otherwise, reason: "over_pace", ...figures };
}
export function fableSpentFallback(db: DB, machine: string, model: string | null, otherwise: string, now = Date.now(), statuses: (db: DB, now: number) => DeviceStatus[] = deviceStatuses): {
    model: string;
    until: string | null;
} | null {
    if (!model || modelFamily(model) !== "fable")
        return null;
    let d: DeviceStatus | undefined;
    try {
        d = statuses(db, now).find(s => s.provider === "claude" && s.machine.toLowerCase() === machine.toLowerCase());
    }
    catch {
        return null;
    }
    const spent = d?.model_windows.find(w => /fable/i.test(`${w.bucket_id} ${w.label ?? ""}`) && w.state === "exhausted");
    if (!spent)
        return null;
    return { model: modelFamily(otherwise) === "fable" ? CLAUDE_LAUNCH_MODEL : otherwise, until: spent.resets_at ?? null };
}
