import type { AccountSighting, SubscriptionDevice, UsageAlert, UsageWindow } from './subscriptionApi';
import { plainWords, windowLabel, windowMinutes } from './subscriptionText';
export const RESET_JITTER_MS = 5 * 60000;
export const FRESH_MS = 30 * 60000;
export const WARN_PERCENT = 80, EXHAUSTED_PERCENT = 100;
export type Role = 'active' | 'unconfirmed' | 'label-only' | 'standby' | 'signed-out';
export interface Seat {
    machine: string;
    role: Role;
    device: SubscriptionDevice | null;
    seenAt: string | null;
    otherAlias: string | null;
}
export interface Reading {
    bucket_id: string;
    name: string;
    minutes: number | null;
    used_percent: number | null;
    resets_at: string | null;
    observed_at: string | null;
    machine: string | null;
    stale: boolean;
    unknownSince: string | null;
}
export interface AlertLine {
    kind: string;
    bucket: string | null;
    used_percent: number | null;
    machines: string[];
    raised_at: string;
}
export type AccountState = 'ok' | 'warning' | 'exhausted' | 'unknown';
export interface AccountView {
    key: string;
    provider: string;
    alias: string | null;
    plan: string | null;
    seats: Seat[];
    main: Reading | null;
    others: Reading[];
    state: AccountState;
    models: Reading[];
    blocked: boolean;
    renews: string | null;
    resets: ResetsView | null;
    alerts: AlertLine[];
    olderAlerts: UsageAlert[];
}
export interface ResetsView {
    count: number | null;
    observed_at: string | null;
    stale: boolean;
}
const RESET_PROVIDERS = new Set(['codex']);
export function resetsFor(provider: string, devices: SubscriptionDevice[], now: number): ResetsView | null {
    if (!RESET_PROVIDERS.has(provider))
        return null;
    const known = devices.map(d => d.reset_credits).filter((r): r is NonNullable<typeof r> => !!r && Number.isSafeInteger(r.available_count) && r.available_count >= 0 && Number.isFinite(Date.parse(r.observed_at)));
    if (!known.length)
        return { count: null, observed_at: null, stale: false };
    const best = known.reduce((a, b) => {
        const ta = Date.parse(a.observed_at), tb = Date.parse(b.observed_at);
        return tb > ta || (tb === ta && b.available_count < a.available_count) ? b : a;
    });
    return { count: best.available_count, observed_at: best.observed_at, stale: !freshAt(best.observed_at, now) };
}
const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const sameInstance = (a: string | null, b: string | null) => {
    if (a === b)
        return true;
    const x = time(a), y = time(b);
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= RESET_JITTER_MS;
};
const lower = (alias: string) => alias.toLowerCase();
const keyOf = (provider: string, alias: string) => `${provider}:${lower(alias)}`;
const signedOut = (d: SubscriptionDevice) => d.account.auth_mode === 'logged-out';
export const labelOf = (d: SubscriptionDevice) => (d.identity_attributed && d.account.alias && !signedOut(d) ? d.account.alias : null);
const lengthOf = (w: Pick<UsageWindow, 'bucket_id' | 'label' | 'window_minutes'>) => windowMinutes(w);
const measured = (w: UsageWindow, now: number) => w.used_percent !== null && w.reason !== 'reset_passed'
    && w.reason !== 'unattributed' && !(w.resets_at && time(w.resets_at) <= now);
function mainWindow(d: SubscriptionDevice, now: number): UsageWindow | null {
    const live = d.windows.filter(w => w.used_percent !== null && w.resets_at && time(w.resets_at) > now && w.reason !== 'reset_passed');
    return live.sort((a, b) => (lengthOf(b) ?? 0) - (lengthOf(a) ?? 0))[0] ?? null;
}
export const freshAt = (observedAt: string | null | undefined, now: number) => {
    const t = time(observedAt);
    return Number.isFinite(t) && now - t < FRESH_MS;
};
type Evidence = {
    machine: string;
    provider: string;
    alias: string;
    bucket: string;
    resets_at: string;
};
const ALERT_FIGURE = (a: UsageAlert, now: number) => (a.kind === 'threshold' || a.kind === 'exhausted') && !!a.account_alias && !!a.bucket_id
    && !!a.resets_at && time(a.resets_at) > now;
function contradiction(alias: string | null, provider: string, bucket: string, reset: string | null, machine: string, evidence: Evidence[]): string | null {
    if (!reset)
        return null;
    const peers = evidence.filter(e => e.provider === provider && e.bucket === bucket);
    const owners = [...new Set(peers.filter(e => e.machine !== machine && (!alias || lower(e.alias) !== lower(alias))
            && sameInstance(e.resets_at, reset)).map(e => lower(e.alias)))];
    if (owners.length !== 1)
        return null;
    const owner = peers.find(e => lower(e.alias) === owners[0])!.alias;
    if (!alias)
        return owner;
    const own = peers.filter(e => lower(e.alias) === lower(alias) && !sameInstance(e.resets_at, reset));
    return own.length ? owner : null;
}
function windowEvidence(devices: SubscriptionDevice[], alerts: UsageAlert[], now: number): {
    evidence: Evidence[];
    counted: UsageAlert[];
} {
    const evidence: Evidence[] = [];
    for (const d of devices) {
        const alias = labelOf(d), w = mainWindow(d, now);
        if (alias && w?.resets_at)
            evidence.push({ machine: d.machine, provider: d.provider, alias, bucket: w.bucket_id, resets_at: w.resets_at });
    }
    const counted = alerts.filter(a => ALERT_FIGURE(a, now)
        && !contradiction(a.account_alias!, a.provider, a.bucket_id!, a.resets_at!, a.machine, evidence));
    return { evidence: [...evidence, ...counted.map(a => ({ machine: a.machine, provider: a.provider, alias: a.account_alias!, bucket: a.bucket_id!, resets_at: a.resets_at! }))], counted };
}
export function windowOwner(d: SubscriptionDevice, evidence: Evidence[], now: number): string | null {
    const w = mainWindow(d, now);
    if (!w?.resets_at || !freshAt(w.observed_at, now))
        return null;
    return contradiction(labelOf(d), d.provider, w.bucket_id, w.resets_at, d.machine, evidence);
}
function readingsFor(sources: SubscriptionDevice[], counted: UsageAlert[], evidence: Evidence[], alias: string | null, provider: string, since: string | null, now: number): Reading[] {
    const buckets = new Map<string, Pick<UsageWindow, 'bucket_id' | 'label' | 'window_minutes'>>();
    for (const d of sources)
        for (const w of d.windows)
            if (w.reason !== 'secondary_null' && !buckets.has(w.bucket_id))
                buckets.set(w.bucket_id, w);
    const mine = counted.filter(a => a.provider === provider && a.used_percent !== null && alias && lower(a.account_alias!) === lower(alias));
    for (const a of mine)
        if (!buckets.has(a.bucket_id!))
            buckets.set(a.bucket_id!, { bucket_id: a.bucket_id!, label: null, window_minutes: null });
    const out: Reading[] = [];
    for (const shape of buckets.values()) {
        type Point = {
            pct: number;
            resets_at: string | null;
            observed_at: string | null;
            machine: string;
        };
        const points: Point[] = [];
        let lastKnown: string | null = null;
        for (const d of sources)
            for (const w of d.windows.filter(x => x.bucket_id === shape.bucket_id)) {
                if (measured(w, now) && !contradiction(alias, provider, w.bucket_id, w.resets_at, d.machine, evidence))
                    points.push({ pct: w.used_percent!, resets_at: w.resets_at, observed_at: w.observed_at, machine: d.machine });
                const known = w.reason === 'reset_passed' || (w.resets_at && time(w.resets_at) <= now) ? w.resets_at : w.observed_at;
                if (known && (!lastKnown || time(known) > time(lastKnown)))
                    lastKnown = known;
            }
        for (const a of mine.filter(x => x.bucket_id === shape.bucket_id))
            points.push({ pct: a.used_percent!, resets_at: a.resets_at ?? null, observed_at: a.raised_at, machine: a.machine });
        const name = windowLabel(shape), minutes = lengthOf(shape);
        if (!points.length) {
            out.push({ bucket_id: shape.bucket_id, name, minutes, used_percent: null, resets_at: null, observed_at: null, machine: null,
                stale: false, unknownSince: lastKnown ?? since });
            continue;
        }
        const newest = points.reduce((a, b) => (time(b.observed_at) > time(a.observed_at) ? b : a));
        const same = points.filter(p => sameInstance(p.resets_at, newest.resets_at));
        const top = same.reduce((a, b) => (b.pct > a.pct || (b.pct === a.pct && time(b.observed_at) > time(a.observed_at)) ? b : a));
        out.push({ bucket_id: shape.bucket_id, name, minutes, used_percent: top.pct, resets_at: newest.resets_at, observed_at: top.observed_at,
            machine: top.machine, stale: !(now - time(newest.observed_at) < FRESH_MS), unknownSince: null });
    }
    return out.sort((a, b) => (b.minutes ?? 0) - (a.minutes ?? 0));
}
const modelName = (w: Pick<UsageWindow, 'bucket_id' | 'label'>) => w.label?.trim() || plainWords(w.bucket_id.replace(/^model:/, ''));
function modelReadingsFor(sources: SubscriptionDevice[], now: number): Reading[] {
    type Point = {
        w: UsageWindow;
        machine: string;
    };
    const byBucket = new Map<string, Point[]>();
    for (const d of sources)
        for (const w of d.model_windows ?? []) {
            if (w.used_percent === null || w.reason === 'unattributed' || w.reason === 'reset_passed')
                continue;
            if (w.resets_at && time(w.resets_at) <= now)
                continue;
            byBucket.set(w.bucket_id, [...(byBucket.get(w.bucket_id) ?? []), { w, machine: d.machine }]);
        }
    const out: Reading[] = [];
    for (const [bucket_id, points] of byBucket) {
        const newest = points.reduce((a, b) => (time(b.w.observed_at) > time(a.w.observed_at) ? b : a));
        const same = points.filter(p => sameInstance(p.w.resets_at, newest.w.resets_at));
        const top = same.reduce((a, b) => (b.w.used_percent! > a.w.used_percent! || (b.w.used_percent === a.w.used_percent && time(b.w.observed_at) > time(a.w.observed_at)) ? b : a));
        out.push({ bucket_id, name: modelName(newest.w), minutes: newest.w.window_minutes, used_percent: top.w.used_percent, resets_at: newest.w.resets_at,
            observed_at: top.w.observed_at, machine: top.machine, stale: !(now - time(newest.w.observed_at) < FRESH_MS), unknownSince: null });
    }
    return out.sort((a, b) => Number(b.used_percent! >= EXHAUSTED_PERCENT) - Number(a.used_percent! >= EXHAUSTED_PERCENT) || a.name.localeCompare(b.name));
}
function stateOf(readings: Reading[], blocked: boolean): AccountState {
    const known = readings.filter(r => r.used_percent !== null);
    const worst = Math.max(-1, ...known.map(r => r.used_percent!));
    if (blocked || worst >= EXHAUSTED_PERCENT)
        return 'exhausted';
    if (worst >= WARN_PERCENT)
        return 'warning';
    const main = readings[0];
    return main && main.used_percent !== null && !main.stale ? 'ok' : 'unknown';
}
const ROLE_ORDER: Record<Role, number> = { active: 0, unconfirmed: 1, 'label-only': 2, 'signed-out': 3, standby: 4 };
const PROVIDER_ORDER: Record<string, number> = { claude: 0, codex: 1 };
export function accountViews(all: SubscriptionDevice[], sightings: AccountSighting[], alerts: UsageAlert[], now: number): AccountView[] {
    const devices = all.filter(d => d.telemetry !== 'none');
    const { evidence, counted } = windowEvidence(devices, alerts, now);
    const cards = new Map<string, AccountView>();
    const card = (provider: string, alias: string | null, key = alias ? keyOf(provider, alias) : `${provider}:unnamed`) => {
        let c = cards.get(key);
        if (!c)
            cards.set(key, c = { key, provider, alias, plan: null, seats: [], main: null, others: [], models: [], state: 'unknown', blocked: false, renews: null, resets: null, alerts: [], olderAlerts: [] });
        return c;
    };
    const seat = (c: AccountView, s: Seat) => { if (!c.seats.some(x => x.machine === s.machine))
        c.seats.push(s); };
    const placed = new Map<string, string>();
    for (const d of devices) {
        const label = labelOf(d), owner = windowOwner(d, evidence, now);
        const seen = d.observed_at;
        if (signedOut(d)) {
            const c = d.account.alias ? card(d.provider, d.account.alias) : card(d.provider, null, `${d.provider}:unnamed:${d.machine}`);
            seat(c, { machine: d.machine, role: 'signed-out', device: d, seenAt: seen, otherAlias: null });
            continue;
        }
        if (owner) {
            const c = card(d.provider, owner);
            seat(c, { machine: d.machine, role: 'unconfirmed', device: d, seenAt: seen, otherAlias: label });
            placed.set(`${d.machine}:${d.provider}`, c.key);
            if (label)
                seat(card(d.provider, label), { machine: d.machine, role: 'label-only', device: d, seenAt: seen, otherAlias: owner });
            continue;
        }
        const c = label ? card(d.provider, label) : card(d.provider, null, `${d.provider}:unnamed:${d.machine}`);
        c.plan = c.plan ?? (label ? d.account.plan : null);
        seat(c, { machine: d.machine, role: 'active', device: d, seenAt: seen, otherAlias: null });
        placed.set(`${d.machine}:${d.provider}`, c.key);
    }
    for (const s of sightings) {
        const c = card(s.provider, s.alias);
        c.plan = c.plan ?? s.plan;
        if (placed.get(`${s.machine}:${s.provider}`) === c.key || c.seats.some(x => x.machine === s.machine))
            continue;
        if (s.current)
            continue;
        seat(c, { machine: s.machine, role: 'standby', device: null, seenAt: s.last_seen_at, otherAlias: null });
    }
    for (const c of cards.values()) {
        const active = c.seats.filter(s => s.role === 'active' && s.device);
        const sources = c.alias ? active.map(s => s.device!) : [];
        const since = active.map(s => s.device!.account.changed_at).filter((x): x is string => !!x).sort().pop() ?? null;
        const readings = readingsFor(sources, counted, evidence, c.alias, c.provider, since, now);
        c.main = readings[0] ?? null;
        c.others = readings.slice(1);
        c.models = modelReadingsFor(sources, now);
        c.blocked = active.some(s => s.device!.usage_permission === 'blocked');
        c.resets = c.alias ? resetsFor(c.provider, sources, now) : null;
        c.renews = active.map(s => s.device!.account.observed_period_end).filter((x): x is string => !!x).sort()[0] ?? null;
        c.state = c.alias ? stateOf(readings, c.blocked) : 'unknown';
        if (!c.plan)
            c.plan = active.map(s => s.device!.account.plan).find(Boolean) ?? null;
        c.seats.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.machine.localeCompare(b.machine));
        const mine = alerts.filter(a => a.provider === c.provider && a.kind !== 'account_changed'
            && (a.account_alias && c.alias ? lower(a.account_alias) === lower(c.alias) : c.seats.some(s => s.machine === a.machine && s.role === 'active')))
            .sort((a, b) => b.raised_at.localeCompare(a.raised_at));
        const lines = new Map<string, AlertLine>();
        for (const a of mine) {
            const stillTrue = a.kind === 'stale'
                ? active.some(s => s.machine === a.machine && !freshAt(s.device!.quota_observed_at, now)
                    && (!a.window_instance || !s.device!.quota_observed_at || s.device!.quota_observed_at === a.window_instance))
                : !!a.resets_at && time(a.resets_at) > now && (!c.main || !c.main.resets_at || readings.some(r => r.bucket_id === a.bucket_id && sameInstance(r.resets_at, a.resets_at ?? null)));
            if (!stillTrue) {
                c.olderAlerts.push(a);
                continue;
            }
            const key = `${a.kind}:${a.bucket_id ?? ''}`;
            const line = lines.get(key);
            if (line) {
                if (!line.machines.includes(a.machine))
                    line.machines.push(a.machine);
                line.used_percent = Math.max(line.used_percent ?? 0, a.used_percent ?? 0) || line.used_percent;
            }
            else
                lines.set(key, { kind: a.kind, bucket: a.bucket_id, used_percent: a.used_percent, machines: [a.machine], raised_at: a.raised_at });
        }
        const using = new Set(c.seats.filter(s => s.role === 'active' || s.role === 'unconfirmed').map(s => s.machine));
        c.alerts = [...lines.values()].filter(l => !(l.kind === 'threshold' && lines.has(`exhausted:${l.bucket ?? ''}`)))
            .map(l => {
            if (l.kind === 'stale')
                return { ...l, machines: l.machines.sort() };
            const still = l.machines.filter(m => using.has(m));
            return { ...l, machines: (still.length ? still : using.size ? [...using] : l.machines).sort() };
        });
    }
    const live = (c: AccountView) => c.seats.some(s => s.role === 'active' || s.role === 'unconfirmed');
    return [...cards.values()].filter(c => c.seats.length)
        .sort((a, b) => (PROVIDER_ORDER[a.provider] ?? 9) - (PROVIDER_ORDER[b.provider] ?? 9) || Number(!live(a)) - Number(!live(b))
        || Number(!a.alias) - Number(!b.alias) || (a.alias ?? a.key).localeCompare(b.alias ?? b.key));
}
export interface HiddenAccount {
    key: string;
    provider: string;
    alias: string | null;
    machines: string[];
    reason: 'not named' | 'signed out' | 'not in use';
    lastUsed: string | null;
}
export function cardSplit(accounts: AccountView[]): {
    shown: AccountView[];
    hidden: HiddenAccount[];
} {
    const inUse = (c: AccountView) => c.seats.some(s => s.role === 'active' || s.role === 'unconfirmed');
    const shown = accounts.filter(c => c.alias && inUse(c));
    const hidden = accounts.filter(c => !shown.includes(c)).map((c): HiddenAccount => {
        const signedOutOnly = c.seats.every(s => s.role === 'signed-out');
        return { key: c.key, provider: c.provider, alias: c.alias, machines: c.seats.map(s => s.machine),
            reason: signedOutOnly ? 'signed out' : !c.alias ? 'not named' : 'not in use',
            lastUsed: c.seats.map(s => s.seenAt).filter((x): x is string => !!x).sort().pop() ?? null };
    });
    return { shown, hidden };
}
export const idleUnnamed = (a: AccountView) => !a.alias && a.seats.length > 0 && a.seats.every(s => !!s.device
    && !s.device.windows.some(w => w.used_percent !== null) && !(s.device.model_windows ?? []).some(w => w.used_percent !== null));
export const silentMachines = (all: SubscriptionDevice[]) => [...new Set(all.filter(d => d.telemetry === 'none').map(d => d.machine))]
    .filter(m => all.filter(d => d.machine === m).every(d => d.telemetry === 'none')).sort();
const DISPLAY_TIME_ZONE = 'UTC';
const parts = (iso: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: DISPLAY_TIME_ZONE, ...opts }).format(new Date(iso));
export function displayTime(iso: string | null, now: number): string {
    if (!iso || Number.isNaN(time(iso)))
        return 'an unknown time';
    const hm = parts(iso, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const sameDay = parts(iso, { dateStyle: 'short' }) === parts(new Date(now).toISOString(), { dateStyle: 'short' });
    return sameDay ? hm : `${parts(iso, { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`;
}
export const displayReset = (iso: string) => Number.isNaN(time(iso)) ? iso
    : `${parts(iso, { weekday: 'short', day: 'numeric', month: 'short' })}, ${parts(iso, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
