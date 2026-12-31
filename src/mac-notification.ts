import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type { Line } from "./doctor.js";
const script = `ObjC.import("CoreGraphics");
const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListExcludeDesktopElements | $.kCGWindowListOptionOnScreenOnly, 0));
if (!list || !Number.isSafeInteger(Number(list.count))) throw Error("Window list unavailable");
const found = [];
for (let i = 0; i < Number(list.count); ++i) {
  const row = list.objectAtIndex(i);
  if (ObjC.unwrap(row.objectForKey("kCGWindowOwnerName")) !== "UserNotificationCenter") continue;
  if (!(ObjC.unwrap(row.objectForKey("kCGWindowAlpha")) > 0)) continue;
  const b = row.objectForKey("kCGWindowBounds");
  found.push([ObjC.unwrap(row.objectForKey("kCGWindowOwnerPID")), ObjC.unwrap(row.objectForKey("kCGWindowNumber")),
    ObjC.unwrap(b.objectForKey("Width")), ObjC.unwrap(b.objectForKey("Height"))]);
}
JSON.stringify(found);`;
export const NOTIFICATION_POLL_MS = 20000;
const threshold = 60000;
export function notificationWindows(raw: string): string[] {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows))
        throw Error("window metadata unavailable");
    return [...new Set(rows.flatMap(row => {
            if (!Array.isArray(row) || row.length !== 4 || !row.every(v => Number.isFinite(v) && v > 0) ||
                !Number.isSafeInteger(row[0]) || !Number.isSafeInteger(row[1]))
                return [];
            return row[2] >= 120 && row[3] >= 60 ? [row[0] + "/" + row[1]] : [];
        }))];
}
export async function readNotifications(): Promise<string[]> {
    const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 3500, killSignal: "SIGKILL", maxBuffer: 16384, encoding: "utf8" });
    return notificationWindows(stdout);
}
export class NotificationWatch {
    private windows = new Map<string, {
        since: number;
        reportedAt: number | null;
    }>();
    private last = 0;
    private busy = false;
    private due(now: number, since: number) { return now - since >= threshold; }
    private fresh(now: number) { return now >= this.last && now - this.last <= NOTIFICATION_POLL_MS * 2; }
    async sample(read: () => Promise<string[]>, report: (fingerprint: string) => Promise<boolean>, clock = Date.now) {
        if (this.busy)
            return;
        this.busy = true;
        try {
            const ids = new Set(await read()), now = clock();
            if (!this.fresh(now))
                this.windows.clear();
            this.last = now;
            for (const id of this.windows.keys())
                if (!ids.has(id))
                    this.windows.delete(id);
            for (const id of ids) {
                const episode = this.windows.get(id) ?? { since: now, reportedAt: null };
                this.windows.set(id, episode);
                if (!this.due(now, episode.reportedAt ?? episode.since))
                    continue;
                const key = createHash("sha256").update(id).digest("hex");
                try {
                    if (await report(key))
                        episode.reportedAt = now;
                }
                catch { }
            }
        }
        catch {
            this.windows.clear();
        }
        finally {
            this.busy = false;
        }
    }
    async doctor(read = readNotifications, clock = Date.now): Promise<Line> {
        try {
            const ids = await read(), now = clock();
            if (!ids.length)
                return { state: "ok", text: "No visible macOS notification dialog detected." };
            if (this.fresh(now) && ids.some(id => {
                const seen = this.windows.get(id);
                return seen && this.due(now, seen.since);
            }))
                return { state: "warn", text: "A macOS window has been waiting for at least a minute. If work is stalled, ask Owner to check the Mac’s screen." };
            return { state: "info", text: "A macOS notification is visible. Its duration is unconfirmed. If work is stalled, ask Owner to check the Mac’s screen." };
        }
        catch {
            return { state: "info", text: "Could not read macOS window metadata. Check the Mac’s screen if work stalls." };
        }
    }
}
export const notificationWatch = new NotificationWatch();
export function watchNotifications(hub: string, token: string) {
    const poll = () => void notificationWatch.sample(readNotifications, async (fingerprint) => {
        const response = await fetch(hub + "/api/v1/ledger/mac-notification", {
            method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: JSON.stringify({ fingerprint }), signal: AbortSignal.timeout(5000), redirect: "error"
        });
        return response.ok;
    });
    poll();
    setInterval(poll, NOTIFICATION_POLL_MS).unref();
}
