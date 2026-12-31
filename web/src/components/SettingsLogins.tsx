import { useCallback, useEffect, useRef, useState } from 'react';
import { fmtWhen } from '../api';
import { copyText } from '../copy';
import { SettingsError } from '../settingsApi';
import { actorLabel, errorText, fieldLabel } from './loginsText';
import { vaultApi, type LoginItem, type VaultAccessEntry, type VaultKeyState } from '../vaultApi';
import Icon from './Icon';
import Modal from './Modal';
import LoginEditor from './LoginEditor';
import VaultAccessLog, { AccessRow } from './VaultAccessLog';
import './SettingsLogins.css';
import { SkeletonList } from './Skeleton';
const HIDE_AFTER_MS = 60000;
const RECENT = 500;
const KEY_TEXT: Record<VaultKeyState, string> = {
    ready: 'Ready',
    missing: 'Not set up on the hub. Logins can be listed and deleted, but not read or saved.',
    locked: 'Locked. Unlock it on the hub to read or save logins.',
    denied: 'Access to the key was denied on the hub. Logins can be listed and deleted, but not read or saved.',
    unavailable: 'Unavailable on the hub right now. Logins can be listed and deleted, but not read or saved.',
    mismatched: 'The hub’s key is not the one the vault was set up with. Nothing can be read or saved until the right key is restored.',
};
const host = (origin: string) => { try {
    return new URL(origin).host;
}
catch {
    return origin;
} };
export default function SettingsLogins() {
    const [view, setView] = useState<'logins' | 'access'>('logins');
    const [items, setItems] = useState<LoginItem[] | null>(null);
    const [key, setKey] = useState<VaultKeyState | null>(null);
    const [csrf, setCsrf] = useState('');
    const [query, setQuery] = useState('');
    const [recent, setRecent] = useState<VaultAccessEntry[]>([]);
    const [error, setError] = useState(''), [message, setMessage] = useState('');
    const [open, setOpen] = useState<string | null>(null);
    const [editing, setEditing] = useState<LoginItem | 'new' | null>(null);
    const latest = useRef(0);
    const load = useCallback(async (q: string) => {
        const version = ++latest.current;
        try {
            const [list, access] = await Promise.all([vaultApi.list(q.trim()), vaultApi.access({ limit: RECENT })]);
            if (version !== latest.current)
                return;
            setItems(list.items);
            setKey(list.key.state);
            setCsrf(list.csrf_token);
            setRecent(access.entries);
            setError('');
        }
        catch (e) {
            if (version === latest.current)
                setError(errorText(e, 'Logins are unavailable. Sign in and try again.'));
        }
    }, []);
    useEffect(() => {
        const timer = setTimeout(() => void load(query), query ? 200 : 0);
        return () => clearTimeout(timer);
    }, [load, query]);
    const refresh = () => load(query);
    const lastUse = (id: string) => recent.find(e => e.item_id === id && e.outcome === 'ok');
    const current = items?.find(i => i.id === open) ?? null;
    return <section className="settings-section logins">
    <div className="settings-section-heading">
      <div><h2>Logins</h2><p className="settings-description">Passwords, TOTP codes and notes. Agents on your own devices can read them, and every read is recorded. Guests never can.</p></div>
      {view === 'logins' && <button className="btn secondary" disabled={!csrf} onClick={() => { setMessage(''); setEditing('new'); }}><Icon name="plus"/> Add login</button>}
    </div>
    <nav className="logins-views" aria-label="Logins views">
      <button className="btn secondary small" aria-pressed={view === 'logins'} onClick={() => setView('logins')}>Logins</button>
      <button className="btn secondary small" aria-pressed={view === 'access'} onClick={() => setView('access')}>Vault access</button>
    </nav>
    {key && <p className={`logins-key ${key === 'ready' ? 'ready' : 'problem'}`} role="status"><b>Vault key:</b> {KEY_TEXT[key] ?? key}</p>}
    {error && <p role="alert" className="settings-error">{error} <button className="linkish" onClick={() => void refresh()}>Retry</button></p>}
    {message && <p role="status" className="settings-success">{message}</p>}

    {view === 'logins' && <>
      <input type="search" className="settings-search" aria-label="Search logins" placeholder="Search title, site, username, folder or tag" value={query} onChange={e => setQuery(e.target.value)}/>
      {!items && !error && <SkeletonList shape="row" count={4} label="Loading logins"/>}
      {items?.length === 0 && <div className="access-empty"><Icon name="box" size={24}/><b>{query ? 'No logins match' : 'No logins yet'}</b></div>}
      <ul className="logins-list">{items?.map(item => {
                const used = lastUse(item.id);
                return <li key={item.id}><button className="logins-row" onClick={() => { setMessage(''); setOpen(item.id); }} aria-label={`Open ${item.title}`}>
          <span className="logins-row-main"><b>{item.title}</b>
            <small>{[item.origins[0] && host(item.origins[0]), item.username].filter(Boolean).join(' · ') || 'No site or username'}</small></span>
          <span className="logins-row-meta">
            {item.fields.totp && <span className="badge">TOTP</span>}
            {item.folder && <span className="chip-mini">{item.folder}</span>}
            <small>{used ? `Used ${fmtWhen(used.at)} by ${actorLabel(used).replace(/^You$/, 'you')}` : recent.length < RECENT ? 'Not used yet' : ''}</small>
          </span>
        </button></li>;
            })}</ul>
    </>}
    {view === 'access' && <VaultAccessLog items={items ?? []}/>}

    {current && !editing && <LoginView item={current} csrf={csrf} onClose={() => setOpen(null)} onEdit={() => setEditing(current)} onDeleted={title => { setOpen(null); setMessage(`Deleted ${title}. Its access history stays.`); void refresh(); }} onChanged={() => void refresh()}/>}
    {editing && <LoginEditor item={editing === 'new' ? null : editing} csrf={csrf} onClose={() => setEditing(null)} onSaved={item => { setEditing(null); setOpen(item.id); void refresh(); }} onStale={() => { setEditing(null); void refresh(); }}/>}
  </section>;
}
function LoginView({ item, csrf, onClose, onEdit, onDeleted, onChanged }: {
    item: LoginItem;
    csrf: string;
    onClose: () => void;
    onEdit: () => void;
    onDeleted: (title: string) => void;
    onChanged: () => void;
}) {
    const [shown, setShown] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(''), [error, setError] = useState(''), [note, setNote] = useState('');
    const [history, setHistory] = useState<VaultAccessEntry[] | null>(null);
    const [confirming, setConfirming] = useState(false);
    const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
    const loadHistory = useCallback(() => {
        vaultApi.access({ item: item.id, limit: 100 }).then(r => setHistory(r.entries)).catch(e => setError(errorText(e, 'The access history is unavailable.')));
    }, [item.id]);
    useEffect(() => { loadHistory(); }, [loadHistory, item.revision]);
    useEffect(() => () => { Object.values(timers.current).forEach(clearTimeout); }, []);
    useEffect(() => { setShown({}); }, [item.revision]);
    const hide = (field: string) => setShown(s => { const { [field]: _, ...rest } = s; return rest; });
    const reveal = async (field: string) => {
        setBusy(field);
        setError('');
        setNote('');
        try {
            const r = await vaultApi.reveal(item.id, field, csrf);
            setShown(s => ({ ...s, [field]: r.value }));
            clearTimeout(timers.current[field]);
            timers.current[field] = setTimeout(() => hide(field), HIDE_AFTER_MS);
        }
        catch (e) {
            setError(errorText(e, 'The vault did not answer, so nothing was revealed.'));
        }
        finally {
            setBusy('');
            loadHistory();
        }
    };
    const copy = async (field: string) => {
        setBusy(field);
        setError('');
        setNote('');
        try {
            const r = await vaultApi.reveal(item.id, field, csrf);
            setNote(await copyText(r.value) ? `${fieldLabel(field, item)} copied.` : 'The browser blocked copying. Reveal the value and copy it by hand.');
        }
        catch (e) {
            setError(errorText(e, 'The vault did not answer, so nothing was copied.'));
        }
        finally {
            setBusy('');
            loadHistory();
        }
    };
    const secret = (field: string, label: string, multiline = false) => <div className="logins-field" key={field}>
    <dt>{label}</dt>
    <dd>
      {field in shown
            ? multiline ? <pre className="logins-value" data-field={field}>{shown[field]}</pre> : <code className="logins-value" data-field={field}>{shown[field]}</code>
            : <span className="logins-mask" aria-label={`${label} hidden`}>••••••••••</span>}
      <span className="logins-actions">
        {field in shown
            ? <button className="btn secondary small" onClick={() => hide(field)}>Hide</button>
            : <button className="btn secondary small" disabled={!!busy} aria-label={`Reveal ${label}`} onClick={() => void reveal(field)}><Icon name="eye" size={13}/> Reveal</button>}
        <button className="btn secondary small" disabled={!!busy} aria-label={`Copy ${label}`} onClick={() => void copy(field)}><Icon name="copy" size={13}/> Copy</button>
      </span>
    </dd>
  </div>;
    return <Modal title={item.title} onClose={onClose}>
    <div className="logins-item">
      <dl>
        <div className="logins-field"><dt>Sites</dt><dd>{item.origins.length
            ? <span className="logins-origins">{item.origins.map(o => <a key={o} href={o} target="_blank" rel="noreferrer noopener">{host(o)}</a>)}</span>
            : <span className="muted">None</span>}</dd></div>
        <div className="logins-field"><dt>Username</dt><dd>{item.username
            ? <><code className="logins-value">{item.username}</code><span className="logins-actions"><button className="btn secondary small" aria-label="Copy Username" onClick={async () => setNote(await copyText(item.username!) ? 'Username copied.' : 'The browser blocked copying.')}><Icon name="copy" size={13}/> Copy</button></span></>
            : <span className="muted">None</span>}</dd></div>
        {item.fields.password && secret('password', 'Password')}
        {item.fields.totp && <div className="logins-field"><dt>TOTP</dt><dd><TotpCode item={item} csrf={csrf} onRead={loadHistory}/></dd></div>}
        {item.fields.notes && secret('notes', 'Notes', true)}
        {item.fields.custom.map(f => secret(`field-${f.n}`, f.label))}
        {(item.folder || item.tags.length > 0) && <div className="logins-field"><dt>Folder and tags</dt><dd>
          {item.folder && <span className="chip-mini">{item.folder}</span>}{item.tags.map(t => <span key={t} className="chip-mini">#{t}</span>)}</dd></div>}
      </dl>
      {note && <p className="settings-success" role="status">{note}</p>}
      {error && <p className="settings-error" role="alert">{error}</p>}
      <p className="settings-hint">Created by {who(item.created_by)} {fmtWhen(item.created_at)} · last changed by {who(item.updated_by)} {fmtWhen(item.updated_at)} · revision {item.revision}</p>
      <div className="logins-item-actions">
        <button className="btn" onClick={onEdit}>Edit</button>
        <button className="btn secondary logins-danger" onClick={() => setConfirming(true)}>Delete</button>
      </div>

      {item.fields.previous > 0 && <section className="logins-subsection"><h4 className="settings-subheading">Previous passwords</h4>
        <p className="settings-hint">The last passwords this login replaced, newest first.</p>
        <dl>{Array.from({ length: item.fields.previous }, (_, i) => secret(`password-prev-${i + 1}`, `Previous password ${i + 1}`))}</dl>
      </section>}

      <section className="logins-subsection"><h4 className="settings-subheading">Access history</h4>
        {!history && <p className="small muted">Loading…</p>}
        {history?.length === 0 && <p className="small muted">No access recorded yet.</p>}
        {history && history.length > 0 && <ol className="logins-timeline">{history.map(e => <AccessRow key={e.id} entry={e} item={item} compact/>)}</ol>}
      </section>
    </div>
    {confirming && <DeleteLogin item={item} csrf={csrf} onCancel={() => setConfirming(false)} onDeleted={() => { setConfirming(false); onDeleted(item.title); }} onStale={() => { setConfirming(false); onChanged(); }}/>}
  </Modal>;
}
const who = (by: string) => by === 'owner' ? 'you' : `@${by}`;
function TotpCode({ item, csrf, onRead }: {
    item: LoginItem;
    csrf: string;
    onRead: () => void;
}) {
    const [code, setCode] = useState<{
        code: string;
        until: number;
        expiresIn: number;
    } | null>(null);
    const [now, setNow] = useState(Date.now()), [running, setRunning] = useState(false);
    const [error, setError] = useState(''), [copied, setCopied] = useState('');
    const fetching = useRef(false);
    const fetchCode = useCallback(async () => {
        if (fetching.current)
            return;
        fetching.current = true;
        try {
            const r = await vaultApi.totp(item.id, csrf);
            const at = Date.now();
            setNow(at);
            setCode({ code: r.code, until: at + r.expires_in * 1000, expiresIn: r.expires_in });
            setError('');
        }
        catch (e) {
            setError(errorText(e, 'The vault did not answer, so no code was shown.'));
            setRunning(false);
        }
        finally {
            fetching.current = false;
            onRead();
        }
    }, [item.id, csrf, onRead]);
    useEffect(() => {
        if (!running)
            return;
        void fetchCode();
        const tick = setInterval(() => setNow(Date.now()), 250);
        return () => clearInterval(tick);
    }, [running, fetchCode]);
    useEffect(() => { if (running && code && now >= code.until)
        void fetchCode(); }, [running, code, now, fetchCode]);
    const left = code ? Math.min(code.expiresIn, Math.max(0, Math.ceil((code.until - now) / 1000))) : 0;
    if (!running)
        return <span className="logins-totp">
    <span className="logins-mask">••• •••</span>
    <span className="logins-actions"><button className="btn secondary small" onClick={() => { setCopied(''); setRunning(true); }}>Show code</button></span>
    {error && <span className="settings-error" role="alert">{error}</span>}
  </span>;
    return <span className="logins-totp">
    <code className="logins-code" aria-label="TOTP code">{code ? `${code.code.slice(0, code.code.length / 2)} ${code.code.slice(code.code.length / 2)}` : '…'}</code>
    {code && <span className={`logins-countdown ${left <= 5 ? 'soon' : ''}`} aria-label="Seconds left">{left}s</span>}
    <span className="logins-actions">
      <button className="btn secondary small" disabled={!code} aria-label="Copy TOTP code" onClick={async () => setCopied(code && await copyText(code.code) ? 'Code copied.' : 'The browser blocked copying.')}><Icon name="copy" size={13}/> Copy</button>
      <button className="btn secondary small" onClick={() => { setRunning(false); setCode(null); }}>Hide</button>
    </span>
    {copied && <span className="settings-success" role="status">{copied}</span>}
    {error && <span className="settings-error" role="alert">{error}</span>}
  </span>;
}
function DeleteLogin({ item, csrf, onCancel, onDeleted, onStale }: {
    item: LoginItem;
    csrf: string;
    onCancel: () => void;
    onDeleted: () => void;
    onStale: () => void;
}) {
    const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false);
    return <Modal title={`Delete ${item.title}?`} onClose={() => { if (!busy)
        onCancel(); }}>
    <div className="settings-form">
      <p className="settings-hint">Its password, TOTP secret, notes, custom fields and previous passwords are removed for good. The access history stays.</p>
      {error && <p className="settings-error" role="alert">{error}</p>}
      <div className="logins-item-actions">
        {stale
            ? <button className="btn" onClick={onStale}>Load the latest version</button>
            : <button className="btn logins-danger-solid" disabled={busy} onClick={async () => {
                    setBusy(true);
                    setError('');
                    try {
                        await vaultApi.remove(item.id, item.revision, csrf);
                        onDeleted();
                    }
                    catch (e) {
                        setError(errorText(e, 'The vault did not answer. Refresh to check whether the login was deleted.'));
                        if (e instanceof SettingsError && e.status === 409)
                            setStale(true);
                    }
                    finally {
                        setBusy(false);
                    }
                }}>{busy ? 'Deleting…' : 'Delete login'}</button>}
        <button className="btn secondary" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  </Modal>;
}
