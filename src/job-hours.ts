import fs from "node:fs";
import path from "node:path";
export interface JobHours {
    start: string;
    end: string;
    zone: string;
    log: string | null;
}
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOG_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const minutes = (clock: string) => { const m = CLOCK.exec(clock)!; return Number(m[1]) * 60 + Number(m[2]); };
export function parseJobHours(input: unknown): JobHours | string {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !["start", "end", "zone", "log"].includes(k)))
        return "agent.hours: an object with start, end, zone and optionally log.";
    const v = input as Record<string, unknown>;
    if (typeof v.start !== "string" || !CLOCK.test(v.start) || typeof v.end !== "string" || !CLOCK.test(v.end))
        return 'agent.hours.start and end: "HH:MM", 24-hour.';
    if (v.start === v.end)
        return "agent.hours: start and end must differ.";
    if (typeof v.zone !== "string" || v.zone.length > 64)
        return "agent.hours.zone: an IANA time zone such as UTC.";
    try {
        new Intl.DateTimeFormat("en-GB", { timeZone: v.zone });
    }
    catch {
        return "agent.hours.zone: an IANA time zone such as UTC.";
    }
    let log: string | null = null;
    if (v.log !== undefined && v.log !== null) {
        if (typeof v.log !== "string" || v.log.length > 200 || !LOG_PATH.test(v.log) || v.log.split("/").some(part => part === "." || part === ".."))
            return "agent.hours.log: a file path inside the job's folder, such as runs.log.";
        log = v.log;
    }
    return { start: v.start, end: v.end, zone: v.zone, log };
}
function localParts(hours: JobHours, at: Date) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: hours.zone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(at).map(p => [p.type, p.value]));
    return parts as Record<string, string>;
}
export function withinHours(hours: JobHours, at = new Date()): boolean {
    const p = localParts(hours, at), now = Number(p.hour) * 60 + Number(p.minute), start = minutes(hours.start), end = minutes(hours.end);
    return start < end ? now >= start && now < end : now >= start || now < end;
}
export function hoursSkipLine(job: {
    name: string;
}, runId: number, slot: string | null, hours: JobHours, at = new Date()): string {
    const p = localParts(hours, at), place = hours.zone.split("/").pop()!.replace(/_/g, " ");
    return `${at.toISOString()} | device_job: ${job.name} run ${runId} | slot: ${slot ?? "-"} | status: skipped: night | ` +
        `${place}: ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName} | allowed_hours: ${hours.start}–${hours.end} ${place} | ` +
        `agent: not started (device runner) | no retry`;
}
export function recordHoursSkip(job: {
    name: string;
    agent: {
        cwd: string;
        hours?: JobHours | null;
    };
}, runId: number, slot: string | null, at = new Date()): {
    status: "succeeded";
    result: unknown;
    error?: string;
} {
    const hours = job.agent.hours!;
    const result: Record<string, unknown> = { skipped: "outside allowed hours", allowed_hours: `${hours.start}–${hours.end} ${hours.zone}`, agent: "not started" };
    if (hours.log)
        result.log = appendJobLog(job.agent.cwd, hours.log, hoursSkipLine(job, runId, slot, hours, at));
    return { status: "succeeded", result };
}
const logField = (text: string) => text.replace(/[\x00-\x1f\x7f|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
export function prelaunchSkipLine(job: {
    name: string;
}, runId: number, slot: string | null, reason: string | null, at = new Date()): string {
    return `${at.toISOString()} | device_job: ${job.name} run ${runId} | slot: ${slot ?? "-"} | status: skipped: prelaunch | ` +
        `reason: ${logField(reason ?? "") || "deferred"} | phone_inputs: 0 | agent: not started (device runner) | no retry`;
}
export function recordPrelaunchSkip(job: {
    name: string;
    agent: {
        cwd: string;
        hours?: JobHours | null;
    };
}, runId: number, slot: string | null, reason: string | null, at = new Date()): Record<string, unknown> | null {
    const file = job.agent.hours?.log;
    if (!file)
        return null;
    return appendJobLog(job.agent.cwd, file, prelaunchSkipLine(job, runId, slot, reason, at));
}
function appendJobLog(cwd: string, logPath: string, line: string): Record<string, unknown> {
    const folder = path.resolve(cwd), file = path.resolve(folder, logPath);
    const log: Record<string, unknown> = { file: logPath, appended: false, commit: null };
    try {
        if (!file.startsWith(folder + path.sep))
            throw new Error("the log file is outside the job's folder");
        const parent = fs.realpathSync(path.dirname(file)), root = fs.realpathSync(folder);
        if (parent !== root && !parent.startsWith(root + path.sep))
            throw new Error("the log file's folder leads outside the job's folder");
        try {
            const entry = fs.lstatSync(file);
            if (entry.isSymbolicLink())
                throw new Error("the log file is a link");
            if (!entry.isFile())
                throw new Error("the log file is not a regular file");
        }
        catch (error) {
            if ((error as {
                code?: string;
            }).code !== "ENOENT")
                throw error;
        }
        let fd: number;
        try {
            fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o644);
        }
        catch (error) {
            const code = (error as {
                code?: string;
            }).code;
            throw code === "ELOOP" ? new Error("the log file is a link") : code === "ENXIO" ? new Error("the log file is not a regular file") : error;
        }
        try {
            if (!fs.fstatSync(fd).isFile())
                throw new Error("the log file is not a regular file");
            const receipt = Buffer.from(line + "\n");
            if (fs.writeSync(fd, receipt) !== receipt.length)
                throw new Error("the receipt write was incomplete; review the log before retrying");
        }
        finally {
            fs.closeSync(fd);
        }
        log.appended = true;
    }
    catch (error) {
        log.error = (error as Error).message.slice(0, 200);
        return log;
    }
    return log;
}
