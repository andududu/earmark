import fs from "node:fs";
import type { TmuxRuntime } from "./tmux-runtime.js";
import { isAntigravityWakeInput } from "./antigravity-wake.js";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const SUBMIT_SETTLE_POLLS = 20;
export const CODEX_TYPED_MAX = 1000;
const CODEX_REDRAW = /^(?:cursor moved during the read|cursor before the end of its row's text|codex composer unreadable, attached, hidden or cursor not at its end)(?:\b|$)/;
export function watchSubmission(file: string, harness: string, prompt: string, nativeSince = Date.now()): () => boolean {
    const original = fs.statSync(file);
    return () => {
        const fd = fs.openSync(file, "r");
        try {
            const stat = fs.fstatSync(fd), length = stat.size - original.size;
            if (stat.ino !== original.ino || stat.dev !== original.dev || length <= 0 || length > 1024 * 1024)
                return false;
            const buffer = Buffer.alloc(length);
            fs.readSync(fd, buffer, 0, length, original.size);
            return buffer.toString("utf8").split("\n").slice(0, -1).some((line) => {
                let o: any;
                try {
                    o = JSON.parse(line);
                }
                catch {
                    return false;
                }
                if (o?.metadata?.retained_source && (!Number.isFinite(Date.parse(o.timestamp)) || Date.parse(o.timestamp) < nativeSince))
                    return false;
                return isHeartbeatInput(o, harness, prompt);
            });
        }
        finally {
            fs.closeSync(fd);
        }
    };
}
export function isHeartbeatInput(o: any, harness: string, prompt: string): boolean {
    if (!o || typeof o !== "object")
        return false;
    if (harness === "antigravity")
        return isAntigravityWakeInput(o, prompt);
    if (harness === "codex") {
        if (o.type === "event_msg" && o.payload?.type === "user_message")
            return o.payload.message === prompt;
        const item = o.payload, content = item?.content;
        return o.type === "response_item" && item?.type === "message" && item.role === "user" &&
            Array.isArray(content) && content.length === 1 && content[0]?.type === "input_text" && content[0].text === prompt;
    }
    if (harness !== "claude-code" || o.type !== "user" || o.isSidechain || o.isMeta)
        return false;
    const content = o.message?.content;
    return content === prompt || (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && content[0].text === prompt);
}
export function enterLost(runtime: Pick<TmuxRuntime, "composerContains">, id: string, prompt: string, harness?: string): boolean {
    try {
        return harness === "antigravity" ? runtime.composerContains(id, prompt, harness) : runtime.composerContains(id, prompt);
    }
    catch {
        return false;
    }
}
export async function submitHeartbeat(runtime: TmuxRuntime, id: string, prompt: string, options: {
    unchanged: () => boolean;
    accepted: () => boolean;
    beforeEnter?: () => boolean | Promise<boolean>;
    afterEnter?: () => void;
    sleep?: typeof sleep;
    unchangedWhy?: () => string;
    waitingEndsTurn?: boolean;
    label?: string;
    harness?: string;
}): Promise<"submitted" | "submission_unconfirmed" | "changed"> {
    const wait = options.sleep ?? sleep;
    const status = () => { try {
        return options.harness === "codex" ? runtime.inputStatus?.(id) ?? null : null;
    }
    catch {
        return null;
    } };
    const diagnostic = (stage: string, before?: ReturnType<TmuxRuntime["inputStatus"]>) => {
        if (options.harness !== "codex")
            return;
        const after = status();
        console.error(`earmark: wake input ${options.label ?? id}: diagnostic ${stage}: ${JSON.stringify(before === undefined ? { at_hold: after } : { before_enter: before, after_enter: after })}`);
    };
    const changed = (stage: string, reason: string): "changed" => {
        console.error(`earmark: wake input ${options.label ?? id}: changed ${stage}: ${reason}`);
        diagnostic("held before Enter");
        return "changed";
    };
    const unchangedWhy = () => { try {
        return options.unchangedWhy?.() || "session or pane check failed";
    }
    catch {
        return "session or pane check failed";
    } };
    if (!options.unchanged())
        return changed("before typing (nothing sent)", unchangedWhy());
    const google = options.harness === "antigravity";
    if (google) {
        const flag = runtime.run(["display-message", "-p", "-t", id, "#{bracket_paste_flag}"]).trim();
        if (flag !== "1" && (flag !== "" || /[\r\n]/.test(prompt)))
            return changed("before typing (nothing sent)", flag === ""
                ? "the wake has line breaks and this tmux cannot confirm bracketed paste in the antigravity pane"
                : "bracketed paste is not on in the antigravity pane");
        runtime.paste(id, prompt, `earmark-wake-${id.replace(/[^A-Za-z0-9]/g, "")}-${process.pid}`);
    }
    else if (options.harness === "codex" && [...prompt].length > CODEX_TYPED_MAX) {
        if (/[\r\n]/.test(prompt) && runtime.run(["display-message", "-p", "-t", id, "#{bracket_paste_flag}"]).trim() !== "1")
            return changed("before typing (nothing sent)", "the wake has line breaks and bracketed paste is not confirmed in the codex pane");
        runtime.paste(id, prompt, `earmark-wake-${id.replace(/[^A-Za-z0-9]/g, "")}-${process.pid}`);
    }
    else
        runtime.run(["send-keys", "-t", id, "-l", "--", prompt]);
    await wait(800);
    for (let settle = 0;; settle++) {
        try {
            if (options.accepted())
                return "submitted";
        }
        catch { }
        if (!options.unchanged())
            return changed(`after typing, before Enter (poll ${settle + 1}; the prompt may sit in the composer)`, unchangedWhy());
        let why = "composer read failed";
        const state = runtime.composerState
            ? runtime.composerState(id, prompt, { waitingEndsTurn: options.waitingEndsTurn, why: r => { why = r; }, ...(google ? { harness: "antigravity" } : { codexSplit: true }) })
            : (google ? runtime.composerContains(id, prompt, "antigravity") : runtime.composerContains(id, prompt)) ? "complete" : null;
        if (state === "complete")
            break;
        if (state !== "prefix") {
            if (options.harness === "codex" && CODEX_REDRAW.test(why) && settle < SUBMIT_SETTLE_POLLS) {
                await wait(250);
                continue;
            }
            return changed(`after typing, before Enter (poll ${settle + 1}; the prompt may sit in the composer)`, `composer does not read as the prompt: ${why}`);
        }
        if (settle >= SUBMIT_SETTLE_POLLS)
            return changed(`after typing, before Enter (poll ${settle + 1}; the prompt may sit in the composer)`, `composer still showed only part of the prompt after ${SUBMIT_SETTLE_POLLS} extra polls${why === "composer read failed" ? "" : ` (${why})`}`);
        await wait(250);
    }
    const beforeEnter = status();
    if (options.beforeEnter && !(await options.beforeEnter()))
        return changed("at the last check before Enter (the prompt may sit in the composer)", "the caller's before-Enter check refused");
    runtime.run(["send-keys", "-t", id, "Enter"]);
    options.afterEnter?.();
    for (let i = 0; i < 20; i++) {
        await wait(250);
        try {
            if (options.accepted())
                return "submitted";
        }
        catch { }
    }
    diagnostic("submission unconfirmed", beforeEnter);
    return "submission_unconfirmed";
}
