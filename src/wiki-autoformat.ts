import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { credentialShaped } from "./wiki-upkeep.js";
export const AUTOFORMAT_MAX_CHARS = 60000;
export const AUTOFORMAT_TIMEOUT_MS = 90000;
export const AUTOFORMAT_HOURLY_LIMIT = 60;
export const AUTOFORMAT_DEFAULT_MODEL = "anthropic/claude-haiku-4.5";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
export type AutoformatConfig = {
    enabled?: boolean;
    model?: string;
};
export type AutoformatDeps = {
    originPolicy: () => BrowserOriginPolicy;
    key: () => Promise<{
        key: string | null;
        reason: string | null;
    }>;
    keyAvailable?: () => boolean;
    classifier: () => {
        provider?: string | null;
        model?: string;
    };
    config?: () => AutoformatConfig | undefined;
    allowed: () => boolean;
    fetch?: typeof fetch;
    url?: string;
    timeoutMs?: number;
    log?: (line: string) => void;
    now?: () => number;
};
const MODEL_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;
export function autoformatModel(classifier: {
    provider?: string | null;
    model?: string;
}, config?: AutoformatConfig): string {
    if (typeof config?.model === "string" && MODEL_SLUG.test(config.model.trim()))
        return config.model.trim();
    const m = typeof classifier.model === "string" ? classifier.model.trim() : "";
    return classifier.provider === "openrouter" && MODEL_SLUG.test(m) ? m : AUTOFORMAT_DEFAULT_MODEL;
}
export const AUTOFORMAT_SYSTEM = [
    "You format a wiki page as clean Markdown.",
    "The user wrote the page as plain text. Add Markdown structure only: headings, paragraphs, bullet or numbered lists, bold or italics for emphasis that is already implied, tables, code blocks, links for bare URLs.",
    "Keep every word, in the same order. Do not add, remove, reword, summarize, translate or reorder anything. Do not add a title, introduction, conclusion or commentary.",
    "You may fix only obvious spelling typos and capitalization, and only where the context makes the intended word clear. Where you are unsure, leave that part exactly as written and carry on formatting the rest.",
    "The same for formatting: where you are unsure whether something is a heading, a list or a table, leave that text as it is.",
    "Never change a number, date, amount, sign or negation (not, no, never, n't). Never use raw HTML or HTML comments.",
    "If the text is already Markdown, keep its structure and only tidy it.",
    "Return only the formatted document, with no explanation and no surrounding code fence.",
].join("\n");
export type Token = {
    w: string;
    start: number;
    end: number;
};
const URL_MARK = "⟨url⟩", SIGN_MARK = "⟨sign⟩", TASK_MARK = "⟨task⟩";
export const isSpecial = (w: string) => w.startsWith("⟨");
const blank = (m: string) => " ".repeat(m.length);
const WORD = /(?:(?<![\p{L}\p{N}\p{M}])[-+−])?[$€£¥]?\d(?:[\d.,]*\d)?%?[$€£¥]?|[\p{L}\p{N}\p{M}]+(?:['’‘ʼ][\p{L}\p{N}\p{M}]+)*/gu;
const normal = (w: string) => w.normalize("NFC").toLowerCase().replace(/[’‘ʼ]/g, "'").replace(/−/g, "-");
export function tokenize(text: string): Token[] {
    const out: Token[] = [];
    let t = text.replace(/https?:\/\/[^\s<>()[\]"]+/g, (m, at: number) => {
        const url = m.replace(/[.,;:!?'’]+$/, "");
        out.push({ w: URL_MARK + url, start: at, end: at + url.length });
        return blank(url) + m.slice(url.length);
    });
    t = t.replace(/<([^<>\s]*[:@][^<>\s]*)>/g, (m, inner: string) => ` ${inner} `);
    t = t.replace(/\]\((?!https?:)([^)\n]*)\)/g, (m, inner: string, at: number) => {
        const target = inner.trim().replace(/\s+"[^"]*"$/, "").replace(/^<|>$/g, "");
        if (target && !target.startsWith("#")) {
            const from = at + 2 + inner.indexOf(target);
            out.push({ w: URL_MARK + target, start: from, end: from + target.length });
        }
        return "]" + blank(m.slice(1));
    })
        .replace(/^([ \t]*(?:>[ \t]*)*(?:[*+-]|\(?\d{1,3}(?:\.\d{1,3})*[.)])[ \t]+)\[([ xX])\](?=[ \t]|$)/gm, (m, lead: string, state: string, at: number) => {
        out.push({ w: TASK_MARK + (state === " " ? "open" : "done"), start: at + lead.length, end: at + lead.length + 3 });
        return lead + "   ";
    })
        .replace(/\{#[^}\n]*\}/g, blank).replace(/\[\^[^\]\n]+\]/g, blank)
        .replace(/<!--|-->/g, blank).replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])[^<>\n]*>/g, blank)
        .replace(/^[ \t]*(?:=+|-+)[ \t]*$/gm, blank)
        .replace(/^[ \t]*(?:(?:>|[*+-]|#{1,6}|\(?\d{1,3}(?:\.\d{1,3})*[.)]|\[[ xX]\])(?=[ \t]|$)[ \t]*)+/gm, blank)
        .replace(/<-+|-+>|=+>/g, blank);
    t = t.replace(/(?<=[^\s<>=!≤≥≠][ \t]*)(?:<=|>=|!=|==|[<>≤≥≠=])(?=[ \t]*[^\s<>=!≤≥≠])/g, (m, at: number) => { out.push({ w: SIGN_MARK + m, start: at, end: at + m.length }); return blank(m); });
    for (const m of t.matchAll(WORD))
        out.push({ w: normal(m[0]), start: m.index!, end: m.index! + m[0].length });
    return out.sort((x, y) => x.start - y.start);
}
export function comparableWords(text: string): string[] { return tokenize(text).filter((t) => !isSpecial(t.w)).map((t) => t.w); }
export function comparisonSigns(text: string): string[] { return tokenize(text).filter((t) => t.w.startsWith(SIGN_MARK)).map((t) => t.w.slice(SIGN_MARK.length)); }
export const isNumber = (w: string) => !isSpecial(w) && /\p{N}/u.test(w);
const NEGATIONS = new Set(["not", "no", "never", "cannot", "nor", "none", "nobody", "nothing", "nowhere", "neither", "without", "dont", "doesnt", "didnt", "cant", "wont", "isnt", "arent", "wasnt", "werent",
    "shouldnt", "wouldnt", "couldnt", "hasnt", "havent", "hadnt", "mustnt", "neednt", "aint", "shant", "mightnt"]);
export const isNegation = (w: string) => NEGATIONS.has(w) || /n't$/.test(w);
export const hiddenMarkdown = (text: string) => (text.match(/^ {0,3}\[[^\]\n]+\]:[ \t]*\S.*$/gm) ?? []).length;
export function htmlTags(text: string): Map<string, number> {
    const tags = new Map<string, number>();
    for (const m of text.matchAll(/<!--|<\/?([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/g)) {
        const k = m[1]?.toLowerCase() ?? "!--";
        tags.set(k, (tags.get(k) ?? 0) + 1);
    }
    return tags;
}
export function typoDistance(a: string, b: string, max = 3): number {
    if (Math.abs(a.length - b.length) > max)
        return max + 1;
    const x = Array.from(a), y = Array.from(b);
    let prev2: number[] = [], prev = Array.from({ length: y.length + 1 }, (_, j) => j);
    for (let i = 1; i <= x.length; i++) {
        const cur = [i];
        let rowMin = i;
        for (let j = 1; j <= y.length; j++) {
            let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
            if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1])
                d = Math.min(d, prev2[j - 2] + 1);
            cur.push(d);
            rowMin = Math.min(rowMin, d);
        }
        if (rowMin > max)
            return max + 1;
        prev2 = prev;
        prev = cur;
    }
    return prev[y.length];
}
export const typoAllowance = (a: string, b: string) => { const n = Math.max(Array.from(a).length, Array.from(b).length); return n <= 4 ? 1 : n <= 8 ? 2 : 3; };
export const fixLimit = (words: number) => Math.min(500, Math.max(3, Math.ceil(words * 0.1)));
export const addRemoveLimit = (words: number) => Math.min(100, Math.max(2, Math.ceil(words * 0.02)));
export type WordCheckReason = "too_many_fixes" | "words_added_or_removed" | "words_replaced" | "too_different" | "numbers_changed" | "negation_changed" | "html_added" | "hidden_added" | "signs_changed" | "links_changed" | "tasks_changed";
export type WordCheck = {
    ok: true;
    words: number;
    fixed: number;
    added: number;
    removed: number;
    addedWords: string[];
    removedWords: string[];
    fixes: [
        string,
        string
    ][];
} | {
    ok: false;
    words: number;
    fixed: number;
    added: number;
    removed: number;
    addedWords: string[];
    removedWords: string[];
    fixes: [
        string,
        string
    ][];
    reason: WordCheckReason;
};
type Hunk = {
    del: string[];
    ins: string[];
    a0: number;
    b0: number;
};
function wordHunks(a: string[], b: string[], maxD: number): Hunk[] | null {
    const n = a.length, m = b.length, off = maxD + 1;
    const v = new Int32Array(2 * off + 1).fill(-1);
    v[off + 1] = 0;
    const trace: Int32Array[] = [];
    let found = -1;
    for (let d = 0; d <= maxD && found < 0; d++) {
        trace.push(v.slice(off - d - 1, off + d + 2));
        for (let k = -d; k <= d; k += 2) {
            let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) {
                x++;
                y++;
            }
            v[off + k] = x;
            if (x >= n && y >= m) {
                found = d;
                break;
            }
        }
    }
    if (found < 0)
        return null;
    const ops: ("=" | "-" | "+")[] = [];
    let x = n, y = m;
    for (let d = found; d > 0; d--) {
        const vv = trace[d], at = (k: number) => vv[k + d + 1], k = x - y;
        const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
        const pk = down ? k + 1 : k - 1, px = at(pk), py = px - pk;
        while (x > px + (down ? 0 : 1) && y > py + (down ? 1 : 0)) {
            ops.push("=");
            x--;
            y--;
        }
        ops.push(down ? "+" : "-");
        if (down)
            y--;
        else
            x--;
    }
    while (x > 0 && y > 0) {
        ops.push("=");
        x--;
        y--;
    }
    ops.reverse();
    const hunks: Hunk[] = [];
    let i = 0, j = 0, cur: Hunk | null = null;
    for (const op of ops) {
        if (op === "=") {
            if (cur) {
                hunks.push(cur);
                cur = null;
            }
            i++;
            j++;
            continue;
        }
        cur ??= { del: [], ins: [], a0: i, b0: j };
        if (op === "-")
            cur.del.push(a[i++]);
        else
            cur.ins.push(b[j++]);
    }
    if (cur)
        hunks.push(cur);
    return hunks;
}
type Step = {
    op: "fix" | "add" | "remove";
    a: number[];
    b: number[];
};
function alignHunk(del: string[], ins: string[]): {
    fixes: [
        string,
        string
    ][];
    added: string[];
    removed: string[];
    path: Step[];
} {
    const n = del.length, m = ins.length;
    const close = (a: string, b: string) => !isNumber(a) && !isNumber(b) && !isSpecial(a) && !isSpecial(b) && isNegation(a) === isNegation(b) && typoDistance(a, b, 3) <= typoAllowance(a, b);
    const cost = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    const step = Array.from({ length: n + 1 }, () => new Array<0 | 1 | 2 | 3 | 4>(m + 1).fill(0));
    for (let i = 0; i <= n; i++)
        for (let j = 0; j <= m; j++) {
            if (!i && !j)
                continue;
            let best = Infinity, how: 0 | 1 | 2 | 3 | 4 = 0;
            if (i && j && cost[i - 1][j - 1] + 1 < best && close(del[i - 1], ins[j - 1])) {
                best = cost[i - 1][j - 1] + 1;
                how = 0;
            }
            if (i > 1 && j && cost[i - 2][j - 1] + 1 < best && !isNumber(del[i - 2]) && !isNumber(del[i - 1]) && !isSpecial(del[i - 2]) && !isSpecial(del[i - 1]) && !isNegation(del[i - 2]) && !isNegation(del[i - 1]) && close(del[i - 2] + del[i - 1], ins[j - 1])) {
                best = cost[i - 2][j - 1] + 1;
                how = 3;
            }
            if (i && j > 1 && cost[i - 1][j - 2] + 1 < best && !isNumber(ins[j - 2]) && !isNumber(ins[j - 1]) && !isSpecial(ins[j - 2]) && !isSpecial(ins[j - 1]) && !isNegation(ins[j - 2]) && !isNegation(ins[j - 1]) && close(del[i - 1], ins[j - 2] + ins[j - 1])) {
                best = cost[i - 1][j - 2] + 1;
                how = 4;
            }
            if (i && cost[i - 1][j] + 3 < best) {
                best = cost[i - 1][j] + 3;
                how = 1;
            }
            if (j && cost[i][j - 1] + 3 < best) {
                best = cost[i][j - 1] + 3;
                how = 2;
            }
            cost[i][j] = best;
            step[i][j] = how;
        }
    const fixes: [
        string,
        string
    ][] = [], added: string[] = [], removed: string[] = [], path: Step[] = [];
    let i = n, j = m;
    while (i || j) {
        const how = step[i][j];
        if (how === 0) {
            fixes.push([del[i - 1], ins[j - 1]]);
            path.push({ op: "fix", a: [i - 1], b: [j - 1] });
            i--;
            j--;
        }
        else if (how === 3) {
            fixes.push([`${del[i - 2]} ${del[i - 1]}`, ins[j - 1]]);
            path.push({ op: "fix", a: [i - 2, i - 1], b: [j - 1] });
            i -= 2;
            j--;
        }
        else if (how === 4) {
            fixes.push([del[i - 1], `${ins[j - 2]} ${ins[j - 1]}`]);
            path.push({ op: "fix", a: [i - 1], b: [j - 2, j - 1] });
            i--;
            j -= 2;
        }
        else if (how === 1) {
            removed.push(del[i - 1]);
            path.push({ op: "remove", a: [i - 1], b: [] });
            i--;
        }
        else {
            added.push(ins[j - 1]);
            path.push({ op: "add", a: [], b: [j - 1] });
            j--;
        }
    }
    return { fixes: fixes.reverse(), added: added.reverse(), removed: removed.reverse(), path: path.reverse() };
}
export function compareWords(before: string, after: string): WordCheck {
    const a = tokenize(before).map((t) => t.w), b = tokenize(after).map((t) => t.w), words = a.filter((w) => !isSpecial(w)).length;
    const result = (reason: WordCheckReason | null, fixes: [
        string,
        string
    ][] = [], addedWords: string[] = [], removedWords: string[] = []): WordCheck => {
        const base = { words, fixed: fixes.length, added: addedWords.length, removed: removedWords.length, addedWords, removedWords, fixes };
        return reason ? { ok: false, ...base, reason } : { ok: true, ...base };
    };
    const na = a.filter(isNumber), nb = b.filter(isNumber);
    if (na.length !== nb.length || na.some((w, i) => w !== nb[i])) {
        const left = [...na], right = [...nb];
        for (const w of nb) {
            const k = left.indexOf(w);
            if (k >= 0)
                left.splice(k, 1);
        }
        for (const w of na) {
            const k = right.indexOf(w);
            if (k >= 0)
                right.splice(k, 1);
        }
        return result("numbers_changed", [], right, left);
    }
    const tagsBefore = htmlTags(before), added = [...htmlTags(after)].filter(([k, n]) => n > (tagsBefore.get(k) ?? 0)).map(([k]) => k === "!--" ? "<!-- -->" : `<${k}>`);
    if (added.length)
        return result("html_added", [], added);
    if (hiddenMarkdown(after) > hiddenMarkdown(before))
        return result("hidden_added");
    const same = (x: string[], y: string[]) => x.length === y.length && x.every((w, i) => w === y[i]);
    if (!same(a.filter((w) => w.startsWith(SIGN_MARK)), b.filter((w) => w.startsWith(SIGN_MARK))))
        return result("signs_changed");
    if (!same(a.filter((w) => w.startsWith(URL_MARK)), b.filter((w) => w.startsWith(URL_MARK))))
        return result("links_changed");
    if (!same(a.filter((w) => w.startsWith(TASK_MARK)), b.filter((w) => w.startsWith(TASK_MARK))))
        return result("tasks_changed");
    const fixes = fixLimit(words), indels = addRemoveLimit(words);
    const hunks = wordHunks(a, b, 2 * fixes + indels);
    if (!hunks)
        return result("too_different");
    const net = hunks.reduce((sum, h) => sum + Math.abs(h.del.length - h.ins.length), 0);
    const paired = hunks.reduce((sum, h) => sum + Math.min(h.del.length, h.ins.length), 0);
    if (net > indels)
        return result("words_added_or_removed");
    if (paired > fixes + indels)
        return result("too_many_fixes");
    const all = { fixes: [] as [
            string,
            string
        ][], added: [] as string[], removed: [] as string[] };
    let replaced = false;
    for (const h of hunks) {
        const r = alignHunk(h.del, h.ins);
        all.fixes.push(...r.fixes);
        all.added.push(...r.added);
        all.removed.push(...r.removed);
        if (r.added.length && r.removed.length)
            replaced = true;
    }
    const done = (reason: WordCheckReason | null) => result(reason, all.fixes, all.added, all.removed);
    if ([...all.added, ...all.removed].some(isNegation))
        return done("negation_changed");
    if (replaced)
        return done("words_replaced");
    if (all.added.length + all.removed.length > indels)
        return done("words_added_or_removed");
    if (all.fixes.length > fixes)
        return done("too_many_fixes");
    return done(null);
}
export function codeRanges(text: string): [
    number,
    number
][] {
    const ranges: [
        number,
        number
    ][] = [];
    for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gm))
        ranges.push([m.index!, m.index! + m[0].length]);
    const inFence = (i: number) => ranges.some(([s, e]) => i >= s && i < e);
    for (const m of text.matchAll(/(`+)[^`\n]+?\1/g))
        if (!inFence(m.index!))
            ranges.push([m.index!, m.index! + m[0].length]);
    return ranges;
}
const fencedBlocks = (text: string) => codeRanges(text).filter(([s]) => /^ {0,3}(`{3,}|~{3,})/.test(text.slice(s, s + 8))).map(([s, e]) => text.slice(s, e));
export function tidyAt(text: string, spots: number[]): string {
    const code = codeRanges(text), inCode = (i: number) => code.some(([s, e]) => i >= s && i <= e);
    const cuts: {
        start: number;
        end: number;
        text: string;
    }[] = [];
    for (const at of [...new Set(spots)]) {
        if (at < 0 || at > text.length || inCode(at))
            continue;
        const lineStart = text.lastIndexOf("\n", at - 1) + 1, lineEnd = (() => { const n = text.indexOf("\n", at); return n < 0 ? text.length : n; })();
        const line = text.slice(lineStart, lineEnd);
        if (/^[ \t]*(?:[*+-]|\d{1,3}[.)]|#{1,6})[ \t]*$/.test(line)) {
            cuts.push({ start: lineStart, end: Math.min(text.length, lineEnd + 1), text: "" });
            continue;
        }
        const link = /\[([^\]\n]+)\]\([ \t]*\)/g;
        for (const m of line.matchAll(link)) {
            const s = lineStart + m.index!, e = s + m[0].length;
            if (at >= s && at <= e) {
                cuts.push({ start: s, end: e, text: m[1] });
                break;
            }
        }
        let left = at;
        while (left > lineStart && /[ \t]/.test(text[left - 1]))
            left--;
        let right = at;
        while (right < lineEnd && /[ \t]/.test(text[right]))
            right++;
        const next = text[right] ?? "";
        if (text[left - 1] === "," && /[.,;:!?]/.test(next) && !inCode(left - 1))
            cuts.push({ start: left - 1, end: right, text: next === "," ? "" : "" });
        else if (left < right && left > lineStart && /[,.;:!?]/.test(next) && /\S/.test(text[left - 1]) && (right + 1 >= text.length || /\s/.test(text[right + 1])))
            cuts.push({ start: left, end: right, text: "" });
    }
    let out = "", cursor = 0;
    for (const c of cuts.sort((x, y) => x.start - y.start)) {
        if (c.start < cursor)
            continue;
        out += text.slice(cursor, c.start) + c.text;
        cursor = c.end;
    }
    out += text.slice(cursor);
    const before = fencedBlocks(text), after = fencedBlocks(out);
    return before.length === after.length && before.every((b, i) => b === after[i]) ? out : text;
}
export type MergeResult = {
    ok: true;
    body: string;
    kept: number;
    check: WordCheck;
} | {
    ok: false;
    kept: number;
    check: WordCheck;
};
export function mergeReply(before: string, after: string): MergeResult {
    const strict = compareWords(before, after);
    if (strict.ok)
        return { ok: true, body: after, kept: 0, check: strict };
    if (strict.reason === "html_added" || strict.reason === "hidden_added")
        return { ok: false, kept: 0, check: strict };
    const A = tokenize(before), B = tokenize(after), words = A.filter((t) => !isSpecial(t.w)).length;
    const hunks = wordHunks(A.map((t) => t.w), B.map((t) => t.w), Math.min(3000, 2 * Math.max(A.length, B.length) + 10));
    if (!hunks)
        return { ok: false, kept: 0, check: strict };
    const meaning = (w: string) => isNumber(w) || isNegation(w) || isSpecial(w);
    const kind = (w: string) => w.startsWith(URL_MARK) ? "url" : w.startsWith(SIGN_MARK) ? "sign" : w.startsWith(TASK_MARK) ? "task" : isNumber(w) ? "number" : "word";
    type Change = {
        at: number;
        steps: Step[];
        why: "meaning" | "replaced" | "plain" | "fix";
    };
    const changes: Change[] = [];
    const edits: {
        start: number;
        end: number;
        text: string;
    }[] = [];
    const orig = (ai: number[]) => before.slice(A[ai[0]].start, A[ai[ai.length - 1]].end);
    let whole = 0;
    for (const h of hunks) {
        const a1 = h.a0 + h.del.length, b1 = h.b0 + h.ins.length;
        if (h.del.length * h.ins.length > 40000) {
            whole += Math.max(h.del.length, h.ins.length);
            if (h.del.length && h.ins.length)
                edits.push({ start: B[h.b0].start, end: B[b1 - 1].end, text: before.slice(A[h.a0].start, A[a1 - 1].end) });
            continue;
        }
        const steps = alignHunk(h.del, h.ins).path.map((st) => ({ ...st, a: st.a.map((x) => x + h.a0), b: st.b.map((x) => x + h.b0) }));
        const adds = steps.filter((st) => st.op === "add"), used = new Set<Step>();
        for (const rm of steps.filter((st) => st.op === "remove")) {
            const w = A[rm.a[0]].w, mate = adds.find((ad) => !used.has(ad) && kind(B[ad.b[0]].w) === kind(w));
            if (mate) {
                used.add(mate);
                changes.push({ at: B[mate.b[0]].start, steps: [rm, mate], why: "replaced" });
            }
            else
                changes.push({ at: -1, steps: [rm], why: meaning(w) ? "meaning" : "plain" });
        }
        for (const ad of adds)
            if (!used.has(ad))
                changes.push({ at: B[ad.b[0]].start, steps: [ad], why: meaning(B[ad.b[0]].w) ? "meaning" : "plain" });
        for (const st of steps)
            if (st.op === "fix")
                changes.push({ at: B[st.b[0]].start, steps: [st], why: "fix" });
        for (const c of changes)
            if (c.at === -1) {
                const k = steps.indexOf(c.steps[0]), before_ = steps.slice(0, k).reverse().find((st) => st.b.length);
                c.at = before_ ? B[before_.b[before_.b.length - 1]].end : h.b0 > 0 ? B[h.b0 - 1].end : (B[0]?.start ?? 0);
            }
    }
    const revert = new Set(changes.filter((c) => c.why === "meaning" || c.why === "replaced"));
    const plain = changes.filter((c) => c.why === "plain"), fixes = changes.filter((c) => c.why === "fix");
    if (plain.length > addRemoveLimit(words))
        for (const c of plain)
            revert.add(c);
    if (fixes.length > fixLimit(words))
        for (const c of fixes)
            revert.add(c);
    if (whole + revert.size > Math.max(8, words / 3))
        return { ok: false, kept: 0, check: strict };
    for (const c of revert) {
        const [first, second] = c.steps;
        if (c.why === "replaced" || first.op === "fix") {
            const a = first.op === "fix" ? first.a : first.a, b = first.op === "fix" ? first.b : second.b;
            edits.push({ start: B[b[0]].start, end: B[b[b.length - 1]].end, text: orig(a) });
        }
        else if (first.op === "add") {
            let start = B[first.b[0]].start, end = B[first.b[0]].end;
            for (const mark of ["**", "__", "~~", "*", "_", "`"])
                if (after.slice(start - mark.length, start) === mark && after.slice(end, end + mark.length) === mark) {
                    start -= mark.length;
                    end += mark.length;
                    break;
                }
            if (/[ \t]/.test(after[end] ?? ""))
                end++;
            else if (/[ \t]/.test(after[start - 1] ?? ""))
                start--;
            edits.push({ start, end, text: "" });
        }
        else {
            const ai = first.a[0], gap = ai > 0 ? before.slice(A[ai - 1].end, A[ai].start) : "";
            const space = /^[ \t]+$/.test(gap) ? gap : " ";
            edits.push(c.at === 0 && ai === 0 ? { start: 0, end: 0, text: orig(first.a) + " " } : { start: c.at, end: c.at, text: space + orig(first.a) });
        }
    }
    const kept = revert.size + (whole ? 1 : 0);
    let merged = "", cursor = 0;
    const spots: number[] = [];
    for (const e of edits.sort((x, y) => x.start - y.start || x.end - y.end)) {
        const start = Math.max(e.start, cursor);
        merged += after.slice(cursor, start);
        spots.push(merged.length);
        merged += e.text;
        spots.push(merged.length);
        cursor = Math.max(cursor, e.end);
    }
    merged += after.slice(cursor);
    const body = tidyAt(merged, spots);
    const check = compareWords(before, body);
    return check.ok ? { ok: true, body, kept, check } : { ok: false, kept, check };
}
export function unwrapReply(text: string): string {
    const m = /^\s*```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
    return (m ? m[1] : text).trim();
}
const REFUSALS = {
    too_different: "The formatter changed the wording, so nothing was changed. Your text is as you left it.",
    words_added_or_removed: "The formatter added or removed words, so nothing was changed. Your text is as you left it.",
    words_replaced: "The formatter replaced words with different ones, so nothing was changed. Your text is as you left it.",
    too_many_fixes: "The formatter changed too many words to call them typo fixes, so nothing was changed.",
    numbers_changed: "The formatter changed a number, so nothing was changed. Your text is as you left it.",
    negation_changed: "The formatter added, removed or changed a negation (not, no, never, n't), so nothing was changed.",
    html_added: "The formatter added raw HTML, which the wiki hides, so nothing was changed. Your text is as you left it.",
    hidden_added: "The formatter put text into a hidden Markdown comment or link definition, so nothing was changed.",
    tasks_changed: "The formatter changed a task's done or not-done box, so nothing was changed. Your text is as you left it.",
    links_changed: "The formatter changed a link, so nothing was changed. Your text is as you left it.",
    signs_changed: "The formatter changed a comparison sign (<, >, =), so nothing was changed. Your text is as you left it.",
} as const;
const NOTE_WORDS = 5;
const noteWords = (check: WordCheck) => ({ added_words: check.addedWords.slice(0, NOTE_WORDS), removed_words: check.removedWords.slice(0, NOTE_WORDS),
    fixes: check.fixes.slice(0, NOTE_WORDS) });
export const maskKeys = (line: string) => line.replace(/sk-or-[A-Za-z0-9_-]*/g, "sk-or-…").replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-…");
export function mountWikiAutoformat(app: Hono, db: DB, deps: AutoformatDeps): void {
    const log = (line: string) => (deps.log ?? console.log)(maskKeys(`earmark wiki-autoformat: ${line}`));
    const now = deps.now ?? Date.now;
    const recent: number[] = [];
    let inFlight = false;
    const route = "/api/v1/wiki/autoformat";
    const owner = (c: any, write: boolean): string | Response => {
        if (c.req.header("authorization"))
            return c.json({ error: "Only Owner can autoformat, from the signed-in Earmark page." }, 403);
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Sign in to autoformat." }, 401);
        const origin = verifiedBrowserOrigin(c, deps.originPolicy());
        if (!origin || !sameBrowserOrigin(c, origin) || (write && !validBrowserCsrf(c, principal)))
            return c.json({ error: "Autoformat from the signed-in Earmark page (same origin, JSON and its CSRF token)." }, 403);
        return principal;
    };
    app.get(route, (c) => {
        c.header("Cache-Control", "private, no-store");
        const principal = owner(c, false);
        if (principal instanceof Response)
            return principal;
        const cfg = deps.config?.() ?? {};
        let key = true;
        try {
            key = deps.keyAvailable ? deps.keyAvailable() : true;
        }
        catch { }
        return c.json({ enabled: deps.allowed(), key_available: key, available: deps.allowed() && key,
            model: autoformatModel(deps.classifier(), cfg), max_chars: AUTOFORMAT_MAX_CHARS, csrf_token: browserCsrf(principal) });
    });
    app.post(route, bodyLimit({ maxSize: 512000, onError: (c) => { log("refused reason=request_too_large"); return c.json({ error: `Pages up to ${AUTOFORMAT_MAX_CHARS.toLocaleString("en")} characters can be autoformatted.` }, 413); } }), async (c) => {
        c.header("Cache-Control", "private, no-store");
        const principal = owner(c, true);
        if (principal instanceof Response) {
            log(`refused reason=not_owner status=${principal.status}`);
            return principal;
        }
        const cfg = deps.config?.() ?? {};
        if (!deps.allowed()) {
            log("refused reason=disabled");
            return c.json({ error: "Autoformat is turned off on this hub." }, 503);
        }
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.body !== "string" || Object.keys(b).some((k) => k !== "body")) {
            log("refused reason=bad_request");
            return c.json({ error: "Send {\"body\": \"<the page text>\"}." }, 400);
        }
        const text: string = b.body;
        const chars = text.length;
        if (!text.trim()) {
            log("refused reason=empty");
            return c.json({ error: "There is no text to format yet." }, 400);
        }
        if (chars > AUTOFORMAT_MAX_CHARS) {
            log(`refused reason=too_long chars=${chars}`);
            return c.json({ error: `Pages up to ${AUTOFORMAT_MAX_CHARS.toLocaleString("en")} characters can be autoformatted.` }, 413);
        }
        if (credentialShaped(text)) {
            log(`refused reason=credential_shaped chars=${chars}`);
            return c.json({ error: "This page looks like it contains a key, token or password, so it was not sent to the formatter. Remove it (keep secrets in Settings → Logins) and try again.", reason: "credential_shaped" }, 422);
        }
        const t = now();
        while (recent.length && recent[0] <= t - 3600000)
            recent.shift();
        if (recent.length >= AUTOFORMAT_HOURLY_LIMIT) {
            log("refused reason=hourly_limit");
            return c.json({ error: "Autoformat has run 60 times in the last hour. Try again later." }, 429);
        }
        if (inFlight) {
            log("refused reason=busy");
            return c.json({ error: "Another autoformat is still running. Try again in a moment." }, 429);
        }
        const model = autoformatModel(deps.classifier(), cfg);
        inFlight = true;
        recent.push(t);
        const started = now();
        try {
            let key: string | null, reason: string | null;
            try {
                ({ key, reason } = await deps.key());
            }
            catch {
                key = null;
                reason = "key lookup failed";
            }
            if (!key) {
                log(`refused reason=no_key detail=${JSON.stringify(reason ?? "none").slice(0, 120)}`);
                return c.json({ error: "Autoformat uses the classifier's OpenRouter key, and none is available on the hub right now (Settings → Connections)." }, 503);
            }
            if (!deps.allowed())
                return c.json({ error: "Autoformat is turned off on this hub." }, 503);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? AUTOFORMAT_TIMEOUT_MS);
            let cancelled = false;
            const gone = () => { cancelled = true; controller.abort(); };
            c.req.raw.signal?.addEventListener("abort", gone, { once: true });
            let reply: string, finish: string | null = null;
            try {
                const res = await (deps.fetch ?? fetch)(deps.url ?? OPENROUTER_URL, {
                    method: "POST", signal: controller.signal, redirect: "error",
                    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                    body: JSON.stringify({ model, temperature: 0, max_tokens: Math.min(32000, Math.ceil(chars / 2) + 1000),
                        messages: [{ role: "system", content: AUTOFORMAT_SYSTEM }, { role: "user", content: text }] }),
                });
                if (!res.ok) {
                    await res.body?.cancel().catch(() => { });
                    log(`failed reason=provider_status status=${res.status} model=${model} ms=${now() - started}`);
                    return c.json({ error: `The formatter did not answer (OpenRouter ${res.status}). Your text is unchanged.` }, 502);
                }
                const data = await res.json() as any;
                const content = data?.choices?.[0]?.message?.content;
                finish = typeof data?.choices?.[0]?.finish_reason === "string" ? data.choices[0].finish_reason : null;
                if (typeof content !== "string") {
                    log(`failed reason=no_text model=${model} ms=${now() - started}`);
                    return c.json({ error: "The formatter returned nothing. Your text is unchanged." }, 502);
                }
                reply = unwrapReply(content);
            }
            catch (e) {
                if (cancelled) {
                    log(`cancelled model=${model} ms=${now() - started}`);
                    return c.json({ error: "Cancelled. Your text is unchanged." }, 499 as any);
                }
                const timedOut = controller.signal.aborted;
                log(`failed reason=${timedOut ? "timeout" : "network"} model=${model} ms=${now() - started}${timedOut ? "" : ` error=${(e as Error)?.name ?? "Error"}`}`);
                return c.json({ error: timedOut ? "The formatter took too long. Your text is unchanged." : "The formatter could not be reached. Your text is unchanged." }, timedOut ? 504 : 502);
            }
            finally {
                clearTimeout(timer);
                c.req.raw.signal?.removeEventListener("abort", gone);
            }
            if (finish === "length") {
                log(`refused reason=truncated model=${model} chars=${chars} ms=${now() - started}`);
                return c.json({ error: "The formatter stopped before the end of the page, so nothing was changed.", reason: "truncated" }, 422);
            }
            const merged = mergeReply(text, reply), check = merged.check;
            const counts = `words=${check.words} fixed=${check.fixed} added=${check.added} removed=${check.removed} kept=${merged.kept}`;
            if (!merged.ok) {
                const reason = check.ok ? "too_different" : check.reason;
                log(`refused reason=${reason} model=${model} chars=${chars} ${counts} ms=${now() - started}`);
                return c.json({ error: REFUSALS[reason], reason, fixed: check.fixed, added: check.added, removed: check.removed, ...noteWords(check) }, 422);
            }
            log(`ok model=${model} chars=${chars} out_chars=${merged.body.length} ${counts} ms=${now() - started}`);
            return c.json({ body: merged.body, model, fixed: check.fixed, added: check.added, removed: check.removed, kept: merged.kept, ...noteWords(check), unchanged: merged.body === text.trim() });
        }
        finally {
            inFlight = false;
        }
    });
}
