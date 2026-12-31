import { useEffect, useState } from 'react';
import { api, type KnowledgePage, type KnowledgeSummary } from '../api';
import KnowledgeMarkdown, { knowledgeHref } from './KnowledgeMarkdown';
import Picker from './Picker';
export default function ChannelReference({ channel, name }: {
    channel: string;
    name: string;
}) {
    const [page, setPage] = useState<KnowledgePage | null>(null), [linked, setLinked] = useState<string | null>(null), [pages, setPages] = useState<KnowledgeSummary[]>([]);
    const [path, setPath] = useState(`Shared/Projects/${name.replace(/[^\p{L}\p{N}._-]/gu, '-')}/Reference.md`);
    const [draft, setDraft] = useState(`# ${name}\n\n## Purpose\n\n## Useful links\n\n## Working notes\n`);
    const [editing, setEditing] = useState(false), [loaded, setLoaded] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [finding, setFinding] = useState(''), [notice, setNotice] = useState('');
    useEffect(() => {
        let active = true;
        api.channelReference(channel).then(async (r) => {
            if (!active)
                return;
            setLinked(r.path);
            if (r.path) {
                setPath(r.path);
                const p = await api.knowledgePage(r.path);
                if (active) {
                    setPage(p);
                    setDraft(p.body);
                }
            }
        }).catch(e => { if (active)
            setError(e.message); }).finally(() => { if (active)
            setLoaded(true); });
        return () => { active = false; };
    }, [channel]);
    useEffect(() => { let active = true; const timer = setTimeout(() => { api.knowledgePages({ space: 'all', q: finding, limit: '100' }).then(r => { if (active)
        setPages(r.pages); }).catch(e => { if (active)
        setError(e.message); }); }, 200); return () => { active = false; clearTimeout(timer); }; }, [finding]);
    async function link(target: string) {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await api.linkReference(channel, target);
            const p = await api.knowledgePage(target);
            setLinked(target);
            setPath(target);
            setPage(p);
            setDraft(p.body);
            setEditing(false);
            setNotice('Reference linked.');
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    async function save() {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            const p = await api.saveKnowledge({ path: page?.path || path, body: draft, base_version: page?.version || null, summary: `Update #${name} reference` });
            setPage(p);
            setPath(p.path);
            await api.linkReference(channel, p.path);
            setLinked(p.path);
            setEditing(false);
            setNotice('Reference saved.');
        }
        catch (e) {
            setError((e as Error).message + ' Your draft is still here.');
        }
        finally {
            setBusy(false);
        }
    }
    return <div className="channel-reference">
    <div className="channel-reference-heading"><div><h3>{page ? 'Reference' : `About #${name}`}</h3></div>{page && <div className="controls"><a className="linkish small" href={knowledgeHref(page.path)}>Open in wiki</a><button className="btn secondary small" onClick={() => setEditing(!editing)}>{editing ? 'Back to page' : 'Edit page'}</button></div>}</div>
    {!loaded && <p className="muted">Loading…</p>}
    {page && !editing ? <KnowledgeMarkdown body={page.body} current={page.path} paths={pages.map(p => p.path)}/> : loaded && <div className="settings-form" style={{ maxWidth: 'none' }}>
      {!page && <><label>Page path<input value={path} onChange={e => setPath(e.target.value)}/></label></>}
      <label>Reference<textarea aria-label="Reference" rows={12} value={draft} onChange={e => setDraft(e.target.value)}/></label>
      <button className="btn" disabled={busy || !draft.trim()} onClick={() => void save()}>{busy ? 'Saving…' : page ? 'Save changes' : 'Create'}</button>
    </div>}
    <details className="reference-linker"><summary>{linked ? 'Change page' : 'Link a page'}</summary>
      <label className="small">Find a wiki page<input type="search" value={finding} onChange={e => setFinding(e.target.value)} placeholder="Search…"/></label>
      <Picker value="" placeholder="Choose a page…" onChange={target => { if (!busy)
        void link(target); }} groups={[{ options: pages.map(p => ({ value: p.path, label: `${p.title} · ${p.owner_name || 'Shared'}`, sub: p.path })) }]}/>
      {linked && <button className="linkish small" disabled={busy} onClick={async () => { setBusy(true); try {
        await api.linkReference(channel, null);
        setLinked(null);
        setPage(null);
    }
    catch (e) {
        setError((e as Error).message);
    }
    finally {
        setBusy(false);
    } }}>Unlink</button>}
    </details>
    {notice && <p role="status" className="settings-success">{notice}</p>}
    {error && <p role="alert" className="chat-error">{error}</p>}
  </div>;
}
