import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon';
import { ownerRequest } from '../settingsApi';
import { PENDING_REMOVAL } from './OpenAgentRemovals';
import './AgentRemoval.css';
const localItem = (key: string) => {
    const raw = sessionStorage.getItem(key);
    if (!raw)
        return false;
    try {
        const value = JSON.parse(raw);
        return Array.isArray(value) ? value.length > 0 : !!value;
    }
    catch {
        return true;
    }
};
export default function SavedRemovalDialog({ children, extraStorageKey, extraOpenPath, extraChangeEvent }: {
    children: ReactNode;
    extraStorageKey?: string;
    extraOpenPath?: string;
    extraChangeEvent?: string;
}) {
    const [open, setOpen] = useState(false), [local, setLocal] = useState(() => localItem(PENDING_REMOVAL) || !!extraStorageKey && localItem(extraStorageKey)), [remote, setRemote] = useState(false), button = useRef<HTMLButtonElement>(null), close = useRef<HTMLButtonElement>(null);
    const available = local || remote;
    const returnFocus = () => { const target = available ? button.current : document.querySelector<HTMLButtonElement>('button[aria-label="Settings"]'); target?.focus(); };
    const dismiss = () => { setOpen(false); returnFocus(); };
    useEffect(() => {
        let live = true, generation = 0;
        const load = async () => {
            const mine = ++generation;
            setLocal(localItem(PENDING_REMOVAL) || !!extraStorageKey && localItem(extraStorageKey));
            const results = await Promise.allSettled([ownerRequest<{
                    jobs: unknown[];
                }>('open', 'GET', undefined, undefined, '/api/v1/ledger/agent-removal/'), ...(extraOpenPath ? [ownerRequest<{
                        jobs: unknown[];
                    }>('open', 'GET', undefined, undefined, extraOpenPath)] : [])]);
            if (!live || mine !== generation)
                return;
            const reads = results.filter(r => r.status === 'fulfilled');
            if (reads.length)
                setRemote(results.some(r => r.status === 'fulfilled' && Array.isArray(r.value.jobs) && r.value.jobs.length > 0));
        };
        void load();
        const timer = setInterval(() => void load(), 30000);
        window.addEventListener('earmark-removal-change', load);
        window.addEventListener('storage', load);
        if (extraChangeEvent)
            window.addEventListener(extraChangeEvent, load);
        return () => {
            live = false;
            clearInterval(timer);
            window.removeEventListener('earmark-removal-change', load);
            window.removeEventListener('storage', load);
            if (extraChangeEvent)
                window.removeEventListener(extraChangeEvent, load);
        };
    }, [extraStorageKey, extraOpenPath, extraChangeEvent]);
    useEffect(() => {
        if (open && !available) {
            setOpen(false);
            document.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')?.focus();
        }
    }, [open, available]);
    useEffect(() => {
        if (!open)
            return;
        close.current?.focus();
        const key = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                setOpen(false);
                returnFocus();
            }
            if (event.key === 'Tab') {
                const nodes = Array.from(close.current?.closest('[role=dialog]')?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),a[href]') ?? []), first = nodes[0], last = nodes.at(-1);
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
    }, [open, available]);
    if (!available && !open)
        return null;
    return <><button ref={button} type="button" className="owner-tools-button" title="Saved removals" aria-label="Saved removals" onClick={() => setOpen(true)}><Icon name="clock"/></button>{open && createPortal(<div className="agent-removal-backdrop"><section className="agent-removal-panel" role="dialog" aria-modal="true" aria-labelledby="saved-removal-title"><header><h2 id="saved-removal-title">Saved removals</h2><button ref={close} type="button" className="btn secondary small" onClick={dismiss}>Close</button></header><p>Saved requests and receipts appear here. Closing this window keeps them; dismiss a receipt when you are done with it.</p>{children}</section></div>, document.body)}</>;
}
