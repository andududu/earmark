import { useCallback, useEffect, useRef, useState } from 'react';
import { lastKnown } from '../liveRead';
import { runbookApi, RUNBOOK_KEY, type Runbook, type SwapGuide } from '../subscriptionApi';
import { knownRejection } from '../settingsApi';
import { copyText } from '../copy';
const PROVIDER: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
function CopyCommand({ command }: {
    command: string;
}) {
    const [copied, setCopied] = useState(false);
    return <span><code>{command}</code> <button className="linkish small" onClick={async () => setCopied(await copyText(command))}>{copied ? 'Copied' : 'Copy'}</button></span>;
}
function Guide({ guide }: {
    guide: SwapGuide;
}) {
    return <details className="settings-details">
    <summary>Swap {PROVIDER[guide.provider] ?? guide.provider} on {guide.machine}</summary>
    <ol className="small">{guide.steps.map((step, index) => <li key={index}>{step.text}{step.command && <><br /><CopyCommand command={step.command}/></>}</li>)}</ol>
  </details>;
}
export default function SubscriptionRunbook() {
    const [runbook, setRunbook] = useState<Runbook | null>(() => lastKnown<Runbook>(RUNBOOK_KEY) ?? null);
    const [error, setError] = useState('');
    const request = useRef(0);
    const load = useCallback(async () => {
        const version = ++request.current;
        try {
            const book = await runbookApi.runbook();
            if (version !== request.current)
                return;
            setRunbook(book);
            setError('');
        }
        catch (e) {
            if (version !== request.current)
                return;
            setError(knownRejection(e)?.message ?? 'The swap steps could not be read. The hub may be restarting.');
        }
    }, []);
    useEffect(() => { void load(); return () => { request.current += 1; }; }, [load]);
    return <div className="settings-runbook">
    {error && <p className="settings-error" role="alert">{error}</p>}
    <h4 className="settings-subheading">Swap a device to another account</h4>
    
    {runbook && <p className="settings-hint">Swaps are manual: run these steps on the device.</p>}
    {runbook?.guides.map(guide => <Guide key={`${guide.machine}:${guide.provider}`} guide={guide}/>)}
    <button className="btn secondary" onClick={() => void load()}>Refresh</button>
  </div>;
}
