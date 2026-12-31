import { useEffect, useRef, useState } from 'react';
import { ownerRequest } from '../settingsApi';
type Page = {
    path: string;
    action: 'remove' | 'keep';
    reason: string;
};
type Preview = {
    pages: Page[];
    preview_token: string;
    csrf_token: string;
};
const API = '/api/v1/ledger/agent-removal/wiki/';
export default function AgentWikiRemoval({ handle, onRemoved, disabled, onBusyChange }: {
    handle: string;
    onRemoved: (count: number) => void;
    disabled: boolean;
    onBusyChange: (busy: boolean) => void;
}) {
    const [preview, setPreview] = useState<Preview | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirmed, setConfirmed] = useState(false);
    const generation = useRef(0);
    useEffect(() => () => { generation.current++; onBusyChange(false); }, [onBusyChange]);
    const open = async () => {
        const mine = ++generation.current;
        setBusy(true);
        onBusyChange(true);
        setError('');
        setConfirmed(false);
        try {
            const data = await ownerRequest<Preview>('preview/' + encodeURIComponent(handle), 'GET', undefined, undefined, API);
            if (mine === generation.current)
                setPreview(data);
        }
        catch (e) {
            if (mine === generation.current)
                setError(e instanceof Error ? e.message : 'Could not check wiki pages.');
        }
        finally {
            if (mine === generation.current)
                setBusy(false);
            onBusyChange(false);
        }
    };
    const remove = async () => {
        if (!preview || !confirmed || busy || disabled)
            return;
        const mine = ++generation.current;
        setBusy(true);
        onBusyChange(true);
        setError('');
        try {
            const result = await ownerRequest<{
                removed_pages: number;
            }>('remove', 'POST', { handle, confirm_handle: handle, preview_token: preview.preview_token }, preview.csrf_token, API);
            if (mine !== generation.current)
                return;
            setPreview(null);
            setConfirmed(false);
            onRemoved(result.removed_pages);
        }
        catch (e) {
            setError(e instanceof Error ? e.message : 'Page removal was not confirmed. Check the wiki history before retrying.');
        }
        finally {
            setBusy(false);
            onBusyChange(false);
        }
    };
    return <section aria-label="Separate wiki removal"><h3>Wiki pages</h3><p>Wiki pages need their own confirmation. Shared pages and pages edited by others stay. All previous versions remain in history.</p><button type="button" className="btn secondary small" disabled={busy || disabled} onClick={() => void open()}>{busy ? 'Checking wiki…' : 'Review wiki pages…'}</button>{error && <p role="alert" className="chat-error">{error}</p>}{preview && <><ul>{preview.pages.map(p => <li key={p.path}><strong>{p.path}</strong> · {p.action === 'remove' ? 'Remove current page' : 'Keep'}. {p.reason}</li>)}</ul>{!preview.pages.length && <p>No current pages could be attributed to this agent.</p>}{preview.pages.some(p => p.action === 'remove') && <><label><input type="checkbox" checked={confirmed} disabled={busy || disabled} onChange={e => setConfirmed(e.target.checked)}/> Remove only the eligible current pages in this agent’s own space, in one commit.</label><button type="button" className="btn" disabled={busy || disabled || !confirmed} onClick={() => void remove()}>Remove eligible wiki pages</button></>}</>}</section>;
}
