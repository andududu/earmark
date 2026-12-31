const strip = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
const TITLE = /^Autocompact now defaults to (\S+) tokens$/;
const BODY = /^Auto will now compact near (\S+) tokens instead of 1M\. .* \/autocompact\.$/;
const OPTIONS = [/^Apply \(all models\)$/, /^Apply \(\S.{0,60} only\)$/, /^Keep (?:current settings|\S+)$/];
const WAITING = /^(?:Waiting in the prompt|Sends when this closes): /;
const FOOTER = /^(?:Enter to confirm|↑\/↓ to choose) · Esc to close(?: · Closes in \d+s)?$/;
const AGENT_ROW = /^[⏺◯] \S/;
export type KeepDialog = {
    size: string;
    keepLabel: string;
    selected: number;
    waiting: boolean;
    shape: string;
};
export function autocompactDefaultDialog(screen: string): KeepDialog | null {
    const rows = strip(screen).split("\n").map(r => r.trim()).filter(Boolean).slice(-30);
    let f = -1;
    for (let i = rows.length - 1; i >= 0; i--)
        if (FOOTER.test(rows[i])) {
            f = i;
            break;
        }
    if (f < 0 || rows.filter(r => FOOTER.test(r)).length !== 1)
        return null;
    const below = rows.slice(f + 1);
    if (below.length > 8 || !below.every(r => AGENT_ROW.test(r)))
        return null;
    let o = f - 3;
    const waiting = f >= 1 && WAITING.test(rows[f - 1]);
    if (waiting)
        o--;
    if (o < 2)
        return null;
    const opts = rows.slice(o, o + 3);
    const marked = opts.map(r => r.startsWith("❯ "));
    if (marked.filter(Boolean).length !== 1)
        return null;
    const plain = opts.map(r => r.replace(/^❯ /, ""));
    if (!plain.every((r, i) => OPTIONS[i].test(r)))
        return null;
    let t = -1;
    for (let i = o - 1; i >= 0 && o - i <= 6; i--)
        if (TITLE.test(rows[i])) {
            t = i;
            break;
        }
    if (t < 0 || rows.filter(r => TITLE.test(r)).length !== 1)
        return null;
    const size = TITLE.exec(rows[t])![1];
    const body = BODY.exec(rows.slice(t + 1, o).join(" "));
    if (!body || body[1] !== size)
        return null;
    const shape = [...rows.slice(t, o + 3), rows[f].replace(/ · Closes in \d+s$/, "")].join("\n");
    return { size, keepLabel: plain[2], selected: marked.indexOf(true), waiting, shape };
}
export type KeepIo = {
    read: () => string | Promise<string>;
    key: (name: "Down" | "Enter") => void;
    sleep: (ms: number) => Promise<void>;
    same?: () => boolean;
};
export type KeepOutcome = "kept" | "persisted" | "skipped";
export async function answerKeep(io: KeepIo, shown: string, stepMs = 300, settleMs = 1000): Promise<{
    outcome: KeepOutcome;
    reason: string;
}> {
    const first = autocompactDefaultDialog(shown);
    if (!first)
        return { outcome: "skipped", reason: "not the autocompact-default question" };
    if (first.waiting && first.selected === 2)
        return { outcome: "skipped", reason: "Keep already selected with text waiting in the prompt" };
    let at = first;
    const same = () => io.same?.() ?? true;
    for (let moves = 0; at.selected < 2; moves++) {
        if (moves >= 2 || !same())
            return { outcome: "skipped", reason: moves >= 2 ? "selection did not reach Keep" : "the pane changed" };
        const before = autocompactDefaultDialog(await io.read());
        if (!before || before.shape !== at.shape)
            return { outcome: "skipped", reason: "the dialog changed before Down" };
        io.key("Down");
        await io.sleep(stepMs);
        const moved = autocompactDefaultDialog(await io.read());
        if (!moved || moved.selected !== at.selected + 1 || moved.keepLabel !== at.keepLabel || moved.size !== at.size)
            return { outcome: "skipped", reason: "the selection did not move one row down to the next option" };
        at = moved;
    }
    const check = autocompactDefaultDialog(await io.read());
    if (!same() || !check || check.shape !== at.shape || check.selected !== 2)
        return { outcome: "skipped", reason: "Keep was not steadily selected" };
    io.key("Enter");
    await io.sleep(settleMs);
    return autocompactDefaultDialog(await io.read()) ? { outcome: "persisted", reason: "the question was still showing after Enter" } : { outcome: "kept", reason: `answered ${at.keepLabel}` };
}
