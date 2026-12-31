import { useEffect, useMemo, useRef, useState } from 'react';
import { vaultApi, type LoginItem, type VaultAccessEntry } from '../vaultApi';
import Picker from './Picker';
import { actorLabel, errorText, fieldLabel } from './loginsText';
const PAGE = 200, MAX_PAGES = 15;
const ACTION: Record<string, string> = {
    read: 'Read', totp: 'TOTP code', create: 'Created', update: 'Updated', delete: 'Deleted', list: 'Listed logins', import: 'Imported', refused: 'Refused',
};
export function AccessRow({ entry: e, item, compact = false }: {
    entry: VaultAccessEntry;
    item?: LoginItem | null;
    compact?: boolean;
}) {
    const what = [ACTION[e.action] ?? e.action, e.action !== 'totp' && fieldLabel(e.field, item)].filter(Boolean).join(' ');
    const where = [e.via && `via ${e.via}`, e.actor_kind === 'agent' && e.machine && `on ${e.machine}`, e.detail].filter(Boolean).join(' · ');
    return <li className={`logins-access ${e.outcome === 'ok' ? '' : 'refused'}`} data-action={e.action}>
    <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>{new Date(e.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
    <span><b>{actorLabel(e)}</b> · {what}{!compact && e.item_title && <> · <span className="logins-access-item">{e.item_title}</span></>}
      {where && <small className="muted"> · {where}</small>}
      {e.outcome !== 'ok' && <small className="logins-access-outcome"> · {e.outcome}</small>}
    </span>
  </li>;
}
const dayStart = (day: string) => new Date(`${day}T00:00:00`).getTime();
export default function VaultAccessLog({ items }: {
    items: LoginItem[];
}) {
    const [actor, setActor] = useState(''), [itemId, setItemId] = useState(''), [day, setDay] = useState('');
    const [entries, setEntries] = useState<VaultAccessEntry[] | null>(null);
    const [more, setMore] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
    const [actors, setActors] = useState<string[]>([]);
    const request = useRef(0);
    useEffect(() => {
        vaultApi.access({ limit: 500 }).then(r => setActors([...new Set(r.entries.filter(e => e.actor_kind === 'agent' && e.actor_handle).map(e => e.actor_handle!))].sort())).catch(() => { });
    }, []);
    const fetchPages = async (before: number | undefined, version: number, sofar: VaultAccessEntry[]) => {
        let all = sofar, cursor = before, pages = 0, last: VaultAccessEntry[] = [];
        do {
            last = (await vaultApi.access({ actor: actor || undefined, item: itemId || undefined, before: cursor, limit: PAGE })).entries;
            if (version !== request.current)
                return;
            all = [...all, ...last];
            cursor = last.at(-1)?.id;
            pages++;
        } while (day && last.length === PAGE && Date.parse(last.at(-1)!.at) >= dayStart(day) && pages < MAX_PAGES);
        setEntries(all);
        setMore(last.length === PAGE);
    };
    const load = async (before?: number) => {
        const version = ++request.current;
        setBusy(true);
        setError('');
        try {
            await fetchPages(before, version, before ? entries ?? [] : []);
        }
        catch (e) {
            if (version === request.current)
                setError(errorText(e, 'The access history is unavailable.'));
        }
        finally {
            if (version === request.current)
                setBusy(false);
        }
    };
    useEffect(() => { setEntries(null); void load(); }, [actor, itemId, day]);
    const shown = useMemo(() => !entries ? null : !day ? entries
        : entries.filter(e => { const t = Date.parse(e.at); return t >= dayStart(day) && t < dayStart(day) + 86400000; }), [entries, day]);
    const itemOptions = useMemo(() => {
        const seen = new Map(items.map(i => [i.id, i.title]));
        for (const e of entries ?? [])
            if (e.item_id && !seen.has(e.item_id))
                seen.set(e.item_id, `${e.item_title ?? e.item_id} (deleted)`);
        return [...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
    }, [items, entries]);
    const byId = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
    return <div className="logins-access-view">
    <div className="logins-filters">
      <label>Who<Picker value={actor} onChange={setActor} placeholder="Everyone" ariaLabel="Who" groups={[{ options: [{ value: '', label: 'Everyone' }, { value: 'owner', label: 'You (dashboard)' }] }, { label: 'Agents', options: actors.map(a => ({ value: a, label: `@${a}` })) }]}/></label>
      <label>Login<Picker value={itemId} onChange={setItemId} placeholder="All logins" ariaLabel="Login" groups={[{ options: [{ value: '', label: 'All logins' }, ...itemOptions] }]}/></label>
      <label>Day<input type="date" aria-label="Day" value={day} onChange={e => setDay(e.target.value)}/></label>
    </div>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {!shown && !error && <p className="small muted" role="status">Loading access history…</p>}
    {shown?.length === 0 && <p className="small muted">No access recorded{day ? ' that day' : ''}.</p>}
    {shown && shown.length > 0 && <ol className="logins-timeline logins-access-list">{shown.map(e => <AccessRow key={e.id} entry={e} item={e.item_id ? byId.get(e.item_id) : null}/>)}</ol>}
    {more && <button className="btn secondary small" disabled={busy} onClick={() => void load(entries?.at(-1)?.id)}>{busy ? 'Loading…' : 'Load older'}</button>}
  </div>;
}
