import type { OwnerWake } from "./api";
export type WakeTone = "waiting" | "delivered" | "failed";
export type WakeLine = {
    text: string;
    title: string;
    tone: WakeTone;
};
export const WAITING_REASONS: Record<string, (name: string) => {
    text: string;
    title: string;
}> = {
    queued: name => ({ text: `Queued for ${name}`, title: `Waiting for ${name}'s device to pick it up.` }),
    checking: name => ({ text: `Queued for ${name}`, title: `${name}'s device is checking the pane.` }),
    changed: name => ({ text: `Waiting — ${name} is busy`, title: `${name}'s screen changed just as it was about to go in, so nothing was typed. It goes in when the pane is idle.` }),
    busy: name => ({ text: `Waiting — ${name} is busy`, title: `${name}'s pane is working (a turn or something it started is still running). It goes in when the pane is idle.` }),
    scrolling: name => ({ text: `Waiting — somebody is scrolling`, title: `Somebody is reading ${name}'s scrollback. Earmark leaves it open and waits.` }),
    stalled: name => ({ text: `Waiting — ${name}'s pane looks stuck`, title: `The pane reads busy but the conversation has been quiet for a long time.` }),
    draft_held: name => ({ text: `Waiting — unsent text in ${name}'s composer`, title: `Earmark doesn't type over a draft. It goes in once the composer is clear.` }),
    cooldown: name => ({ text: `Waiting — ${name} was just woken`, title: `One wake a minute per session; this one follows shortly.` }),
    no_session: name => ({ text: `Queued — ${name} is offline`, title: `${name} has no live session. It is delivered when the session is back.` }),
    quiet_lock: name => ({ text: `Waiting — a device lock is held`, title: `${name}'s follow-up waits while a device lock is held; it resumes when the lock is released.` }),
    provider_limit: name => ({ text: `Waiting — ${name} hit a usage limit`, title: `The model provider's limit is in force; it goes in when the limit lifts.` }),
    ambiguous: name => ({ text: `Waiting — can't tell which pane is ${name}`, title: `More than one pane claims this session.` }),
    check_failed: name => ({ text: `Waiting — couldn't check ${name}'s pane`, title: `The device could not read the pane; it tries again.` }),
};
const FAILED: Record<string, string> = {
    expired: "Not delivered — the wake expired",
    changed: "Not delivered — the session changed",
    identity_changed: "Not delivered — the session changed",
    unconfirmed: "Delivery unconfirmed",
};
export function waited(fromIso: string, now: number): string {
    const minutes = Math.floor(Math.max(0, now - Date.parse(fromIso)) / 60000);
    if (minutes < 1)
        return "just now";
    if (minutes < 60)
        return `${minutes} min`;
    const hours = Math.floor(minutes / 60), rest = minutes % 60;
    return rest ? `${hours} h ${rest} min` : `${hours} h`;
}
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const UNCONFIRMED_WATCH_MS = 30 * 60000;
export const wakeOpen = (wake: OwnerWake, now = Date.now()) => !wake.read && (wake.status === "pending" || wake.status === "attempting"
    || (wake.status === "unconfirmed" && now - Date.parse(wake.updated_at) < UNCONFIRMED_WATCH_MS));
export function wakesByMessage(wakes: OwnerWake[]): Map<number, OwnerWake> {
    const out = new Map<number, OwnerWake>();
    for (const wake of wakes) {
        const seen = out.get(wake.message_id);
        if (!seen)
            out.set(wake.message_id, wake);
        else if (!seen.read && (wake.read || wake.status === "already_read"))
            out.set(wake.message_id, { ...seen, read: true });
    }
    return out;
}
export function wakeLine(wake: OwnerWake | undefined, name: string, now = Date.now()): WakeLine | null {
    if (!wake)
        return null;
    if (wake.read || wake.status === "already_read")
        return { text: "Read", title: `${name} has taken it from the inbox.`, tone: "delivered" };
    if (wake.status === "submitted")
        return { text: "Delivered", title: `Earmark put it in front of ${name}${wake.attempted_at ? ` at ${clock(wake.attempted_at)}` : ""}. Not read yet.`, tone: "delivered" };
    if (wake.status === "attempting")
        return { text: `Delivering to ${name}…`, title: `${name}'s device is putting it in the pane now.`, tone: "waiting" };
    if (wake.status === "pending") {
        const reason = WAITING_REASONS[wake.reason] ?? WAITING_REASONS.queued;
        const line = reason(name);
        return { text: `${line.text} · ${waited(wake.created_at, now)}`, title: `${line.title} Sent ${clock(wake.created_at)}.`, tone: "waiting" };
    }
    if (wake.status === "unconfirmed")
        return { text: FAILED.unconfirmed, title: `The device tried at ${clock(wake.updated_at)} and could not confirm it went in.`, tone: "failed" };
    if (wake.status === "unavailable")
        return { text: FAILED[wake.reason] ?? "Not delivered", title: `${name} could not be woken for it. It stays in the inbox.`, tone: "failed" };
    return null;
}
export function awaitingRows<T extends {
    id: string;
    role: string;
    platform?: string;
}>(rows: T[]): T[] {
    const out: T[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (row.role === "assistant")
            break;
        if (row.role === "user" && row.id.startsWith("mail-") && !row.platform)
            out.push(row);
    }
    return out;
}
export function wakeLines<T extends {
    id: string;
    role: string;
    platform?: string;
}>(rows: T[], wakes: OwnerWake[], name: string, now = Date.now()): Map<string, WakeLine> {
    const lines = new Map<string, WakeLine>();
    if (!wakes.length)
        return lines;
    const byMessage = wakesByMessage(wakes);
    for (const row of awaitingRows(rows)) {
        const line = wakeLine(byMessage.get(Number(row.id.slice(5)) || 0), name, now);
        if (line)
            lines.set(row.id, line);
    }
    return lines;
}
