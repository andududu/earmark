import fs from "node:fs";
export type ClaudeCloudMemory = "ask" | "not_now";
export const cloudMemoryPolicy = (value: unknown): ClaudeCloudMemory => value === "not_now" ? "not_now" : "ask";
export function deviceCloudMemoryPolicy(configPath: string): ClaudeCloudMemory {
    try {
        return cloudMemoryPolicy(JSON.parse(fs.readFileSync(configPath, "utf8"))?.launch?.claudeCloudMemory);
    }
    catch {
        return "ask";
    }
}
const TITLE = "Turn on cloud memory for local sessions?";
const FOOTER = "enter to select · esc to close";
export type CloudMemoryDialog = {
    selected: 0 | 1;
    shape: string;
};
export function cloudMemoryDialog(screen: string): CloudMemoryDialog | null {
    const rows = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").map(s => s.trim()).filter(Boolean).slice(-18);
    if (rows.at(-1) !== FOOTER || rows.filter(s => s === TITLE).length !== 1)
        return null;
    const top = rows.indexOf(TITLE), choices = rows.slice(-3, -1);
    if (top < 0 || top >= rows.length - 3 || choices.length !== 2)
        return null;
    if (choices[0].replace(/^❯ /, "") !== "Yes, turn on" || choices[1].replace(/^❯ /, "") !== "Not now")
        return null;
    const selected = choices.flatMap((s, i) => s.startsWith("❯ ") ? [i] : []);
    if (selected.length !== 1)
        return null;
    return { selected: selected[0] as 0 | 1, shape: rows.slice(top).map(s => s.replace(/^❯ /, "")).join("\n") };
}
type MemoryIo = {
    read: () => string | Promise<string>;
    key: (key: "Down" | "Enter") => void;
    sleep: (ms: number) => Promise<void>;
    same: () => boolean;
};
export async function answerCloudMemoryNotNow(io: MemoryIo, shown: string): Promise<"closed" | "persisted" | "changed"> {
    try {
        const first = cloudMemoryDialog(shown);
        const read = async () => cloudMemoryDialog(await io.read());
        if (!first || !io.same())
            return "changed";
        let now = await read();
        if (!now || now.shape !== first.shape || now.selected !== first.selected)
            return "changed";
        if (now.selected === 0) {
            if (!io.same())
                return "changed";
            io.key("Down");
            await io.sleep(300);
            now = await read();
            if (!now || now.shape !== first.shape || now.selected !== 1)
                return "changed";
        }
        now = await read();
        if (!io.same() || !now || now.shape !== first.shape || now.selected !== 1)
            return "changed";
        io.key("Enter");
        await io.sleep(1000);
        return cloudMemoryDialog(await io.read()) ? "persisted" : "closed";
    }
    catch {
        return "changed";
    }
}
