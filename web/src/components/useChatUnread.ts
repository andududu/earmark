import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { unreadCounts, type UnreadMail } from "../chatTree";
import useChatReadState from "./useChatReadState";
const START = "earmark.chat.unreadFrom.v1";
const PAGE = 100, MAX_PAGES = 5;
function storedStart(): number | null {
    try {
        const raw = localStorage.getItem(START);
        const value = raw === null ? NaN : Number(raw);
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
    }
    catch {
        return null;
    }
}
async function fetchRange(after: number, before: number | null): Promise<{
    rows: UnreadMail[];
    rest: Gap | null;
}> {
    const rows: UnreadMail[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
        const got = await api.ledgerMessages({ to: "human", view: "conversation", after: String(after), ...(before === null ? {} : { before: String(before) }) });
        rows.push(...got.map(({ id, from_handle }) => ({ id, from_handle })));
        if (got.length < PAGE)
            return { rows, rest: null };
        before = got[got.length - 1].id;
    }
    return { rows, rest: { after, before: before! } };
}
type Gap = {
    after: number;
    before: number;
};
export default function useChatUnread(live: boolean, revision: number | null, open: string | null): Map<string, number> {
    const { read, markRead } = useChatReadState();
    const [mail, setMail] = useState<UnreadMail[]>([]);
    const newest = useRef<number | null>(null), busy = useRef(false), again = useRef(false);
    const gaps = useRef<Gap[]>([]);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        if (!live)
            return;
        if (busy.current) {
            again.current = true;
            return;
        }
        busy.current = true;
        (async () => {
            let after = newest.current ?? storedStart();
            if (after === null) {
                const latest = await api.ledgerMessages({ to: "human", view: "conversation" });
                after = latest[0]?.id ?? 0;
                try {
                    localStorage.setItem(START, String(after));
                }
                catch { }
                newest.current = after;
                return;
            }
            const keep = (rows: UnreadMail[]) => { if (rows.length)
                setMail(old => { const seen = new Set(old.map(row => row.id)); return [...old, ...rows.filter(row => !seen.has(row.id))]; }); };
            const top = await fetchRange(after, null);
            keep(top.rows);
            newest.current = Math.max(after, ...top.rows.map(row => row.id));
            if (top.rest)
                gaps.current.unshift(top.rest);
            const gap = !top.rest ? gaps.current[0] : undefined;
            if (gap) {
                const older = await fetchRange(gap.after, gap.before);
                keep(older.rows);
                gaps.current.splice(gaps.current.indexOf(gap), 1, ...(older.rest ? [older.rest] : []));
            }
            if (gaps.current.length)
                again.current = true;
        })().catch(() => { }).finally(() => {
            busy.current = false;
            if (again.current) {
                again.current = false;
                setRetry(n => n + 1);
            }
        });
    }, [live, revision, retry]);
    useEffect(() => {
        if (!live)
            return;
        const timer = setInterval(() => setRetry(n => n + 1), 15000);
        return () => clearInterval(timer);
    }, [live]);
    useEffect(() => {
        if (!live || !open)
            return;
        const latest = Math.max(0, ...mail.filter(row => row.from_handle === open).map(row => row.id));
        markRead(`dm:${open}`, latest);
    }, [live, open, mail, markRead]);
    return useMemo(() => unreadCounts(mail, read, live ? open : null), [mail, read, live, open]);
}
