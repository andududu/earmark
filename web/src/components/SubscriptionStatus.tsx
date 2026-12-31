import { useCallback, useEffect, useRef, useState } from 'react';
import { lastKnown } from '../liveRead';
import { countdown, plainWords } from '../subscriptionText';
import { accountViews, idleUnnamed, freshAt, displayReset, displayTime, silentMachines, type AccountView, type Reading, type Seat } from '../subscriptionAccounts';
import usePageVisible from './usePageVisible';
import { SUBSCRIPTION_STATUS_KEY, SUBSCRIPTIONS_ABSENT, subscriptionApi, type SubscriptionDevice, type SubscriptionStatus as Status, type UsageAlert, type UsageWindow } from '../subscriptionApi';
import HarnessIcon from './HarnessIcon';
import { knownRejection } from '../settingsApi';
import SubscriptionRunbook from './SubscriptionRunbook';
const PROVIDER_LABEL: Record<string, string> = { codex: 'Codex', claude: 'Claude' };
const providerLabel = (provider: string) => PROVIDER_LABEL[provider] ?? provider;
const ago = (seconds: number | null): string => {
    if (seconds === null)
        return 'at an unknown time';
    if (seconds < 90)
        return 'just now';
    if (seconds < 5400)
        return `${Math.round(seconds / 60)} minutes ago`;
    if (seconds < 172800)
        return `${Math.round(seconds / 3600)} hours ago`;
    return `${Math.round(seconds / 86400)} days ago`;
};
export const staleAge = (reading: Pick<Reading, 'stale' | 'observed_at'>, now: number): string => {
    const t = reading.observed_at ? Date.parse(reading.observed_at) : NaN;
    return reading.stale && Number.isFinite(t) ? `, ${ago(Math.max(0, Math.round((now - t) / 1000)))}` : '';
};
export const eventTime = (iso: string, now: number) => displayTime(iso, now);
const day = (date: string) => {
    const at = new Date(`${date}T12:00:00Z`);
    return Number.isNaN(at.getTime()) ? date : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};
export function noReadingReason(device: SubscriptionDevice, now: number): string | null {
    const p = providerLabel(device.provider), m = device.machine;
    if (device.account.auth_mode === 'logged-out')
        return `${m} is signed out`;
    if (device.provider === 'claude' && device.note_code === 'capture_inactive')
        return `${m} has no Claude usage capture`;
    if (device.account.changed_at && !device.windows.some(w => w.used_percent !== null))
        return `no ${p} reply has been measured on ${m} since it switched at ${eventTime(device.account.changed_at, now)}`;
    switch (device.note_code) {
        case 'capture_inactive':
        case 'unsupported':
            return device.provider === 'claude' ? `${m} has no Claude usage capture (earmark usage-capture install)` : `${m} doesn't report ${p} usage`;
        case 'capture_stale': return `no ${p} reply has been measured on ${m} recently`;
        case 'cli_unavailable':
        case 'cli_rejected': return `${m} couldn't check ${p} usage`;
        case 'parse_failed': return `${m} couldn't read ${p} usage`;
        case 'identity_changed': return `the account on ${m} changed while it was being read`;
        case 'logged_out': return `${m} is signed out`;
    }
    if (!device.identity_attributed)
        return `${m} couldn't name the account its ${p} figures belong to`;
    return null;
}
export const leading = (device: Pick<SubscriptionDevice, 'windows'>): UsageWindow | null => {
    const measured = device.windows.filter(bucket => bucket.used_percent !== null && bucket.reason !== 'reset_passed');
    if (!measured.length)
        return null;
    return measured.reduce((worst, bucket) => (bucket.used_percent! > worst.used_percent! ? bucket : worst));
};
export function deviceFacts(device: SubscriptionDevice): string[] {
    const facts: string[] = [];
    if (device.usage_permission === 'blocked')
        facts.push('Included usage spent.');
    if (device.credits && (device.credits.has_credits || device.credits.unlimited))
        facts.push(`Credits: ${device.credits.unlimited ? 'unlimited' : device.credits.balance ?? 'unstated'}`);
    return facts;
}
const ALERT: Record<string, string> = { threshold: 'Near limit', exhausted: 'Exhausted', stale: 'Stopped reporting' };
const alertText = (alert: UsageAlert, now: number) => `${ALERT[alert.kind] ?? plainWords(alert.kind)}${alert.used_percent === null ? '' : ` at ${alert.used_percent}%`} · ${alert.machine} · ${displayTime(alert.raised_at, now)}`;
const listing = (items: string[]) => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
const tone = (pct: number) => (pct >= 95 ? 'danger' : pct >= 80 ? 'warn' : '');
function MainMeter({ reading, why, now }: {
    reading: Reading;
    why: string[];
    now: number;
}) {
    if (reading.used_percent === null)
        return <div className="sub-main unknown" data-window={reading.bucket_id}>
    <div className="sub-main-head"><span>{reading.name}</span><b>Unknown</b></div>
    <div className="sub-bar empty" aria-hidden="true"/>
    <p className="sub-main-foot"><span>{reading.unknownSince ? `Unknown since ${displayTime(reading.unknownSince, now)}` : 'Never measured'}{why.length ? ` · ${why.join('; ')}` : ''}</span></p>
  </div>;
    const used = Math.min(Math.max(reading.used_percent, 0), 100);
    const left = reading.resets_at ? countdown(reading.resets_at, now) : null;
    return <div className={`sub-main ${tone(used)}`} data-window={reading.bucket_id}>
    <div className="sub-main-head"><span>{reading.name}</span><b>{reading.used_percent}%<small> used</small></b></div>
    <div className="sub-bar" role="meter" aria-label={`${reading.name} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}>
      <i style={{ width: used ? `max(${used}%, 6px)` : 0 }}/></div>
    <p className="sub-main-foot">
      {reading.resets_at && <span className="sub-reset">Resets <b>{displayReset(reading.resets_at)}</b>{left && left !== 'now' ? ` · ${left}` : ''}</span>}
      
      
      <span className="sub-measured">Measured {displayTime(reading.observed_at, now)}{reading.machine ? ` on ${reading.machine}` : ''}
        {staleAge(reading, now)}
        {reading.stale && used < 100 && <> · <span className="runtime-report-stale">may be higher now</span></>}</span>
    </p>
  </div>;
}
export function SmallMeter({ reading, now }: {
    reading: Reading;
    now: number;
}) {
    if (reading.used_percent === null)
        return <p className="sub-small unknown" data-window={reading.bucket_id}>
    <span>{reading.name}</span><span>{reading.unknownSince ? `unknown since ${displayTime(reading.unknownSince, now)}` : 'never measured'}</span></p>;
    const used = Math.min(Math.max(reading.used_percent, 0), 100);
    const left = reading.resets_at ? countdown(reading.resets_at, now) : null;
    return <div className={`sub-small ${tone(used)}`} data-window={reading.bucket_id}>
    <span>{reading.name}</span>
    <div className="sub-bar thin" role="meter" aria-label={`${reading.name} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}><i style={{ width: used ? `max(${used}%, 4px)` : 0 }}/></div>
    <span><b>{reading.used_percent}%</b>{reading.resets_at ? ` · resets ${displayTime(reading.resets_at, now)}` : ''}{left && left !== 'now' ? ` · ${left}` : ''}{reading.stale && used < 100 ? ' · may be higher now' : ''}</span>
  </div>;
}
export function ModelMeter({ reading, now }: {
    reading: Reading;
    now: number;
}) {
    const used = Math.min(Math.max(reading.used_percent ?? 0, 0), 100), spent = used >= 100;
    const left = reading.resets_at ? countdown(reading.resets_at, now) : null;
    return <div className={`sub-small ${tone(used)}`} data-window={reading.bucket_id} data-spent={spent ? 'yes' : 'no'}>
    <span>{reading.name}</span>
    <div className="sub-bar thin" role="meter" aria-label={`${reading.name} limit used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}><i style={{ width: used ? `max(${used}%, 4px)` : 0 }}/></div>
    <span><b>{reading.used_percent}%</b>{spent ? ' · limit reached' : ''}{reading.resets_at ? ` · resets ${displayReset(reading.resets_at)}` : ''}{left && left !== 'now' ? ` · ${left}` : ''}{reading.stale && !spent ? ' · may be higher now' : ''}</span>
  </div>;
}
const ROLE: Record<Seat['role'], {
    label: string;
    tone: string;
}> = {
    active: { label: 'Active', tone: 'active' }, unconfirmed: { label: 'Likely active', tone: 'likely' },
    'label-only': { label: 'Label only', tone: 'label' }, standby: { label: 'Standby', tone: 'standby' }, 'signed-out': { label: 'Signed out', tone: 'standby' },
};
function SeatRow({ seat, account, now }: {
    seat: Seat;
    account: AccountView;
    now: number;
}) {
    const d = seat.device;
    const quiet = !!d && !freshAt(seat.seenAt, now);
    const seenAgo = Number.isFinite(Date.parse(seat.seenAt ?? '')) ? Math.max(0, Math.round((now - Date.parse(seat.seenAt!)) / 1000)) : null;
    const detail = seat.role === 'standby' ? `last used ${displayTime(seat.seenAt, now)}`
        : seat.role === 'unconfirmed' ? (seat.otherAlias ? `label says ${seat.otherAlias}; its usage matches this account` : 'account not named; its usage matches this account')
            : seat.role === 'label-only' ? `its usage matches ${seat.otherAlias}`
                : [d?.account.changed_at ? `since ${displayTime(d.account.changed_at, now)}` : null,
                    quiet ? `last report ${displayTime(seat.seenAt, now)}` : `seen ${ago(seenAgo)}`,
                    d && account.alias && !d.windows.some(w => w.used_percent !== null && w.reason !== 'reset_passed') ? noReadingReason(d, now) : null,
                    ...(d ? deviceFacts(d) : [])].filter(Boolean).join(' · ');
    return <li className="sub-seat" data-machine={seat.machine} data-role={seat.role}>
    <b>{seat.machine}</b>{account.alias || seat.role === 'signed-out' ? <span className={`sub-role ${ROLE[seat.role].tone}`}>{ROLE[seat.role].label}</span> : <span className="sub-role label">Not named</span>}<span className="sub-seat-detail">{detail}</span>
  </li>;
}
const STATE_TONE: Record<string, {
    label: string;
    tone: 'up' | 'unknown' | 'down';
}> = {
    ok: { label: 'OK', tone: 'up' }, warning: { label: 'Near limit', tone: 'unknown' },
    exhausted: { label: 'Exhausted', tone: 'down' }, unknown: { label: 'Unknown', tone: 'unknown' },
};
function Card({ account, now }: {
    account: AccountView;
    now: number;
}) {
    const using = account.seats.filter(s => s.role === 'active' || s.role === 'unconfirmed');
    const state = STATE_TONE[account.state];
    const share = using.length > 1 ? `shared by ${using.length} machines` : using.length ? `on ${using[0].machine}` : 'standby only';
    const why = [...new Set(using.filter(s => s.role === 'active' && s.device).map(s => noReadingReason(s.device!, now)).filter((r): r is string => !!r))];
    const unnamed = account.seats.find(s => s.device)?.device;
    const signedOutOnly = account.seats.every(x => x.role === 'signed-out');
    return <article className="sub-card" data-provider={account.provider} data-account={account.alias ?? ''} data-state={account.state} data-devices={account.seats.map(s => s.machine).join(' ')} data-live={using.length ? 'yes' : 'no'}>
    <header className="sub-card-head">
      <HarnessIcon harness={account.provider === 'claude' ? 'claude-code' : account.provider}/>
      <div className="sub-card-title">
        <h3 title={account.alias ?? undefined}>{account.alias ?? (account.seats.every(x => x.role === 'signed-out') ? 'Signed out' : 'Account not named')}</h3>
        <p className="sub-card-meta">{providerLabel(account.provider)}{account.plan ? ` · ${plainWords(account.plan)}` : ''} · {share}</p>
      </div>
      <span className={`fleet-state ${state.tone}`}><i />{state.label}</span>
    </header>
    {account.alias && account.main && <MainMeter reading={account.main} why={why} now={now}/>}
    {account.alias && !account.main && <p className="settings-hint">{using.length ? `No usage reading yet${why.length ? `: ${why.join('; ')}` : ''}.` : 'No usage reading since it was last used.'}</p>}
    {!account.alias && unnamed && !signedOutOnly && <p className="settings-hint">Usage can’t be tied to an account: {noReadingReason(unnamed, now) ?? `${unnamed.machine} couldn’t name it`}.</p>}
    {account.alias && account.others.map(r => <SmallMeter key={r.bucket_id} reading={r} now={now}/>)}
    {account.alias && account.models.map(r => <ModelMeter key={r.bucket_id} reading={r} now={now}/>)}
    {account.renews && <p className="sub-card-meta">Renews {day(account.renews)}</p>}
    <ul className="sub-seats" aria-label="Machines">{account.seats.map(seat => <SeatRow key={seat.machine} seat={seat} account={account} now={now}/>)}</ul>
    {account.alerts.length > 0 && <p className="sub-alert">{account.alerts.map(a => `${ALERT[a.kind] ?? plainWords(a.kind)}${a.used_percent !== null && a.kind !== 'stale' ? ` (${a.used_percent}%)` : ''} on ${listing(a.machines)}`).join(' · ')}</p>}
    
    {account.olderAlerts.length > 0 && <details className="sub-older"><summary>{account.olderAlerts.length} older {account.olderAlerts.length === 1 ? 'alert' : 'alerts'}</summary>
      {account.olderAlerts.map(alert => <p key={alert.id} className="settings-hint">{alertText(alert, now)}</p>)}</details>}
  </article>;
}
export default function SubscriptionStatus() {
    const [status, setStatus] = useState<Status | null>(() => lastKnown<Status>(SUBSCRIPTION_STATUS_KEY) ?? null);
    const [state, setState] = useState<'loading' | 'ready' | 'absent' | 'error'>(() => status ? 'ready' : 'loading');
    const [error, setError] = useState('');
    const request = useRef(0);
    const [now, setNow] = useState(Date.now());
    const ticking = usePageVisible();
    useEffect(() => {
        if (!ticking)
            return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 30000);
        return () => clearInterval(timer);
    }, [ticking]);
    const load = useCallback(async () => {
        const version = ++request.current, landed = () => version === request.current;
        try {
            const next = await subscriptionApi.status();
            if (!landed())
                return;
            setStatus(next);
            setState('ready');
            setError('');
        }
        catch (e) {
            if (!landed())
                return;
            const refused = knownRejection(e);
            if (refused?.status === SUBSCRIPTIONS_ABSENT) {
                setState('absent');
                return;
            }
            setState('error');
            setError(refused ? refused.message : 'Couldn’t load subscriptions.');
        }
    }, []);
    useEffect(() => { void load(); return () => { request.current += 1; }; }, [load]);
    if (state === 'loading')
        return <div className="settings-subscriptions">
    
    <div className="settings-section-heading"><h2>Subscriptions</h2><button className="btn secondary" disabled>Refresh</button></div>
    <div className="sub-cards" role="status" aria-label="Loading subscriptions"><div className="skeleton skeleton-card"/><div className="skeleton skeleton-card"/></div>
  </div>;
    if (state === 'absent')
        return <div className="settings-subscriptions">
    <h2>Subscriptions</h2>
    <p className="settings-hint">Not available on this hub.</p>
  </div>;
    const all = status?.devices ?? [];
    const views = accountViews(all, status?.sightings ?? [], status?.alerts ?? [], now);
    const accounts = views.filter(a => !idleUnnamed(a));
    const idle = [...new Set(views.filter(idleUnnamed).flatMap(a => a.seats.map(s => `${s.machine} (${providerLabel(a.provider)})`)))].sort();
    const silent = silentMachines(all);
    const group = (provider: string) => accounts.filter(a => a.provider === provider);
    const providers = [...new Set(accounts.map(a => a.provider))];
    return <div className="settings-subscriptions">
    <div className="settings-section-heading">
      <h2>Subscriptions</h2>
      <button className="btn secondary" aria-label="Refresh subscription status" onClick={() => void load()}>Refresh</button>
    </div>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {state === 'ready' && status && !status.operatorView && <p className="settings-hint">Sign in to see account names.</p>}
    {state === 'ready' && !all.length && <p className="settings-hint">No devices reporting.</p>}
    <div className="sub-accounts">{providers.map(provider => <section key={provider} className="sub-group" aria-label={providerLabel(provider)}>
      <h3 className="settings-subheading">{providerLabel(provider)}</h3>
      <div className="sub-cards">{group(provider).map(account => <Card key={account.key} account={account} now={now}/>)}</div>
    </section>)}</div>
    {silent.length > 0 && <p className="settings-hint sub-silent">No reading yet: {silent.join(', ')}.</p>}
    {idle.length > 0 && <p className="settings-hint sub-silent">No account named and nothing measured: {idle.join(', ')}.</p>}
    <SubscriptionRunbook />
  </div>;
}
