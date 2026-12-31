import { messageHref } from "../homeRoute";
import { useEffect, useState } from 'react';
import { api, type LedgerMessage } from '../api';
import { copyText } from '../copy';
import Modal from './Modal';
import { knowledgeHref } from './KnowledgeMarkdown';
export { messageHref };
const EMOJI = ['👍', '❤️', '🎉', '👀', '🤔', '🙏'];
const AUTOMATED_REASON_TEXT = 'Typed in a way that looks like an agent, not you';
export function MessageActions({ message, onChanged, canReact = true }: {
    message: LedgerMessage;
    onChanged?: () => void;
    canReact?: boolean;
}) {
    const [reactions, setReactions] = useState(message.reactions || []), [open, setOpen] = useState(false), [copied, setCopied] = useState(false), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    useEffect(() => { setReactions(message.reactions || []); }, [message.reactions]);
    async function react(emoji: string) {
        if (busy)
            return;
        setBusy(true);
        setError('');
        try {
            const r = await api.react(message.id, emoji, !reactions.some(r => r.handle === 'human' && r.emoji === emoji));
            setReactions(r.reactions);
            setOpen(false);
            onChanged?.();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    const automated = message.owner_input?.possibly_automated;
    return <div className="chat-message-actions">
    {automated && <span className="chat-owner-automated" title={`${AUTOMATED_REASON_TEXT}${message.owner_input?.device ? ` (${message.owner_input.device})` : ''}`}>Possibly automated</span>}
    {[...new Set(reactions.map(r => r.emoji))].map(emoji => { const people = reactions.filter(r => r.emoji === emoji); return <button key={emoji} disabled={busy || !canReact} className={`chat-reaction ${people.some(r => r.handle === 'human') ? 'selected' : ''}`} title={people.map(r => r.display_name).join(', ')} aria-label={`${emoji}: ${people.map(r => r.display_name).join(', ')}`} aria-pressed={people.some(r => r.handle === 'human')} onClick={() => void react(emoji)}>{emoji} <span>{people.length}</span></button>; })}
    {canReact && <button className="linkish small" aria-expanded={open} aria-label={`React to message ${message.id}`} onClick={() => setOpen(!open)}>☺ React</button>}
    {open && <span className="chat-reaction-choices" role="group" aria-label="Choose a reaction">{EMOJI.map(emoji => <button disabled={busy} aria-label={`Add ${emoji}`} key={emoji} onClick={() => void react(emoji)}>{emoji}</button>)}</span>}
    <button className="linkish small" onClick={async () => setCopied(await copyText(new URL(messageHref(message.id), window.location.href).href))}>{copied ? 'Link copied' : 'Copy link'}</button>
    {error && <span role="alert" className="chat-error">{error}</span>}
  </div>;
}
export function ThreadControls({ id, onChanged }: {
    id: number;
    onChanged: () => void;
}) {
    const [state, setState] = useState('default'), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    useEffect(() => { let active = true; api.threadSubscription(id).then(r => { if (active)
        setState(r.state); }).catch(e => { if (active)
        setError(e.message); }); return () => { active = false; }; }, [id]);
    async function change(value: string) {
        setBusy(true);
        setError('');
        try {
            const r = await api.followThread(id, value);
            setState(r.state);
            onChanged();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    return <div className="chat-thread-controls"><div className="controls">
    <button className={`btn secondary small ${state === 'follow' ? 'active' : ''}`} disabled={busy} aria-pressed={state === 'follow'} onClick={() => void change(state === 'follow' ? 'default' : 'follow')}>{state === 'follow' ? 'Following' : 'Follow thread'}</button>
    <button className="linkish small" disabled={busy} aria-pressed={state === 'mute'} onClick={() => void change(state === 'mute' ? 'default' : 'mute')}>{state === 'mute' ? 'Unmute thread' : 'Mute thread'}</button>
  </div>{state === 'mute' && <p className="cap">Muted. Mentions still reach you.</p>}{error && <p role="alert" className="chat-error">{error}</p>}</div>;
}
export function SaveThreadNote({ message, onClose }: {
    message: LedgerMessage;
    onClose: () => void;
}) {
    const [path, setPath] = useState(`Shared/Operations/Notes/Thread-${message.root_id || message.id}.md`);
    const [body, setBody] = useState(`# Conversation note\n\n${message.body}\n\nSource: [${message.display_name || message.from_handle}, ${new Date(message.ts).toISOString().slice(0, 10)}](${new URL(messageHref(message.id), window.location.href).href})\n`);
    const [error, setError] = useState(''), [saved, setSaved] = useState(''), [busy, setBusy] = useState(false);
    return <Modal title="Save to wiki" onClose={onClose}><div className="settings-form" style={{ maxWidth: 'none' }}>
    {saved ? <p role="status">Saved. <a href={knowledgeHref(saved)} onClick={onClose}>Open →</a></p> : <>
      <label>Page path<input value={path} onChange={e => setPath(e.target.value)}/></label>
      <label>Note<textarea aria-label="Note" rows={10} value={body} onChange={e => setBody(e.target.value)}/></label>
      <button className="btn" disabled={busy || !path || !body.trim()} onClick={async () => { setBusy(true); setError(''); try {
            const r = await api.saveKnowledge({ path, body, base_version: null, summary: `Note from message #${message.id}` });
            setSaved(r.path);
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        } }}>{busy ? 'Saving…' : 'Save'}</button>
    </>}{error && <p role="alert" className="chat-error">{error}</p>}
  </div></Modal>;
}
