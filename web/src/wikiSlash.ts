export type SlashBlock = "text" | "h1" | "h2" | "h3" | "bullet" | "numbered" | "todo" | "quote" | "code" | "table" | "divider";
export type SlashItem = {
    id: SlashBlock;
    label: string;
    hint: string;
    words: string[];
};
export const SLASH_ITEMS: readonly SlashItem[] = [
    { id: "text", label: "Text", hint: "Plain paragraph", words: ["text", "paragraph", "plain"] },
    { id: "h1", label: "Heading 1", hint: "Big section heading", words: ["heading", "h1", "title"] },
    { id: "h2", label: "Heading 2", hint: "Medium heading", words: ["heading", "h2", "subheading"] },
    { id: "h3", label: "Heading 3", hint: "Small heading", words: ["heading", "h3"] },
    { id: "bullet", label: "Bulleted list", hint: "A simple list", words: ["bullet", "list", "unordered", "ul"] },
    { id: "numbered", label: "Numbered list", hint: "A list with numbers", words: ["numbered", "ordered", "list", "ol"] },
    { id: "todo", label: "To-do list", hint: "Track tasks with checkboxes", words: ["todo", "to-do", "task", "checkbox", "check"] },
    { id: "quote", label: "Quote", hint: "Capture a quote", words: ["quote", "blockquote"] },
    { id: "code", label: "Code", hint: "A code block", words: ["code", "snippet", "pre"] },
    { id: "table", label: "Table", hint: "A 3 × 3 table", words: ["table", "grid"] },
    { id: "divider", label: "Divider", hint: "A line between sections", words: ["divider", "rule", "hr", "line", "separator"] },
];
export const SLASH_MAX_QUERY = 24;
export function slashQuery(before: string): {
    offset: number;
    query: string;
} | null {
    const match = /(^|\s)\/([^\s/]*)$/.exec(before);
    if (!match || match[2].length > SLASH_MAX_QUERY)
        return null;
    return { offset: match.index + match[1].length, query: match[2] };
}
export function filterSlash(query: string, items: readonly SlashItem[] = SLASH_ITEMS): SlashItem[] {
    const q = query.trim().toLowerCase();
    if (!q)
        return [...items];
    const rank = (item: SlashItem) => {
        const label = item.label.toLowerCase();
        if (label.startsWith(q))
            return 0;
        if (item.words.some((word) => word.startsWith(q)))
            return 1;
        if (label.includes(q) || item.words.some((word) => word.includes(q)))
            return 2;
        return 3;
    };
    return items.map((item, index) => ({ item, index, rank: rank(item) }))
        .filter((entry) => entry.rank < 3)
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map((entry) => entry.item);
}
export function moveSlash(index: number, delta: number, count: number): number {
    if (count <= 0)
        return 0;
    return ((index + delta) % count + count) % count;
}
