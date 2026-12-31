const OPEN = /^\s*(`{3,}|~{3,})/;
const ITEM = /^\s*([-*+]|\d+\.) /;
const ROW = /^\s*\|/;
export function guideMarkdown(text: string, verbatim?: string | null): string {
    const own = verbatim?.trim();
    const heading = /\n## (?:Owner's|Shared) guidance[^\n]*\n/.exec(text);
    let start = heading ? heading.index + heading[0].length : -1;
    const byline = start < 0 ? null : /^(?:Maintained by the resident agent for every agent\.)[^\n]*\n/.exec(text.slice(start));
    if (byline)
        start += byline[0].length;
    const at = own && start >= 0 && text.startsWith(own, start) ? start : -1;
    if (own && at >= 0)
        return `${lines(text.slice(0, at)).trimEnd()}\n\n${own}\n\n${lines(text.slice(at + own.length)).trimStart()}`;
    return lines(text);
}
function lines(text: string): string {
    const out: string[] = [];
    let code = false, fence: {
        char: string;
        length: number;
    } | null = null;
    const last = () => out[out.length - 1] ?? "";
    for (const line of text.split("\n")) {
        if (fence) {
            out.push(line);
            const close = new RegExp(`^\\s*(\\${fence.char}{${fence.length},})\\s*$`).exec(line);
            if (close) {
                fence = null;
                out.push("");
            }
            continue;
        }
        const open = OPEN.exec(line);
        if (open) {
            if (code) {
                out.push("```", "");
                code = false;
            }
            if (last() !== "")
                out.push("");
            out.push(line);
            fence = { char: open[1][0], length: open[1].length };
            continue;
        }
        const row = ROW.test(line), item = ITEM.test(line);
        const command = /^ {2,}\S/.test(line) && !item && !row;
        if (command) {
            if (!code) {
                out.push("", "```");
                code = true;
            }
            out.push(line.replace(/^ {2}/, ""));
            continue;
        }
        if (code) {
            out.push("```", "");
            code = false;
        }
        if (!line.trim()) {
            out.push("");
            continue;
        }
        if (row && last() !== "" && !ROW.test(last()))
            out.push("");
        if (!item && !row && last() !== "" && (ITEM.test(last()) || ROW.test(last())))
            out.push("");
        out.push(line);
        if (!item && !row)
            out.push("");
    }
    if (code)
        out.push("```");
    return out.join("\n");
}
