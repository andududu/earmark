const NUMBER: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fourteen: 14, thirty: 30 };
export function plainWords(text: string): string {
    const words = text.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}
const fromMinutes = (minutes: number): string => minutes % 10080 === 0 ? (minutes === 10080 ? "Weekly" : `${minutes / 10080}-week window`)
    : minutes % 1440 === 0 ? (minutes === 1440 ? "Daily" : `${minutes / 1440}-day window`)
        : minutes % 60 === 0 ? `${minutes / 60}-hour window`
            : `${minutes}-minute window`;
function fromKey(key: string): string | null {
    const k = key.trim().toLowerCase();
    if (k === "weekly" || k === "week")
        return "Weekly";
    if (k === "daily" || k === "day")
        return "Daily";
    const m = /^(\d+|[a-z]+)[_ -]?(minute|hour|day|week)s?(?:[_ -](.+))?$/.exec(k);
    if (!m)
        return null;
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER[m[1]];
    if (!n)
        return null;
    const base = fromMinutes(n * { minute: 1, hour: 60, day: 1440, week: 10080 }[m[2] as "minute" | "hour" | "day" | "week"]);
    return m[3] ? `${base} (${plainWords(m[3])})` : base;
}
export function windowMinutes(window: {
    bucket_id: string;
    label: string | null;
    window_minutes: number | null;
}): number | null {
    if (window.window_minutes)
        return window.window_minutes;
    for (const key of [window.label, window.bucket_id]) {
        const m = key ? /^(\d+|[a-z]+)[_ -]?(minute|hour|day|week)s?(?:[_ -].+)?$/.exec(key.trim().toLowerCase()) : null;
        const n = m ? (/^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER[m[1]]) : 0;
        if (m && n)
            return n * { minute: 1, hour: 60, day: 1440, week: 10080 }[m[2] as 'minute' | 'hour' | 'day' | 'week'];
        const k = key?.trim().toLowerCase();
        if (k === 'weekly' || k === 'week')
            return 10080;
        if (k === 'daily' || k === 'day')
            return 1440;
    }
    return null;
}
export function windowLabel(window: {
    bucket_id: string;
    label: string | null;
    window_minutes: number | null;
}): string {
    for (const key of [window.label, window.bucket_id]) {
        const named = key ? fromKey(key) : null;
        if (named)
            return named;
    }
    if (window.window_minutes)
        return fromMinutes(window.window_minutes);
    return plainWords(window.label ?? window.bucket_id);
}
export function since(iso: string, now: number): string | null {
    const at = Date.parse(iso);
    if (Number.isNaN(at))
        return null;
    const minutes = Math.floor((now - at) / 60000);
    if (minutes < 1)
        return "just now";
    const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60), m = minutes % 60;
    if (d > 0)
        return `${d}d ${h}h ago`;
    if (h > 0)
        return `${h}h ${m}m ago`;
    return `${m}m ago`;
}
export function countdown(iso: string, now: number): string | null {
    const at = Date.parse(iso);
    if (Number.isNaN(at))
        return null;
    const minutes = Math.floor((at - now) / 60000);
    if (minutes <= 0)
        return "now";
    const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60), m = minutes % 60;
    if (d > 0)
        return `in ${d}d ${h}h`;
    if (h > 0)
        return `in ${h}h ${m}m`;
    return `in ${m}m`;
}
