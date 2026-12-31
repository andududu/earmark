import { useEffect, useState } from "react";
import { errorText } from "../opsApi";
import { ownerRequest } from "../settingsApi";
import { Dropdown } from "./Dropdown";
type Engine = {
    harness: string;
    model: string | null;
    reasoning_effort: string | null;
};
type CatalogEntry = {
    harness: string;
    model: string;
    label: string;
    efforts: string[];
    default_effort: string | null;
};
type MoveView = {
    id: string;
    state: string;
    trigger: string;
    reason: string | null;
    waiting_on: string | null;
    error: string | null;
    from: Engine;
    to: Engine;
    log: {
        at: number;
        step: string;
        detail: string;
    }[];
    created_at: number;
    ended_at: number | null;
};
type MoveStatus = {
    current: Engine & {
        machine: string;
        enabled: boolean;
    };
    open: MoveView | null;
    recent: MoveView[];
    catalog: CatalogEntry[];
    auto: {
        primary: Engine;
        reset_at: number | null;
    } | null;
    csrf_token: string | null;
};
const BASE = "/api/v1/ledger/resident/";
const ENGINE: Record<string, string> = { codex: "Codex", "claude-code": "Claude", antigravity: "Antigravity" };
const STEP: Record<string, string> = { launching: "Starting the new session", preparing: "Registering it for the handover",
    awaiting_ack: "Waiting for it to read the handover", fenced: "Handing over", awaiting_adopt: "Waiting for it to take over",
    done: "Moved", failed: "Failed", aborted: "Aborted" };
const engineText = (e: Engine) => `${ENGINE[e.harness] ?? e.harness} ${e.model ?? ""}${e.reasoning_effort ? ` · ${e.reasoning_effort}` : ""}`.trim();
const valid = (d: any): d is MoveStatus => d && typeof d === "object" && d.current && Array.isArray(d.catalog) && Array.isArray(d.recent);
export default function MoveResident({ visible }: {
    visible: boolean;
}) {
    const [data, setData] = useState<MoveStatus | null>(null);
    const [choice, setChoice] = useState("");
    const [effort, setEffort] = useState("");
    const [confirming, setConfirming] = useState(false);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const load = () => ownerRequest<MoveStatus>("move", "GET", undefined, undefined, BASE).then(d => setData(valid(d) ? d : null), () => setData(null));
    const open = data?.open ?? null;
    useEffect(() => {
        if (!visible)
            return;
        load();
        const timer = setInterval(load, open ? 3000 : 30000);
        return () => clearInterval(timer);
    }, [visible, Boolean(open)]);
    if (!data)
        return null;
    const entry = data.catalog.find(e => `${e.harness}|${e.model}` === choice) ?? null;
    const chosenEffort = entry ? (entry.efforts.includes(effort) ? effort : entry.default_effort ?? "") : "";
    const start = () => {
        if (!entry)
            return;
        setBusy(true);
        setNote(null);
        ownerRequest<MoveView>("move", "POST", { harness: entry.harness, model: entry.model, reasoning_effort: chosenEffort || null }, data.csrf_token ?? undefined, BASE)
            .then(() => { setConfirming(false); setNote(null); load(); }, e => setNote(errorText(e))).finally(() => setBusy(false));
    };
    const abort = (id: string) => {
        setBusy(true);
        ownerRequest("move/" + encodeURIComponent(id) + "/abort", "POST", {}, data.csrf_token ?? undefined, BASE)
            .then(() => load(), e => setNote(errorText(e))).finally(() => setBusy(false));
    };
    const last = !open ? data.recent[0] : null;
    const options = data.catalog.map(e => ({ value: `${e.harness}|${e.model}`, label: e.label, group: ENGINE[e.harness] ?? e.harness }));
    return <>
    <h3>Move Resident</h3>
    <div className="rec-card">
      <div className="rec-status idle" role="status">
        <strong>{open ? `Moving to ${engineText(open.to)}` : `On ${engineText(data.current)}`}</strong>
      </div>
      <div className="rec-revive">
        {open ? <>
          <p className="small">{STEP[open.state] ?? open.state}{open.trigger !== "owner" ? " (automatic)" : ""}</p>
          {open.waiting_on && <p className="small muted rec-hold">Waiting on {open.waiting_on}</p>}
          {open.state !== "awaiting_adopt" && <div className="ops-actions">
            <button className="btn secondary" onClick={() => abort(open.id)} disabled={busy || !data.csrf_token}>Abort move</button>
          </div>}
        </> : <>
          <p className="small muted">Starts Resident on another engine beside the current one, transfers the conversation, then stops the old session.</p>
          <div className="ops-actions">
            <Dropdown ariaLabel="Engine and model" value={choice} options={options} groupOrder={["Codex", "Claude", "Antigravity"]} placeholder="Choose an engine…" onChange={v => { setChoice(v); setEffort(""); setConfirming(false); }}/>
            {entry && entry.efforts.length > 1 && <Dropdown ariaLabel="Effort" value={chosenEffort} options={entry.efforts.map(e => ({ value: e, label: e }))} onChange={v => { setEffort(v); setConfirming(false); }}/>}
          </div>
          {entry && (confirming
                ? <div className="ops-actions">
              <button className="btn" onClick={start} disabled={busy || !data.csrf_token}>Yes, move Resident to {engineText({ harness: entry.harness, model: entry.model, reasoning_effort: chosenEffort || null })}</button>
              <button className="btn secondary" onClick={() => setConfirming(false)} disabled={busy}>Cancel</button>
            </div>
                : <div className="ops-actions">
              <button className="btn" onClick={() => setConfirming(true)} disabled={busy || !data.csrf_token || !data.current.enabled} title={data.current.enabled ? undefined : "Resume Resident before moving the session."}>Move Resident</button>
            </div>)}
        </>}
        {data.auto && !open && <p className="small muted rec-hold">Moved automatically after a usage limit; returns to {engineText(data.auto.primary)}
          {data.auto.reset_at ? ` after ${new Date(data.auto.reset_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : " after a fresh reading"}.</p>}
        {last && last.state !== "done" && <p className="small rec-hold" role="status">Last move to {engineText(last.to)}: {STEP[last.state] ?? last.state}{last.error ? ` (${last.error})` : ""}</p>}
        {note && <p className="settings-error" role="alert">{note}</p>}
      </div>
    </div>
    {open && <ol className="rec-timeline">{open.log.slice(-8).map((e, i) => <li key={i}>
      <time dateTime={new Date(e.at).toISOString()}>{new Date(e.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
      <span className="rec-step">{STEP[e.step] ?? e.step}</span>
      <small>{e.detail.replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, "").replace(/\s{2,}/g, " ")}</small>
    </li>)}</ol>}
  </>;
}
