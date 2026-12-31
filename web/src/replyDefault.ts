export const REPLY_DEFAULT_MS = 30 * 60000;
type Row = {
    id: string;
    role: string;
    at?: string | null;
    replyTo?: number;
};
const recent = (row: Row | undefined, now: number) => {
    const at = row?.at ? Date.parse(row.at) : NaN;
    return Number.isFinite(at) && now - at < REPLY_DEFAULT_MS;
};
export function chatReplyTo(rows: readonly Row[], pending: readonly Row[], now: number, chosen?: number, followOwn = false): number | undefined {
    if (chosen && chosen > 0)
        return chosen;
    if (pending.length) {
        const newest = pending[pending.length - 1];
        return newest.replyTo && newest.replyTo > 0 && recent(newest, now) ? newest.replyTo : undefined;
    }
    if (followOwn) {
        const mail = [...rows].reverse().find(row => /^mail-\d+$/.test(row.id));
        if (mail && mail.role === "user" && recent(mail, now))
            return Number(mail.id.slice(5));
    }
    const last = rows[rows.length - 1];
    if (!last || !/^mail-\d+$/.test(last.id) || !recent(last, now))
        return undefined;
    const id = Number(last.id.slice(5));
    return last.role === "assistant" || last.role === "user" ? id : undefined;
}
