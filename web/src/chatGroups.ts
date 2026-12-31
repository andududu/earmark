import type { ChatEntry } from "../../src/agent-chat";
export type ChatRow<T extends ChatEntry = ChatEntry> = {
    kind: "entry";
    entry: T;
} | {
    kind: "tools";
    id: string;
    steps: T[];
    replied?: boolean;
};
const RESULT = /^tool result$/i;
const boundary = (entry: ChatEntry) => entry.role === "user" || !!entry.label?.startsWith("helper: ") || /^(mail|pending)-/.test(entry.id);
export function mailOpening(entries: ChatEntry[], index: number): boolean {
    const wake = entries[index - 1], note = entries[index];
    return wake?.role === "user" && wake.platform === "Earmark nudged this agent (new messages)" &&
        note?.role === "assistant" && note.phase === "commentary" && !note.label && !note.platform && !boundary(note);
}
function answered(entries: ChatEntry[], start: number): boolean {
    for (let i = start; i < entries.length; i++) {
        const row = entries[i];
        if (boundary(row))
            return row.role === "assistant" && row.id.startsWith("mail-");
        if (row.role === "assistant" && row.phase === "final_answer")
            return true;
    }
    return false;
}
export function groupToolRuns<T extends ChatEntry>(entries: T[]): ChatRow<T>[] {
    const rows: ChatRow<T>[] = [];
    let i = 0;
    while (i < entries.length) {
        const first = entries[i];
        if (first.role !== "tool") {
            rows.push({ kind: "entry", entry: first });
            i++;
            continue;
        }
        let last = i;
        for (let j = i; j < entries.length && !boundary(entries[j]); j++)
            if (entries[j].role === "tool")
                last = j;
        const run = entries.slice(i, last + 1);
        const opening = mailOpening(entries, i - 1) && answered(entries, last + 1);
        if (opening) {
            rows.pop();
            run.unshift(entries[i - 1]);
        }
        if (opening || last > i)
            rows.push({ kind: "tools", id: first.id, steps: run });
        else
            for (const entry of run)
                rows.push({ kind: "entry", entry });
        i = last + 1;
    }
    return rows;
}
export function toolHint(steps: ChatEntry[], shown = 3): string {
    const counts = new Map<string, number>();
    for (const step of steps) {
        const name = step.role === "tool" ? step.label?.trim() : undefined;
        if (name && !RESULT.test(name))
            counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const names = [...counts].sort((a, b) => b[1] - a[1]);
    const parts = names.slice(0, shown).map(([name, n]) => n > 1 ? `${name} ×${n}` : name);
    return parts.join(", ") + (names.length > shown ? ` +${names.length - shown}` : "");
}
export function latestNarration(steps: ChatEntry[], max = 90): string {
    for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].role !== "assistant")
            continue;
        if (i === 0 && steps[i].phase === "commentary" && steps[1]?.role === "tool")
            continue;
        const line = steps[i].text.split(/\r?\n/).map(part => part.replace(/[*_`#>]/g, "").trim()).find(Boolean);
        if (line) {
            const points = Array.from(line);
            return points.length > max ? points.slice(0, max - 1).join("") + "…" : line;
        }
    }
    return "";
}
export const toolSteps = (steps: ChatEntry[]) => steps.filter(step => step.role === "tool").length;
export function foldedAfterReply<T extends ChatEntry>(rows: T[]): Set<string> {
    const folded = new Set<string>();
    let replied = false, last: T | null = null;
    const close = () => { if (replied && last)
        folded.add(last.id); replied = false; last = null; };
    for (const row of rows) {
        const mail = /^(mail|pending)-/.test(row.id);
        if (row.role === "user") {
            close();
            continue;
        }
        if (mail && row.role === "assistant") {
            replied = true;
            last = null;
            continue;
        }
        if (!mail && row.role === "assistant" && replied && !row.label?.startsWith("helper: "))
            last = row;
    }
    close();
    return folded;
}
export function foldIntoRuns<T extends ChatEntry>(groups: ChatRow<T>[], folded: Set<string>): ChatRow<T>[] {
    if (!folded.size)
        return groups;
    const out: ChatRow<T>[] = [];
    for (const group of groups) {
        if (group.kind !== "entry" || !folded.has(group.entry.id)) {
            out.push(group);
            continue;
        }
        let target = -1;
        for (let i = out.length - 1; i >= 0; i--) {
            const g = out[i];
            if (g.kind === "tools") {
                target = i;
                break;
            }
            if (g.entry.role === "user")
                break;
        }
        if (target >= 0) {
            const run = out[target] as Extract<ChatRow<T>, {
                kind: "tools";
            }>;
            out[target] = { ...run, steps: [...run.steps, group.entry], replied: true };
        }
        else
            out.push({ kind: "tools", id: group.entry.id, steps: [group.entry], replied: true });
    }
    return out;
}
export function replyCoverage(transcript: string, reply: string): number {
    const own = trigrams(transcript);
    if (!own.size)
        return 0;
    const theirs = trigrams(reply);
    let shared = 0;
    for (const gram of own)
        if (theirs.has(gram))
            shared++;
    return shared / own.size;
}
export const REPLY_COVERAGE = 0.65;
export const REPLY_WINDOW_MS = 2 * 60000;
const GRAMS = new Map<string, Set<string>>();
function trigrams(text: string): Set<string> {
    const hit = GRAMS.get(text);
    if (hit)
        return hit;
    const words = text.toLowerCase()
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/\]\([^)]*\)/g, " ")
        .replace(/['’]/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .split(" ").filter(Boolean);
    const grams = new Set<string>();
    for (const word of words) {
        const padded = ` ${word} `;
        for (let i = 0; i + 3 <= padded.length; i++)
            grams.add(padded.slice(i, i + 3));
    }
    if (GRAMS.size >= 1000)
        GRAMS.delete(GRAMS.keys().next().value!);
    GRAMS.set(text, grams);
    return grams;
}
export function foldedNearReplies<T extends ChatEntry>(rows: T[]): Set<string> {
    const folded = new Set<string>();
    const replies: {
        text: string;
        turn: number;
        at: number;
    }[] = [];
    const turns: number[] = [];
    let turn = 0;
    for (const row of rows) {
        if (row.role === "user")
            turn++;
        turns.push(turn);
        if (row.role === "assistant" && /^mail-/.test(row.id))
            replies.push({ text: row.text, turn, at: row.at ? Date.parse(row.at) : NaN });
    }
    if (!replies.length)
        return folded;
    rows.forEach((row, i) => {
        if (row.role !== "assistant" || /^(mail|pending)-/.test(row.id) || row.platform || row.label?.startsWith("helper: "))
            return;
        const at = row.at ? Date.parse(row.at) : NaN;
        for (const reply of replies) {
            const near = reply.turn === turns[i] || Math.abs(reply.at - at) <= REPLY_WINDOW_MS;
            if (near && replyCoverage(row.text, reply.text) >= REPLY_COVERAGE) {
                folded.add(row.id);
                return;
            }
        }
    });
    return folded;
}
