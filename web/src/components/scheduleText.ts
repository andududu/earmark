import type { Schedule } from "../opsApi";
const pad = (n: number) => String(n).padStart(2, "0");
export function scheduleText(s: Schedule): string {
    if (s.kind === "daily")
        return `Daily at ${pad(s.hour)}:${pad(s.minute)} (${s.timeZone})`;
    if (s.kind === "once")
        return `Once, ${new Date(s.at).toLocaleString()}`;
    const m = s.seconds / 60;
    return m < 60 ? `Every ${m} min` : m % 1440 === 0 ? `Every ${m / 1440} day${m === 1440 ? "" : "s"}` : `Every ${+(m / 60).toFixed(1)} h`;
}
