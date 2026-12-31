export type BacklogRow = {
    n: string;
    item: string;
    status: "open" | "in progress";
    evidence: string;
};
const clean = (s: string, max: number) => s.replace(/\\\|/g, "|").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map(c => c.trim());
export function nextBacklogRows(markdown: string, limit = 3): BacklogRow[] {
    const open: BacklogRow[] = [], resumable: BacklogRow[] = [];
    let cols: {
        item: number;
        status: number;
        n: number;
        evidence: number;
    } | null = null;
    for (const line of markdown.split("\n")) {
        if (!line.trim().startsWith("|")) {
            if (cols)
                break;
            continue;
        }
        const c = cells(line);
        if (!cols) {
            const lower = c.map(x => x.toLowerCase()), item = lower.findIndex(x => x === "item" || x === "task"), status = lower.indexOf("status");
            if (item >= 0 && status >= 0)
                cols = { item, status, n: lower.findIndex(x => x === "#" || x === "n" || x === "id"), evidence: lower.findIndex(x => x.startsWith("pr") || x === "evidence" || x === "notes") };
            continue;
        }
        if (c.every(x => /^:?-{2,}:?$/.test(x)))
            continue;
        const status = clean(c[cols.status] ?? "", 40).toLowerCase();
        const item = clean(c[cols.item] ?? "", 200);
        if (!item || (status !== "open" && status !== "in progress"))
            continue;
        (status === "open" ? open : resumable).push({ n: cols.n >= 0 ? clean(c[cols.n] ?? "", 12) : "", item, status, evidence: cols.evidence >= 0 ? clean(c[cols.evidence] ?? "", 200) : "" });
    }
    return [...open, ...resumable].slice(0, Math.max(1, Math.min(10, limit)));
}
