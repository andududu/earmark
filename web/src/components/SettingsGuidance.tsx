import { useEffect, useRef, useState } from 'react';
import { SkeletonList } from './Skeleton';
import { settingsApi, SettingsError, type GuidanceDocument, type GuidanceRevision } from '../settingsApi';
import LongText from './LongText';
import KnowledgeMarkdown from './KnowledgeMarkdown';
type Draft = {
    body: string;
    base: number | null;
    summary: string;
};
const draftKey = (scope: string) => 'earmark.guidance.draft.' + scope;
const storedDraft = (scope: string): Draft | undefined => {
    try {
        const value = JSON.parse(sessionStorage.getItem(draftKey(scope)) || 'null');
        if (value && typeof value.body === 'string' && typeof value.summary === 'string' && (value.base === null || Number.isSafeInteger(value.base) && value.base > 0))
            return value;
    }
    catch { }
};
export default function SettingsGuidance() {
    const [devices, setDevices] = useState<string[]>([]), [csrf, setCsrf] = useState('');
    useEffect(() => { settingsApi.guidance().then(index => { setDevices(index.devices ?? []); setCsrf(index.csrf_token); }, () => { }); }, []);
    return <section className="settings-section"><h2>Guidelines</h2>
    <p className="settings-hint">Every agent can read these. No secrets.</p>
    <GuidanceEditor scope="shared" csrf={csrf}/>
    {devices.length > 0 && <>
      <p className="settings-subheading">Device guidelines</p>
      <p className="settings-hint">Added for agents on that device only.</p>
      {devices.map(device => <div key={device} className="guidance-device"><b>{device}</b><GuidanceEditor scope={`device:${device}`} name={device} csrf={csrf}/></div>)}
    </>}
  </section>;
}
export function GuidanceEditor({ scope, name, csrf: indexCsrf, onSaved, markdown = false }: {
    scope: string;
    name?: string;
    csrf: string;
    onSaved?: () => void;
    markdown?: boolean;
}) {
    const named = (label: string) => name ? `${label} ${name} guidelines` : undefined;
    const [document, setDocument] = useState<GuidanceDocument | null>(null), [draft, setDraft] = useState<Draft | null>(null);
    const drafts = useRef(new Map<string, Draft>()), sequence = useRef(0);
    const [csrf, setCsrf] = useState(''), [busy, setBusy] = useState(false), [loading, setLoading] = useState(true);
    const [error, setError] = useState(''), [notice, setNotice] = useState('');
    const [conflict, setConflict] = useState<{
        body: string;
        revision: number | null;
    } | null>(null);
    const [history, setHistory] = useState<GuidanceRevision[] | null>(null), [more, setMore] = useState(false);
    const [past, setPast] = useState<GuidanceDocument | null>(null);
    const [editing, setEditing] = useState(false);
    useEffect(() => {
        const version = ++sequence.current;
        setLoading(true);
        setDocument(null);
        setDraft(null);
        setEditing(false);
        setError('');
        setNotice('');
        setConflict(null);
        setHistory(null);
        setPast(null);
        const read = async () => {
            let current: GuidanceDocument;
            try {
                current = await settingsApi.document(scope);
            }
            catch (e) {
                if (e instanceof SettingsError && e.status === 404)
                    current = { scope, title: scope, revision: null, body: '', updated_at: null };
                else
                    throw e;
            }
            if (sequence.current !== version)
                return;
            setCsrf(current.csrf_token || '');
            setDocument(current);
            const waiting = drafts.current.get(scope) || storedDraft(scope);
            setDraft(waiting || { body: current.body, base: current.revision, summary: '' });
            setEditing(!!waiting && waiting.body !== current.body);
        };
        void read().catch(() => { if (sequence.current === version)
            setError('Couldn’t load guidelines.'); }).finally(() => { if (sequence.current === version)
            setLoading(false); });
        return () => { sequence.current++; };
    }, [scope]);
    const edit = (next: Draft) => { drafts.current.set(scope, next); setDraft(next); try {
        sessionStorage.setItem(draftKey(scope), JSON.stringify(next));
    }
    catch { } };
    const commit = async (clear = false) => {
        if (!draft || !token || busy || loading || document?.scope !== scope)
            return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            const saved = clear ? await settingsApi.clear(scope, draft.base, token) : await settingsApi.save(scope, draft.body, draft.base, draft.summary, token);
            setDocument(saved);
            setDraft({ body: saved.body, base: saved.revision, summary: '' });
            drafts.current.delete(scope);
            try {
                sessionStorage.removeItem(draftKey(scope));
            }
            catch { }
            setConflict(null);
            setHistory(null);
            setPast(null);
            setEditing(false);
            setNotice('Saved. Agents get it on their next fetch.');
            onSaved?.();
        }
        catch (e) {
            if (e instanceof SettingsError && e.status === 409 && typeof e.detail.body === 'string' && (e.detail.revision === null || typeof e.detail.revision === 'number')) {
                setConflict({ body: e.detail.body, revision: e.detail.revision as number | null });
                setError('Changed elsewhere. Your draft is kept; merge, then save.');
            }
            else
                setError(e instanceof Error ? e.message : 'Couldn’t save. Your draft is kept.');
        }
        finally {
            setBusy(false);
        }
    };
    const readHistory = async (offset = 0) => {
        const version = sequence.current;
        try {
            const result = await settingsApi.history(scope, offset);
            if (sequence.current !== version)
                return;
            setHistory(old => offset ? [...(old || []), ...result.revisions] : result.revisions);
            setMore(result.more);
            setPast(null);
        }
        catch {
            if (sequence.current === version)
                setError('Couldn’t load history.');
        }
    };
    const bytes = new TextEncoder().encode(draft?.body || '').length;
    const token = csrf || indexCsrf;
    return <div className="guidance-editor">
    {loading && <SkeletonList shape="line" count={4}/>}
    {draft && document?.scope === scope && !editing && <div className="guidance-view">
      {document.body ? markdown ? <div className="guidance-rendered"><KnowledgeMarkdown body={document.body} current="" paths={[]}/></div>
                : <LongText text={document.body} label={name ? `${name} guidelines` : "guidance"}/> : <p className="settings-hint">Empty.</p>}
      <div className="owner-sections"><button type="button" className="btn secondary" aria-label={named('Edit')} onClick={() => setEditing(true)}>Edit</button><button type="button" className="btn secondary" aria-label={named('History of')} disabled={busy} onClick={() => void readHistory()}>History</button></div>
    </div>}
    {draft && document?.scope === scope && editing && <form className="settings-form" onSubmit={event => { event.preventDefault(); void commit(); }}>
      <label>Guidance<textarea aria-label={name ? `Guidance text for ${name}` : "Guidance text"} rows={10} value={draft.body} disabled={busy} onChange={event => edit({ ...draft, body: event.target.value })}/></label>
      <small>{bytes.toLocaleString()} / 20,000 bytes{document?.revision ? ` · Revision ${document.revision}` : ''}</small>
      <label>Change summary<input aria-label={name ? `Guidance change summary for ${name}` : "Guidance change summary"} maxLength={180} value={draft.summary} disabled={busy} onChange={event => edit({ ...draft, summary: event.target.value })}/></label>
      {conflict && <div className="knowledge-conflict"><b>Saved version</b><LongText text={conflict.body} label="saved version" mono/><button className="btn secondary" type="button" onClick={() => { edit({ ...draft, base: conflict.revision }); setConflict(null); setError(''); }}>I've merged it</button></div>}
      <div className="owner-sections"><button className="btn" aria-label={named('Save')} disabled={busy || !!conflict || bytes > 20000 || !token}>{busy ? 'Saving…' : 'Save'}</button><button type="button" className="btn secondary" disabled={busy} onClick={() => { setEditing(false); edit({ body: document.body, base: document.revision, summary: '' }); drafts.current.delete(scope); try {
            sessionStorage.removeItem(draftKey(scope));
        }
        catch { } setConflict(null); setError(''); }}>Cancel</button><button type="button" className="btn secondary" disabled={busy || !!conflict || document?.revision == null} onClick={() => void commit(true)}>Clear</button><button type="button" className="btn secondary" disabled={busy} onClick={() => void readHistory()}>History</button></div>
    </form>}
    {error && <p role="alert" className="settings-error">{error}</p>}{notice && <p role="status" className="settings-success">{notice}</p>}
    {history && document?.scope === scope && <div className="knowledge-history">{history.map(revision => <button key={revision.revision} disabled={busy} onClick={async () => { const version = sequence.current; try {
        const result = await settingsApi.document(scope, revision.revision);
        if (sequence.current === version)
            setPast(result);
    }
    catch {
        if (sequence.current === version)
            setError('Couldn’t load that revision.');
    } }}><b>Revision {revision.revision}{revision.cleared ? ' · Cleared' : ''}</b><span>{revision.summary || 'No summary'} · {revision.author} · {new Date(revision.created_at).toLocaleString()}</span></button>)}{more && <button onClick={() => void readHistory(history.length)}>Older revisions</button>}</div>}
    {past && draft && document?.scope === scope && <div className="knowledge-conflict"><b>Revision {past.revision}</b>{past.body ? <LongText text={past.body} label={`revision ${past.revision}`} mono/> : <p className="settings-hint">Cleared.</p>}<button type="button" className="btn secondary" disabled={busy} onClick={() => { edit({ ...draft, body: past.body, summary: `Restore revision ${past.revision}` }); setPast(null); setEditing(true); }}>Use this version</button></div>}
  </div>;
}
