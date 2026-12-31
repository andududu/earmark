import { useEffect, useState, useRef } from 'react';
import { ownerRequest } from '../settingsApi';
const API = '/api/v1/ledger/agent-removal/';
export const PENDING_REMOVAL = 'earmark.agent-removal.pending';
export function saveRemovalRequest(id: string) { sessionStorage.setItem(PENDING_REMOVAL, id); window.dispatchEvent(new Event('earmark-removal-change')); }
export function finishRemovalRequest(id: string, keepReceipt = false) {
    if (!keepReceipt && sessionStorage.getItem(PENDING_REMOVAL) === id)
        sessionStorage.removeItem(PENDING_REMOVAL);
    window.dispatchEvent(new Event('earmark-removal-change'));
}
type Job = {
    id: string;
    handle?: string;
    state: string;
    reason?: string;
};
type Place = {
    name: string;
    count: number | null;
    reason?: string;
};
type Receipt = {
    receipt_id?: string;
    state?: string;
    complete?: boolean;
    removed?: Place[];
    left?: Place[];
    reason?: string;
    csrf_token?: string;
};
export default function OpenAgentRemovals() {
    const [jobs, setJobs] = useState<Job[]>([]), [saved, setSaved] = useState<string | null>(null), [csrf, setCsrf] = useState(''), [receipt, setReceipt] = useState<Receipt | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    const readGeneration = useRef(0);
    useEffect(() => {
        let live = true;
        const load = async () => {
            const mine = ++readGeneration.current;
            const id = sessionStorage.getItem(PENDING_REMOVAL);
            try {
                const result = await ownerRequest<{
                    jobs: Job[];
                    csrf_token: string;
                }>('open', 'GET', undefined, undefined, API);
                if (!live || mine !== readGeneration.current || sessionStorage.getItem(PENDING_REMOVAL) !== id)
                    return;
                setJobs(result.jobs);
                setCsrf(result.csrf_token);
                setSaved(id);
                if (id) {
                    try {
                        const r = await ownerRequest<Receipt>(id, 'GET', undefined, undefined, API);
                        if (!live || mine !== readGeneration.current || sessionStorage.getItem(PENDING_REMOVAL) !== id)
                            return;
                        setReceipt(r);
                        if (r.state === 'cancelled')
                            finishRemovalRequest(id);
                    }
                    catch { }
                }
            }
            catch { }
        };
        void load();
        const timer = setInterval(() => void load(), 10000);
        window.addEventListener('earmark-removal-change', load);
        return () => { live = false; clearInterval(timer); window.removeEventListener('earmark-removal-change', load); };
    }, []);
    const resume = async (id: string) => {
        saveRemovalRequest(id);
        setBusy(true);
        setError('');
        try {
            const r = await ownerRequest<Receipt>(id + '/resume', 'POST', {}, csrf, API);
            setReceipt(r);
            if (r.complete) {
                finishRemovalRequest(id, true);
                setJobs(old => old.filter(j => j.id !== id));
                setSaved(null);
            }
        }
        catch (e) {
            setError(e instanceof Error ? e.message : 'The saved removal is paused.');
        }
        finally {
            setBusy(false);
        }
    };
    if (!jobs.length && !saved && !receipt)
        return null;
    const entries = jobs.length ? jobs : !receipt?.complete && saved ? [{ id: saved, state: 'waiting' }] : [];
    return <section className="card" aria-label="Saved agent removals"><h2>Saved agent removals</h2><p>Interrupted removals continue when the hub and device can verify that the session is closed. This entry stays available after its profile disappears.</p>{entries.map(j => <div key={j.id}><p>{j.handle ? 'Removal of ' + j.handle : 'Saved removal'}: {j.state === 'waiting' ? 'checking for the saved request' : j.state}.{j.reason && ' ' + j.reason}</p><button type="button" className="btn secondary" disabled={busy} onClick={() => void resume(j.id)}>Resume saved removal</button></div>)}{error && <p role="alert">{error}</p>}{receipt?.complete && <><p role="status">Hub removal is complete.</p><h3>Removed</h3><ul>{receipt.removed?.filter(p => p.count !== 0).map((p, i) => <li key={i}>{p.name}: {p.count ?? 'not counted'}</li>)}</ul><h3>What remains</h3><ul>{receipt.left?.map((p, i) => <li key={i}>{p.name}{p.count === null ? '' : ': ' + p.count}. {p.reason}</li>)}</ul><button type="button" className="btn secondary" onClick={() => {
                if (receipt.receipt_id)
                    finishRemovalRequest(receipt.receipt_id);
                else if (saved)
                    finishRemovalRequest(saved);
                setSaved(null);
                setReceipt(null);
            }}>Dismiss receipt</button></>}{receipt?.state === 'cancelled' && <p role="status">{receipt.reason}</p>}</section>;
}
