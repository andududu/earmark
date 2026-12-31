import type { SubscriptionDevice, UsageWindow } from './subscriptionApi';
import { windowMinutes } from './subscriptionText';
export const FRESH_MS = 30 * 60000;
const WEEK = 10080;
export const WARN_PERCENT = 80, EXHAUSTED_PERCENT = 100;
const PROVIDER_OF: Record<string, string> = { 'claude-code': 'claude', claude: 'claude', codex: 'codex', antigravity: 'antigravity' };
const PRODUCT: Record<string, string> = { claude: 'Claude', codex: 'ChatGPT', antigravity: 'Antigravity' };
const PLAN_WORDS: Record<string, string> = { promax: 'Pro Max', prolite: 'Pro Lite' };
export interface WeeklyReading {
    used_percent: number;
    resets_at: string | null;
    observed_at: string | null;
    stale: boolean;
    bucket?: string | null;
}
export interface AgentAccount {
    label: string;
    name?: string | null;
    provider: string;
    address: string | null;
    weekly: WeeklyReading | null;
}
export function planName(provider: string, plan: unknown): string | null {
    const p = clean(plan)?.toLowerCase();
    if (!p || !/^[a-z0-9][a-z0-9_ -]{0,29}$/.test(p))
        return null;
    const product = PRODUCT[provider] ?? '';
    const words = (PLAN_WORDS[p] ?? p.split(/[_ -]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' '));
    return words.toLowerCase().startsWith(product.toLowerCase() + ' ') || !product ? words : `${product} ${words}`;
}
const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const shownAddress = (v: unknown) => { const s = clean(v); return s && s.length <= 320 && !/[\x00-\x1f\x7f]/.test(s) ? s : null; };
const shownName = (v: unknown) => { const s = clean(v); return s && s.length <= 60 && !/[@\x00-\x1f\x7f]/.test(s) ? s : null; };
export function weeklyWindow(windows: UsageWindow[], now: number, model?: string | null): UsageWindow | null {
    const weekly = windows.filter(w => w.used_percent !== null && Number.isFinite(w.used_percent) && windowMinutes(w) === WEEK
        && w.reason !== 'unattributed' && w.reason !== 'reset_passed' && !(w.resets_at && time(w.resets_at) <= now));
    if (!weekly.length)
        return null;
    const plain = weekly.find(w => /^(seven_day|weekly|week|primary|secondary)$/i.test(w.bucket_id));
    const m = clean(model)?.toLowerCase() ?? '';
    const family = /gemini/.test(m) ? /^gemini/i : /claude|gpt|opus|sonnet/.test(m) ? /^3p/i : null;
    const own = family ? weekly.find(w => family.test(w.bucket_id)) : undefined;
    return plain ?? own ?? weekly.reduce((a, b) => (b.used_percent! > a.used_percent! ? b : a));
}
const bucketName = (w: UsageWindow) => { const s = clean(w.label); const i = s ? s.indexOf(' · ') : -1; return s && i > 0 ? shownName(s.slice(0, i)) : null; };
export function agentAccount(agent: {
    machine?: string | null;
    harness?: string | null;
    session_harness?: string | null;
    model?: string | null;
}, devices: SubscriptionDevice[], now: number): AgentAccount | null {
    const key = agentAccountKey(agent);
    if (!key)
        return null;
    const [machine, provider] = key.split('|');
    const d = devices.find(x => x.machine.toLowerCase() === machine && x.provider === provider);
    if (!d)
        return null;
    const name = shownName(d.account.agent_label), own = shownName(d.account.label);
    const unnamed = !name && !own;
    const theirs = unnamed || (!!name && !!own && own.toLowerCase() === name.toLowerCase());
    const w = theirs && d.identity_attributed ? weeklyWindow(d.windows, now, agent.model) : null;
    const weekly: WeeklyReading | null = w ? {
        used_percent: w.used_percent!, resets_at: w.resets_at, observed_at: w.observed_at,
        stale: w.stale || !(now - time(w.observed_at) < FRESH_MS), bucket: bucketName(w),
    } : null;
    const plan = theirs ? planName(provider, d.account.plan) : null;
    const label = plan ?? name ?? (unnamed && provider === 'antigravity' && weekly ? PRODUCT.antigravity : null);
    if (!label)
        return null;
    const address = shownAddress(d.account.agent_alias) ?? (unnamed ? shownAddress(d.account.alias) : null);
    return { label, name: name && name !== label ? name : null, provider, address, weekly };
}
export function agentAccountKey(agent: {
    machine?: string | null;
    harness?: string | null;
    session_harness?: string | null;
}): string | null {
    const machine = clean(agent.machine)?.toLowerCase();
    const provider = PROVIDER_OF[(clean(agent.session_harness) ?? clean(agent.harness) ?? '').toLowerCase()];
    return machine && provider ? `${machine}|${provider}` : null;
}
const STORE_KEY = 'earmark.agent-account.lastKnown.v2';
const KEEP = 40;
type Stored = {
    version: 1;
    entries: Record<string, {
        at: number;
        account: AgentAccount | null;
    }>;
};
let memory: Stored | null = null;
function load(): Stored {
    if (memory)
        return memory;
    try {
        const stored = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
        if (stored?.version === 1 && stored.entries && typeof stored.entries === 'object')
            return memory = stored;
    }
    catch { }
    return memory = { version: 1, entries: {} };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function rememberAgentAccount(key: string, account: AgentAccount | null, now = Date.now()) {
    const stored = load();
    if (same(stored.entries[key]?.account, account))
        return;
    const entries = { ...stored.entries, [key]: { at: now, account } };
    const kept = Object.entries(entries).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP);
    memory = { version: 1, entries: Object.fromEntries(kept) };
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify(memory));
    }
    catch { }
}
export function lastKnownAgentAccount(key: string, now = Date.now()): AgentAccount | null | undefined {
    const hit = load().entries[key];
    if (!hit)
        return undefined;
    const a = hit.account;
    if (!a || typeof a.label !== 'string' || !shownName(a.label))
        return a === null ? null : undefined;
    const w = a.weekly;
    const weekly = w && Number.isFinite(w.used_percent) && !(w.resets_at && time(w.resets_at) <= now)
        ? { ...w, stale: w.stale || !(now - time(w.observed_at) < FRESH_MS), bucket: shownName(w.bucket) } : null;
    return { label: a.label, name: shownName(a.name), provider: a.provider, address: shownAddress(a.address), weekly };
}
export function forgetAgentAccounts() {
    memory = null;
    try {
        localStorage.removeItem(STORE_KEY);
    }
    catch { }
}
const DISPLAY_TIME_ZONE = 'UTC';
export function displayDayTime(iso: string): string | null {
    const t = time(iso);
    if (!Number.isFinite(t))
        return null;
    const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: DISPLAY_TIME_ZONE, ...o }).format(new Date(t));
    return `${f({ weekday: 'short', day: 'numeric', month: 'short' })} ${f({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
}
export type RingTone = 'ok' | 'warn' | 'danger' | 'stale';
export interface RingView {
    percent: number;
    fill: number;
    tone: RingTone;
    title: string;
}
export function weeklyRing(weekly: WeeklyReading): RingView {
    const percent = Math.max(0, Math.round(weekly.used_percent));
    const fill = Math.min(1, percent / 100);
    const tone: RingTone = percent >= EXHAUSTED_PERCENT ? 'danger' : percent >= WARN_PERCENT ? 'warn' : weekly.stale ? 'stale' : 'ok';
    const reset = weekly.resets_at ? displayDayTime(weekly.resets_at) : null;
    const asOf = weekly.stale && weekly.observed_at ? displayDayTime(weekly.observed_at) : null;
    const title = [`Weekly ${percent}% used${weekly.bucket ? ` (${weekly.bucket})` : ''}`, reset ? `resets ${reset}` : null, weekly.stale ? (asOf ? `as of ${asOf}` : 'not current') : null]
        .filter(Boolean).join(' · ');
    return { percent, fill, tone, title };
}
