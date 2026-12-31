export interface TimedWord {
    text: string;
    start: number;
    end: number;
    type: string;
}
const norm = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const ECHO_LAG_S = 0.6, LEAD_S = 0.08;
const SHORT_WINDOW_S = 0.25, SHORT_ALONE_S = 0.6;
const RUN_WORDS = 3, PAUSE_S = 1.2;
export function withoutEcho<W extends TimedWord>(me: W[], others: readonly TimedWord[]): {
    words: W[];
    dropped: number;
} {
    const mine = me.map((w, at) => ({ w, at, key: w.type === "word" ? norm(w.text) : "" })).filter(x => x.key);
    const theirs = others.filter(w => w.type === "word").map(w => ({ w, key: norm(w.text) })).filter(x => x.key);
    if (!mine.length || !theirs.length)
        return { words: me, dropped: 0 };
    const pair: number[] = [];
    let from = 0, last = -1;
    for (const m of mine) {
        while (from < theirs.length && theirs[from].w.start < m.w.start - ECHO_LAG_S)
            from++;
        let best = -1, gap = Infinity;
        for (let j = Math.max(from, last + 1); j < theirs.length && theirs[j].w.start <= m.w.start + LEAD_S; j++) {
            const d = Math.abs(theirs[j].w.start - m.w.start);
            if (theirs[j].key === m.key && d < gap) {
                best = j;
                gap = d;
            }
        }
        pair.push(best);
        if (best >= 0)
            last = best;
    }
    const drop = new Set<number>();
    for (let i = 0; i < mine.length; i++) {
        if (pair[i] < 0)
            continue;
        let end = i;
        while (end + 1 < mine.length && pair[end + 1] === pair[end] + 1 && mine[end + 1].w.start - mine[end].w.end <= PAUSE_S)
            end++;
        const run = Array.from({ length: end - i + 1 }, (_, k) => i + k);
        const alone = (i === 0 || mine[i].w.start - mine[i - 1].w.end >= SHORT_ALONE_S) && (end === mine.length - 1 || mine[end + 1].w.start - mine[end].w.end >= SHORT_ALONE_S);
        const tight = run.every(k => Math.abs(theirs[pair[k]].w.start - mine[k].w.start) <= SHORT_WINDOW_S);
        if (run.length >= RUN_WORDS || (alone && tight))
            for (const k of run)
                drop.add(mine[k].at);
        i = end;
    }
    return { words: drop.size ? me.filter((_, at) => !drop.has(at)) : me, dropped: drop.size };
}
const LIVE_PHRASE = 4, LIVE_WHOLE_LINE = 3;
export function withoutEchoText(line: string, call: string): string {
    const tokens = [...line.matchAll(/\S+/g)].map(m => ({ raw: m[0], key: norm(m[0]) }));
    const said = tokens.filter(t => t.key), heard = call.split(/\s+/).map(norm).filter(Boolean);
    const size = said.length < LIVE_PHRASE ? Math.max(LIVE_WHOLE_LINE, said.length) : LIVE_PHRASE;
    if (said.length < size || heard.length < size)
        return line;
    const phrases = new Set<string>();
    for (let i = 0; i + size <= heard.length; i++)
        phrases.add(heard.slice(i, i + size).join(" "));
    const echoed = new Set<{
        raw: string;
        key: string;
    }>();
    for (let i = 0; i + size <= said.length; i++)
        if (phrases.has(said.slice(i, i + size).map(t => t.key).join(" ")))
            for (const t of said.slice(i, i + size))
                echoed.add(t);
    if (!echoed.size)
        return line;
    return tokens.filter(t => t.key && !echoed.has(t)).map(t => t.raw).join(" ");
}
const LIVE_SLACK_MS = 3000;
export interface LiveLine {
    track: "me" | "others";
    start_ms: number;
    end_ms: number;
    text: string;
}
export function liveWithoutEcho<L extends LiveLine>(lines: L[]): L[] {
    const call = lines.filter(l => l.track === "others").sort((a, b) => a.start_ms - b.start_ms);
    if (!call.length)
        return lines;
    let from = 0;
    return lines.flatMap(l => {
        if (l.track !== "me")
            return [l];
        while (from < call.length && call[from].end_ms < l.start_ms - LIVE_SLACK_MS)
            from++;
        const near: string[] = [];
        for (let j = from; j < call.length && call[j].start_ms <= l.end_ms + LIVE_SLACK_MS; j++)
            if (call[j].end_ms >= l.start_ms - LIVE_SLACK_MS)
                near.push(call[j].text);
        const text = near.length ? withoutEchoText(l.text, near.join(" ")) : l.text;
        return text ? [text === l.text ? l : { ...l, text }] : [];
    });
}
