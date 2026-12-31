import { useMemo, useState } from 'react';
import { SettingsError } from '../settingsApi';
import { vaultApi, type LoginInput, type LoginItem } from '../vaultApi';
import { CHARSETS, generatePassphrase, generatePassword, passphraseBits, passwordBits, type CharClass } from '../passwordGenerator';
import Icon from './Icon';
import Modal from './Modal';
import { errorText } from './loginsText';
type CustomRow = {
    label: string;
    value: string;
    hidden: boolean;
};
const lines = (text: string) => text.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
const CLASS_LABEL: Record<CharClass, string> = { lower: 'a–z', upper: 'A–Z', digits: '0–9', symbols: '!#$…' };
export default function LoginEditor({ item, csrf, onClose, onSaved, onStale }: {
    item: LoginItem | null;
    csrf: string;
    onClose: () => void;
    onSaved: (item: LoginItem) => void;
    onStale: () => void;
}) {
    const editing = !!item;
    const [title, setTitle] = useState(item?.title ?? '');
    const [sites, setSites] = useState(item?.origins.join('\n') ?? '');
    const [username, setUsername] = useState(item?.username ?? '');
    const [folder, setFolder] = useState(item?.folder ?? '');
    const [tags, setTags] = useState(item?.tags.join(', ') ?? '');
    const [password, setPassword] = useState(''), [showPassword, setShowPassword] = useState(false), [removePassword, setRemovePassword] = useState(false);
    const [generator, setGenerator] = useState(false);
    const [totp, setTotp] = useState(''), [removeTotp, setRemoveTotp] = useState(false);
    const [notes, setNotes] = useState(''), [notesLoaded, setNotesLoaded] = useState(!item?.fields.notes), [removeNotes, setRemoveNotes] = useState(false);
    const [custom, setCustom] = useState<CustomRow[] | null>(item?.fields.custom.length ? null : []);
    const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false), [qrNote, setQrNote] = useState('');
    const loadNotes = async () => {
        setBusy(true);
        setError('');
        try {
            setNotes((await vaultApi.reveal(item!.id, 'notes', csrf)).value);
            setNotesLoaded(true);
            setRemoveNotes(false);
        }
        catch (e) {
            setError(errorText(e, 'The vault did not answer, so the notes were not loaded.'));
        }
        finally {
            setBusy(false);
        }
    };
    const loadCustom = async () => {
        setBusy(true);
        setError('');
        try {
            const rows: CustomRow[] = [];
            for (const f of item!.fields.custom)
                rows.push({ label: f.label, hidden: f.hidden, value: (await vaultApi.reveal(item!.id, `field-${f.n}`, csrf)).value });
            setCustom(rows);
        }
        catch (e) {
            setError(errorText(e, 'The vault did not answer, so the custom fields were not loaded.'));
        }
        finally {
            setBusy(false);
        }
    };
    const input = (): LoginInput | string => {
        const body: LoginInput = { title, origins: lines(sites), username: username || null, folder: folder.trim() || null, tags: lines(tags) };
        if (removePassword)
            body.password = null;
        else if (password)
            body.password = password;
        if (removeTotp)
            body.totp = null;
        else if (totp.trim())
            body.totp = totp.trim();
        if (removeNotes)
            body.notes = null;
        else if (notes || (editing && notesLoaded && item!.fields.notes))
            body.notes = notes || null;
        if (custom) {
            const rows = custom.filter(r => r.label || r.value);
            if (rows.some(r => !r.label.trim()))
                return 'Every custom field needs a label.';
            body.fields = rows;
        }
        return body;
    };
    const save = async () => {
        const body = input();
        if (typeof body === 'string') {
            setError(body);
            return;
        }
        setBusy(true);
        setError('');
        try {
            onSaved((editing ? await vaultApi.update(item!.id, item!.revision, body, csrf) : await vaultApi.create(body, csrf)).item);
        }
        catch (e) {
            if (e instanceof SettingsError && e.status === 409)
                setStale(true);
            setError(errorText(e, 'The vault did not answer. Refresh to check whether the login was saved before trying again.'));
        }
        finally {
            setBusy(false);
        }
    };
    const readQr = async (file: File | undefined) => {
        setQrNote('');
        if (!file)
            return;
        try {
            const detector = new (window as any).BarcodeDetector({ formats: ['qr_code'] });
            const found = await detector.detect(await createImageBitmap(file));
            const value = found.find((c: any) => typeof c.rawValue === 'string' && /^otpauth:/i.test(c.rawValue))?.rawValue;
            if (value) {
                setTotp(value);
                setRemoveTotp(false);
                setQrNote('Read the TOTP setup from the image.');
            }
            else
                setQrNote('No TOTP QR code was found in that image.');
        }
        catch {
            setQrNote('That image could not be read.');
        }
    };
    const canReadQr = typeof window !== 'undefined' && 'BarcodeDetector' in window;
    return <Modal title={editing ? `Edit ${item!.title}` : 'Add login'} onClose={() => { if (!busy)
        onClose(); }}>
    <form className="settings-form logins-form" onSubmit={e => { e.preventDefault(); if (!busy && !stale)
        void save(); }}>
      <label>Title<input type="text" required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} placeholder="GitHub (example-org)"/></label>
      <label>Sites<textarea rows={2} value={sites} onChange={e => setSites(e.target.value)} placeholder="github.com" aria-describedby="logins-sites-hint"/>
        <small id="logins-sites-hint">One per line. Up to 10.</small></label>
      <label>Username<input type="text" autoComplete="off" maxLength={1024} value={username} onChange={e => setUsername(e.target.value)}/></label>

      <fieldset className="logins-secret">
        <legend>Password</legend>
        <div className="logins-inline">
          <input type={showPassword ? 'text' : 'password'} aria-label="Password" autoComplete="new-password" maxLength={1024} disabled={removePassword} placeholder={editing && item!.fields.password ? 'Leave empty to keep the current password' : ''} value={password} onChange={e => setPassword(e.target.value)}/>
          <button type="button" className="btn secondary small" onClick={() => setShowPassword(v => !v)}>{showPassword ? 'Hide' : 'Show'}</button>
          <button type="button" className="btn secondary small" aria-expanded={generator} onClick={() => setGenerator(v => !v)}>Generate</button>
        </div>
        {generator && <Generator onUse={value => { setPassword(value); setShowPassword(true); setRemovePassword(false); setGenerator(false); }}/>}
        {editing && item!.fields.password && <>
          <small>A replaced password is kept under Previous passwords.</small>
          <label className="settings-check"><input type="checkbox" checked={removePassword} onChange={e => setRemovePassword(e.target.checked)}/>Remove the password</label>
        </>}
      </fieldset>

      <fieldset className="logins-secret">
        <legend>TOTP</legend>
        <input type="text" aria-label="TOTP secret or otpauth URI" autoComplete="off" spellCheck={false} disabled={removeTotp} value={totp} onChange={e => setTotp(e.target.value)} placeholder={editing && item!.fields.totp ? 'Leave empty to keep the current TOTP secret' : 'otpauth://totp/… or the setup key'}/>
        {canReadQr && <label className="logins-file">Read a QR image<input type="file" accept="image/*" onChange={e => void readQr(e.target.files?.[0])}/></label>}
        {qrNote && <small role="status">{qrNote}</small>}
        {editing && item!.fields.totp && <label className="settings-check"><input type="checkbox" checked={removeTotp} onChange={e => setRemoveTotp(e.target.checked)}/>Remove the TOTP secret</label>}
      </fieldset>

      <fieldset className="logins-secret">
        <legend>Notes</legend>
        {notesLoaded
            ? <textarea rows={4} aria-label="Notes" value={notes} disabled={removeNotes} onChange={e => setNotes(e.target.value)}/>
            : <div className="logins-inline"><small>Kept as they are unless you load and change them.</small>
            <button type="button" className="btn secondary small" disabled={busy || removeNotes} onClick={() => void loadNotes()}>Load current notes</button></div>}
        {editing && item!.fields.notes && <label className="settings-check"><input type="checkbox" checked={removeNotes} onChange={e => setRemoveNotes(e.target.checked)}/>Remove the notes</label>}
      </fieldset>

      <fieldset className="logins-secret">
        <legend>Custom fields</legend>
        {custom === null
            ? <div className="logins-inline"><small>{item!.fields.custom.map(f => f.label).join(', ')}. Kept as they are unless you load and change them.</small>
            <button type="button" className="btn secondary small" disabled={busy} onClick={() => void loadCustom()}>Edit custom fields</button></div>
            : <>
            {custom.map((row, i) => <div className="logins-custom" key={i}>
              <input type="text" aria-label={`Field ${i + 1} label`} placeholder="Label" maxLength={100} value={row.label} onChange={e => setCustom(c => c!.map((r, j) => j === i ? { ...r, label: e.target.value } : r))}/>
              <input type={row.hidden ? 'password' : 'text'} aria-label={`Field ${i + 1} value`} placeholder="Value" autoComplete="off" maxLength={1024} value={row.value} onChange={e => setCustom(c => c!.map((r, j) => j === i ? { ...r, value: e.target.value } : r))}/>
              <label className="settings-check"><input type="checkbox" checked={row.hidden} onChange={e => setCustom(c => c!.map((r, j) => j === i ? { ...r, hidden: e.target.checked } : r))}/>Hidden</label>
              <button type="button" className="linkish muted" aria-label={`Remove field ${i + 1}`} onClick={() => setCustom(c => c!.filter((_, j) => j !== i))}><Icon name="x" size={14}/></button>
            </div>)}
            {custom.length < 20 && <button type="button" className="btn secondary small" onClick={() => setCustom(c => [...c!, { label: '', value: '', hidden: true }])}><Icon name="plus" size={13}/> Add field</button>}
          </>}
      </fieldset>

      <div className="logins-pair">
        <label>Folder<input type="text" maxLength={100} value={folder} onChange={e => setFolder(e.target.value)}/></label>
        <label>Tags<input type="text" value={tags} onChange={e => setTags(e.target.value)} placeholder="work, shared"/></label>
      </div>

      {error && <p className="settings-error" role="alert">{error}</p>}
      <div className="logins-item-actions">
        {stale
            ? <button type="button" className="btn" onClick={onStale}>Discard my changes and load the latest version</button>
            : <button className="btn" disabled={busy || !csrf}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save login'}</button>}
        <button type="button" className="btn secondary" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </form>
  </Modal>;
}
function Generator({ onUse }: {
    onUse: (value: string) => void;
}) {
    const [mode, setMode] = useState<'chars' | 'words'>('chars');
    const [length, setLength] = useState(24), [classes, setClasses] = useState<CharClass[]>(['lower', 'upper', 'digits', 'symbols']);
    const [words, setWords] = useState(6), [separator, setSeparator] = useState('-');
    const [nonce, setNonce] = useState(0);
    const result = useMemo(() => {
        try {
            return { value: mode === 'chars' ? generatePassword(length, classes) : generatePassphrase(words, separator), error: '' };
        }
        catch (e) {
            return { value: '', error: (e as Error).message };
        }
    }, [mode, length, classes, words, separator, nonce]);
    const bits = Math.floor(mode === 'chars' ? passwordBits(length, classes) : passphraseBits(words));
    return <div className="logins-generator" role="group" aria-label="Password generator">
    <div className="logins-inline">
      <button type="button" className="btn secondary small" aria-pressed={mode === 'chars'} onClick={() => setMode('chars')}>Characters</button>
      <button type="button" className="btn secondary small" aria-pressed={mode === 'words'} onClick={() => setMode('words')}>Words</button>
    </div>
    {mode === 'chars'
            ? <div className="logins-inline">
        <label>Length<input type="number" min={8} max={128} value={length} onChange={e => setLength(Math.min(128, Math.max(8, Number(e.target.value) || 8)))}/></label>
        {(Object.keys(CHARSETS) as CharClass[]).map(c => <label key={c} className="settings-check"><input type="checkbox" checked={classes.includes(c)} onChange={e => setClasses(cs => e.target.checked ? [...cs, c] : cs.filter(x => x !== c))}/>{CLASS_LABEL[c]}</label>)}
      </div>
            : <div className="logins-inline">
        <label>Words<input type="number" min={3} max={12} value={words} onChange={e => setWords(Math.min(12, Math.max(3, Number(e.target.value) || 3)))}/></label>
        <label>Separator<input type="text" maxLength={3} value={separator} onChange={e => setSeparator(e.target.value)}/></label>
      </div>}
    {result.error
            ? <p className="settings-error" role="alert">{result.error}</p>
            : <code className="logins-value logins-generated" aria-label="Generated password">{result.value}</code>}
    <div className="logins-inline">
      <small>About {bits} bits</small>
      <button type="button" className="btn secondary small" onClick={() => setNonce(n => n + 1)}><Icon name="refresh" size={13}/> Another</button>
      <button type="button" className="btn small" disabled={!result.value} onClick={() => onUse(result.value)}>Use this</button>
    </div>
  </div>;
}
