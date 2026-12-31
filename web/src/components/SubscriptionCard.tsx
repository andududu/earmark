import { countdown, plainWords, since } from '../subscriptionText';
import { EXHAUSTED_PERCENT, displayReset, displayTime, WARN_PERCENT, type AccountView, type HiddenAccount, type Reading, type ResetsView } from '../subscriptionAccounts';
import HarnessIcon from './HarnessIcon';
import Icon from './Icon';
const PROVIDER: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
export const providerName = (provider: string) => PROVIDER[provider] ?? plainWords(provider);
const level = (pct: number) => (pct >= EXHAUSTED_PERCENT ? 'exhausted' : pct >= WARN_PERCENT ? 'warning' : 'ok');
const tone = (pct: number, stale = false) => ({ exhausted: 'danger', warning: 'warn', ok: stale ? 'neutral' : 'ok' } as const)[level(pct)];
const pctOf = (r: Reading) => Math.min(Math.max(r.used_percent ?? 0, 0), 100);
const short = (r: Reading) => (r.minutes === 10080 ? 'Weekly' : r.name);
function Small({ reading, now }: {
    reading: Reading;
    now: number;
}) {
    if (reading.used_percent === null)
        return null;
    const used = pctOf(reading), left = reading.resets_at ? countdown(reading.resets_at, now) : null;
    const old = reading.stale && used < 100;
    return <div className={`simple-sub-small ${tone(used, reading.stale)}`} data-window={reading.bucket_id}>
    <span>{short(reading)}</span>
    <div className="simple-sub-bar thin" role="meter" aria-label={`${reading.name} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}><i style={{ width: `${used}%` }}/></div>
    <span title={old ? 'may be higher now' : undefined}><b>{reading.used_percent}%</b>{old ? ` · measured ${displayTime(reading.observed_at, now)}` : left && left !== 'now' ? ` ${left}` : ''}</span>
  </div>;
}
function ModelLimit({ reading, now }: {
    reading: Reading;
    now: number;
}) {
    const used = pctOf(reading), spent = (reading.used_percent ?? 0) >= EXHAUSTED_PERCENT;
    const left = reading.resets_at ? countdown(reading.resets_at, now) : null;
    const old = reading.stale && !spent;
    return <div className={`simple-sub-model ${tone(used, reading.stale)}`} data-window={reading.bucket_id} data-spent={spent ? 'yes' : 'no'}>
    <span className="simple-sub-model-name">{reading.name}</span>
    <div className="simple-sub-bar thin" role="meter" aria-label={`${reading.name} limit used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}><i style={{ width: `${used}%` }}/></div>
    <span><b>{reading.used_percent}%</b></span>
    <span className="simple-sub-model-line" title={old ? 'may be higher now' : undefined}>
      {spent ? 'Limit reached' : old ? `measured ${displayTime(reading.observed_at, now)}` : `${reading.name} limit`}
      {reading.resets_at ? ` · resets ${displayReset(reading.resets_at)}` : ''}{!spent && left && left !== 'now' ? ` · ${left}` : ''}
    </span>
  </div>;
}
export function resetsText(resets: ResetsView): string {
    if (resets.count === null)
        return 'Resets: not reported';
    return `${resets.count} ${resets.count === 1 ? 'reset' : 'resets'} available`;
}
function Resets({ resets, now }: {
    resets: ResetsView;
    now: number;
}) {
    const ago = resets.stale && resets.observed_at ? since(resets.observed_at, now) : null;
    return <p className={`simple-sub-line${resets.count === null ? ' muted' : ''}`} data-resets={resets.count ?? 'unknown'} data-stale={ago ? 'yes' : undefined}>
    {resetsText(resets)}{ago && <span className="simple-sub-line muted"> · last seen {ago}</span>}
  </p>;
}
export function SimpleSubscriptionCard({ account, now }: {
    account: AccountView;
    now: number;
}) {
    const using = account.seats.filter(s => s.role === 'active' || s.role === 'unconfirmed');
    const main = account.main;
    const used = main && main.used_percent !== null ? pctOf(main) : null;
    const left = main?.resets_at ? countdown(main.resets_at, now) : null;
    return <article className="simple-sub-card" aria-label={`${providerName(account.provider)} ${account.alias ?? 'account not named'}`} data-provider={account.provider} data-account={account.alias ?? ''} data-state={account.state} data-devices={using.map(s => s.machine).join(' ')} data-models-spent={account.models.filter(r => (r.used_percent ?? 0) >= EXHAUSTED_PERCENT).map(r => r.name).join(' ') || undefined}>
    <header className="simple-sub-head">
      <HarnessIcon harness={account.provider === 'claude' ? 'claude-code' : account.provider}/>
      <div>
        <h3>{providerName(account.provider)}</h3>
        <p title={account.alias ?? undefined}>{account.alias}</p>
      </div>
    </header>
    <div className="simple-sub-chips">
      
      {using.map(s => s.role === 'unconfirmed'
            ? <span key={s.machine} className="simple-sub-chip likely" title={s.otherAlias ? `${s.machine}'s label says ${s.otherAlias}; its usage matches this account` : `${s.machine} couldn't name its account; its usage matches this one`}><Icon name="laptop" size={13}/>{s.machine} (likely)</span>
            : <span key={s.machine} className="simple-sub-chip"><Icon name="laptop" size={13}/>{s.machine}</span>)}
      {account.plan && <span className="simple-sub-chip plan">{providerName(account.provider)} {plainWords(account.plan)}</span>}
    </div>
    {main && used !== null ? <>
      <p className={`simple-sub-big ${tone(used, main.stale)}`}><b>{main.used_percent}%</b> {short(main)}</p>
      <div className={`simple-sub-bar ${tone(used, main.stale)}`} data-level={level(used)} role="meter" aria-label={`${main.name} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}><i style={{ width: used ? `max(${used}%, 6px)` : 0 }}/></div>
      {main.resets_at && <p className="simple-sub-line">resets {displayReset(main.resets_at)}{left && left !== 'now' ? ` · ${left}` : ''}</p>}
      {main.stale && used < 100 && <p className="simple-sub-line muted">measured {displayTime(main.observed_at, now)}, may be higher now</p>}
    </> : <p className="simple-sub-big unknown"><b>No reading</b> {main ? short(main) : ''}</p>}
    {account.others.map(r => <Small key={r.bucket_id} reading={r} now={now}/>)}
    {account.models.map(r => <ModelLimit key={r.bucket_id} reading={r} now={now}/>)}
    {account.resets && <Resets resets={account.resets} now={now}/>}
    {account.blocked && <p className="simple-sub-line danger">Included usage spent.</p>}
  </article>;
}
export function HiddenAccounts({ hidden, now }: {
    hidden: HiddenAccount[];
    now: number;
}) {
    if (!hidden.length)
        return null;
    return <details className="simple-sub-hidden">
    <summary>{hidden.length} hidden ({[...new Set(hidden.map(h => h.reason))].join(', ')})</summary>
    <ul>{hidden.map(h => <li key={h.key}>
      {providerName(h.provider)} · {h.alias ?? 'account not named'} · {h.machines.join(', ')} · {h.reason}
      {h.reason === 'not in use' && h.lastUsed ? `, last used ${displayTime(h.lastUsed, now)}` : ''}
    </li>)}</ul>
  </details>;
}
