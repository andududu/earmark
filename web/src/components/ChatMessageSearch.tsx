import AgentName from "./AgentName";
import { useEffect, useState } from "react";
import { api, fmtWhen, type LedgerMessage } from "../api";
import { messageSnippet } from "../chatTree";
import { messageHref } from "../homeRoute";
const SHOWN = 30;
export default function ChatMessageSearch({ query, onPick }: {
    query: string;
    onPick?: () => void;
}) {
    const q = query.trim();
    const [state, setState] = useState<{
        q: string;
        messages: LedgerMessage[];
        error: string;
    } | null>(null);
    useEffect(() => {
        if (q.length < 2) {
            setState(null);
            return;
        }
        let active = true;
        const timer = setTimeout(() => {
            api.ledgerMessages({ q, view: "conversation" }).then(messages => { if (active)
                setState({ q, messages, error: "" }); }, error => { if (active)
                setState({ q, messages: [], error: (error as Error).message }); });
        }, 250);
        return () => { active = false; clearTimeout(timer); };
    }, [q]);
    if (q.length < 2)
        return null;
    const done = state?.q === q, messages = done ? state.messages : [];
    return <section className="chat-message-search" aria-label="Messages found">
    <div className="chat-section-label">Messages</div>
    {!done && <p role="status" className="small muted">Searching…</p>}
    {done && state.error && <p role="alert" className="chat-error">{state.error}</p>}
    {done && !state.error && !messages.length && <p className="small muted">No messages match.</p>}
    {messages.slice(0, SHOWN).map(message => <a className="chat-message-result" key={message.id} href={messageHref(message.id)} onClick={onPick}>
      <small><AgentName name={message.display_name || message.from_handle} project={message.agent_project} agent={message.agent_external ? { external: message.agent_external } : undefined} decorated={!["human", "earmark"].includes(message.from_handle)}/> · {fmtWhen(message.ts)}</small>
      <span>{messageSnippet(message.body, q)}</span>
    </a>)}
    {messages.length > SHOWN && <p className="small muted">Showing the newest {SHOWN}.</p>}
  </section>;
}
