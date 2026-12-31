import { ownerRunMark } from "./owner-runs.js";
import { claudeLoginRefused, LOGIN_REFUSAL, LOGIN_WINDOW_MS, recentClaudeLoginChange } from "./claude-login-watch.js";
import { noteJobWindowOverlap } from "./device-jobs.js";
import { currentHarnessQuota, runningModelFor } from "./harness-versions.js";
import { claudePaneModel } from "./session-process.js";
import { answeredSQL, newestPendingAddressed, oldestPendingAddressed, PENDING_MAIL_WINDOW_MS, scanUnreadAgentBacklogs } from "./ledger-mail.js";
import { savedIdle, STALLED_COMPOSER_MS } from "./runtime.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { postUpdate } from "./for-you-updates.js";
import { TmuxRuntime, UUID, transcriptFile, type Pane } from "./tmux-runtime.js";
import { recordMessage } from "./team-space.js";
import { credentialShaped, redactCredentials } from "./wiki-upkeep.js";
import { heartbeatOrdinaryMs, heartbeatSettings, queuePlatformWake, wakeLabel } from "./wake-requests.js";
import { detachedThrough } from "./launch-parents.js";
import { answerKeep, autocompactDefaultDialog, type KeepOutcome } from "./autocompact-keep.js";
export const STUCK_MS = 10 * 60000;
export const PENDING_WORK_MS = 15 * 60000;
export const STUCK_PASS_MS = 5 * 60000;
export const STALL_NOTE_MARGIN_MS = STUCK_PASS_MS;
export const WAKE_FAILED_MS = 10 * 60000;
export type Dialog = {
    kind: "idle" | "stalled" | "feedback" | "autocompact" | "permission" | "destructive" | "privacy" | "trust" | "limit" | "login" | "approval" | "unknown" | "compacting" | "frozen";
    risk: "harmless" | "risky";
    title: string;
    detail: string;
    options: string;
};
export const DIALOG_KINDS: readonly Dialog["kind"][] = ["idle", "stalled", "feedback", "autocompact", "permission", "destructive", "privacy", "trust", "limit", "login", "approval", "unknown", "compacting", "frozen"];
const HOOK_CONFIRM = /\bHook \S+ requires confirmation\b/;
const DESTRUCTIVE = /\bdangerous\b|\brm\s+(?:-[a-z]*[rf][a-z]*\b|--recursive|--force)|\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push\b[^\n]*\s(?:--force(?:-with-lease)?|-f)\b|branch\s+-D)|\bdrop\s+(?:table|database|schema)\b|\btruncate\s+table\b|\bmkfs\b|\bdd\s+if=|\bshred\b/i;
const strip = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
export const FEEDBACK_DETAIL = "Claude's feedback draft card sits over the composer and holds every wake. Fix: press 0 in the pane (dismiss). Never 2 (it sends the report).";
const RULE = /^[\s─━╌═│┃]+$/;
export function cutSidePanel(rows: string[]): string[] {
    return splitSidePanel(rows).rows;
}
function splitSidePanel(rows: string[]): {
    rows: string[];
    panel: string[];
} {
    const none = { rows, panel: [] as string[] };
    const isRule = (r: string | undefined) => /^─{8,}$/.test(r ?? "");
    let c = -1;
    for (let k = rows.length - 2; k >= 1; k--)
        if (/^[❯>](?:\s|$)/.test(rows[k]) && isRule(rows[k - 1]) && isRule(rows[k + 1])) {
            c = k;
            break;
        }
    if (c < 0)
        return none;
    const above = rows.slice(0, c - 1);
    const filled = above.filter(r => r.trim());
    const last = filled[filled.length - 1];
    if (!last || !last.endsWith("│"))
        return none;
    const col = last.length - 1;
    if (col < 1 || filled.length < 2 || !filled.every(r => r[col] === "│"))
        return none;
    return { rows: [...above.map(r => r.slice(0, col).replace(/\s+$/, "")), ...rows.slice(c - 1)], panel: above.map(r => r.slice(col + 1)) };
}
function panelTextNotClear(panel: string[]): boolean {
    const text = panel.join("\n");
    if (!text.trim())
        return false;
    if (classifyDialog(text) !== null)
        return true;
    if (/\b\d (?:to )?(?:review|send|dismiss)\b/i.test(text))
        return true;
    if (panel.some(r => /^\s*[❯>›]?\s*\d+[.)]\s/.test(r)))
        return true;
    return /\bpress\s+\S+/i.test(text) || /\b\d\s+to\s+\w+/i.test(text) || /\b(?:esc|enter|return|tab|space|ctrl\S*|shift\S*)\s+to\b/i.test(text);
}
export function classifyDialog(screen: string): Dialog | null {
    const rows = cutSidePanel(strip(screen).split("\n").map(r => r.replace(/\s+$/, ""))).filter(r => r.trim());
    const tail = rows.slice(-30), text = tail.join("\n");
    const before = (marker: RegExp, n: number) => {
        const at = tail.findIndex(r => marker.test(r));
        return tail.slice(Math.max(0, at - n), at).filter(r => !RULE.test(r)).map(r => r.replace(/^[\s│]+/, "").trim()).join(" / ");
    };
    const feedbackControls = /^\s*1 (?:to )?review\s*[·|]\s*2 (?:to )?send\s*[·|]\s*0 (?:to )?dismiss(?:\s*\+\d+ more queued)?\s*$/i;
    const unboxed = (r: string) => /^\s*│ (.*)│$/.exec(r)?.[1] ?? r;
    if (tail.some(r => feedbackControls.test(unboxed(r))) && /feedback draft|drafted:/i.test(text))
        return { kind: "feedback", risk: "risky", title: "Feedback draft over the composer", detail: FEEDBACK_DETAIL, options: "1 to review | 2 to send | 0 to dismiss" };
    const composer = tail.some((r, i) => i >= tail.length - 5 && i > 0 && RULE.test(tail[i - 1]) && RULE.test(tail[i + 1] ?? "") && /^\s*[❯>](?:\s|$)/.test(r));
    if (composer)
        return null;
    const optionRows = (marker: RegExp) => tail.slice(tail.findIndex(r => marker.test(r)) + 1).map(r => r.replace(/^[\s❯›]+/, "").trim()).filter(Boolean).slice(0, 4).join(" | ");
    if (/Want to autocompact at \S+ tokens instead\?/.test(text) && /enter confirm\s*\S?\s*esc not now\s*$/i.test(rows[rows.length - 1] ?? ""))
        return { kind: "autocompact", risk: "harmless", title: "Autocompact suggestion", detail: tail.find(r => /Want to autocompact/.test(r))!.trim(), options: "Esc = not now" };
    const offer = autocompactOffer(tail);
    if (offer)
        return { kind: "autocompact", risk: "harmless", title: "Autocompact suggestion", detail: offer.detail, options: "Esc = not now" };
    const keepQ = autocompactDefaultDialog(screen);
    if (keepQ)
        return { kind: "autocompact", risk: "harmless", title: KEEP_TITLE, detail: `Autocompact now defaults to ${keepQ.size} tokens`, options: `${keepQ.keepLabel} = keep (Esc or waiting leaves ${keepQ.size})` };
    if (/Do you want to (?:proceed|make this edit|create|allow|run)[^?]{0,60}\?/.test(text) && /esc to cancel/i.test(text)) {
        const q = /Do you want to [^?]{1,60}\?/;
        const at = tail.findIndex(r => q.test(r));
        let top = at;
        while (top > 0 && at - top < 12 && !/^[\s─━═]{8,}$/.test(tail[top - 1]))
            top--;
        const own = tail.slice(top, at).join("\n");
        const footer = tail.findIndex((r, i) => i > at && /esc to cancel/i.test(r));
        const options = tail.slice(at + 1, footer > at ? footer : at + 10).filter(r => !RULE.test(r)).map(r => r.replace(/^[\s❯›]+/, "").trim()).filter(Boolean).slice(0, 9).join(" | ");
        const shown = [...tail.slice(top, at).filter(r => !RULE.test(r)).map(r => r.replace(/^[\s│]+/, "").trim()).filter(Boolean).slice(-8), tail[at].replace(/^[\s│]+/, "").trim()].join(" / ");
        if (HOOK_CONFIRM.test(own)) {
            const reason = tail.slice(top, at).findIndex(r => HOOK_CONFIRM.test(r));
            const said = tail.slice(top + reason, at).filter(r => !RULE.test(r)).map(r => r.replace(/^[\s│]+/, "").trim()).filter(Boolean);
            return { kind: "privacy", risk: "risky", title: "Hook confirmation", detail: [...said, tail[at].replace(/^[\s│]+/, "").trim()].join(" / "), options };
        }
        if (DESTRUCTIVE.test(own))
            return { kind: "destructive", risk: "risky", title: "Destructive confirmation", detail: shown, options };
        return { kind: "permission", risk: "risky", title: "Permission prompt", detail: before(q, 6), options };
    }
    if (/Would you like to run the following command\?|Allow Codex to|approval required/i.test(text)) {
        const q = /Would you like to run the following command\?|Allow Codex to|approval required/i;
        const shown = tail.slice(tail.findIndex(r => q.test(r))).filter(r => !RULE.test(r));
        if (DESTRUCTIVE.test(shown.join("\n")))
            return { kind: "destructive", risk: "risky", title: "Destructive confirmation", detail: shown.slice(0, 6).join(" / "), options: "" };
        return { kind: "approval", risk: "risky", title: "Approval prompt", detail: shown.slice(0, 6).join(" / "), options: "" };
    }
    if (/Is this a project you created or one you trust/.test(text))
        return { kind: "trust", risk: "risky", title: "Trust-folder question", detail: (tail.find(r => /^\s*\//.test(r)) ?? "").trim(), options: optionRows(/Security guide/) };
    if (/Approaching rate limits/i.test(text) && /^\s*[›❯]?\s*\d\.\s*(?:Switch to|Keep current model)/m.test(text) && /enter select/i.test(text)) {
        const q = /^\s*Switch to .+\?\s*$/;
        return { kind: "limit", risk: "risky", title: "Model-switch question", detail: ["Approaching rate limits", (tail.find(r => q.test(r)) ?? "").trim()].filter(Boolean).join(" / "), options: optionRows(q) };
    }
    const LIMIT = /hit your (?:\w+ )?limit|limit reached|usage credits|extra usage/i;
    if (LIMIT.test(text)) {
        const lastWhere = (ok: (r: string) => boolean) => { for (let i = tail.length - 1; i >= 0; i--)
            if (ok(tail[i]))
                return i; return -1; };
        const last = lastWhere(r => LIMIT.test(r));
        const box = lastWhere(r => /^\s*›(?:\s|$)/.test(r));
        const after = tail.slice(last + 1, box > last ? box : tail.length);
        if (!after.some(r => /^\s*[›•]\s|Heads up,/.test(r)))
            return { kind: "limit", risk: "risky", title: "Usage limit", detail: tail[last].trim(), options: "" };
    }
    if (/Please run \/login|not logged in|login required|Select login method/i.test(text))
        return { kind: "login", risk: "risky", title: "Sign-in needed", detail: (tail.find(r => /login|logged in/i.test(r)) ?? "").trim(), options: "" };
    if (/enter to confirm|press enter to continue|esc to cancel/i.test(text) && /^\s*[❯›]\s*\d?\.?\s*\S/m.test(text))
        return { kind: "unknown", risk: "risky", title: "Unrecognised dialog", detail: tail.filter(r => !RULE.test(r)).slice(-6).join(" / ").slice(0, 400), options: "" };
    return null;
}
const AC_FOOTER = /^\s*↑\/↓ choose · ←\/→ change size · enter confirm · esc not now$/;
const AC_TITLE = /^\s*We recommend compacting earlier$/;
const AC_KEEP = /^\s*(?:❯\s+)?Keep \S.*$/;
const AC_PICK = /^\s*(?:❯\s+)?Autocompact at ‹ (\S+) › tokens$/;
const AC_DESC = /^\s*This conversation is at \S+, so it will be summarized on your next message\.$/;
const AGENT_ROW = /^\s*[⏺◯] \S/;
function autocompactOffer(tail: string[]): {
    detail: string;
    footer: number;
} | null {
    const footers = tail.flatMap((r, i) => AC_FOOTER.test(r) ? [i] : []);
    if (footers.length !== 1)
        return null;
    const f = footers[0], after = tail.slice(f + 1);
    if (after.length > 8 || !after.every(r => AGENT_ROW.test(r)))
        return null;
    let o = f;
    while (o > 0 && f - o < 3 && (AC_KEEP.test(tail[o - 1]) || AC_PICK.test(tail[o - 1]) || AC_DESC.test(tail[o - 1])))
        o--;
    const opts = tail.slice(o, f);
    const keep = opts.filter(r => AC_KEEP.test(r)), pick = opts.findIndex(r => AC_PICK.test(r)), desc = opts.findIndex(r => AC_DESC.test(r));
    if (keep.length !== 1 || pick < 0 || opts.filter(r => AC_PICK.test(r)).length !== 1 || opts.filter(r => AC_DESC.test(r)).length > 1)
        return null;
    if (opts.length !== 2 + (desc < 0 ? 0 : 1) || (desc >= 0 && desc !== pick + 1))
        return null;
    if (opts.filter(r => /^\s*❯\s/.test(r)).length !== 1 || (desc >= 0 && /^\s*❯/.test(opts[desc])))
        return null;
    let t = -1;
    for (let i = o - 1; i >= 0 && o - i <= 16; i--)
        if (AC_TITLE.test(tail[i])) {
            t = i;
            break;
        }
    if (t < 1 || !/^─{8,}$/.test(tail[t - 1].trim()))
        return null;
    const body = tail.slice(t + 1, o).map(r => r.trim()).join(" ");
    const q = /^Each message re-sends the whole conversation, .* Want to autocompact at (\S+) tokens instead\? Your model doesn't change\. Switch back any time with \/autocompact\.$/.exec(body);
    if (!q || q[1] !== AC_PICK.exec(opts[pick])![1])
        return null;
    return { detail: `Want to autocompact at ${q[1]} tokens instead? (We recommend compacting earlier)`, footer: f };
}
export const KEEP_TITLE = "Autocompact default question";
const KEEP_ACTION: Record<KeepOutcome, StuckReport["action"]> = { kept: "dismissed", persisted: "dismiss_failed", skipped: "dismiss_skipped" };
const keepLog = (msg: string) => console.log(`[stuck] autocompact-default question: ${msg}`);
const KIND_LABEL: Record<Dialog["kind"], string> = { idle: "Idle composer", stalled: "Composer reads busy over a finished turn", feedback: "Feedback draft over the composer", autocompact: "Autocompact suggestion", permission: "Permission prompt", approval: "Approval prompt",
    destructive: "Destructive confirmation", privacy: "Hook confirmation", trust: "Trust-folder question", limit: "Usage limit", login: "Sign-in needed", unknown: "Unrecognised dialog",
    compacting: "Compacting", frozen: "Frozen busy screen" };
const SPINNER_ROW = /^\s*[✻✢✳✶✽✺✹✷✸·*] \S[^\n]*…\s*\((?:\d+h )?(?:\d+m )?\d+s\b/u;
const CODEX_STATUS_ROW = /^\s*•\s+\S[^\n]*\((?:\d+h )?(?:\d+m )?\d+s\s*•\s*esc to interrupt\)/;
const FOOTER_INTERRUPT = /^\s*⏵⏵ [^\n]*·\s*esc to interrupt\s*$/;
export function screenActivity(screen: string): {
    compacting: string | null;
    busy: string | null;
} {
    const rows = cutSidePanel(strip(screen).split("\n").map(r => r.replace(/\s+$/, ""))).filter(r => r.trim()).slice(-12);
    const compacting = rows.find(r => /^\s*[·✢✳✶✻✽]\s+Compacting(?: conversation| context)?(?:…|\.\.\.)/.test(r));
    const panel = (r: string) => /^\s*[⏺◯]\s/u.test(r);
    let at = rows.length - 1;
    while (at >= 0 && !FOOTER_INTERRUPT.test(rows[at]))
        at--;
    const footer = at >= 0 && rows.slice(at + 1).every(panel) ? rows[at] : undefined;
    const busy = [...rows].reverse().find(r => SPINNER_ROW.test(r) || CODEX_STATUS_ROW.test(r)) ?? footer;
    return { compacting: compacting ? compacting.trim().replace(/\s*\(.*$/, "") : null, busy: busy ? busy.trim() : null };
}
export type StuckReport = {
    pane_id: string;
    launch_id: number;
    session_uuid: string;
    harness: string;
    kind: Dialog["kind"];
    risk: Dialog["risk"];
    title: string;
    detail: string;
    options: string;
    stuck_min: number;
    work_episode?: string;
    action: "reported" | "dismissed" | "dismiss_failed" | "dismiss_skipped";
};
export class DialogWatch {
    private seen = new Map<string, {
        hash: string;
        since: number;
    }>();
    observe(pane: Pane, dialog: Dialog | null, now: number): number {
        const key = `${pane.id}:${pane.launch_id}:${pane.session_uuid}`;
        if (!dialog) {
            this.seen.delete(key);
            return 0;
        }
        const hash = createHash("sha256").update(`${dialog.kind}\n${dialog.detail}\n${dialog.options}`).digest("hex");
        const old = this.seen.get(key);
        if (!old || old.hash !== hash) {
            this.seen.set(key, { hash, since: now });
            return 0;
        }
        return now - old.since;
    }
    forget(live: Set<string>) { for (const k of [...this.seen.keys()])
        if (!live.has(k))
            this.seen.delete(k); }
}
export class PendingWorkWatch {
    private seen = new Map<string, {
        state: string;
        since: number;
        last: number;
        episode: string;
    }>();
    observe(pane: Pane, state: string | null, now: number): {
        ms: number;
        episode: string;
    } | null {
        const key = `${pane.id}:${pane.launch_id}:${pane.session_uuid}:${pane.pid}`;
        if (!state) {
            this.seen.delete(key);
            return null;
        }
        let old = this.seen.get(key);
        if (!old || old.state !== state || now - old.last > 6 * 60000 || now < old.last) {
            old = { state, since: now, last: now, episode: randomUUID() };
            this.seen.set(key, old);
        }
        old.last = now;
        return { ms: now - old.since, episode: old.episode };
    }
    forget(live: Set<string>) { for (const key of this.seen.keys())
        if (!live.has(key))
            this.seen.delete(key); }
}
export const STALLED_SCREENS = path.join(os.homedir(), ".earmark-private", "stalled-screens");
const STALLED_KEEP = 10;
const savedEpisodes = new Set<string>();
export function saveStalledScreen(dir: string, episode: string, paneId: string, screen: string, now: number): string | null {
    if (savedEpisodes.has(episode))
        return null;
    savedEpisodes.add(episode);
    try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        const file = path.join(dir, `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${paneId.replace(/\W/g, "")}-${episode.slice(0, 8)}.txt`);
        fs.writeFileSync(file, strip(screen).split("\n").slice(-60).join("\n") + "\n", { mode: 0o600, flag: "wx" });
        const old = fs.readdirSync(dir).filter(f => {
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+-[a-f0-9]{8}\.txt$/.test(f))
                return false;
            const stat = fs.lstatSync(path.join(dir, f));
            return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.();
        }).sort();
        for (const f of old.slice(0, Math.max(0, old.length - STALLED_KEEP)))
            fs.rmSync(path.join(dir, f), { force: true });
        return file;
    }
    catch {
        return null;
    }
}
function settled(screen: string): string {
    const rows = strip(screen).split("\n").map(r => r.replace(/\s+$/, ""));
    let f = -1;
    for (let i = rows.length - 1; i >= 0; i--)
        if (AC_FOOTER.test(rows[i])) {
            f = i;
            break;
        }
    if (f < 0 || !rows.slice(f + 1).every(r => !r.trim() || AGENT_ROW.test(r)))
        return strip(screen);
    return rows.slice(0, f + 1).join("\n");
}
export async function dismissAutocompact(runtime: TmuxRuntime, pane: Pane, shown: string, settleMs = 800): Promise<StuckReport["action"]> {
    const now = () => runtime.screen(pane.id);
    const same = () => { const p = runtime.panes(true).find(x => x.id === pane.id); return !!p && !p.dead && p.pid === pane.pid && p.launch_id === pane.launch_id && p.session_uuid === pane.session_uuid; };
    if (autocompactDefaultDialog(shown)) {
        if (/esc to interrupt/i.test(strip(shown)))
            return "dismiss_skipped";
        const r = await answerKeep({ read: now, key: k => runtime.run(["send-keys", "-t", pane.id, k]), sleep: ms => new Promise(res => setTimeout(res, ms)), same }, shown, 300, settleMs);
        keepLog(`doctor ${r.outcome} (${r.reason}) pane=${pane.id} launch=${pane.launch_id} pid=${pane.pid}`);
        return KEEP_ACTION[r.outcome];
    }
    const check = (screen: string) => classifyDialog(screen)?.kind === "autocompact" && !/esc to interrupt/i.test(strip(screen)) && !strip(screen).split("\n").some(r => SPINNER_ROW.test(r)) && settled(screen) === settled(shown);
    if (!same() || !check(now()))
        return "dismiss_skipped";
    runtime.run(["send-keys", "-t", pane.id, "Escape"]);
    await new Promise(r => setTimeout(r, settleMs));
    return classifyDialog(now())?.kind === "autocompact" ? "dismiss_failed" : "dismissed";
}
export type StuckOptions = {
    stalledScreens?: string;
    runtime?: TmuxRuntime;
    fetch?: typeof fetch;
    now?: () => number;
    autoDismiss?: boolean;
    watch?: DialogWatch;
    settleMs?: number;
    pendingWatch?: PendingWorkWatch;
    savedIdle?: typeof savedIdle;
    harnessModel?: typeof claudePaneModel;
};
const defaultWatch = new DialogWatch(), defaultPendingWatch = new PendingWorkWatch();
let checking = false;
export async function runStuckPromptPass(hubUrl: string, token: string, options: StuckOptions = {}): Promise<StuckReport[]> {
    if (checking)
        return [];
    checking = true;
    const runtime = options.runtime ?? new TmuxRuntime(), now = options.now ?? Date.now, watch = options.watch ?? defaultWatch, pendingWatch = options.pendingWatch ?? defaultPendingWatch;
    const request: typeof fetch = (url, init = {}) => (options.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(10000) });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const reports: StuckReport[] = [];
    try {
        const policyRes = await request(`${hubUrl}/api/v1/ledger/panes/stuck-policy`, { headers });
        const wakesRes = await request(`${hubUrl}/api/v1/ledger/wake-requests/pending`, { headers });
        if (!policyRes.ok || !wakesRes.ok)
            return [];
        const policy = await policyRes.json() as {
            incognito_launches: number[];
            watch_sessions?: string[];
            pending_sessions?: string[];
            resident_session_uuid?: string | null;
        };
        const wakes = await wakesRes.json() as {
            session_uuid?: string;
        }[];
        const waiting = new Set([...(Array.isArray(wakes) ? wakes : []).flatMap(w => typeof w.session_uuid === "string" ? [w.session_uuid.toLowerCase()] : []),
            ...(Array.isArray(policy.watch_sessions) ? policy.watch_sessions : []).flatMap(u => typeof u === "string" && UUID.test(u) ? [u.toLowerCase()] : [])]);
        const pending = new Set([...(Array.isArray(wakes) ? wakes : []).flatMap(w => typeof w.session_uuid === "string" ? [w.session_uuid.toLowerCase()] : []),
            ...(policy.pending_sessions ?? []).map(u => u.toLowerCase())]);
        const live = new Set<string>(), pendingLive = new Set<string>();
        for (const pane of runtime.panes(true)) {
            if (pane.dead || pane.managed === false || policy.incognito_launches.includes(pane.launch_id))
                continue;
            live.add(`${pane.id}:${pane.launch_id}:${pane.session_uuid}`);
            pendingLive.add(`${pane.id}:${pane.launch_id}:${pane.session_uuid}:${pane.pid}`);
            const screen = runtime.screen(pane.id);
            const resident = policy.resident_session_uuid === pane.session_uuid.toLowerCase();
            const model = runningModelFor(screen, pane.id, () => (options.harnessModel ?? claudePaneModel)(pane));
            const quota = currentHarnessQuota(screen, model);
            const dialog = !resident && quota ? null : classifyDialog(screen);
            const stuck = watch.observe(pane, dialog, now());
            const uuid = (pane.session_uuid ?? "").toLowerCase();
            const hasWork = UUID.test(uuid) && pending.has(uuid);
            let idle = false, stalled = false;
            if (hasWork && !dialog && !quota) {
                try {
                    idle = runtime.idle(pane.id, pane.harness) && (options.savedIdle ?? savedIdle)(pane.harness, uuid, 0);
                }
                catch { }
                if (!idle)
                    try {
                        stalled = (options.savedIdle ?? savedIdle)(pane.harness, uuid, STALLED_COMPOSER_MS);
                    }
                    catch { }
            }
            const state = hasWork && (dialog || idle || stalled) ? dialog ? `${dialog.kind}\n${dialog.detail}\n${dialog.options}` : idle ? "idle" : "stalled" : null;
            const stall = pendingWatch.observe(pane, state, now());
            if (hasWork && !resident && (!dialog || dialog.kind === "feedback" || !waiting.has(uuid))) {
                if (!stall || stall.ms <= PENDING_WORK_MS)
                    continue;
                const d = dialog ?? (idle ? { kind: "idle" as const, risk: "risky" as const, title: "Idle composer", detail: "", options: "" }
                    : { kind: "stalled" as const, risk: "risky" as const, title: "Composer reads busy", detail: "", options: "" });
                if (!dialog && !idle)
                    saveStalledScreen(options.stalledScreens ?? STALLED_SCREENS, stall.episode, pane.id, screen, now());
                reports.push({ pane_id: pane.id, launch_id: pane.launch_id, session_uuid: uuid, harness: pane.harness, ...d,
                    stuck_min: Math.floor(stall.ms / 60000), action: "reported", work_episode: stall.episode });
                continue;
            }
            if (!dialog || stuck < STUCK_MS || !UUID.test(uuid) || !waiting.has(uuid))
                continue;
            let action: StuckReport["action"] = "reported";
            if (dialog.risk === "harmless" && dialog.kind === "autocompact" && options.autoDismiss === true && !currentHarnessQuota(screen))
                action = await dismissAutocompact(runtime, pane, screen, options.settleMs);
            reports.push({ pane_id: pane.id, launch_id: pane.launch_id, session_uuid: uuid, harness: pane.harness, kind: dialog.kind, risk: dialog.risk,
                title: dialog.title, detail: dialog.detail.slice(0, 600), options: dialog.options.slice(0, 200), stuck_min: Math.round(stuck / 60000), action });
        }
        watch.forget(live);
        pendingWatch.forget(pendingLive);
        if (reports.length) {
            const res = await request(`${hubUrl}/api/v1/ledger/panes/stuck`, { method: "POST", headers, body: JSON.stringify({ dialogs: reports }) });
            if (!res.ok)
                console.error("[stuck] could not report");
        }
    }
    catch (e) {
        console.error("[stuck]", e instanceof Error ? e.message.slice(0, 160) : "device unavailable");
    }
    finally {
        checking = false;
    }
    return reports;
}
export const FAST_SCAN_MS = 15000;
const EMAIL_SHAPED = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
export const FAST_URGENT_MS = 30000;
export const FAST_DIALOG_MS = 60000;
export const COMPACTING_MS = 3 * 60000;
export const FROZEN_MS = 5 * 60000;
export const FAST_FOLLOW_UP_MS = 15 * 60000;
export const FAST_GAP_MS = 2 * 60000;
export const FAST_RETRY_MS = 5 * 60000;
export type FastFinding = Dialog & {
    threshold_ms: number;
    sig: string;
};
export function fastFinding(screen: string, dialog: Dialog | null): FastFinding | null {
    const hash = (v: string) => createHash("sha256").update(v).digest("hex");
    if (dialog) {
        if (dialog.risk !== "risky" || dialog.kind === "limit")
            return null;
        return { ...dialog, threshold_ms: dialog.kind === "destructive" || dialog.kind === "privacy" ? FAST_URGENT_MS : FAST_DIALOG_MS, sig: hash(`${dialog.kind}\n${dialog.detail}\n${dialog.options}`) };
    }
    const act = screenActivity(screen);
    if (act.compacting)
        return { kind: "compacting", risk: "risky", title: "Compacting", detail: act.compacting, options: "", threshold_ms: COMPACTING_MS, sig: "compacting" };
    if (act.busy)
        return { kind: "frozen", risk: "risky", title: "Frozen busy screen", detail: act.busy, options: "", threshold_ms: FROZEN_MS, sig: `frozen:${hash(strip(screen))}` };
    return null;
}
export class FastWatch {
    readonly loginFinished = new Set<string>();
    private seen = new Map<string, {
        sig: string;
        since: number;
        last: number;
        stage: 0 | 1 | 2;
        alerted: number;
        retryAt: number;
    }>();
    observe(key: string, finding: FastFinding | null, now: number): {
        ms: number;
        follow_up: boolean;
    } | null {
        if (!finding) {
            this.seen.delete(key);
            return null;
        }
        let w = this.seen.get(key);
        if (!w || w.sig !== finding.sig || now < w.last || now - w.last > FAST_GAP_MS) {
            w = { sig: finding.sig, since: now, last: now, stage: 0, alerted: 0, retryAt: 0 };
            this.seen.set(key, w);
        }
        w.last = now;
        const ms = now - w.since;
        if (ms < finding.threshold_ms || now < w.retryAt)
            return null;
        if (w.stage === 0)
            return { ms, follow_up: false };
        if (w.stage === 1 && now - w.alerted >= FAST_FOLLOW_UP_MS)
            return { ms, follow_up: true };
        return null;
    }
    reported(key: string, ok: boolean, now: number): void {
        const w = this.seen.get(key);
        if (!w)
            return;
        if (!ok) {
            w.retryAt = now + FAST_RETRY_MS;
            return;
        }
        if (w.stage === 0)
            w.alerted = now;
        w.stage = w.stage === 0 ? 1 : 2;
    }
    forget(live: Set<string>) { for (const k of [...this.seen.keys()])
        if (!live.has(k))
            this.seen.delete(k); }
}
export type FastReport = {
    fast: true;
    pane_id: string;
    launch_id: number;
    session_uuid: string;
    harness: string;
    kind: Dialog["kind"];
    risk: Dialog["risk"];
    title: string;
    detail: string;
    options: string;
    stuck_sec: number;
    follow_up: boolean;
    action: "reported";
    command_full?: string;
    command_source?: "session" | "subagent";
    command_matched?: "screen" | "only_pending_call";
    command_missing?: string;
};
export const DESTRUCTIVE_FULL_MAX = 8000;
export const CARD_PRESS_MS = 60000;
export const CARD_VERIFY_MS = 60000;
export const CARD_PANE_QUIET_MS = 10 * 60000;
const CARD_CONTROLS = /^│ 1 to review · 2 to send · 0 to dismiss\s*│$/;
const CARD_TOP = /^╭─+╮$/, CARD_BOTTOM = /^╰─+╯$/, CARD_RULE = /^─{8,}$/;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
export function exactFeedbackCard(screen: string): {
    ok: true;
    hash: string;
} | {
    ok: false;
    reason: string;
} {
    const plain = strip(screen);
    if (classifyDialog(plain)?.kind !== "feedback")
        return { ok: false, reason: "not_feedback_card" };
    const side = splitSidePanel(plain.split("\n").map(r => r.replace(/\s+$/, "")));
    const rows = side.rows;
    const at = rows.flatMap((r, i) => CARD_CONTROLS.test(r) ? [i] : []);
    if (at.length === 0)
        return { ok: false, reason: "controls_row_not_exact" };
    if (at.length > 1)
        return { ok: false, reason: "more_than_one_controls_row" };
    const i = at[0];
    if (!CARD_BOTTOM.test(rows[i + 1] ?? ""))
        return { ok: false, reason: "no_box_bottom_edge" };
    let top = i - 1;
    while (top >= 0 && i - top <= 8 && /^│.*│$/.test(rows[top]))
        top--;
    if (top < 0 || !CARD_TOP.test(rows[top]))
        return { ok: false, reason: "no_box_top_edge" };
    if (!/^│ ✻ Bug report drafted: /.test(rows[top + 1] ?? ""))
        return { ok: false, reason: "no_draft_title_in_box" };
    const under = rows.slice(i + 2);
    const c = under.findIndex((r, k) => k > 0 && /^[❯>](?:\s|$)/.test(r) && CARD_RULE.test(under[k - 1]) && CARD_RULE.test(under[k + 1] ?? ""));
    if (c < 0)
        return { ok: false, reason: "no_composer_under_card" };
    if (under.slice(0, c - 1).filter(r => r.trim()).length > 2)
        return { ok: false, reason: "other_rows_between_card_and_composer" };
    if (under[c].replace(/^[❯>]/, "").trim())
        return { ok: false, reason: "composer_not_empty" };
    const rest = [...rows.slice(0, top), ...under].join("\n");
    if (classifyDialog(rest) !== null || classifyDialog(rows.slice(0, top).join("\n")) !== null)
        return { ok: false, reason: "other_dialog_on_screen" };
    if (/\b\d (?:to )?(?:review|send|dismiss)\b/i.test(rest))
        return { ok: false, reason: "other_chord_text_on_screen" };
    if (panelTextNotClear(side.panel))
        return { ok: false, reason: "panel_text_not_clear" };
    const act = screenActivity(plain);
    if (act.busy || act.compacting)
        return { ok: false, reason: "busy_or_compacting" };
    return { ok: true, hash: sha(rows.slice(top, i + 2).join("\n")) };
}
export type CardPressReport = Omit<FastReport, "action"> & {
    action: "card_pressed";
    outcome: "gone" | "persisted";
    pressed_at: string;
    after_sec: number;
};
type CardEpisode = {
    hash: string;
    since: number;
    last: number;
    pressedAt: number | null;
    outcome: "gone" | "persisted" | null;
    report: CardPressReport | null;
    told: boolean;
    retryAt: number;
};
export class FeedbackCardPress {
    episodes = new Map<string, CardEpisode>();
    lastPress = new Map<string, number>();
    blocked = new Set<string>();
    logged = new Map<string, string>();
    forget(live: Set<string>) {
        for (const k of [...this.episodes.keys()])
            if (!live.has(k))
                this.episodes.delete(k);
        for (const k of [...this.logged.keys()])
            if (!live.has(k))
                this.logged.delete(k);
    }
}
const cardLog = (msg: string) => console.log(`[stuck] feedback card: ${msg}`);
async function feedbackCardStep(runtime: TmuxRuntime, pane: Pane, uuid: string, key: string, screen: string, quota: boolean, nowMs: number, press: FeedbackCardPress, settleMs: number): Promise<{
    handled: boolean;
    report?: CardPressReport;
}> {
    const r = runtime as Partial<TmuxRuntime> & Pick<TmuxRuntime, "panes" | "screen" | "run">;
    const readScreen = async () => typeof r.screenAsync === "function" ? await r.screenAsync.call(runtime, pane.id) : runtime.screen(pane.id);
    const who = `pane=${pane.id} session=${uuid} launch=${pane.launch_id} pid=${pane.pid} at=${new Date(nowMs).toISOString()}`;
    const screenHash = (s: string) => sha(strip(s)).slice(0, 12);
    const showing = (s: string) => classifyDialog(s)?.kind === "feedback";
    let ep = press.episodes.get(key);
    if (ep?.pressedAt != null) {
        if (ep.report && !ep.told)
            return nowMs >= ep.retryAt ? { handled: true, report: ep.report } : { handled: true };
        if (ep.outcome === "persisted" && showing(screen))
            return { handled: true };
        if (ep.outcome) {
            press.episodes.delete(key);
            ep = undefined;
        }
        else {
            const after = nowMs - ep.pressedAt;
            const outcome = !showing(screen) ? "gone" : after >= CARD_VERIFY_MS ? "persisted" : null;
            if (!outcome)
                return { handled: true };
            return { handled: true, report: settle(ep, pane, uuid, outcome, after, who, screenHash(screen), press) };
        }
    }
    const exact = pane.harness !== "claude-code" ? { ok: false as const, reason: "not_a_claude_pane" } : quota ? { ok: false as const, reason: "provider_limit_screen" } : exactFeedbackCard(screen);
    const skip = (reason: string) => {
        if (press.logged.get(key) !== reason) {
            press.logged.set(key, reason);
            cardLog(`skipped (${reason}) ${who} screen=${screenHash(screen)}${ep ? ` card=${ep.hash.slice(0, 12)} stood=${Math.floor((nowMs - ep.since) / 1000)}s` : ""}; report only`);
        }
        return { handled: false };
    };
    if (!exact.ok) {
        if (ep)
            press.episodes.delete(key);
        if (showing(screen))
            return skip(exact.reason);
        press.logged.delete(key);
        return { handled: false };
    }
    if (!ep || ep.hash !== exact.hash || nowMs < ep.last || nowMs - ep.last > FAST_GAP_MS) {
        ep = { hash: exact.hash, since: nowMs, last: nowMs, pressedAt: null, outcome: null, report: null, told: false, retryAt: 0 };
        press.episodes.set(key, ep);
        press.logged.delete(key);
        cardLog(`seen ${who} card=${exact.hash.slice(0, 12)} screen=${screenHash(screen)}; 0 is pressed once if it stands ${CARD_PRESS_MS / 1000} s`);
    }
    ep.last = nowMs;
    const stood = nowMs - ep.since;
    if (stood < CARD_PRESS_MS)
        return { handled: false };
    if (press.blocked.has(`${pane.id}:${uuid}`))
        return skip("card_stayed_after_an_earlier_press_on_this_pane");
    const lastPress = press.lastPress.get(pane.id);
    if (lastPress != null && nowMs - lastPress >= 0 && nowMs - lastPress < CARD_PANE_QUIET_MS)
        return skip(`rate_limited_last_press_${Math.floor((nowMs - lastPress) / 1000)}s_ago`);
    const panes = typeof r.panesAsync === "function" ? await r.panesAsync.call(runtime, true) : runtime.panes(true);
    const now = panes.find(p => p.id === pane.id);
    if (!now || now.dead || now.managed === false || now.pid !== pane.pid || now.launch_id !== pane.launch_id || (now.session_uuid ?? "").toLowerCase() !== uuid || now.harness !== "claude-code")
        return skip("pane_changed_before_press");
    const before = await readScreen(), again = exactFeedbackCard(before);
    if (!again.ok)
        return skip(`screen_changed_before_press_${again.reason}`);
    if (again.hash !== ep.hash)
        return skip("screen_changed_before_press_other_card");
    runtime.run(["send-keys", "-t", pane.id, "-l", "0"]);
    ep.pressedAt = nowMs;
    press.lastPress.set(pane.id, nowMs);
    press.logged.delete(key);
    cardLog(`pressed 0 ${who} card=${ep.hash.slice(0, 12)} screen_before=${screenHash(before)} stood=${Math.floor(stood / 1000)}s`);
    await new Promise(res => setTimeout(res, settleMs));
    const after = await readScreen();
    if (showing(after)) {
        cardLog(`still showing ${Math.round(settleMs)} ms after the press ${who} screen=${screenHash(after)}; checked again at ${CARD_VERIFY_MS / 1000} s, never pressed again`);
        return { handled: true };
    }
    return { handled: true, report: settle(ep, pane, uuid, "gone", settleMs, who, screenHash(after), press) };
}
function settle(ep: CardEpisode, pane: Pane, uuid: string, outcome: "gone" | "persisted", afterMs: number, who: string, screen: string, press: FeedbackCardPress): CardPressReport {
    ep.outcome = outcome;
    if (outcome === "persisted")
        press.blocked.add(`${pane.id}:${uuid}`);
    cardLog(outcome === "gone" ? `gone after the press (${Math.round(afterMs / 1000)} s) ${who} screen=${screen}`
        : `card persisted ${Math.round(afterMs / 1000)} s after the press ${who} screen=${screen}; no second press on this pane, reported`);
    ep.report = { fast: true, pane_id: pane.id, launch_id: pane.launch_id, session_uuid: uuid, harness: pane.harness, kind: "feedback", risk: "risky",
        title: "Feedback draft over the composer", detail: FEEDBACK_DETAIL, options: "1 to review | 2 to send | 0 to dismiss", stuck_sec: Math.floor((ep.pressedAt! - ep.since) / 1000),
        follow_up: false, action: "card_pressed", outcome, pressed_at: new Date(ep.pressedAt!).toISOString(), after_sec: Math.round(afterMs / 1000) };
    return ep.report;
}
export const DESTRUCTIVE_NO_MS = 15 * 60000;
export const DESTRUCTIVE_COUNTDOWN_YES_MS = 15000;
export const DESTRUCTIVE_COUNTDOWN_MARGIN_S = 20;
export const DESTRUCTIVE_VERIFY_MS = 60000;
export const DESTRUCTIVE_COMMAND_MAX = 2000;
const DANGER_ROW = /^\s*(?:│\s+)?(Dangerous rm(?:dir)? operation \S.*|Claude Code can[’']t be sure it read this command the way the shell will\b.*)$/;
const DANGER_COUNTDOWN = /^\s*(?:⚠\s*)?Claude Code will automatically block this request in (?:(\d+):(\d{2})|about (\d+) (second|minute)s?), to avoid holding up an unattended session$/;
const DANGER_SCROLL = /^\s*[↑↓] \d+ more lines?$/;
export function countdownSeconds(row: string): number | null {
    const m = DANGER_COUNTDOWN.exec(row);
    if (!m)
        return null;
    return m[1] !== undefined ? Number(m[1]) * 60 + Number(m[2]) : Number(m[3]) * (m[4] === "minute" ? 60 : 1);
}
const DANGER_QUESTION = /^\s*Do you want to proceed\?$/;
const DANGER_FOOTER = /^\s*Esc to cancel(?: · [A-Za-z][A-Za-z0-9+ ]*)*$/;
const DANGER_OPTION = /^\s*(❯\s+)?([1-9])\. (.+)$/;
const DANGER_TOP = /^[\s─━═]{8,}$/;
const DONT_ASK = /^Yes, and don[’']t ask again\b/;
const redactCommand = (v: string) => redactCredentials(v, "[redacted]", [EMAIL_SHAPED]).text;
export function exactDestructivePrompt(screen: string): {
    ok: true;
    hash: string;
    noKey: string;
    yesKey: string;
    shown: ShownCommand;
    command: string;
    reason: string;
    countdown: number | null;
} | {
    ok: false;
    reason: string;
} {
    const plain = strip(screen);
    if (classifyDialog(plain)?.kind !== "destructive")
        return { ok: false, reason: "not_destructive" };
    const rows = plain.split("\n").map(r => r.replace(/\s+$/, "")).filter(r => r.trim());
    const f = rows.length - 1;
    if (f < 0 || !DANGER_FOOTER.test(rows[f]))
        return { ok: false, reason: "footer_not_last_row" };
    const qs = rows.flatMap((r, i) => DANGER_QUESTION.test(r) ? [i] : []);
    if (qs.length !== 1)
        return { ok: false, reason: qs.length ? "more_than_one_question" : "question_not_exact" };
    const q = qs[0];
    const scrolled = f - 1 > q && DANGER_SCROLL.test(rows[f - 1]);
    const opts = rows.slice(q + 1, scrolled ? f - 1 : f);
    const parsed = opts.map(r => DANGER_OPTION.exec(r));
    if (parsed.some(m => !m) || (opts.length !== 2 && opts.length !== 3))
        return { ok: false, reason: "options_not_exact" };
    const o = parsed.map(m => ({ cursor: !!m![1], n: m![2], label: m![3].trim() }));
    if (o.some((x, i) => x.n !== String(i + 1)))
        return { ok: false, reason: "options_not_numbered_in_order" };
    const yes = o.filter(x => x.label === "Yes"), no = o.filter(x => x.label === "No"), rest = o.filter(x => x.label !== "Yes" && x.label !== "No");
    if (yes.length !== 1 || no.length !== 1 || rest.length !== o.length - 2 || !rest.every(x => DONT_ASK.test(x.label)))
        return { ok: false, reason: "options_not_yes_no" };
    const cursors = o.filter(x => x.cursor);
    if (cursors.length !== 1 || (cursors[0].label !== "Yes" && cursors[0].label !== "No"))
        return { ok: false, reason: "cursor_not_on_plain_option" };
    let top = q - 1;
    while (top >= 0 && q - top <= 40 && !DANGER_TOP.test(rows[top]))
        top--;
    if (top < 0 || q - top > 40)
        return { ok: false, reason: "no_dialog_top_rule" };
    if (!/^\s*Bash command\b/.test(rows[top + 1] ?? ""))
        return { ok: false, reason: "not_a_bash_command_box" };
    const dangers = rows.slice(top + 1, q).flatMap((r, k) => DANGER_ROW.test(r) ? [top + 1 + k] : []);
    if (dangers.length !== 1)
        return { ok: false, reason: dangers.length ? "more_than_one_danger_row" : "no_dangerous_operation_row" };
    const d = dangers[0];
    const between = rows.slice(d + 1, q);
    const timers = between.flatMap(r => countdownSeconds(r) !== null ? [r] : []);
    if (timers.length > 1)
        return { ok: false, reason: "more_than_one_countdown_row" };
    const countdown = timers.length ? countdownSeconds(timers[0]) : null;
    if (q - d > 6 || between.some(r => RULE.test(r) || /^\s*[╌┄┈-]{8,}$/.test(r) || DANGER_OPTION.test(r) || /Do you want|Esc to cancel/i.test(r)))
        return { ok: false, reason: "danger_row_not_over_question" };
    const own = (r: string) => r.replace(/^\s*│\s?/, "").trim();
    const region = rows.slice(top + 2, d).filter(r => !RULE.test(r) && !/^\s*[╌┄┈]{8,}$/.test(r));
    const command = region.map(own).filter(Boolean).join("\n");
    const reason = [DANGER_ROW.exec(rows[d])![1], ...between.filter(r => countdownSeconds(r) === null).map(own)].join(" ").trim();
    const boxed = region.filter(r => /^\s*│/.test(r)), loose = region.filter(r => !/^\s*│/.test(r));
    const shown: ShownCommand = boxed.length ? { boxed: true, command: boxed.map(own).join(" "), rest: loose.map(own).join(" ") } : { boxed: false, command: loose.map(own).join(" "), rest: "" };
    if (scrolled)
        shown.partial = true;
    const hashed = rows.slice(top, f + 1).map(r => countdownSeconds(r) !== null ? "<countdown>" : r);
    return { ok: true, hash: sha(hashed.join("\n")), noKey: no[0].n, yesKey: yes[0].n, shown,
        command: redactCommand(command).slice(0, DESTRUCTIVE_COMMAND_MAX), reason: redactCommand(reason).slice(0, 400), countdown };
}
export type ShownCommand = {
    boxed: boolean;
    command: string;
    rest: string;
    partial?: boolean;
};
export const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
export function pendingBashCall(text: string, uuid: string, opts: {
    sidechain?: boolean;
} = {}): {
    ok: true;
    command: string;
    description: string;
    cwd: string | null;
} | {
    ok: false;
    reason: string;
} {
    const uses = new Map<string, {
        name: string;
        command: unknown;
        description: unknown;
        cwd: unknown;
        msg: unknown;
    }>();
    const results = new Set<string>();
    let lastMsg: unknown = undefined, seen = false;
    for (const raw of text.split("\n")) {
        if (!raw.trim())
            continue;
        let r: any;
        try {
            r = JSON.parse(raw);
        }
        catch {
            continue;
        }
        if (!r || typeof r !== "object" || (opts.sidechain ? r.isSidechain !== true : r.isSidechain === true))
            continue;
        if (typeof r.sessionId === "string" && r.sessionId.toLowerCase() !== uuid)
            return { ok: false, reason: "transcript_of_another_session" };
        const content = Array.isArray(r.message?.content) ? r.message.content : [];
        if (r.type === "assistant") {
            seen = true;
            lastMsg = r.message?.id;
            for (const b of content)
                if (b?.type === "tool_use" && typeof b.id === "string")
                    uses.set(b.id, { name: b.name, command: b.input?.command, description: b.input?.description, cwd: r.cwd, msg: r.message?.id });
        }
        else if (r.type === "user") {
            for (const b of content)
                if (b?.type === "tool_result" && typeof b.tool_use_id === "string")
                    results.add(b.tool_use_id);
        }
    }
    if (!seen)
        return { ok: false, reason: "no_assistant_record_in_transcript" };
    const pending = [...uses].filter(([id]) => !results.has(id)).map(([, u]) => u);
    if (pending.length !== 1)
        return { ok: false, reason: pending.length ? "more_than_one_pending_tool_call" : "no_pending_tool_call" };
    const u = pending[0];
    if (u.name !== "Bash" || typeof u.command !== "string")
        return { ok: false, reason: "pending_call_not_bash" };
    if (u.msg === undefined || u.msg !== lastMsg)
        return { ok: false, reason: "pending_call_not_in_latest_message" };
    return { ok: true, command: u.command, description: typeof u.description === "string" ? u.description : "", cwd: typeof u.cwd === "string" ? u.cwd : null };
}
const squash = (v: string) => v.replace(/\s+/g, " ").trim();
export function screenMatchesCall(shown: ShownCommand, call: {
    command: string;
    description: string;
}): boolean {
    if (!squash(call.command) || shown.partial)
        return false;
    return shown.boxed ? squash(shown.command) === squash(call.command) && squash(shown.rest) === squash(call.description)
        : squash(shown.command) === squash(`${call.command} ${call.description}`);
}
function transcriptTail(harness: string, uuid: string): string | null {
    const file = transcriptFile(harness, uuid);
    if (!file)
        return null;
    let fd: number | null = null;
    try {
        fd = fs.openSync(file, "r");
        const size = fs.fstatSync(fd).size, len = Math.min(size, TRANSCRIPT_TAIL_BYTES), buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        return buf.toString("utf8");
    }
    catch {
        return null;
    }
    finally {
        if (fd !== null)
            try {
                fs.closeSync(fd);
            }
            catch { }
    }
}
export const SUBAGENT_FILES_MAX = 20;
export const SUBAGENT_TAIL_BYTES = 512 * 1024;
function subagentTails(harness: string, uuid: string): string[] {
    const file = transcriptFile(harness, uuid);
    if (!file)
        return [];
    const dir = path.join(file.replace(/\.jsonl$/, ""), "subagents");
    let names: string[];
    try {
        if (!fs.lstatSync(dir).isDirectory())
            return [];
        names = fs.readdirSync(dir).filter(n => /^agent-[A-Za-z0-9_-]+\.jsonl$/.test(n));
    }
    catch {
        return [];
    }
    const files = names.flatMap(n => { const f = path.join(dir, n); try {
        const st = fs.lstatSync(f);
        return st.isFile() ? [{ f, m: st.mtimeMs }] : [];
    }
    catch {
        return [];
    } })
        .sort((a, b) => b.m - a.m).slice(0, SUBAGENT_FILES_MAX);
    return files.flatMap(({ f }) => {
        let fd: number | null = null;
        try {
            fd = fs.openSync(f, "r");
            const size = fs.fstatSync(fd).size, len = Math.min(size, SUBAGENT_TAIL_BYTES), buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, size - len);
            return [buf.toString("utf8")];
        }
        catch {
            return [];
        }
        finally {
            if (fd !== null)
                try {
                    fs.closeSync(fd);
                }
                catch { }
        }
    });
}
export function destructiveCommandFields(pane: Pane, uuid: string, screen: string, o: YesOptions): Pick<FastReport, "command_full" | "command_source" | "command_matched" | "command_missing"> {
    try {
        const [tail, subs] = transcriptsFor(pane, uuid, o);
        const exact = exactDestructivePrompt(screen);
        let found = exact.ok && !exact.shown.partial ? pendingCallFor(tail, subs, uuid, exact.shown) : null;
        if (!found?.ok)
            found = pendingCallFor(tail, subs, uuid, null);
        if (!found.ok)
            return { command_missing: found.reason.slice(0, 80) };
        return { command_full: redactCommand(found.call.command).slice(0, DESTRUCTIVE_FULL_MAX), command_source: found.call.source, command_matched: found.matched };
    }
    catch {
        return { command_missing: "transcript_unreadable" };
    }
}
export function transcriptsFor(pane: Pane, uuid: string, o: YesOptions): [
    string | null,
    string[]
] {
    const tail = o.transcript ? o.transcript(pane, uuid) : (() => { try {
        return transcriptTail(pane.harness, uuid);
    }
    catch {
        return null;
    } })();
    const subs = o.subagents ? o.subagents(pane, uuid) : (() => { try {
        return subagentTails(pane.harness, uuid);
    }
    catch {
        return [];
    } })();
    return [tail, subs];
}
export type PendingCall = {
    command: string;
    description: string;
    cwd: string | null;
    source: "session" | "subagent";
};
export function pendingCallFor(session: string | null, subagents: string[], uuid: string, shown: ShownCommand | null): {
    ok: true;
    call: PendingCall;
    matched: "screen" | "only_pending_call";
} | {
    ok: false;
    reason: string;
} {
    if (session === null && !subagents.length)
        return { ok: false, reason: "no_transcript_for_session" };
    const main = session === null ? { ok: false as const, reason: "no_transcript_for_session" } : pendingBashCall(session, uuid);
    const all: PendingCall[] = [...(main.ok ? [{ ...main, source: "session" as const }] : []),
        ...subagents.flatMap(t => { const c = pendingBashCall(t, uuid, { sidechain: true }); return c.ok ? [{ command: c.command, description: c.description, cwd: c.cwd, source: "subagent" as const }] : []; })]
        .map(({ command, description, cwd, source }) => ({ command, description, cwd, source }));
    if (!all.length)
        return { ok: false, reason: main.ok ? "no_pending_tool_call" : main.reason };
    if (shown) {
        const hit = all.filter(c => screenMatchesCall(shown, c));
        if (hit.length === 1)
            return { ok: true, call: hit[0], matched: "screen" };
        return { ok: false, reason: hit.length ? "more_than_one_call_matches_the_screen" : all.length === 1 && !main.ok ? "screen_does_not_match_the_subagent_call" : "screen_does_not_match_the_transcript_call" };
    }
    return all.length === 1 ? { ok: true, call: all[0], matched: "only_pending_call" } : { ok: false, reason: "more_than_one_pending_call" };
}
export type YesContext = {
    uuid: string;
    tmpBases: string[];
    aliases: [
        string,
        string
    ][];
    cwd: string | null;
    installed: string[];
    home: string;
    lstat?: (p: string) => fs.Stats;
    realpath?: (p: string) => string;
};
export type YesDecision = {
    yes: true;
    root: string;
} | {
    yes: false;
    reason: string;
};
const BUILD_DIRS = ["dist", "build", "out", "tmp", "coverage", ".cache", "node_modules/.cache"];
const PLAIN_COMMAND = /^[A-Za-z0-9._/ +@%,:-]+$/;
function unplain(line: string): string {
    const has = (re: RegExp) => re.test(line);
    return has(/\$\(|`/) ? "command_substitution" : has(/\$/) ? "variable" : has(/<</) ? "heredoc" : has(/\|/) ? "pipe" : has(/[;&]/) ? "chaining"
        : has(/[<>]/) ? "redirection" : has(/[*?[\]{}]/) ? "glob" : has(/~/) ? "tilde" : has(/['"]/) ? "quotes" : has(/\\/) ? "line_continuation_or_escape"
            : has(/[()]/) ? "subshell" : has(/=/) ? "assignment" : "unplain_character";
}
export function destructiveYesCheck(line: string, ctx: YesContext): YesDecision {
    const no = (reason: string): YesDecision => ({ yes: false, reason });
    if (!PLAIN_COMMAND.test(line))
        return no(`not_plain_${unplain(line)}`);
    const tokens = line.trim().split(/ +/);
    const cmd = tokens[0];
    if (cmd !== "rm" && cmd !== "rmdir" && cmd !== "mv")
        return no("not_a_single_rm_rmdir_or_mv");
    let i = 1;
    if (cmd === "rm")
        while (i < tokens.length && /^-/.test(tokens[i])) {
            if (!/^-[rRf]{1,3}$|^--(?:recursive|force)$/.test(tokens[i]))
                return no(`flag_not_allowed_${tokens[i].slice(0, 20)}`);
            i++;
        }
    const args = tokens.slice(i);
    if (args.some(a => a.startsWith("-")))
        return no("flag_not_allowed_after_paths");
    if (args.length < (cmd === "mv" ? 2 : 1))
        return no("no_paths");
    const roots: string[] = [];
    for (const a of args) {
        const r = yesPath(a, ctx);
        if (!r.yes)
            return no(`${r.reason}: ${a.slice(0, 200)}`);
        roots.push(r.root);
    }
    return { yes: true, root: [...new Set(roots)].join(", ") };
}
function yesPath(arg: string, ctx: YesContext): YesDecision {
    const lstat = ctx.lstat ?? fs.lstatSync, realpath = ctx.realpath ?? fs.realpathSync.native;
    const no = (reason: string): YesDecision => ({ yes: false, reason });
    let p = arg;
    if (!p.startsWith("/"))
        return no("relative_path");
    for (const [from, to] of ctx.aliases)
        if (p.startsWith(from)) {
            p = to + p.slice(from.length);
            break;
        }
    const parts = p.slice(1).replace(/\/$/, "").split("/");
    if (parts.some(c => c === "" || c === "." || c === ".."))
        return no("dot_or_empty_component");
    p = "/" + parts.join("/");
    let existing = "";
    for (let k = 0; k < parts.length; k++) {
        const at = existing + "/" + parts[k];
        let st: fs.Stats;
        try {
            st = lstat(at);
        }
        catch (e) {
            if ((e as {
                code?: string;
            }).code === "ENOENT")
                break;
            return no("component_unreadable");
        }
        if (st.isSymbolicLink())
            return no("symlink_component");
        if (!st.isDirectory() && k < parts.length - 1)
            return no("component_not_a_directory");
        existing = at;
    }
    if (!existing)
        return no("nothing_exists");
    let real: string;
    try {
        real = realpath(existing);
    }
    catch {
        return no("realpath_failed");
    }
    if (real !== existing)
        return no("path_spelling_differs_from_disk");
    const inside = (root: string) => p.startsWith(root + "/");
    for (const base of ctx.tmpBases) {
        if (!p.startsWith(base + "/"))
            continue;
        const [slug, id] = p.slice(base.length + 1).split("/");
        if (!slug || id !== ctx.uuid)
            continue;
        const session = `${base}/${slug}/${id}`;
        if (p === `${session}/scratchpad`)
            return no("the_scratchpad_folder_itself");
        if (inside(session))
            return { yes: true, root: `own session folder ${session}` };
    }
    let cwdReal: string | null = null;
    try {
        cwdReal = ctx.cwd ? realpath(ctx.cwd) : null;
    }
    catch {
        cwdReal = null;
    }
    if (ctx.cwd && cwdReal === ctx.cwd.replace(/\/+$/, "")) {
        let root = ctx.cwd.replace(/\/+$/, "");
        let found: string | null = null;
        while (root) {
            try {
                const st = lstat(root + "/.git");
                if (st.isFile())
                    found = root;
                else if (st.isDirectory())
                    return no("cwd_is_a_main_checkout_not_a_worktree");
                break;
            }
            catch { }
            root = root.slice(0, root.lastIndexOf("/"));
        }
        if (found) {
            const realRoot = (() => { try {
                return realpath(found!);
            }
            catch {
                return null;
            } })();
            if (realRoot !== found)
                return no("worktree_root_spelling_differs");
            if (ctx.installed.includes(found))
                return no("installed_checkout");
            if (found === ctx.home || found.startsWith(path.join(ctx.home, "Development", "github.com") + "/"))
                return no("main_checkout_location");
            for (const b of BUILD_DIRS)
                if (inside(`${found}/${b}`))
                    return { yes: true, root: `own worktree build folder ${found}/${b}` };
        }
    }
    return no("outside_allowed_roots");
}
function yesContext(uuid: string, cwd: string | null, options: {
    tmpBases?: string[];
    aliases?: [
        string,
        string
    ][];
    installed?: string[];
    home?: string;
}): YesContext {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    const home = options.home ?? os.homedir();
    const darwin = process.platform === "darwin";
    let installed = options.installed;
    if (!installed) {
        installed = [];
        try {
            const p = fs.readFileSync(path.join(home, ".earmark", "repo-path"), "utf8").trim();
            if (p)
                installed.push(fs.realpathSync.native(p));
        }
        catch { }
    }
    return { uuid, cwd, home, installed, tmpBases: options.tmpBases ?? [darwin ? `/private/tmp/claude-${uid}` : `/tmp/claude-${uid}`], aliases: options.aliases ?? (darwin ? [["/tmp/", "/private/tmp/"]] : []) };
}
export type YesOptions = {
    tmpBases?: string[];
    aliases?: [
        string,
        string
    ][];
    installed?: string[];
    home?: string;
    paneCwd?: (pane: Pane) => string | null;
    transcript?: (pane: Pane, uuid: string) => string | null;
    subagents?: (pane: Pane, uuid: string) => string[];
};
export type DestructiveAnswerReport = Omit<FastReport, "action"> & {
    action: "destructive_answered";
    outcome: "gone" | "persisted";
    pressed_at: string;
    after_sec: number;
    answer: "yes" | "no";
    key: string;
    decision_reason: string;
    command: string;
    reason_shown: string;
};
type DangerEpisode = {
    hash: string;
    since: number;
    last: number;
    pressedAt: number | null;
    outcome: "gone" | "persisted" | null;
    report: DestructiveAnswerReport | null;
    told: boolean;
    retryAt: number;
    noKey: string;
    answer: "yes" | "no";
    key: string;
    decision: string;
    command: string;
    reason: string;
    detail: string;
    options: string;
};
export class DestructiveAnswerPress {
    episodes = new Map<string, DangerEpisode>();
    blocked = new Set<string>();
    logged = new Map<string, string>();
    forget(live: Set<string>) {
        for (const k of [...this.episodes.keys()])
            if (!live.has(k))
                this.episodes.delete(k);
        for (const k of [...this.logged.keys()])
            if (!live.has(k))
                this.logged.delete(k);
    }
}
const dangerLog = (msg: string) => console.log(`[stuck] destructive prompt: ${msg}`);
const fileLockHeld = (file: string): boolean => {
    const p = file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
    try {
        fs.lstatSync(p);
        return true;
    }
    catch (error) {
        return (error as {
            code?: string;
        }).code !== "ENOENT";
    }
};
async function destructiveAnswerStep(runtime: TmuxRuntime, pane: Pane, uuid: string, key: string, screen: string, quota: boolean, nowMs: number, press: DestructiveAnswerPress, settleMs: number, locks: string[], held: (file: string) => boolean, yesOptions: YesOptions): Promise<{
    handled: boolean;
    report?: DestructiveAnswerReport;
}> {
    const r = runtime as Partial<TmuxRuntime> & Pick<TmuxRuntime, "panes" | "screen" | "run">;
    const readScreen = async () => typeof r.screenAsync === "function" ? await r.screenAsync.call(runtime, pane.id) : runtime.screen(pane.id);
    const who = `pane=${pane.id} session=${uuid} launch=${pane.launch_id} pid=${pane.pid} at=${new Date(nowMs).toISOString()}`;
    const screenHash = (s: string) => sha(strip(s)).slice(0, 12);
    const showing = (s: string) => classifyDialog(s)?.kind === "destructive";
    let ep = press.episodes.get(key);
    if (ep?.pressedAt != null) {
        if (ep.report && !ep.told)
            return nowMs >= ep.retryAt ? { handled: true, report: ep.report } : { handled: true };
        if (ep.outcome === "persisted" && showing(screen))
            return { handled: true };
        if (ep.outcome) {
            press.episodes.delete(key);
            ep = undefined;
        }
        else {
            const after = nowMs - ep.pressedAt;
            const outcome = !showing(screen) ? "gone" : after >= DESTRUCTIVE_VERIFY_MS ? "persisted" : null;
            if (!outcome)
                return { handled: true };
            return { handled: true, report: settleDanger(ep, pane, uuid, outcome, after, who, screenHash(screen), press) };
        }
    }
    const exact = pane.harness !== "claude-code" ? { ok: false as const, reason: "not_a_claude_pane" } : quota ? { ok: false as const, reason: "provider_limit_screen" } : exactDestructivePrompt(screen);
    const skip = (reason: string) => {
        if (press.logged.get(key) !== reason) {
            press.logged.set(key, reason);
            dangerLog(`skipped (${reason}) ${who} screen=${screenHash(screen)}${ep ? ` prompt=${ep.hash.slice(0, 12)} stood=${Math.floor((nowMs - ep.since) / 1000)}s` : ""}; report only`);
        }
        return { handled: false };
    };
    if (!exact.ok) {
        if (ep)
            press.episodes.delete(key);
        if (showing(screen))
            return skip(exact.reason);
        press.logged.delete(key);
        return { handled: false };
    }
    if (!ep || ep.hash !== exact.hash || nowMs < ep.last || nowMs - ep.last > FAST_GAP_MS) {
        const d = classifyDialog(screen)!;
        ep = { hash: exact.hash, since: nowMs, last: nowMs, pressedAt: null, outcome: null, report: null, told: false, retryAt: 0, noKey: exact.noKey, answer: "no", key: exact.noKey, decision: "", command: exact.command, reason: exact.reason,
            detail: redactCommand(d.detail).slice(0, 600), options: d.options.slice(0, 400) };
        press.episodes.set(key, ep);
        press.logged.delete(key);
        dangerLog(`seen ${who} prompt=${exact.hash.slice(0, 12)} screen=${screenHash(screen)} no_key=${exact.noKey} yes_key=${exact.yesKey}; answered once (Yes only for a plain rm/mv of its own temp or build files, else No) if it stands ${DESTRUCTIVE_NO_MS / 60000} min${exact.countdown !== null ? `; Claude's block countdown shows ${exact.countdown} s, so only that Yes, after ${DESTRUCTIVE_COUNTDOWN_YES_MS / 1000} s, never No` : ""}`);
    }
    ep.last = nowMs;
    const stood = nowMs - ep.since;
    const countdown = exact.countdown;
    if (countdown !== null ? stood < DESTRUCTIVE_COUNTDOWN_YES_MS : stood < DESTRUCTIVE_NO_MS)
        return { handled: false };
    if (press.blocked.has(`${pane.id}:${uuid}`))
        return skip("prompt_stayed_after_an_earlier_press_on_this_pane");
    const lock = locks.find(l => held(l));
    if (lock)
        return skip("quiet_lock");
    const panes = typeof r.panesAsync === "function" ? await r.panesAsync.call(runtime, true) : runtime.panes(true);
    const now = panes.find(p => p.id === pane.id);
    if (!now || now.dead || now.managed === false || now.pid !== pane.pid || now.launch_id !== pane.launch_id || (now.session_uuid ?? "").toLowerCase() !== uuid || now.harness !== "claude-code")
        return skip("pane_changed_before_press");
    const before = await readScreen(), again = exactDestructivePrompt(before);
    if (!again.ok)
        return skip(`screen_changed_before_press_${again.reason}`);
    if (again.hash !== ep.hash || again.noKey !== ep.noKey)
        return skip("screen_changed_before_press_other_prompt");
    const cwd = (() => { if (yesOptions.paneCwd)
        return yesOptions.paneCwd(pane); try {
        return typeof r.paneCwd === "function" ? r.paneCwd.call(runtime, pane.id) : null;
    }
    catch {
        return null;
    } })();
    const found = pendingCallFor(...transcriptsFor(pane, uuid, yesOptions), uuid, again.shown);
    const yes = !found.ok ? { yes: false as const, reason: found.reason } : destructiveYesCheck(found.call.command, yesContext(uuid, cwd, yesOptions));
    if (countdown !== null && !yes.yes)
        return skip(`countdown_prompt_not_eligible_for_yes_${yes.reason}; Claude blocks it itself`);
    if (countdown !== null && (again.countdown === null || again.countdown < DESTRUCTIVE_COUNTDOWN_MARGIN_S))
        return skip("countdown_too_close_to_claude_block");
    const answerKey = yes.yes ? again.yesKey : again.noKey;
    ep.answer = yes.yes ? "yes" : "no";
    ep.key = answerKey;
    ep.decision = (yes.yes ? `every target is inside the ${yes.root}` : `not eligible for Yes: ${yes.reason}; open ${Math.floor(stood / 60000)} min unanswered, so No`).slice(0, 400);
    ep.decision = redactCommand(ep.decision);
    runtime.run(["send-keys", "-t", pane.id, "-l", answerKey]);
    ep.pressedAt = nowMs;
    press.logged.delete(key);
    dangerLog(`pressed ${yes.yes ? "Yes" : "No"} (${answerKey}) ${who} prompt=${ep.hash.slice(0, 12)} screen_before=${screenHash(before)} stood=${Math.floor(stood / 1000)}s decision=${yes.yes ? "Yes" : "No"} reason=${JSON.stringify(ep.decision)} shown=${JSON.stringify(ep.reason)} command=${JSON.stringify(ep.command)}`);
    await new Promise(res => setTimeout(res, settleMs));
    const after = await readScreen();
    if (showing(after)) {
        dangerLog(`still showing ${Math.round(settleMs)} ms after the press ${who} screen=${screenHash(after)}; checked again at ${DESTRUCTIVE_VERIFY_MS / 1000} s, never pressed again`);
        return { handled: true };
    }
    return { handled: true, report: settleDanger(ep, pane, uuid, "gone", settleMs, who, screenHash(after), press) };
}
function settleDanger(ep: DangerEpisode, pane: Pane, uuid: string, outcome: "gone" | "persisted", afterMs: number, who: string, screen: string, press: DestructiveAnswerPress): DestructiveAnswerReport {
    ep.outcome = outcome;
    if (outcome === "persisted")
        press.blocked.add(`${pane.id}:${uuid}`);
    const said = ep.answer === "yes" ? "Yes" : "No";
    dangerLog(outcome === "gone" ? `gone after the ${said} (${Math.round(afterMs / 1000)} s) ${who} screen=${screen}`
        : `prompt persisted ${Math.round(afterMs / 1000)} s after the ${said} ${who} screen=${screen}; no second press on this pane, reported`);
    ep.report = { fast: true, pane_id: pane.id, launch_id: pane.launch_id, session_uuid: uuid, harness: pane.harness, kind: "destructive", risk: "risky",
        title: "Destructive confirmation", detail: ep.detail, options: ep.options, stuck_sec: Math.floor((ep.pressedAt! - ep.since) / 1000),
        follow_up: false, action: "destructive_answered", outcome, pressed_at: new Date(ep.pressedAt!).toISOString(), after_sec: Math.round(afterMs / 1000),
        answer: ep.answer, key: ep.key, decision_reason: ep.decision, command: ep.command, reason_shown: ep.reason };
    return ep.report;
}
export function fastWatchOptions(cfg: {
    fastWatch?: boolean;
    feedbackCardDismiss?: boolean;
    destructiveNo?: boolean;
    autoDismiss?: boolean;
} | undefined, locks: string[] = []): {
    report: boolean;
    feedbackCardDismiss: boolean;
    destructiveNo: boolean;
    autocompactKeep: boolean;
    locks: string[];
} | null {
    const o = { report: cfg?.fastWatch !== false, feedbackCardDismiss: cfg?.feedbackCardDismiss !== false, destructiveNo: cfg?.destructiveNo === true, autocompactKeep: cfg?.autoDismiss === true, locks };
    return o.report || o.feedbackCardDismiss || o.destructiveNo || o.autocompactKeep ? o : null;
}
export type FastOptions = {
    runtime?: TmuxRuntime;
    fetch?: typeof fetch;
    now?: () => number;
    watch?: FastWatch;
    loginHome?: string;
    report?: boolean;
    feedbackCardDismiss?: boolean;
    cardPress?: FeedbackCardPress;
    settleMs?: number;
    destructiveNo?: boolean;
    destructivePress?: DestructiveAnswerPress;
    autocompactKeep?: boolean;
    keepAnswers?: KeepAnswers;
    yes?: YesOptions;
    locks?: string[];
    lockHeld?: (file: string) => boolean;
    harnessModel?: typeof claudePaneModel;
};
const defaultFastWatch = new FastWatch(), defaultCardPress = new FeedbackCardPress(), defaultDestructivePress = new DestructiveAnswerPress();
export class KeepAnswers {
    answered = new Map<string, {
        shape: string;
        outcome: KeepOutcome | null;
    }>();
    forget(live: Set<string>): void { for (const k of this.answered.keys())
        if (!live.has(k))
            this.answered.delete(k); }
}
const defaultKeepAnswers = new KeepAnswers();
async function keepStep(runtime: TmuxRuntime, pane: Pane, key: string, screen: string, quota: boolean, answers: KeepAnswers, settleMs: number): Promise<boolean> {
    const q = autocompactDefaultDialog(screen);
    if (!q) {
        answers.answered.delete(key);
        return false;
    }
    if (pane.harness !== "claude-code" || quota || /esc to interrupt/i.test(strip(screen))) {
        keepLog(`left for the report (${pane.harness !== "claude-code" ? "not a Claude pane" : quota ? "provider limit on screen" : "a turn is running"}) pane=${pane.id}`);
        return false;
    }
    const shape = q.shape.replace(/^❯ /gm, "");
    const seen = answers.answered.get(key);
    if (seen?.shape === shape)
        return seen.outcome !== "persisted";
    const entry: {
        shape: string;
        outcome: KeepOutcome | null;
    } = { shape, outcome: null };
    answers.answered.set(key, entry);
    const r = runtime as Partial<TmuxRuntime> & Pick<TmuxRuntime, "panes" | "screen" | "run">;
    const read = async () => typeof r.screenAsync === "function" ? await r.screenAsync.call(runtime, pane.id) : runtime.screen(pane.id);
    const same = () => { const p = runtime.panes(true).find(x => x.id === pane.id); return !!p && !p.dead && p.pid === pane.pid && p.launch_id === pane.launch_id && p.session_uuid === pane.session_uuid; };
    const res = await answerKeep({ read, key: k => runtime.run(["send-keys", "-t", pane.id, k]), sleep: ms => new Promise(ok => setTimeout(ok, ms)), same }, screen, 300, settleMs);
    keepLog(`fast watch ${res.outcome} (${res.reason}) pane=${pane.id} launch=${pane.launch_id} pid=${pane.pid} size=${q.size} keep="${q.keepLabel}"`);
    entry.outcome = res.outcome;
    if (res.outcome === "skipped")
        answers.answered.delete(key);
    return res.outcome === "kept";
}
const DIALOG_BATCH_SIZE = 50;
let fastChecking = false;
export async function runFastWatchPass(hubUrl: string, token: string, options: FastOptions = {}): Promise<(FastReport | CardPressReport | DestructiveAnswerReport)[]> {
    if (fastChecking)
        return [];
    fastChecking = true;
    const runtime = options.runtime ?? new TmuxRuntime(), now = options.now ?? Date.now, watch = options.watch ?? defaultFastWatch;
    const request: typeof fetch = (url, init = {}) => (options.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(10000) });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const pending: {
        key: string;
        report: FastReport | CardPressReport | DestructiveAnswerReport;
    }[] = [];
    const press = options.cardPress ?? defaultCardPress, danger = options.destructivePress ?? defaultDestructivePress;
    try {
        const policyRes = await request(`${hubUrl}/api/v1/ledger/panes/stuck-policy?fast=1`, { headers });
        if (!policyRes.ok)
            return [];
        const policy = await policyRes.json() as {
            incognito_launches?: number[];
            resident_session_uuid?: string | null;
        };
        const incognito = new Set(Array.isArray(policy.incognito_launches) ? policy.incognito_launches : []);
        const home = options.loginHome ?? (options.runtime ? undefined : os.homedir());
        const switched = options.report !== false && home ? await recentClaudeLoginChange(home, now(), FAST_SCAN_MS) : null;
        const refusals: FastReport[] = [];
        for (const k of watch.loginFinished)
            if (!switched || !k.startsWith(switched + ":"))
                watch.loginFinished.delete(k);
        const live = new Set<string>();
        const r = runtime as Partial<TmuxRuntime> & Pick<TmuxRuntime, "panes" | "screen">;
        const panes = typeof r.panesAsync === "function" ? await r.panesAsync.call(runtime, true) : runtime.panes(true);
        for (const pane of panes) {
            if (pane.dead || pane.managed === false || incognito.has(pane.launch_id))
                continue;
            const uuid = (pane.session_uuid ?? "").toLowerCase();
            if (!UUID.test(uuid) || uuid === policy.resident_session_uuid?.toLowerCase())
                continue;
            const key = `${pane.id}:${pane.launch_id}:${uuid}:${pane.pid}`;
            live.add(key);
            const screen = typeof r.screenAsync === "function" ? await r.screenAsync.call(runtime, pane.id) : runtime.screen(pane.id);
            if (home && switched && pane.harness === "claude-code" && !(pane.created_at > switched) && !watch.loginFinished.has(switched + ":" + uuid)) {
                if (await claudeLoginRefused(home, uuid, strip(screen), switched, now()))
                    refusals.push({ fast: true, pane_id: pane.id, launch_id: pane.launch_id, session_uuid: uuid, harness: pane.harness,
                        kind: "login", risk: "risky", title: LOGIN_REFUSAL, detail: "", options: "", stuck_sec: 0, follow_up: false, action: "reported" });
            }
            const anyQuota = !!currentHarnessQuota(screen);
            const argvOf = options.harnessModel ?? claudePaneModel;
            const quota = anyQuota && !!currentHarnessQuota(screen, runningModelFor(screen, pane.id, () => argvOf(pane)));
            if (options.feedbackCardDismiss === true) {
                const card = await feedbackCardStep(runtime, pane, uuid, key, screen, anyQuota, now(), press, options.settleMs ?? 800);
                if (card.report)
                    pending.push({ key, report: card.report });
                if (card.handled)
                    continue;
            }
            if (options.autocompactKeep === true && await keepStep(runtime, pane, key, screen, anyQuota, options.keepAnswers ?? defaultKeepAnswers, options.settleMs ?? 1000))
                continue;
            if (options.destructiveNo === true) {
                const no = await destructiveAnswerStep(runtime, pane, uuid, key, screen, anyQuota, now(), danger, options.settleMs ?? 800, options.locks ?? [], options.lockHeld ?? fileLockHeld, options.yes ?? {});
                if (no.report)
                    pending.push({ key, report: no.report });
                if (no.handled)
                    continue;
            }
            if (options.report === false)
                continue;
            const finding = quota ? null : fastFinding(screen, classifyDialog(screen));
            const due = watch.observe(key, finding, now());
            if (!finding || !due)
                continue;
            const report: FastReport = { fast: true, pane_id: pane.id, launch_id: pane.launch_id, session_uuid: uuid, harness: pane.harness, kind: finding.kind, risk: finding.risk,
                title: finding.title, detail: finding.detail.slice(0, 600), options: finding.options.slice(0, 400), stuck_sec: Math.floor(due.ms / 1000), follow_up: due.follow_up, action: "reported" };
            if (finding.kind === "destructive" && pane.harness === "claude-code")
                Object.assign(report, destructiveCommandFields(pane, uuid, screen, options.yes ?? {}));
            pending.push({ key, report });
        }
        for (let i = 0; i < refusals.length; i += DIALOG_BATCH_SIZE) {
            const batch = refusals.slice(i, i + DIALOG_BATCH_SIZE);
            const ok = await request(`${hubUrl}/api/v1/ledger/panes/stuck`, { method: "POST", headers, body: JSON.stringify({ dialogs: batch, claude_switch_at: switched }) })
                .then(r => r.ok, () => false);
            if (ok)
                for (const d of batch)
                    watch.loginFinished.add(switched + ":" + d.session_uuid);
        }
        watch.forget(live);
        press.forget(live);
        danger.forget(live);
        (options.keepAnswers ?? defaultKeepAnswers).forget(live);
        for (let i = 0; i < pending.length; i += DIALOG_BATCH_SIZE) {
            const batch = pending.slice(i, i + DIALOG_BATCH_SIZE);
            const dialogs = batch.map(({ report }) => report);
            let ok = false;
            try {
                ok = (await request(`${hubUrl}/api/v1/ledger/panes/stuck`, { method: "POST", headers, body: JSON.stringify({ dialogs }) })).ok;
            }
            catch {
                ok = false;
            }
            for (const { key, report } of batch) {
                if (report.action === "reported") {
                    watch.reported(key, ok, now());
                    continue;
                }
                const card = report.action === "card_pressed";
                const ep = (card ? press : danger).episodes.get(key);
                if (!ep)
                    continue;
                if (ok)
                    ep.told = true;
                else
                    ep.retryAt = now() + FAST_RETRY_MS;
                const log = card ? cardLog : dangerLog;
                log(`${ok ? "reported" : "report failed, retried in 5 min"} ${key.split(":")[0]} outcome=${ep.outcome}`);
            }
            if (!ok)
                console.error("[stuck] fast watch could not report");
        }
        return pending.map(({ report }) => report).concat(refusals);
    }
    catch (e) {
        console.error("[stuck] fast", e instanceof Error ? e.message.slice(0, 160) : "device unavailable");
    }
    finally {
        fastChecking = false;
    }
    return pending.map(({ report }) => report);
}
export const ESCALATE_MS = 60 * 60000;
export const PENDING_NOTES_PER_PASS = 6;
export const PENDING_PANE_QUIET_MS = 6 * 3600000;
export const PENDING_POLICY_CACHE_MS = 60000;
export function mountStuckPrompts(app: Hono, db: DB, deps: {
    machineOf: (c: any) => {
        ok?: boolean;
        machine?: string | null;
    };
    isOwnDevice: (machine: string) => boolean;
    now?: () => number;
    alertText?: () => unknown;
}): void {
    db.exec("CREATE TABLE IF NOT EXISTS stuck_reports (fingerprint TEXT PRIMARY KEY, machine TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
    const cols = new Set((db.prepare("PRAGMA table_info(stuck_reports)").all() as {
        name: string;
    }[]).map(c => c.name));
    if (!cols.has("told_ms"))
        db.exec("ALTER TABLE stuck_reports ADD COLUMN told_ms INTEGER NOT NULL DEFAULT 0");
    if (!cols.has("escalated"))
        db.exec("ALTER TABLE stuck_reports ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0");
    if (!cols.has("newest_id"))
        db.exec("ALTER TABLE stuck_reports ADD COLUMN newest_id INTEGER");
    const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    const residentSession = () => {
        const row = has("resident_profile") ? db.prepare("SELECT machine,session_uuid FROM resident_profile WHERE id='resident' AND enabled=1").get() as {
            machine: string | null;
            session_uuid: string | null;
        } | undefined : undefined;
        return row?.machine && row.session_uuid && UUID.test(row.session_uuid) ? { machine: row.machine, session_uuid: row.session_uuid.toLowerCase() } : null;
    };
    const livePaneSessions = (machine: string): Set<string> => {
        const row = has("tmux_inventory") ? db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
            panes_json: string;
        } | undefined : undefined;
        let panes: unknown = null;
        try {
            panes = row ? JSON.parse(row.panes_json) : null;
        }
        catch { }
        return new Set((Array.isArray(panes) ? panes : []).flatMap((p: any) => p && p.dead !== true && typeof p.session_uuid === "string" && UUID.test(p.session_uuid) ? [p.session_uuid.toLowerCase()] : []));
    };
    const pendingCache = new Map<string, {
        at: number;
        sessions: string[];
    }>();
    const pendingFor = (machine: string): string[] => {
        const now = deps.now?.() ?? Date.now(), key = machine.toLowerCase(), hit = pendingCache.get(key);
        if (hit && now - hit.at >= 0 && now - hit.at < PENDING_POLICY_CACHE_MS)
            return hit.sessions;
        const live = livePaneSessions(machine), resident = residentSession();
        if (resident)
            live.delete(resident.session_uuid);
        const sessions = [...new Set([...scanUnreadAgentBacklogs(db, now, { machine, addressedOnly: true, sessions: live })]
                .filter(row => row !== null).flatMap(row => {
                const agent = db.prepare("SELECT session_uuid FROM ledger_agents WHERE handle=? AND machine=? COLLATE NOCASE").get(row.owner, machine) as {
                    session_uuid: string | null;
                } | undefined;
                return agent?.session_uuid && UUID.test(agent.session_uuid) ? [agent.session_uuid.toLowerCase()] : [];
            }))];
        pendingCache.set(key, { at: now, sessions });
        return sessions;
    };
    const idleNoteTiming = (machine: string, session: string, handle: string | null, stuckMs: number, nowMs: number): {
        due: boolean;
        reason: string;
    } => {
        const settings = heartbeatSettings(db);
        const heartbeatMs = settings.enabled === false ? 0 : heartbeatOrdinaryMs(settings);
        const dueMs = Math.max(PENDING_WORK_MS, heartbeatMs + STALL_NOTE_MARGIN_MS);
        const min = (ms: number) => `${Math.floor(ms / 60000)} min`;
        const consumer = `session:${session}`, bound = new Date(nowMs - WAKE_FAILED_MS).toISOString(), since = new Date(nowMs - PENDING_MAIL_WINDOW_MS).toISOString();
        const unread = (col: string) => `NOT EXISTS (SELECT 1 FROM ledger_deliveries d WHERE d.consumer=? AND d.message_id=${col})
      AND NOT ${answeredSQL(col)}`;
        const request = db.prepare(`SELECT message_id,status,reason,created_at FROM wake_requests w WHERE session_uuid=? COLLATE NOCASE AND machine=? COLLATE NOCASE
      AND created_at<=? AND created_at>=? AND status IN ('pending','attempting','unconfirmed','expired','submitted') AND ${unread("w.message_id")}
      ORDER BY id DESC LIMIT 1`).get(session, machine, bound, since, consumer, handle ?? "") as {
            message_id: number;
            status: string;
            reason: string;
            created_at: string;
        } | undefined;
        if (request)
            return { due: true, reason: `wake for ledger ${request.message_id} is ${request.status}/${request.reason} since ${request.created_at} with the mail unread` };
        const heartbeat = db.prepare(`SELECT message_id,urgency,submitted_at FROM runtime_wakes w WHERE machine=? COLLATE NOCASE AND session_uuid=? COLLATE NOCASE
      AND started_at>=? AND submitted_at IS NOT NULL AND submitted_at<=? AND ${unread("w.message_id")} ORDER BY submitted_at DESC LIMIT 1`)
            .get(machine, session, since, bound, consumer, handle ?? "") as {
            message_id: number;
            urgency: string;
            submitted_at: string;
        } | undefined;
        if (heartbeat)
            return { due: true, reason: `${heartbeat.urgency} wake for ledger ${heartbeat.message_id} was submitted at ${heartbeat.submitted_at} and the mail is still unread` };
        const oldest = handle ? oldestPendingAddressed(db, handle, session, nowMs) : null;
        const oldestMs = oldest ? nowMs - Date.parse(oldest.ts) : null;
        const facts = `idle with work ${min(stuckMs)}, oldest pending mail ${oldest ? `ledger ${oldest.id} ${min(oldestMs!)} old` : "unknown"}, due at ${min(dueMs)} (heartbeat ${heartbeatMs ? min(heartbeatMs) : "off"} + ${min(heartbeatMs ? STALL_NOTE_MARGIN_MS : 0)} margin)`;
        if (stuckMs < dueMs)
            return { due: false, reason: `heartbeat still has its turn: ${facts}` };
        if (oldestMs !== null && oldestMs < dueMs)
            return { due: false, reason: `pending mail is younger than the heartbeat's turn: ${facts}` };
        return { due: true, reason: `past the heartbeat's turn: ${facts}` };
    };
    const fastNote = (d: FastReport, machine: string, who: {
        handle: string;
        display_name: string | null;
    } | null, name: string, assistant: string | null, clip: (v: unknown, n: number) => string): number[] => {
        const nowMs = deps.now?.() ?? Date.now();
        const fingerprint = createHash("sha256").update(["fast", machine, d.pane_id, d.launch_id, d.session_uuid.toLowerCase(), d.kind, String(d.detail ?? ""), String(d.options ?? "")].join("\n")).digest("hex");
        const row = db.prepare("SELECT told_ms,escalated FROM stuck_reports WHERE fingerprint=?").get(fingerprint) as {
            told_ms: number;
            escalated: number;
        } | undefined;
        const fresh = !row || row.told_ms < nowMs - (Number(d.stuck_sec) * 1000 + FAST_FOLLOW_UP_MS);
        const followUp = !fresh && d.follow_up === true && row!.escalated === 0 && nowMs - row!.told_ms >= FAST_FOLLOW_UP_MS - 60000;
        if (!fresh && !followUp)
            return [];
        const resident = residentSession();
        if ((resident && resident.session_uuid === d.session_uuid.toLowerCase() && resident.machine.toLowerCase() === machine.toLowerCase()) || (assistant && who?.handle === assistant))
            return [];
        const parent = fastParent(machine, d.launch_id, d.session_uuid.toLowerCase());
        const to = [...new Set([assistant, parent && parent !== who?.handle ? parent : null].filter((h): h is string => !!h))];
        const min = Math.floor(Number(d.stuck_sec) / 60), dur = min >= 1 ? `${min} min` : `${Math.floor(Number(d.stuck_sec))} s`;
        const agent = who ? `${clip(who.display_name || who.handle, 80)} (handle ${who.handle})` : name;
        const safe = (v: unknown, n: number) => { const t = clip(v, n); return credentialShaped(t) || EMAIL_SHAPED.test(t) ? "(withheld: it looks like a credential or an address; open the terminal)" : t; };
        const what = d.kind === "compacting" ? `It has shown "${safe(d.detail, 200)}" on every scan for ${dur}.`
            : d.kind === "frozen" ? `Its screen has not changed at all for ${dur} while it reads busy: ${safe(d.detail, 300)}`
                : `${safe(d.title, 60)} open for ${dur}.\nWhat it shows: ${safe(d.detail, 600) || "(no text captured)"}\nOptions as shown: ${safe(d.options, 400) || "(none shown)"}`;
        const full = d.kind !== "destructive" ? "" : typeof d.command_full === "string"
            ? `\nFull command from the ${d.command_source === "subagent" ? "subagent's" : "agent's"} transcript${d.command_matched === "screen" ? " (matches the box)" : " (the only pending call; the box could not be matched exactly)"}:\n${redactCredentials(clip(d.command_full, DESTRUCTIVE_FULL_MAX), "[redacted]", [EMAIL_SHAPED]).text}`
            : typeof d.command_missing === "string" ? `\nThe full command could not be read from the transcript (${clip(d.command_missing, 80)}).` : "";
        const body = `${followUp ? "Still stuck" : "Stuck pane"}: ${agent} in pane ${d.pane_id} on ${machine}. ${KIND_LABEL[d.kind]}. ${what}${full}\n` +
            (followUp ? `First reported ${Math.round((nowMs - row!.told_ms) / 60000)} minutes ago; this is the only follow-up.`
                : `${d.kind === "feedback" ? "Earmark sent no input to it (its one automatic 0 is off on this device, or the screen was not exactly the card)."
                    : d.kind === "destructive" ? "Earmark sent no input yet. On Claude's exact dangerous-command confirmation the device answers Yes only for a plain rm/mv of the agent's own temp or build files; otherwise, when Claude shows its own block countdown, Claude refuses it itself, and on older builds the device answers No once it has stood 15 minutes. If the command deletes nothing, answer Yes in the pane."
                        : "Earmark sent no input and never answers it."} One follow-up comes if it is still open in ${FAST_FOLLOW_UP_MS / 60000} minutes.`);
        const ids: number[] = [];
        db.transaction(() => {
            if (fresh)
                db.prepare("INSERT INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES (?,?,?,0) ON CONFLICT(fingerprint) DO UPDATE SET told_ms=excluded.told_ms,escalated=0,created_at=datetime('now')").run(fingerprint, machine, nowMs);
            else
                db.prepare("UPDATE stuck_reports SET escalated=1 WHERE fingerprint=?").run(fingerprint);
            if (!to.length)
                return;
            db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
        ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(new Date(nowMs).toISOString());
            for (const handle of to) {
                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,'attention')").run(handle, body).lastInsertRowid);
                recordMessage(db, id, []);
                if (handle !== assistant)
                    queuePlatformWake(db, id, handle);
                ids.push(id);
            }
        })();
        return ids;
    };
    const cardNote = (d: CardPressReport, machine: string, who: {
        handle: string;
        display_name: string | null;
    } | null, name: string, assistant: string | null, clip: (v: unknown, n: number) => string): number[] => {
        const nowMs = deps.now?.() ?? Date.now();
        const resident = residentSession();
        if ((resident && resident.session_uuid === d.session_uuid.toLowerCase() && resident.machine.toLowerCase() === machine.toLowerCase()) || (assistant && who?.handle === assistant))
            return [];
        const fingerprint = createHash("sha256").update(["card-press", machine, d.pane_id, d.launch_id, d.session_uuid.toLowerCase(), d.pressed_at].join("\n")).digest("hex");
        const parent = fastParent(machine, d.launch_id, d.session_uuid.toLowerCase());
        const to = [...new Set([assistant, parent && parent !== who?.handle ? parent : null].filter((h): h is string => !!h))];
        const agent = who ? `${clip(who.display_name || who.handle, 80)} (handle ${who.handle})` : name;
        const stood = Number(d.stuck_sec) >= 120 ? `${Math.floor(Number(d.stuck_sec) / 60)} min` : `${Math.floor(Number(d.stuck_sec))} s`;
        const at = clip(d.pressed_at, 40);
        const body = d.outcome === "gone"
            ? `Feedback card dismissed: ${agent} in pane ${d.pane_id} on ${machine}. Claude's feedback draft card had stood over its empty composer for ${stood}; Earmark pressed 0 (dismiss) once at ${at}, and the card was gone ${Math.round(Number(d.after_sec))} s later. Nothing else was sent; waiting wakes can now reach it.`
            : `Feedback card still showing: ${agent} in pane ${d.pane_id} on ${machine}. Earmark pressed 0 (dismiss) once at ${at} after the card stood ${stood}, and ${Math.round(Number(d.after_sec))} s later the card is still over the composer. Earmark will not press again on this pane. Open the pane and press 0 yourself; never 2 (it sends the report).`;
        const ids: number[] = [];
        db.transaction(() => {
            if (!db.prepare("INSERT OR IGNORE INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES (?,?,?,1)").run(fingerprint, machine, nowMs).changes)
                return;
            if (!to.length)
                return;
            db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
        ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(new Date(nowMs).toISOString());
            for (const handle of to) {
                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,?)").run(handle, body, d.outcome === "gone" ? "normal" : "attention").lastInsertRowid);
                recordMessage(db, id, []);
                if (handle !== assistant && d.outcome === "persisted")
                    queuePlatformWake(db, id, handle);
                ids.push(id);
            }
        })();
        console.log(`stuck-prompt: feedback card ${d.outcome} after the device pressed 0, pane ${d.pane_id} session ${d.session_uuid} on ${machine} at ${at}; told ${ids.length}`);
        return ids;
    };
    const destructiveNote = (d: DestructiveAnswerReport, machine: string, who: {
        handle: string;
        display_name: string | null;
    } | null, name: string, assistant: string | null, clip: (v: unknown, n: number) => string): number[] => {
        const nowMs = deps.now?.() ?? Date.now();
        const resident = residentSession();
        const assistantHandle = assistant;
        const safe = (v: unknown, n: number) => redactCredentials(clip(v, n), "[redacted]", [EMAIL_SHAPED]).text, safe0 = safe;
        if ((resident && resident.session_uuid === d.session_uuid.toLowerCase() && resident.machine.toLowerCase() === machine.toLowerCase()) || who?.handle === assistantHandle)
            return [];
        const fingerprint = createHash("sha256").update(["destructive-no", machine, d.pane_id, d.launch_id, d.session_uuid.toLowerCase(), d.pressed_at].join("\n")).digest("hex");
        const agentHandle = who && !["human", "earmark", "all"].includes(who.handle) ? who.handle : null;
        const to = [...new Set([agentHandle, assistantHandle].filter((h): h is string => !!h))];
        const agent = who ? `${clip(who.display_name || who.handle, 80)} (handle ${who.handle})` : name;
        const stood = Number(d.stuck_sec) >= 120 ? `${Math.floor(Number(d.stuck_sec) / 60)} min` : `${Math.floor(Number(d.stuck_sec))} s`;
        const at = clip(d.pressed_at, 40), key = clip(d.key, 1), yes = d.answer === "yes", said = yes ? "Yes" : "No";
        const why = safe0(d.decision_reason, 400) || "(none recorded)";
        const command = safe(d.command, DESTRUCTIVE_COMMAND_MAX) || "(no command text captured)";
        const reason = safe(d.reason_shown, 400) || "(none shown)";
        const body = d.outcome === "gone" && yes
            ? `Destructive command approved: ${agent} in pane ${d.pane_id} on ${machine}. Claude's dangerous-command confirmation had stood unanswered for ${stood}; Earmark answered Yes (pressed ${key}, the plain Yes, never "don't ask again") once at ${at}, under the configured policy for a plain rm/mv of the agent's own temp or build files, and the prompt was gone ${Math.round(Number(d.after_sec))} s later, so the command ran.\nWhy Yes: ${why}\nReason shown: ${reason}\nCommand as shown:\n${command}`
            : d.outcome === "gone"
                ? `Destructive command refused: ${agent} in pane ${d.pane_id} on ${machine}. Claude's dangerous-command confirmation had stood unanswered for ${stood}; Earmark answered No (pressed ${key}) once at ${at}, and the prompt was gone ${Math.round(Number(d.after_sec))} s later. The command did not run.\nWhy No: ${why}\nReason shown: ${reason}\nCommand as shown:\n${command}\nIf it is still needed, retry it in plain form (literal paths, no variables, substitutions or shell -c wrapper in the rm target) so Claude can check it, or ask for it to be approved.`
                : `Destructive prompt still showing: ${agent} in pane ${d.pane_id} on ${machine}. Earmark answered ${said} (pressed ${key}) once at ${at} after Claude's dangerous-command confirmation stood ${stood}, and ${Math.round(Number(d.after_sec))} s later the prompt is still open. Earmark will not press again on this pane; open the pane to answer it.\nWhy ${said}: ${why}\nReason shown: ${reason}\nCommand as shown:\n${command}`;
        const ids: number[] = [];
        db.transaction(() => {
            if (!db.prepare("INSERT OR IGNORE INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES (?,?,?,1)").run(fingerprint, machine, nowMs).changes)
                return;
            db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen) VALUES ('earmark', NULL, NULL, 'attribution hub — posts digests and alerts', ?)
        ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run(new Date(nowMs).toISOString());
            for (const handle of to) {
                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,?)").run(handle, body, d.outcome === "gone" ? "normal" : "attention").lastInsertRowid);
                recordMessage(db, id, []);
                if (handle !== assistantHandle && d.outcome === "gone" && !yes)
                    queuePlatformWake(db, id, handle);
                ids.push(id);
            }
        })();
        console.log(`stuck-prompt: destructive prompt ${d.outcome} after the device answered ${said} (${key}), pane ${d.pane_id} session ${d.session_uuid} on ${machine} at ${at}; told ${ids.length}`);
        return ids;
    };
    const fastParent = (machine: string, launchId: number, session: string): string | null => {
        if (!has("launch_parents"))
            return null;
        const byLaunch = db.prepare("SELECT p.launch_id,p.kind,p.handle,p.session_uuid,p.machine FROM launch_parents p JOIN launches l ON l.id=p.launch_id WHERE p.launch_id=? AND lower(l.machine)=lower(?)").get(launchId, machine);
        const hit = (byLaunch ?? db.prepare(`SELECT p.launch_id,p.kind,p.handle,p.session_uuid,p.machine FROM launch_parents p JOIN launches l ON l.id=p.launch_id
      WHERE p.child_session_uuid=? AND lower(l.machine)=lower(?) ORDER BY p.launch_id DESC LIMIT 1`).get(session, machine)) as {
            launch_id: number;
            kind: string;
            handle: string | null;
            session_uuid: string | null;
            machine: string | null;
        } | undefined;
        if (!hit || (hit.kind !== "agent" && hit.kind !== "session"))
            return null;
        if (hit.launch_id <= detachedThrough(db, machine, session))
            return null;
        let handle = hit.handle;
        if (!handle && hit.session_uuid && hit.machine)
            handle = (db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? COLLATE NOCASE AND machine=? COLLATE NOCASE AND external=0 ORDER BY handle LIMIT 1").get(hit.session_uuid, hit.machine) as {
                handle: string;
            } | undefined)?.handle ?? null;
        if (!handle || ["human", "earmark", "all"].includes(handle))
            return null;
        return db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND external=0").get(handle) ? handle : null;
    };
    app.post("/api/v1/ledger/mac-notification", async (c) => {
        const auth = deps.machineOf(c), machine = auth.machine;
        if (!auth.ok || !machine)
            return c.json({ error: "machine token required" }, 401);
        if (!deps.isOwnDevice(machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const b = await c.req.json().catch(() => null);
        if (typeof b?.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(b.fingerprint) || Object.keys(b).length !== 1)
            return c.json({ error: "Expected one notification fingerprint." }, 400);
        const current = deps.machineOf(c);
        if (!current.ok || current.machine !== machine || !deps.isOwnDevice(machine))
            return c.json({ error: "Device identity changed." }, 403);
        const assistant = has("resident_profile") && (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle?: string;
        } | undefined)?.handle;
        if (!assistant)
            return c.json({ error: "Resident unavailable." }, 503);
        const now = (deps.now ?? Date.now)(), prefix = "mac-notification:" + machine + ":";
        const key = prefix + b.fingerprint;
        const posted = db.transaction(() => {
            const prior = db.prepare("SELECT told_ms FROM stuck_reports WHERE fingerprint=?").get(key) as {
                told_ms: number;
            } | undefined;
            if (prior) {
                if (now - prior.told_ms >= 60000 && has("device_tasks") && has("device_jobs"))
                    noteJobWindowOverlap(db, machine, prior.told_ms, now);
                return false;
            }
            if (db.prepare("SELECT 1 FROM stuck_reports WHERE machine=? AND substr(fingerprint,1,?)=? AND told_ms>? LIMIT 1 OFFSET 5")
                .get(machine, prefix.length, prefix, now - 5 * 60000))
                return null;
            db.prepare("INSERT INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES (?,?,?,1)").run(key, machine, now);
            db.prepare("INSERT OR IGNORE INTO ledger_agents(handle,purpose,last_seen) VALUES ('earmark','attribution hub — posts digests and alerts',?)")
                .run(new Date(now).toISOString());
            const body = `A macOS window has been waiting on ${machine} for at least a minute. Earmark can see that the window is there but cannot tell what it asks. If work is stalled, ask Owner to check the screen. Leave any permission decisions to them.`;
            const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,'normal')").run(assistant, body).lastInsertRowid);
            recordMessage(db, id, []);
            return true;
        })();
        if (posted === null)
            return c.json({ error: "Notification rate limited." }, 429);
        return c.json({ posted });
    });
    app.get("/api/v1/ledger/panes/stuck-policy", c => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "machine token required" }, 401);
        if (!deps.isOwnDevice(auth.machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const incognitoRows = () => has("incognito_chats") ? (db.prepare("SELECT launch_id FROM incognito_chats WHERE machine=? COLLATE NOCASE").all(auth.machine) as {
            launch_id: number;
        }[]).map(r => r.launch_id) : [];
        if (c.req.query("fast") === "1") {
            const resident = residentSession();
            return c.json({ incognito_launches: incognitoRows(), resident_session_uuid: resident?.machine.toLowerCase() === auth.machine.toLowerCase() ? resident.session_uuid : null });
        }
        const incognito = incognitoRows();
        const resident = residentSession();
        const held = has("stray_panes") ? (db.prepare("SELECT DISTINCT lower(session_uuid) u FROM stray_panes WHERE machine=? COLLATE NOCASE AND kind='finished_run' AND state='open' AND session_uuid<>''")
            .all(auth.machine) as {
            u: string;
        }[]).map(r => r.u).filter(u => UUID.test(u)) : [];
        const watch = [...(resident && resident.machine.toLowerCase() === auth.machine.toLowerCase() ? [resident.session_uuid] : []), ...held];
        const pending = pendingFor(auth.machine);
        return c.json({ pending_sessions: pending, incognito_launches: incognito, resident_session_uuid: resident?.machine.toLowerCase() === auth.machine.toLowerCase() ? resident.session_uuid : null, watch_sessions: [...new Set(watch)] });
    });
    app.post("/api/v1/ledger/panes/stuck", async (c) => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "machine token required" }, 401);
        if (!deps.isOwnDevice(auth.machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const b = await c.req.json().catch(() => null);
        const kinds: readonly string[] = DIALOG_KINDS;
        const badPress = (d: any) => d.kind !== "feedback" || !["gone", "persisted"].includes(d.outcome) || typeof d.pressed_at !== "string" || !Number.isFinite(Date.parse(d.pressed_at)) ||
            d.pressed_at.length > 40 || !Number.isFinite(d.after_sec) || d.after_sec < 0 || d.follow_up !== false;
        const badNo = (d: any) => d.kind !== "destructive" || !["gone", "persisted"].includes(d.outcome) || typeof d.pressed_at !== "string" || !Number.isFinite(Date.parse(d.pressed_at)) ||
            d.pressed_at.length > 40 || !Number.isFinite(d.after_sec) || d.after_sec < 0 || d.follow_up !== false || !["yes", "no"].includes(d.answer) || typeof d.key !== "string" || !/^[1-3]$/.test(d.key) ||
            typeof d.decision_reason !== "string" || d.decision_reason.length > 400 || typeof d.command !== "string" || d.command.length > DESTRUCTIVE_COMMAND_MAX || typeof d.reason_shown !== "string" || d.reason_shown.length > 400;
        const badCommand = (d: any) => (d.command_full !== undefined && (d.kind !== "destructive" || typeof d.command_full !== "string" || d.command_full.length > DESTRUCTIVE_FULL_MAX
            || !["session", "subagent"].includes(d.command_source) || !["screen", "only_pending_call"].includes(d.command_matched)))
            || (d.command_full === undefined && (d.command_source !== undefined || d.command_matched !== undefined))
            || (d.command_missing !== undefined && (typeof d.command_missing !== "string" || d.command_missing.length > 80 || d.command_full !== undefined));
        const badFast = (d: any) => d.fast !== undefined && (d.fast !== true || d.work_episode !== undefined || (d.action === "card_pressed" ? badPress(d) : d.action === "destructive_answered" ? badNo(d) : d.action !== "reported" || badCommand(d)) || ["idle", "stalled", "autocompact"].includes(d.kind) ||
            !Number.isFinite(d.stuck_sec) || d.stuck_sec < 0 || typeof d.follow_up !== "boolean" || !Number.isInteger(d.launch_id));
        if (!b || !Array.isArray(b.dialogs) || b.dialogs.length > DIALOG_BATCH_SIZE || b.dialogs.some((d: any) => !d || !/^%\d+$/.test(d.pane_id) || !UUID.test(d.session_uuid) || !kinds.includes(d.kind) || !["harmless", "risky"].includes(d.risk) || typeof d.title !== "string" || (d.work_episode !== undefined && (!UUID.test(d.work_episode) || !Number.isFinite(d.stuck_min) || d.stuck_min < 15)) || badFast(d)))
            return c.json({ error: "A bounded stuck-prompt report is required." }, 400);
        const assistant = has("resident_profile") ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
            handle: string;
        } | undefined)?.handle : undefined;
        const posted: number[] = [], told: number[] = [];
        let workNotes = 0;
        db.prepare("DELETE FROM stuck_reports WHERE created_at < datetime('now','-30 days')").run();
        if (b.claude_switch_at !== undefined) {
            const at = b.claude_switch_at, machine = auth.machine, now = deps.now?.() ?? Date.now();
            if (!Number.isSafeInteger(at) || at <= 0 || at > now + 60000 || now - at > LOGIN_WINDOW_MS + 120000 ||
                b.dialogs.some((d: FastReport) => d.fast !== true || d.kind !== "login" || d.harness !== "claude-code" ||
                    d.action !== "reported" || d.title !== LOGIN_REFUSAL || d.launch_id < 1 || d.pane_id.length > 16))
                return c.json({ error: "Invalid Claude switch report" }, 400);
            if (!assistant)
                return c.json({ error: "Resident not configured" }, 503);
            const resident = residentSession();
            db.transaction(() => {
                const names: string[] = [];
                for (const d of b.dialogs as FastReport[]) {
                    const uuid = d.session_uuid.toLowerCase();
                    if (resident?.session_uuid === uuid)
                        continue;
                    const launch = db.prepare("SELECT 1 FROM launches WHERE id=? AND machine=? AND harness='claude-code'").get(d.launch_id, machine);
                    if (!launch || (has("incognito_chats") && db.prepare("SELECT 1 FROM incognito_chats WHERE launch_id=?").get(d.launch_id)))
                        continue;
                    const who = db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? COLLATE NOCASE AND machine=? AND external=0")
                        .get(uuid, machine) as {
                        handle: string;
                    } | undefined;
                    if (who?.handle === assistant)
                        continue;
                    const key = createHash("sha256").update(["login-switch", machine, at, uuid].join("\n")).digest("hex");
                    if (!db.prepare("INSERT OR IGNORE INTO stuck_reports(fingerprint,machine,told_ms) VALUES (?,?,?)").run(key, machine, now).changes)
                        continue;
                    names.push(who && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(who.handle) ? who.handle + " (" + d.pane_id + ")" : d.pane_id);
                }
                if (!names.length)
                    return;
                const body = "Claude account switch on " + machine + ". Sessions that reported belonging to another account: " +
                    names.join(", ") + ". Check for later replies before acting. Earmark did not choose an account.";
                db.prepare("INSERT OR IGNORE INTO ledger_agents(handle,machine,harness,purpose,last_seen) VALUES ('earmark',NULL,NULL,'attribution hub — posts digests and alerts',?)").run(new Date(now).toISOString());
                const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','claude-login-refusal',?,'attention')").run(assistant, body).lastInsertRowid);
                recordMessage(db, id, []);
                told.push(id);
            })();
            return c.json({ ok: true, posted, told });
        }
        for (const d of b.dialogs as (StuckReport & Record<string, unknown>)[]) {
            const who = db.prepare("SELECT handle,display_name FROM ledger_agents WHERE session_uuid=? COLLATE NOCASE AND machine=? COLLATE NOCASE AND external=0").get(d.session_uuid, auth.machine) as {
                handle: string;
                display_name: string | null;
            } | undefined;
            const launch = db.prepare("SELECT agent_name FROM launches WHERE id=?").get(d.launch_id) as {
                agent_name: string | null;
            } | undefined;
            const clip = (v: unknown, n: number) => String(v ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").slice(0, n);
            const known = who?.display_name || who?.handle || launch?.agent_name;
            const name = known ? clip(known, 80) : `an agent in pane ${d.pane_id}`;
            if ((d as any).fast === true) {
                if ((d as any).action === "card_pressed")
                    told.push(...cardNote(d as unknown as CardPressReport, auth.machine, who ?? null, name, assistant ?? null, clip));
                else if ((d as any).action === "destructive_answered")
                    told.push(...destructiveNote(d as unknown as DestructiveAnswerReport, auth.machine, who ?? null, name, assistant ?? null, clip));
                else
                    told.push(...fastNote(d as unknown as FastReport, auth.machine, who ?? null, name, assistant ?? null, clip));
                continue;
            }
            if (d.work_episode) {
                if (d.kind === "idle" && who && ownerRunMark(db, who.handle, deps.now?.() ?? Date.now()))
                    continue;
                if (!assistant || workNotes >= PENDING_NOTES_PER_PASS)
                    continue;
                const nowMs = deps.now?.() ?? Date.now();
                const where = `${name} pane ${d.pane_id} session ${d.session_uuid.toLowerCase()} (${clip(d.harness, 20) || "unknown harness"}) on ${auth.machine}`;
                const timing = d.kind === "idle" ? idleNoteTiming(auth.machine, d.session_uuid.toLowerCase(), who?.handle ?? null, Math.floor(Number(d.stuck_min)) * 60000, nowMs)
                    : { due: true, reason: `${d.kind}: no heartbeat can reach it` };
                if (!timing.due) {
                    console.log(`stuck-prompt: pending-work note held for ${where}: ${timing.reason}`);
                    continue;
                }
                const fingerprint = createHash("sha256").update([auth.machine, d.pane_id, d.launch_id, d.session_uuid.toLowerCase(), d.work_episode].join("\n")).digest("hex");
                const paneKey = createHash("sha256").update(["pending-work-pane", auth.machine, d.pane_id, d.launch_id, d.session_uuid.toLowerCase()].join("\n")).digest("hex");
                const newest = who ? newestPendingAddressed(db, who.handle, d.session_uuid.toLowerCase(), nowMs) : null;
                let quiet: string | null = null;
                db.transaction(() => {
                    const pane = db.prepare("SELECT told_ms,newest_id FROM stuck_reports WHERE fingerprint=?").get(paneKey) as {
                        told_ms: number;
                        newest_id: number | null;
                    } | undefined;
                    if (pane && nowMs - pane.told_ms >= 0 && nowMs - pane.told_ms < PENDING_PANE_QUIET_MS) {
                        quiet = `pane told ${Math.floor((nowMs - pane.told_ms) / 60000)} min ago`;
                        return;
                    }
                    if (pane && newest && pane.newest_id != null && newest.id <= pane.newest_id) {
                        quiet = `no mail newer than ledger ${pane.newest_id}, already named`;
                        return;
                    }
                    if (!db.prepare("INSERT OR IGNORE INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES (?,?,?,1)").run(fingerprint, auth.machine, nowMs).changes) {
                        quiet = "this episode was already told";
                        return;
                    }
                    db.prepare("INSERT INTO stuck_reports(fingerprint,machine,told_ms,escalated,newest_id) VALUES (?,?,?,1,?) ON CONFLICT(fingerprint) DO UPDATE SET told_ms=excluded.told_ms,newest_id=excluded.newest_id,created_at=datetime('now')").run(paneKey, auth.machine, nowMs, newest?.id ?? null);
                    workNotes++;
                    const age = newest ? Math.max(0, Math.floor((nowMs - Date.parse(newest.ts)) / 60000)) : null;
                    const latest = newest ? ` Newest unread addressed mail: ledger ${newest.id}, ${age! >= 120 ? `${Math.floor(age! / 60)} h` : `${age} min`} old.` : "";
                    const waiting = who ? db.prepare(`SELECT id,kind,status,reason FROM wake_requests WHERE to_handle=? AND lower(session_uuid)=?
            AND status IN ('pending','attempting') ORDER BY id DESC LIMIT 5`).all(who.handle, d.session_uuid.toLowerCase()) as {
                        id: number;
                        kind: string | null;
                        status: string;
                        reason: string;
                    }[] : [];
                    const wakes = waiting.length ? ` Waiting wakes: ${waiting.map(wakeLabel).join("; ")}.` : "";
                    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,'normal')")
                        .run(assistant, `${name} in pane ${d.pane_id} on ${auth.machine} has pending wakes or unread addressed mail and has been ${d.kind === "idle" ? "idle" : d.kind === "stalled" ? "reading busy over a finished turn" : "dialog-blocked"} for ${Math.floor(d.stuck_min)} minutes. Kind: ${KIND_LABEL[d.kind]}.${latest}${wakes}${d.kind === "stalled" ? ` Wakes wait while it reads busy. If its composer is empty, a nudge in the pane reaches it; the device kept its screen in ~/.earmark-private/stalled-screens on ${auth.machine}.` : ""}${d.kind === "feedback" ? ` ${FEEDBACK_DETAIL}` : ""} This notice sends no pane input; dialogs are never answered here (the fast watch's one 0 on the exact feedback card is separate).`).lastInsertRowid);
                    told.push(id);
                    console.log(`stuck-prompt: pending-work note ${id} to Resident for ${where}, kind ${d.kind}: ${timing.reason}`);
                })();
                if (quiet)
                    console.log(`stuck-prompt: pending-work note quiet for ${where} (${timing.reason}): ${quiet}`);
                continue;
            }
            if (d.action === "dismissed") {
                console.log(`stuck-prompt: dismissed ${d.kind} for ${name} on ${auth.machine}`);
                continue;
            }
            const risky = d.risk === "risky";
            const fullText = deps.alertText?.() === "full";
            const shownTitle = fullText ? clip(d.title, 60) : KIND_LABEL[d.kind];
            const fingerprint = createHash("sha256").update([auth.machine, d.pane_id, d.launch_id, String(d.session_uuid).toLowerCase(), d.kind, String(d.detail ?? ""), String(d.options ?? "")].join("\n")).digest("hex");
            const now = deps.now?.() ?? Date.now(), stuckMin = Math.max(0, Math.round(Number(d.stuck_min) || 0));
            const description = fullText
                ? `a ${shownTitle.toLowerCase()} is open in its terminal, so messages waiting for it are not being read.\n\n` +
                    `What it shows: ${clip(d.detail, 600) || "(no text captured)"}\n` + (clip(d.options, 200) ? `Choices: ${clip(d.options, 200)}\n` : "")
                : `a ${shownTitle.toLowerCase()} is waiting in terminal pane ${d.pane_id}, so messages waiting for it are not being read. Open that terminal to review the question.\n`;
            const what = description +
                (risky ? `\nEarmark never answers this kind of dialog.`
                    : d.title === KEEP_TITLE ? (d.action === "dismiss_failed" ? `\nEarmark chose Keep and the question stayed. Choose Keep in the terminal (Esc would leave the new size).`
                        : `\nEarmark answers Keep here when the device's autoDismiss setting is enabled${d.action === "dismiss_skipped" ? "; this time the screen changed first" : ""}. Choose Keep in the terminal; Esc would leave the new size.`)
                        : d.action === "dismiss_failed" ? `\nEarmark tried Esc and the suggestion stayed. Esc in the terminal closes it.`
                            : `\nHarmless: Esc (not now) closes it. Automatic dismissal is off${d.action === "dismiss_skipped" ? " this time because the screen changed" : ""}. Setting autoCompactWindow in Claude's settings stops it at the source.`);
            const resident = residentSession();
            const isAssistant = !!resident && resident.session_uuid === String(d.session_uuid).toLowerCase() && resident.machine.toLowerCase() === auth.machine.toLowerCase();
            const row = db.prepare("SELECT told_ms,escalated FROM stuck_reports WHERE fingerprint=?").get(fingerprint) as {
                told_ms: number;
                escalated: number;
            } | undefined;
            const fresh = !row || row.told_ms < now - (stuckMin + 15) * 60000;
            if (fresh) {
                db.prepare("INSERT INTO stuck_reports(fingerprint,machine,told_ms,escalated) VALUES (?,?,?,0) ON CONFLICT(fingerprint) DO UPDATE SET told_ms=excluded.told_ms,escalated=0,created_at=datetime('now')").run(fingerprint, auth.machine, now);
                if (assistant && !isAssistant) {
                    const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,?,'message',?,?)`)
                        .run(assistant, risky ? "question" : "note", `${name} is stuck on ${auth.machine}: ${what}\nI did not answer it. If it is still open in ${ESCALATE_MS / 60000} minutes I will remind you once; raise it in For you if only Owner can answer it.`, risky ? "attention" : "normal").lastInsertRowid);
                    told.push(id);
                    continue;
                }
            }
            else if (row.escalated || now - row.told_ms < ESCALATE_MS)
                continue;
            else if (assistant && !isAssistant) {
                db.transaction(() => {
                    const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,?,'message',?,?)`)
                        .run(assistant, risky ? "question" : "note", `${name} is still stuck on ${auth.machine} after ${stuckMin} minutes: ${what}\nThis is the only reminder. ${fullText ? "Answer it" : "Open the terminal, then answer it"} from Owner's standing rules, or raise it in For you if only they can.`, risky ? "attention" : "normal").lastInsertRowid);
                    recordMessage(db, id, []);
                    db.prepare("UPDATE stuck_reports SET escalated=1 WHERE fingerprint=?").run(fingerprint);
                    told.push(id);
                })();
                continue;
            }
            const title = fresh ? `${name} is stuck on a ${clip(shownTitle, 40).toLowerCase()}` : `${name} has been stuck for ${stuckMin} minutes`;
            const body = `**${name}** is stuck on ${auth.machine}: ${what}` + (fresh ? "" : `\nResident was told ${Math.round((now - row!.told_ms) / 60000)} minutes ago and it is still open.`) +
                (isAssistant ? `\nThis is Resident's own terminal, so Resident cannot see this or answer anything until it closes. Open the terminal.`
                    : risky ? `\nSay yes or no and Resident can answer it in the pane, or open the terminal yourself.` : "");
            const result = postUpdate(db, { handle: "earmark", machine: auth.machine, session_uuid: null }, { title, body, category: "ops", urgent: false, source: "stuck-prompt doctor", source_url: null });
            db.prepare("UPDATE stuck_reports SET escalated=1 WHERE fingerprint=?").run(fingerprint);
            if (result.created)
                posted.push(result.update.id);
        }
        return c.json({ ok: true, posted, told });
    });
}
