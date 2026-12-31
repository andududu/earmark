import { classifyDialog } from "./stuck-prompts.js";
import type { TmuxRuntime } from "./tmux-runtime.js";
export type ComposerReading = {
    state: "empty";
} | {
    state: "suggestion";
} | {
    state: "draft";
    chars: number;
    exact: boolean;
} | {
    state: "dialog";
    kind: string;
    title: string;
} | {
    state: "busy";
};
const strip = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
export function readComposer(runtime: TmuxRuntime, id: string, harness?: string): ComposerReading {
    const known = harness === "claude-code" || harness === "codex" ? harness : undefined;
    if (runtime.idle(id, known)) {
        const [x, y] = runtime.run(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}"]).split("|").map(Number);
        const row = strip(runtime.screen(id)).split("\n")[y] ?? "";
        return Number.isSafeInteger(x) && row.slice(x).trim() ? { state: "suggestion" } : { state: "empty" };
    }
    const dialog = classifyDialog(runtime.screen(id));
    if (dialog)
        return { state: "dialog", kind: dialog.kind, title: dialog.title };
    const draft = runtime.composerDraftText(id);
    if (draft)
        return { state: "draft", chars: [...draft.text].length, exact: !draft.hidden };
    return { state: "busy" };
}
export function describeComposer(r: ComposerReading): string {
    switch (r.state) {
        case "empty": return "empty: nothing typed";
        case "suggestion": return "empty: the text shown is the harness's grey suggestion, not typed input (Enter and Ctrl-U do nothing to it) and it never holds a wake";
        case "draft": return `draft: ${r.chars} characters typed and not sent${r.exact ? "" : " (not exactly readable from the screen)"}; wakes wait for it`;
        case "dialog": return `dialog: ${r.title} (${r.kind}); see docs/stuck-prompts.md`;
        case "busy": return "unsettled: working controls, copy mode or a layout the readers do not know; nothing is judged";
    }
}
