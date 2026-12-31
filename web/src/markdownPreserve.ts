import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkStringify, {
    bullet: "-", emphasis: "_", strong: "*", listItemIndent: "one", rule: "-", fences: true, incrementListMarker: true,
});
type Block = {
    norm: string;
    start: number;
    end: number;
};
type Node = {
    position?: {
        start: {
            offset?: number;
        };
        end: {
            offset?: number;
        };
    };
};
type Root = {
    type: "root";
    children: Node[];
};
function blocks(markdown: string): Block[] {
    const tree = processor.parse(markdown) as unknown as Root;
    return tree.children.flatMap((node: Node) => {
        const start = node.position?.start.offset, end = node.position?.end.offset;
        if (start === undefined || end === undefined)
            return [];
        const norm = processor.stringify({ type: "root", children: [node] } as never).trim();
        return [{ norm, start, end }];
    });
}
export function restoreWikiLinks(markdown: string): string {
    return markdown.replace(/\\\[\\\[([^\]\n]+?)\\?\]\\?\]/g, "[[$1]]");
}
function common(a: Block[], b: Block[]): Array<[
    number,
    number
]> {
    const n = a.length, m = b.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--)
            table[i][j] = a[i].norm === b[j].norm ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    const pairs: Array<[
        number,
        number
    ]> = [];
    for (let i = 0, j = 0; i < n && j < m;) {
        if (a[i].norm === b[j].norm) {
            pairs.push([i, j]);
            i++;
            j++;
        }
        else if (table[i + 1][j] >= table[i][j + 1])
            i++;
        else
            j++;
    }
    return pairs;
}
export function editableInPlace(original: string, baseline: string): boolean {
    return blocks(original).length === blocks(restoreWikiLinks(baseline)).length;
}
const bulletOf = (text: string) => /^[ \t]*([-*+])[ \t]/.exec(text)?.[1] ?? null;
const respell = (text: string, bullet: string) => text.replace(/^([ \t]*)[-*+]([ \t])/gm, `$1${bullet}$2`);
export function preserveSource(original: string, baseline: string, current: string): string {
    const now = restoreWikiLinks(current), start = restoreWikiLinks(baseline);
    if (now === start)
        return original;
    const source = blocks(original), base = blocks(start), after = blocks(now);
    if (source.length !== base.length)
        throw new Error("This page is not editable in place");
    const kept = new Map(common(base, after).map(([i, j]) => [j, i]));
    if (!after.length)
        return "";
    let out = "";
    const replaced = (j: number): number | null => {
        let a = j - 1;
        while (a >= 0 && !kept.has(a))
            a--;
        let b = j + 1;
        while (b < after.length && !kept.has(b))
            b++;
        const from = a < 0 ? -1 : kept.get(a)!, to = b >= after.length ? source.length : kept.get(b)!;
        return to - from === 2 && b - a === 2 ? from + 1 : null;
    };
    after.forEach((block, j) => {
        const i = kept.get(j);
        let text = i === undefined ? now.slice(block.start, block.end) : original.slice(source[i].start, source[i].end);
        if (i === undefined) {
            const was = replaced(j), mine = bulletOf(text), theirs = was === null ? null : bulletOf(original.slice(source[was].start, source[was].end));
            if (mine && theirs && mine !== theirs)
                text = respell(text, theirs);
        }
        if (j === 0)
            out += i === 0 || !original.slice(0, source[0].start).trim() ? original.slice(0, source[0].start) : now.slice(0, block.start);
        else {
            const previous = kept.get(j - 1);
            out += previous !== undefined && i !== undefined && i === previous + 1
                ? original.slice(source[previous].end, source[i].start)
                : now.slice(after[j - 1].end, block.start);
        }
        out += text;
    });
    const last = kept.get(after.length - 1);
    out += last === source.length - 1 ? original.slice(source[source.length - 1].end) : now.slice(after[after.length - 1].end);
    return out;
}
