import { redactConversationText } from "./conversation-normalize.js";
export type PaneInputState = "ready" | "scrolling";
type Run = (args: string[]) => string;
const FORMAT = "#{pane_id}|#{pane_pid}|#{pane_in_mode}|#{pane_mode}";
export function preparePaneInput(run: Run, id: string, note: (text: string) => void = console.error): PaneInputState {
    if (!/^%\d+$/.test(id))
        throw new Error("An exact tmux pane id is required before input");
    const read = () => run(["display-message", "-p", "-t", id, FORMAT]);
    const before = read(), [pane, pid, inMode, mode] = before.split("|");
    if (pane !== id || !/^[1-9]\d*$/.test(pid ?? ""))
        throw new Error("The input pane could not be checked");
    if (inMode === "0" && mode === "")
        return "ready";
    if (inMode === "1" && mode === "copy-mode")
        return "scrolling";
    if (inMode !== "1" || mode !== "view-mode")
        throw new Error("The input pane has an unknown tmux mode");
    let shown = "(this tmux cannot show command output)";
    try {
        shown = run(["capture-pane", "-M", "-p", "-t", id]);
    }
    catch { }
    if (read() !== before)
        throw new Error("The input pane changed while reading view-mode");
    const text = redactConversationText(shown).text.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 300);
    note(`earmark: pane ${id}: ending tmux view-mode: ${text || "(empty command output)"}`);
    run(["if-shell", "-F", "-t", id,
        `#{&&:#{==:#{pane_mode},view-mode},#{==:#{pane_pid},${pid}}}`,
        `copy-mode -q -t ${id}`]);
    const after = read().split("|");
    if (after[0] === pane && after[1] === pid && after[2] === "1" && after[3] === "copy-mode")
        return "scrolling";
    if (after[0] !== pane || after[1] !== pid || after[2] !== "0" || after[3] !== "")
        throw new Error("The input pane did not leave view-mode unchanged");
    return "ready";
}
export function typedPane(args: string[]): string | null {
    let command = 0;
    while (args[command]?.startsWith("-")) {
        const flag = args[command++];
        if (["-f", "-L", "-S", "-T", "-c"].includes(flag))
            command++;
    }
    if (!["send-keys", "paste-buffer"].includes(args[command]))
        return null;
    const end = args.indexOf("--", command + 1);
    const flags = args.slice(command + 1, end < 0 ? undefined : end);
    if (flags.includes("-X") || flags.includes("-K"))
        return null;
    const target = flags.indexOf("-t");
    if (target < 0)
        throw new Error("Typed input must name an exact tmux pane");
    return flags[target + 1];
}
