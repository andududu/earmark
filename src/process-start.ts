import fs from "node:fs";
export type LinuxProcessStart = Readonly<{
    ticks: string;
    startedAt: number;
}>;
const USER_HZ = 100;
const RECORD_CLOCK_TOLERANCE_MS = 30000;
const normalized = (value: string) => value.trim().replace(/\s+/g, " ");
export function linuxProcessStart(pid: number, proc = "/proc"): LinuxProcessStart | undefined {
    if (!Number.isSafeInteger(pid) || pid < 1)
        return undefined;
    try {
        const stat = fs.readFileSync(`${proc}/${pid}/stat`, "utf8");
        const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        const btime = fs.readFileSync(`${proc}/stat`, "utf8").match(/^btime (\d+)$/m)?.[1];
        if (!ticks || !/^\d+$/.test(ticks) || !btime)
            return undefined;
        return Object.freeze({ ticks, startedAt: Number(btime) * 1000 + Number(ticks) * 1000 / USER_HZ });
    }
    catch {
        return undefined;
    }
}
export function claudeRecordStarted(state: any, lstart: string | undefined, linux: LinuxProcessStart | undefined): boolean {
    if (typeof state?.procStart !== "string")
        return false;
    const recorded = normalized(state.procStart);
    if (/^\d+$/.test(recorded))
        return Boolean(linux && recorded === linux.ticks && Number.isSafeInteger(state.startedAt) &&
            Math.abs(state.startedAt - linux.startedAt) <= RECORD_CLOCK_TOLERANCE_MS);
    return Boolean(recorded && lstart !== undefined && recorded === normalized(lstart));
}
