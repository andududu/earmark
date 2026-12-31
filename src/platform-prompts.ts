import { NATIVE_RESIDENT_WAKE_PROMPT, NATIVE_WAKE_SUFFIX, RESIDENT_WAKE_PROMPT, residentSettledWorkerWakePrompt, residentWorkerWakePrompt } from "./resident-pair-prompt.js";
import { OWNER_INPUT_SUFFIX } from "./resident-owner-prompt.js";
import { CLAUDE_STEER_PROMPT } from "./resident-claude-steer.js";
import { residentSteeringPrompt } from "./resident-steering.js";
import { codexMailWake, WAKE_PROMPT, addressedWakePrompt, ownerCodexWakePrompt, legacyAddressedWakePrompt, withoutAntigravityInbox } from "./runtime.js";
import { activeSteerText } from "./resident-active-steering.js";
import { CLAUDE_HOOK_PROMPT, CLAUDE_HOOK_WORK_PROMPT, claudeRewakeTurn } from "./resident-claude-hook.js";
import { isCompactPrompt } from "./context-compact.js";
export const COMPACT_LINE = "Earmark compacted the context";
export function platformPrompt(text: string): string | null {
    const follow = /^\[Earmark owner follow-up: saved request #(\d{1,15}), revision ([0-9a-f]{64})\. [^]*\n\n\[earmark-native-queue:([A-Za-z0-9._:-]{1,128})\]$/.exec(text);
    if (follow) {
        const header = activeSteerText("", follow[3], { requestId: Number(follow[1]), revision: follow[2] }).split("\n\n")[0] + "\n\n";
        const owner = text.slice(header.length, text.length - `\n\n[earmark-native-queue:${follow[3]}]`.length);
        if (text.startsWith(header) && text === activeSteerText(owner, follow[3], { requestId: Number(follow[1]), revision: follow[2] }))
            return "Earmark passed Resident your follow-up";
    }
    const [open, close] = claudeRewakeTurn("\0").split("\0");
    const hooked = text.length >= open.length + close.length && text.startsWith(open) && text.endsWith(close)
        ? text.slice(open.length, text.length - close.length) : text;
    if (withoutOwnerInput(hooked) === CLAUDE_HOOK_PROMPT)
        return "Earmark delivered Owner's message";
    if (hooked === CLAUDE_HOOK_WORK_PROMPT)
        return "Earmark nudged Resident (agents' replies, through its hook)";
    const queued = /\n\n\[earmark-native-queue:[A-Za-z0-9._:-]{1,128}\]$/.exec(text);
    const body = queued ? text.slice(0, queued.index) : text;
    const base = withoutOwnerInput(body);
    if (base === RESIDENT_WAKE_PROMPT || base === NATIVE_RESIDENT_WAKE_PROMPT)
        return "Earmark nudged Resident (new request)";
    if (base === CLAUDE_STEER_PROMPT)
        return "Earmark nudged Resident (follow-up while working)";
    const steer = /^Resident: New Owner follow-ups through request #(\d{1,15}) /.exec(base);
    if (steer && base === residentSteeringPrompt(Number(steer[1])))
        return "Earmark nudged Resident (follow-up while working)";
    const worker = /^Resident: (No resident requests are pending|Owner's open requests already have your progress update|Open requests, external guests' included, already have your progress update)\. Messages from agents are waiting in your Earmark inbox(?: \(latest #(\d{1,15})\))?\./.exec(base);
    if (worker) {
        const latest = worker[2] ? Number(worker[2]) : 0;
        const plain = worker[1].startsWith("No") ? residentWorkerWakePrompt(latest) : residentSettledWorkerWakePrompt(latest, worker[1].startsWith("Open"));
        if (base === plain || base === plain + NATIVE_WAKE_SUFFIX)
            return "Earmark nudged Resident (agents' replies)";
    }
    if (/^You are Resident, Owner's resident assistant\. Read AGENTS\.md in this folder, then run node \S.{0,400} bind --nonce [0-9a-f]{64} and handle pending requests\.$/.test(base))
        return "Earmark resumed Resident";
    if (/^You are the resident assistant\. Read AGENTS\.md in this folder, then run node \S.{0,400} bind --launch [1-9][0-9]* and handle pending requests\.$/.test(base))
        return "Earmark resumed Resident";
    if (isCompactPrompt(text))
        return COMPACT_LINE;
    const planned = base.startsWith("/plan ") ? withoutAntigravityInbox(base.slice(6)) : null;
    const wake = planned !== null && planned !== base.slice(6) ? planned : withoutAntigravityInbox(base);
    if (wake === WAKE_PROMPT || codexMailWake(base))
        return "Earmark nudged this agent (new messages)";
    const addressed = /^Earmark addressed wake: claimed ledger message IDs: (\d{1,15}(?:, \d{1,15}){0,199})\. /.exec(wake);
    const ids = addressed?.[1].split(", ").map(Number);
    if (ids && (wake === addressedWakePrompt(ids) || wake === legacyAddressedWakePrompt(ids) ||
        base === ownerCodexWakePrompt(ids)))
        return "Earmark nudged this agent (new messages)";
    return null;
}
function withoutOwnerInput(text: string): string {
    const inline = text.indexOf(OWNER_INPUT_SUFFIX);
    return inline > 0 && validJson(text.slice(inline + OWNER_INPUT_SUFFIX.length)) ? text.slice(0, inline) : text;
}
function validJson(text: string): boolean {
    try {
        return Array.isArray(JSON.parse(text));
    }
    catch {
        return false;
    }
}
