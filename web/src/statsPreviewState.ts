import type { StatsReport } from "./api";
const MINUTE = 60000, DAY = 24 * 60 * MINUTE;
const localDay = (at: number, tz: number) => Math.floor((at + tz * MINUTE) / DAY);
export function validStatsPreview(report: StatsReport | undefined, range: string, tz: number, now: number): report is StatsReport {
    if (!report || report.tz !== tz || (report.hours ? `${report.hours}h` : String(report.days)) !== range)
        return false;
    const at = Date.parse(report.generated_at);
    return Number.isFinite(at) && now < statsPreviewExpiry(report) && localDay(now, tz) === localDay(at, tz);
}
export function statsPreviewExpiry(report: StatsReport): number {
    const at = Date.parse(report.generated_at);
    const checked = Date.parse(report.validated_at ?? report.generated_at);
    return Math.min(checked + 15 * MINUTE, (localDay(at, report.tz) + 1) * DAY - report.tz * MINUTE);
}
export function statsTransportFailure(error: unknown): boolean {
    return error instanceof TypeError || (typeof error === "object" && error !== null && (error as {
        name?: unknown;
    }).name === "AbortError");
}
