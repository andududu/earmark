import { useState } from "react";
import { fmtWhen } from "../api";
import { errorText, opsApi, type HarnessFallback } from "../opsApi";
import { requesterLabel } from "../opsText";
const localTime = (value: string) => {
    const date = new Date(value);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
export default function HarnessFallbackControl({ machine, state, csrf, onSaved }: {
    machine: string;
    state: HarnessFallback;
    csrf: string;
    onSaved: () => Promise<void>;
}) {
    const [enabled, setEnabled] = useState(state.active);
    const [until, setUntil] = useState(state.active && state.until ? localTime(state.until) : "");
    const [reason, setReason] = useState(state.reason), [busy, setBusy] = useState(false), [error, setError] = useState("");
    return <form className="settings-form" onSubmit={async (e) => {
            e.preventDefault();
            if (busy)
                return;
            setBusy(true);
            setError("");
            try {
                await opsApi.setHarnessFallback(machine, { enabled, until: until ? new Date(until).toISOString() : null, reason }, csrf);
                await onSaved();
            }
            catch (e) {
                setError(errorText(e));
            }
            finally {
                setBusy(false);
            }
        }}>
    <h4>Harness fallback</h4>
    <label className="ops-switch"><input type="checkbox" checked={enabled} disabled={!csrf || busy} onChange={e => setEnabled(e.target.checked)}/>{enabled ? "On" : "Off"}</label>
    {state.set_by && <span className="small muted" title={state.since ?? undefined}>Set by {requesterLabel(state.set_by).replace(/^(by |from )/, "")} · {fmtWhen(state.since)}</span>}
    <label>Until (optional)<input type="datetime-local" value={until} disabled={!csrf || busy} onChange={e => setUntil(e.target.value)}/></label>
    <label>Reason<input value={reason} maxLength={500} disabled={!csrf || busy} onChange={e => setReason(e.target.value)}/></label>
    {error && <p role="alert" className="settings-error">{error}</p>}
    <div className="ops-actions"><button className="btn secondary small" disabled={!csrf || busy}>{busy ? "Saving…" : "Save fallback"}</button></div>
  </form>;
}
