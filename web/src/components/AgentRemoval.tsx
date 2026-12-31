import { saveRemovalRequest, finishRemovalRequest } from './OpenAgentRemovals';
import AgentWikiRemoval from './AgentWikiRemoval';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LedgerAgent } from '../api';
import { ownerRequest, knownRejection } from '../settingsApi';
import './AgentRemoval.css';
type Place = {
    name: string;
    count: number | null;
    action: 'remove' | 'keep' | 'blocked';
    reason?: string;
};
type Preview = {
    target: {
        handle: string;
        uuid: string;
        machine: string;
    };
    places: Place[];
    blockers: string[];
    conversations: {
        id: number;
        from: string;
        to: string;
    }[];
    preview_token: string;
    csrf_token: string;
};
type Receipt = {
    complete?: boolean;
    state?: string;
    removed?: Place[];
    left?: Place[];
    receipt_id?: string;
    csrf_token?: string;
};
const API = '/api/v1/ledger/agent-removal/';
export default function AgentRemoval({ agent }: {
    agent: LedgerAgent;
}) {
    const [checkingClosure, setCheckingClosure] = useState(false);
    const [open, setOpen] = useState(false), [preview, setPreview] = useState<Preview | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirmed, setConfirmed] = useState(false), [receipt, setReceipt] = useState<Receipt | null>(null), [job, setJob] = useState<string | null>(null);
    const [wikiBusy, setWikiBusy] = useState(false), [wikiResult, setWikiResult] = useState('');
    const generation = useRef(0), requestId = useRef(''), closeButton = useRef<HTMLButtonElement>(null), button = useRef<HTMLButtonElement>(null);
    useEffect(() => { generation.current++; setOpen(false); setPreview(null); setReceipt(null); setJob(null); setError(''); }, [agent.handle]);
    useEffect(() => {
        if (!open)
            return;
        closeButton.current?.focus();
        const key = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !busy && !wikiBusy) {
                setOpen(false);
                button.current?.focus();
            }
            if (event.key === 'Tab') {
                const root = closeButton.current?.closest('[role=dialog]');
                const nodes = Array.from(root?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),a[href]') ?? []);
                const first = nodes[0], last = nodes.at(-1);
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last?.focus();
                }
                else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first?.focus();
                }
            }
        };
        document.addEventListener('keydown', key);
        return () => document.removeEventListener('keydown', key);
    }, [open, busy, wikiBusy]);
    const load = async (keepWikiResult = false) => {
        if (!keepWikiResult)
            setWikiResult('');
        const mine = ++generation.current;
        setOpen(true);
        setBusy(true);
        setError('');
        setPreview(null);
        setConfirmed(false);
        setReceipt(null);
        setJob(null);
        requestId.current = crypto.randomUUID();
        try {
            const p = await ownerRequest<Preview>('preview/' + encodeURIComponent(agent.handle), 'GET', undefined, undefined, API);
            if (generation.current === mine)
                setPreview(p);
        }
        catch (e) {
            if (generation.current === mine)
                setError(e instanceof Error ? e.message : 'Could not preview removal.');
        }
        finally {
            if (generation.current === mine)
                setBusy(false);
        }
    };
    const checkClosure = async () => {
        if (!preview)
            return;
        setBusy(true);
        setError('');
        try {
            await ownerRequest('closure/' + encodeURIComponent(agent.handle), 'POST', {}, preview.csrf_token, API);
            setCheckingClosure(true);
        }
        catch (e) {
            setError(e instanceof Error ? e.message : 'Could not request device reports.');
        }
        finally {
            setBusy(false);
        }
    };
    const resume = async (id: string, csrf: string) => {
        setBusy(true);
        setError('');
        try {
            const result = await ownerRequest<Receipt>(id + '/resume', 'POST', {}, csrf, API);
            setReceipt(result);
            if (result.complete)
                finishRemovalRequest(id, true);
        }
        catch (e) {
            setError((e instanceof Error ? e.message : 'Removal was not confirmed.') + ' The saved removal can be resumed below.');
        }
        finally {
            setBusy(false);
        }
    };
    const remove = async () => {
        if (!preview || !confirmed || busy || wikiBusy)
            return;
        setBusy(true);
        setError('');
        saveRemovalRequest(requestId.current);
        try {
            const r = await ownerRequest<{
                removal_id: string;
            }>('remove', 'POST', { handle: preview.target.handle, confirm_session: preview.target.uuid, preview_token: preview.preview_token, request_id: requestId.current }, preview.csrf_token, API);
            setJob(r.removal_id);
            saveRemovalRequest(r.removal_id);
            await resume(r.removal_id, preview.csrf_token);
        }
        catch (e) {
            if (knownRejection(e))
                finishRemovalRequest(requestId.current);
            setError((e instanceof Error ? e.message : 'Removal was not confirmed.') + ' Retry uses the same saved request.');
        }
        finally {
            setBusy(false);
        }
    };
    if (agent.external || agent.incognito || ['human', 'earmark'].includes(agent.handle))
        return null;
    return <><button ref={button} type="button" className="linkish small" onClick={() => void load()}>Remove agent…</button>{open && createPortal(<div className="agent-removal-backdrop"><section className="agent-removal-panel" role="dialog" aria-modal="true" aria-labelledby="agent-removal-title"><header><h2 id="agent-removal-title">Remove {agent.display_name ?? agent.handle}</h2><button ref={closeButton} type="button" className="btn secondary small" disabled={busy || wikiBusy} onClick={() => { setOpen(false); button.current?.focus(); }}>Close</button></header>
 {busy && <p role="status">{job ? 'Removing saved records…' : 'Checking saved records…'}</p>}{wikiResult && <p role="status">{wikiResult}</p>}{error && <p role="alert" className="chat-error">{error}</p>}
 {receipt?.complete ? <><p role="status">Hub removal is complete.</p><h3>Removed</h3><ul>{receipt.removed?.filter(p => p.count !== 0).map((p, i) => <li key={i}>{p.name}: {p.count ?? 'not counted'}</li>)}</ul><h3>What remains</h3><ul>{receipt.left?.map((p, i) => <li key={i}>{p.name}{p.count === null ? '' : `: ${p.count}`}. {p.reason}</li>)}</ul></> : preview && <><p>This preview has changed nothing. The agent must be closed before removal. The native conversation on its device needs a separate confirmation.</p><dl>{preview.places.map((p, i) => <div key={i}><dt>{p.name}</dt><dd>{p.count === null ? 'Not verified' : p.count} · {p.action === 'remove' ? 'Remove' : p.action === 'keep' ? 'Keep' : 'Blocked'}{p.reason && <p>{p.reason}</p>}</dd></div>)}</dl>
 {preview.blockers.length > 0 && <><h3>Removal is blocked</h3><p>For a closed session, request a device closure check, wait for fresh reports, then refresh this preview.</p><button type="button" className="btn secondary" disabled={busy} onClick={() => void checkClosure()}>Check device closure</button>{checkingClosure && <p role="status">Waiting for fresh device reports. Refresh the preview shortly.</p>}<button type="button" className="btn secondary" disabled={busy} onClick={() => void load()}>Refresh preview</button><ul>{preview.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul></>}
 {preview.conversations.length > 0 && <><h3>Conversations that depend on these messages</h3><ul>{preview.conversations.map(c => <li key={c.id}><a href={`#messages?message=${c.id}`}>{c.from} → {c.to}</a></li>)}</ul></>}
 {!job && preview.blockers.length === 0 && <AgentWikiRemoval handle={agent.handle} disabled={busy} onBusyChange={setWikiBusy} onRemoved={count => { setWikiResult(`Removed ${count} current wiki pages. All previous versions remain.`); void load(true); }}/>}{!job && preview.blockers.length === 0 && <><label><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={busy || wikiBusy}/> Remove this agent’s hub records, with the listed limits.</label><p className="small muted">Exact session on {preview.target.machine}: {preview.target.uuid}</p><button type="button" className="btn" disabled={!confirmed || busy || wikiBusy} onClick={() => void remove()}>Remove hub records</button></>}
 {job && error && <button type="button" className="btn secondary" disabled={busy} onClick={() => void load()}>Read a fresh preview</button>}{job && <button type="button" className="btn" disabled={busy} onClick={() => void resume(job, preview.csrf_token)}>Resume saved removal</button>}
 </>}
 </section></div>, document.body)}</>;
}
