import { useEffect, useState } from 'react';
import { knownRejection, settingsApi, type CredentialProviderId, type CredentialStatus } from '../settingsApi';
import { opsApi } from '../opsApi';
const COPY: Record<CredentialProviderId, {
    title: string;
    use: string;
    input: string;
    save: string;
    remove: string;
    disable: string;
}> = {
    openrouter: { title: 'OpenRouter', use: 'Classifier', input: 'New OpenRouter key', save: 'Save OpenRouter key', remove: 'Remove OpenRouter key', disable: 'Disable OpenRouter' },
    'openrouter-doctor': { title: 'Doctor', use: "OpenRouter · Resident's fallback", input: 'New doctor OpenRouter key', save: 'Save doctor key', remove: 'Remove doctor key', disable: 'Disable the doctor key' },
};
const SOURCE = { env: 'environment', vault: '', settings_file: '', legacy_config: 'config.json' } as const;
function keyState(status: CredentialStatus): {
    text: string;
    tone: '' | 'ok' | 'warn';
} {
    if (status.disabled)
        return { text: 'Disabled', tone: 'warn' };
    if (status.effective_available && status.effective_source) {
        const from = SOURCE[status.effective_source];
        return { text: from ? `In use · ${from}` : 'In use', tone: 'ok' };
    }
    return status.settings_key_configured ? { text: 'Saved', tone: '' } : { text: 'Not set', tone: '' };
}
export default function SettingsCredentials({ provider = 'openrouter' }: {
    provider?: CredentialProviderId;
}) {
    const copy = COPY[provider];
    const [status, setStatus] = useState<CredentialStatus | null>(null), [value, setValue] = useState('');
    const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
    const [cap, setCap] = useState<number | null>(null);
    const refresh = () => settingsApi.credential(provider).then(setStatus);
    useEffect(() => { void refresh().catch(() => setError('Unavailable. Sign in and try again.')); }, []);
    useEffect(() => { if (provider === 'openrouter-doctor')
        opsApi.doctor().then(d => setCap(d.month_cap_usd), () => { }); }, [provider]);
    const change = async (remove = false) => {
        if (!status || busy || (!remove && !value.trim()))
            return;
        setBusy(true);
        setError('');
        setNotice('');
        const entered = value.trim();
        setValue('');
        try {
            const result = remove ? await settingsApi.removeCredential(status.csrf_token, provider) : await settingsApi.setCredential(entered, status.csrf_token, provider);
            setStatus(result);
            setNotice(remove ? result.removed === false ? 'Nothing to remove.' : 'Removed.' : 'Saved.');
        }
        catch (e) {
            const rejected = knownRejection(e);
            setStatus(null);
            try {
                await refresh();
                setError(rejected
                    ? `${rejected.message} ${remove ? 'Nothing was removed.' : 'Not saved.'}`
                    : 'Not confirmed. Check the status before retrying.');
            }
            catch {
                setError(rejected
                    ? `${rejected.message} ${remove ? 'Nothing was removed.' : 'Maybe not saved.'} Status couldn't be refreshed.`
                    : 'Not confirmed. Reload Settings before retrying.');
            }
        }
        finally {
            setBusy(false);
        }
    };
    const setDisabled = async (disabled: boolean) => {
        if (!status || busy)
            return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            setStatus(await settingsApi.setProviderDisabled(disabled, status.csrf_token, provider));
            setNotice(disabled ? 'Disabled. The key is kept.' : 'Enabled.');
        }
        catch (e) {
            const rejected = knownRejection(e);
            setStatus(null);
            try {
                await refresh();
                setError(rejected ? `${rejected.message} Not changed.` : 'Not confirmed. Check the status before retrying.');
            }
            catch {
                setError(rejected ? `${rejected.message} Not changed. Status couldn't be refreshed.` : 'Not confirmed. Reload Settings before retrying.');
            }
        }
        finally {
            setBusy(false);
        }
    };
    const state = status && keyState(status);
    const reason = status && !status.disabled && !status.effective_available && status.reason && !status.reason.startsWith('No key is saved') ? status.reason : '';
    return <section className="key-card" aria-label={copy.title}>
    <div className="key-card-head">
      <div><h3>{copy.title}</h3><p className="settings-hint">{copy.use}{cap !== null ? ` · cap $${cap.toFixed(0)}/month` : ''}</p></div>
      {state && <span role="status" className={`key-state ${state.tone}`}>{state.text}</span>}
    </div>
    {reason && <p className="settings-error">{reason}</p>}
    <form className="key-card-form" onSubmit={event => { event.preventDefault(); void change(); }}>
      <input aria-label={copy.input} placeholder={status?.settings_key_configured ? 'Replace key' : 'Paste key'} type="password" autoComplete="new-password" value={value} disabled={busy || !status} onChange={event => setValue(event.target.value)}/>
      <button className="btn" aria-label={copy.save} disabled={busy || !status || !value.trim()}>{busy ? 'Saving…' : 'Save'}</button>
      <button type="button" className="btn secondary" aria-label={copy.remove} disabled={busy || !status} onClick={() => void change(true)}>Remove</button>
      {status && <label className="settings-check"><input type="checkbox" aria-label={copy.disable} checked={status.disabled} disabled={busy} onChange={event => void setDisabled(event.target.checked)}/> Disable</label>}
    </form>
    {status && !status.storage.encrypted && <p className="settings-hint warn">Stored unencrypted.</p>}
    {notice && <p role="status" className="settings-success">{notice}</p>}{error && <p role="alert" className="settings-error">{error}</p>}
  </section>;
}
