import AgentName from "./AgentName";
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon';
import { api, type LedgerAgent } from '../api';
import Picker from './Picker';
import { useInputTracker } from '../inputProvenance';
import DictationBar, { DictationButton } from './DictationBar';
import { useDictation } from '../useDictation';
import { lengthNote, MESSAGE_MAX, STATUS_MAX } from '../messageLimit';
export function mentionHandles(body: string, people: LedgerAgent[]) {
    const handles = new Set(people.map(p => p.handle));
    const plain = body.replace(/```[\s\S]*?```|`[^`]*`/g, '');
    return [...new Set([...plain.matchAll(/(?:^|\s)@([a-z0-9][a-z0-9._-]{0,39})(?=$|[\s,!?;:])/g)].map(m => m[1]).filter(h => handles.has(h)))];
}
export default function ChatComposer({ to, label, replyTo, onSent, agents }: {
    to: string;
    label: string;
    replyTo?: number;
    onSent: () => void;
    agents: LedgerAgent[];
}) {
    const [body, setBodyState] = useState(''), [type, setType] = useState('message'), [busy, setBusy] = useState(false), [error, setError] = useState(''), [note, setNote] = useState('');
    const [options, setOptions] = useState(false);
    const [cursor, setCursor] = useState(0), [hidden, setHidden] = useState(false), [highlight, setHighlight] = useState(0);
    const input = useRef<HTMLTextAreaElement>(null), sending = useRef(false), listId = useId();
    const pendingSelection = useRef<number | null>(null);
    const revision = useRef(0);
    function setBody(text: string) { revision.current++; setBodyState(text); }
    const tracker = useInputTracker(input);
    const dictation = useDictation({ value: body, tracker, onError: setError, onNotice: setNote, maxLength: type === 'status' ? STATUS_MAX : MESSAGE_MAX,
        onChange: text => { setBody(text); setCursor(text.length); setHidden(true); } });
    useLayoutEffect(() => { if (pendingSelection.current !== null) {
        input.current?.focus();
        input.current?.setSelectionRange(pendingSelection.current, pendingSelection.current);
        pendingSelection.current = null;
    } }, [body]);
    const max = type === 'status' ? STATUS_MAX : MESSAGE_MAX, length = body.trim().length, over = length > max, count = lengthNote(length, max);
    const people = to === 'all' || /^(project|channel|machine):/.test(to) ? agents : agents.filter(a => a.handle === to);
    const match = body.slice(0, cursor).match(/(?:^|\s)@([^\s@]*)$/);
    const suggestions = !hidden && match ? people.filter(a => `${a.display_name || ''} ${a.handle}`.toLowerCase().includes(match[1].toLowerCase())).slice(0, 6) : [];
    const selected = mentionHandles(body, people), rect = input.current?.getBoundingClientRect();
    function choose(a: LedgerAgent) {
        if (!match)
            return;
        const prefix = body.slice(0, cursor - match[1].length - 1), text = `${prefix}@${a.handle} `;
        pendingSelection.current = text.length;
        tracker.app(a.handle.length + 2);
        setBody(text + body.slice(cursor));
        setCursor(text.length);
        setHidden(true);
    }
    function sendDraft() {
        const heard = dictation.finish();
        if (heard === 'busy')
            return;
        if (heard === null) {
            void send(body);
            return;
        }
        void heard.then(final => { if (final !== null)
            void send(final); });
    }
    async function send(draft: string) {
        if (!draft.trim() || draft.trim().length > max || sending.current)
            return;
        const sentRevision = revision.current;
        sending.current = true;
        setBusy(true);
        setError('');
        setNote('');
        try {
            const heard = dictation.evidence(draft, draft.trim());
            await api.ledgerSend({ from: 'human', to, body: draft.trim(), reply_to: replyTo, mentions: selected, input: tracker.summary(), ...(heard ? { dictation: heard } : {}),
                kind: replyTo ? 'answer' : type === 'question' ? 'question' : 'note', topic: ['status', 'ownership', 'overlap'].includes(type) ? type : 'message' });
            if (revision.current === sentRevision) {
                setBody('');
                setCursor(0);
                setHidden(true);
                tracker.reset();
            }
            onSent();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            sending.current = false;
            setBusy(false);
        }
    }
    return <div className={`chat-composer ${options ? "chat-composer-expanded" : ""}`}>
    {dictation.control.state !== 'idle' && <DictationBar state={dictation.control.state} level={dictation.control.level} onStop={dictation.control.onToggle} onCancel={dictation.control.onCancel}/>}
    <textarea ref={input} aria-label={replyTo ? 'Reply in thread' : `Message ${label}`} placeholder={replyTo ? 'Reply in this thread…' : `Message ${label}…`} aria-controls={suggestions.length ? listId : undefined} aria-expanded={!!suggestions.length} aria-autocomplete="list" aria-activedescendant={suggestions.length ? `${listId}-${highlight}` : undefined} value={body} onChange={e => { dictation.halt(); setBody(e.target.value); setCursor(e.target.selectionStart); setHidden(false); setHighlight(0); }} onSelect={e => setCursor(e.currentTarget.selectionStart)} onBlur={() => setHidden(true)} rows={3} aria-invalid={over || undefined} onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                sendDraft();
                return;
            }
            if (!suggestions.length)
                return;
            if (e.key === 'Escape') {
                e.preventDefault();
                setHidden(true);
            }
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlight((highlight + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
            }
            else if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                choose(suggestions[highlight] || suggestions[0]);
            }
        }}/>
    {!!suggestions.length && rect && createPortal(<div id={listId} role="listbox" aria-label="Mention an agent" className="chat-mention-menu" style={{ position: 'fixed', zIndex: 2000, left: rect.left, width: Math.min(rect.width, 360), top: Math.max(8, Math.min(rect.top - suggestions.length * 49 - 12, window.innerHeight - suggestions.length * 49 - 12)) }}>
      {suggestions.map((a, i) => <button id={`${listId}-${i}`} role="option" aria-selected={i === highlight} key={a.handle} className={i === highlight ? 'active' : ''} onMouseDown={e => e.preventDefault()} onClick={() => choose(a)}><b><AgentName name={a.display_name || a.handle} agent={a}/></b><span>@{a.handle}</span></button>)}
    </div>, document.body)}
    {!!selected.length && <p className="chat-mention-summary small">Mentioning {selected.map(h => people.find(a => a.handle === h)?.display_name || h).join(', ')}</p>}
    <div className="chat-composer-actions">
      {!replyTo && <button className="chat-composer-options" aria-label="Message options" aria-expanded={options} onClick={() => setOptions(!options)}><Icon name="sliders" size={14}/></button>}
      {!replyTo && <Picker ariaLabel="Message type" variant="pill" value={type} onChange={setType} groups={[{ options: [{ value: "message", label: "Message" }, { value: "question", label: "Question" }, { value: "ownership", label: "Ownership" }, { value: "overlap", label: "Overlap" }, { value: "status", label: "Current status" }] }]}/>}
      <span className="muted small">⌘↵ to send</span><DictationButton control={dictation.control} className="chat-composer-mic"/><button className="btn" disabled={busy || !body.trim() || over} onClick={sendDraft}>{busy ? 'Sending…' : 'Send'}</button>
    </div>{count && <p className={`small chat-composer-count${over ? " over" : ""}`} aria-live="polite">{count}</p>}{error && <p className="chat-error" role="alert">{error}</p>}{note && !error && <p className="small chat-composer-note" role="status">{note}</p>}
  </div>;
}
