import AgentName from "./AgentName";
import { useEffect, useState } from 'react';
import { api, type KnowledgeSummary, type LedgerMessage, type KnowledgeSpace } from '../api';
import Modal from './Modal';
import Picker from './Picker';
import { knowledgeHref } from './KnowledgeMarkdown';
import { messageHref } from './ChatExtras';
export default function WorkspaceSearch({ onClose }: {
    onClose: () => void;
}) {
    const [q, setQ] = useState(''), [scope, setScope] = useState('both'), [space, setSpace] = useState('shared'), [spaces, setSpaces] = useState<KnowledgeSpace[]>([]);
    const [messages, setMessages] = useState<LedgerMessage[]>([]), [pages, setPages] = useState<KnowledgeSummary[]>([]), [error, setError] = useState(''), [busy, setBusy] = useState(false), [more, setMore] = useState(false);
    useEffect(() => { api.knowledgeSpaces().then(setSpaces).catch(e => setError(e.message)); }, []);
    useEffect(() => {
        let active = true;
        const timer = setTimeout(async () => {
            if (!q.trim()) {
                setMessages([]);
                setPages([]);
                setMore(false);
                setBusy(false);
                setError('');
                return;
            }
            setBusy(true);
            setError('');
            setMessages([]);
            setPages([]);
            try {
                const filtered = /(?:^|\s)(from|in|before|after):/i.test(q);
                const [m, p] = await Promise.all([scope !== 'knowledge' ? api.ledgerMessages({ q }) : Promise.resolve([]), scope !== 'messages' && !filtered ? api.knowledgePages({ q, space, limit: '50' }) : Promise.resolve({ pages: [], more: false })]);
                if (active) {
                    setMessages(m);
                    setPages(p.pages);
                    setMore(m.length === 100 || p.more);
                }
            }
            catch (e) {
                if (active)
                    setError((e as Error).message);
            }
            finally {
                if (active)
                    setBusy(false);
            }
        }, 250);
        return () => { active = false; clearTimeout(timer); };
    }, [q, scope, space]);
    return <Modal title="Search" onClose={onClose}><div className="workspace-search">
    <input autoFocus aria-label="Search messages and knowledge" type="search" placeholder="Search messages and wiki…" value={q} onChange={e => setQ(e.target.value)}/>
    <div className="controls">{[['both', 'All'], ['messages', 'Messages'], ['knowledge', 'Wiki']].map(([value, label]) => <button className={`tab ${scope === value ? 'active' : ''}`} key={value} onClick={() => setScope(value)}>{label}</button>)}</div>
    {scope !== 'messages' && <Picker ariaLabel="Space" value={space} onChange={setSpace} groups={[{ options: [...spaces.map(s => ({ value: s.id, label: s.name })), { value: 'all', label: 'All spaces' }] }]}/>}
    <p className="cap">Filters: <code>from:example-agent in:earmark after:2000-01-01</code> (UTC)</p>
    {busy && <p role="status" className="muted">Searching…</p>}{error && <p role="alert" className="chat-error">{error}</p>}
    {messages.map(m => <a className="workspace-result" key={`m:${m.id}`} href={messageHref(m.id)} onClick={onClose}><span className="cap">Message · <AgentName name={m.display_name || m.from_handle} project={m.agent_project} agent={m.agent_external ? { external: m.agent_external } : undefined} decorated={!["human", "earmark"].includes(m.from_handle)}/> · {m.to_addr === 'all' ? '#general' : m.to_addr}</span><p>{m.body.slice(0, 260)}</p><small>{new Date(m.ts).toLocaleString()}</small></a>)}
    {pages.map(p => <a className="workspace-result" key={p.path} href={knowledgeHref(p.path)} onClick={onClose}><span className="cap">Wiki · {p.owner_name || 'Shared'}</span><b>{p.title}</b><p>{p.excerpt}</p><small>{p.path}</small></a>)}
    {q && !busy && !error && !messages.length && !pages.length && <p className="muted">No matches.</p>}
    {more && <p className="cap">Showing the first matches.</p>}
  </div></Modal>;
}
