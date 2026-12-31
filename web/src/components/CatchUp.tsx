import AgentName from "./AgentName";
import { useEffect, useState } from 'react';
import { api, fmtWhen, type CatchUpThread, type LedgerMessage } from '../api';
export default function CatchUp({ channel, peer, after, read, onOpen, active = true }: {
    channel: string;
    peer: string | null;
    after: number;
    read: Record<string, number>;
    onOpen: (m: LedgerMessage) => void;
    active?: boolean;
}) {
    const [threads, setThreads] = useState<CatchUpThread[]>([]), [error, setError] = useState(''), [loaded, setLoaded] = useState(false), [more, setMore] = useState(false);
    useEffect(() => {
        if (!active)
            return;
        let stopped = false, pending = false;
        const load = async () => {
            if (pending)
                return;
            pending = true;
            try {
                const r = await api.catchUp({ ...(peer ? { peer } : { to: channel }), after: String(after) });
                if (!stopped) {
                    setThreads(r.threads);
                    setMore(r.more);
                    setError('');
                    setLoaded(true);
                }
            }
            catch (e) {
                if (!stopped)
                    setError((e as Error).message);
            }
            finally {
                pending = false;
            }
        };
        void load();
        const timer = setInterval(load, 10000);
        return () => { stopped = true; clearInterval(timer); };
    }, [channel, peer, after, active]);
    const visible = threads.filter(t => t.questions.length || t.latest.id > Math.max(after, read[`thread:${t.root.id}`] || 0));
    return <div className="chat-catchup">
    {error && <p role="alert" className="chat-error">{error}</p>}
    {visible.map(t => <article className="catchup-thread" key={t.root.id}>
      <div className="chat-byline"><b><AgentName name={t.root.display_name || t.root.from_handle} project={t.root.agent_project} agent={t.root.agent_external ? { external: t.root.agent_external } : undefined} decorated={!["human", "earmark"].includes(t.root.from_handle)}/></b><time className="small muted">{fmtWhen(t.latest.ts)}</time>{t.mentioned && <span className="chat-mention-badge">Mentioned you</span>}</div>
      <button className="catchup-open" onClick={() => onOpen(t.root)}>{t.root.body.slice(0, 220)}</button>
      {t.latest.id !== t.root.id && <p className="catchup-latest"><b><AgentName name={t.latest.display_name || t.latest.from_handle} project={t.latest.agent_project} agent={t.latest.agent_external ? { external: t.latest.agent_external } : undefined} decorated={!["human", "earmark"].includes(t.latest.from_handle)}/>:</b> {t.latest.body.slice(0, 220)}</p>}
      {t.questions.map(m => <button className="catchup-question" key={m.id} onClick={() => onOpen(m)}><span>Unanswered · <AgentName name={m.display_name || m.from_handle} project={m.agent_project} agent={m.agent_external ? { external: m.agent_external } : undefined} decorated={!["human", "earmark"].includes(m.from_handle)}/></span>{m.body.slice(0, 180)}</button>)}
      <button className="linkish small" onClick={() => onOpen(t.root)}>Open thread · {t.replies} {t.replies === 1 ? 'reply' : 'replies'}</button>
    </article>)}
    {!visible.length && <div className="chat-empty"><b>{loaded ? 'All caught up' : 'Loading…'}</b></div>}
    {more && <p className="cap">Showing 100.</p>}
  </div>;
}
