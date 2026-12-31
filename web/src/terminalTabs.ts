export type TerminalTabs = {
    opened: string[];
    selected: string | null;
};
const KEY = "earmark.terminalTabs";
export function savedTerminalTabs(): TerminalTabs {
    try {
        const saved = JSON.parse(localStorage.getItem(KEY) || "null");
        if (Array.isArray(saved?.opened)) {
            const opened = [...new Set<string>(saved.opened.filter((handle: unknown) => typeof handle === "string" && handle.length > 0))];
            return { opened, selected: opened.includes(saved.selected) ? saved.selected : opened.at(-1) || null };
        }
    }
    catch { }
    return { opened: [], selected: null };
}
export function saveTerminalTabs(tabs: TerminalTabs) {
    try {
        localStorage.setItem(KEY, JSON.stringify(tabs));
    }
    catch { }
}
