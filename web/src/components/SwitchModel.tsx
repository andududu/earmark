import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type LedgerAgent, type ModelSwitch, type SwitchMenu } from "../api";
import { harnessName, headerModelLabel, modelName } from "../agentModel";
import { Dropdown } from "./Dropdown";
import Icon from "./Icon";
import Modal from "./Modal";
import "./switch-model.css";
const stages: Record<string, string> = {
    queued: "Waiting for the device…", checking: "Checking the app and transcript…",
    handover: "Waiting for the handover…", summarizing: "Preparing a transcript summary…",
    stopping: "Stopping the old session…", reviving: "Starting the agent…",
    binding: "Verifying the new session…", launched: "Delivering the prompt…",
};
const finished = (s: ModelSwitch) => s.status === "prompt_delivered" || s.status === "failed";
const detail = (e: unknown) => e instanceof Error ? e.message : "Could not reach Earmark.";
const label = (value: string) => ({ value, label: value });
function progress(s: ModelSwitch) {
    if (s.status === "failed")
        return "Switch failed. " + (s.reason || "Check the agent’s device.");
    const model = headerModelLabel({ model: s.model, effort: s.reasoning_effort })?.text ?? s.model;
    if (finished(s))
        return `Switched to ${harnessName(s.target_harness)} · ${model}`;
    return stages[s.phase] ?? "Switching model…";
}
function Choices({ menu, agent, submit }: {
    menu: SwitchMenu;
    agent: LedgerAgent;
    submit: (h: string, m: string, e: string) => void;
}) {
    const [app, setApp] = useState(agent.harness!);
    const [model, setModel] = useState(agent.model ?? "");
    const [effort, setEffort] = useState(agent.effort ?? "");
    const models = menu.models.filter(m => m.harness === app);
    const selected = models.find(m => m.model === model);
    const levels = selected?.efforts ?? [];
    const chosen = levels.includes(effort) ? effort : levels.length === 1 ? levels[0] : "";
    const same = agent.harness === app;
    const unchanged = same && model === agent.model && chosen === agent.effort;
    const apps = [...new Set(menu.models.map(m => m.harness))];
    return <>
    <div className="switch-choices">
      <span>App</span>
      <Dropdown ariaLabel="App" triggerClassName="dropdown-input" value={app} options={apps.map(h => ({ value: h, label: harnessName(h) ?? h }))} onChange={h => { if (h !== app) {
        setApp(h);
        setModel("");
        setEffort("");
    } }}/>
      <span>Model</span>
      <Dropdown ariaLabel="Model" triggerClassName="dropdown-input" value={model} options={models.map(m => ({ value: m.model, label: m.harness === "antigravity"
                ? (modelName(m.model.replace(/-(high|medium)$/, "")) ?? m.model) + " · " + m.efforts[0] : m.label.split(" · ").at(-1)! }))} onChange={setModel}/>
      <span>Effort</span>
      {levels.length > 1 ? <Dropdown ariaLabel="Effort" triggerClassName="dropdown-input" options={levels.map(label)} value={chosen} onChange={setEffort}/>
            : <span className="muted">{chosen || "Choose a model first"}</span>}
    </div>
    <p className="muted">{same ? "Restarts the agent in the same conversation."
            : "Stops the old session. The new app gets a handover and the original transcript path."}</p>
    <button type="button" className="btn" disabled={!selected || !chosen || unchanged} onClick={() => submit(app, model, chosen)}>Switch model</button>
  </>;
}
export default function useModelSwitch(agent: LedgerAgent, name: string, slot: HTMLElement | null | undefined, active: boolean, handover: boolean) {
    const pendingKey = `earmark.switch.pending.${agent.handle}`;
    const remember = (pending: boolean) => {
        try {
            if (pending)
                sessionStorage.setItem(pendingKey, "1");
            else
                sessionStorage.removeItem(pendingKey);
        }
        catch { }
    };
    const [open, setOpen] = useState(false);
    const [menu, setMenu] = useState<SwitchMenu>();
    const [busy, setBusy] = useState(false);
    const [uncertain, setUncertain] = useState(() => {
        if (handover)
            return true;
        try {
            return active && sessionStorage.getItem(pendingKey) === "1";
        }
        catch {
            return false;
        }
    });
    const [dismissed, setDismissed] = useState<number>();
    const [error, setError] = useState("");
    const [refusal, setRefusal] = useState("");
    const [reload, setReload] = useState(0);
    const inPost = useRef(false);
    const latest = menu?.latest;
    const pending = !!latest && !finished(latest);
    useEffect(() => {
        if (!active) {
            setOpen(false);
            return;
        }
        if (busy)
            return;
        let stopped = false, timer: number;
        const refresh = async () => {
            try {
                const data = await api.switchMenu(agent.handle);
                if (stopped || inPost.current)
                    return;
                remember(!!data.latest && !finished(data.latest));
                setMenu(data);
                setUncertain(false);
                setError("");
                if (data.latest && !finished(data.latest))
                    timer = window.setTimeout(refresh, 3000);
                else if (data.latest?.successor && data.latest.session_id === agent.session_id)
                    window.dispatchEvent(new Event("earmark:agents-changed"));
            }
            catch (e) {
                if (stopped || inPost.current)
                    return;
                setError(detail(e));
                timer = window.setTimeout(refresh, 15000);
            }
        };
        void refresh();
        return () => { stopped = true; window.clearTimeout(timer); };
    }, [agent.handle, agent.session_id, active, busy, reload]);
    const start = async (harness: string, model: string, reasoning_effort: string) => {
        if (!agent.session_id || !menu || pending || uncertain || inPost.current)
            return;
        inPost.current = true;
        remember(true);
        setBusy(true);
        setRefusal("");
        setError("");
        try {
            const result = await api.switchModel({ session_id: agent.session_id, expected_handle: agent.handle, harness, model, reasoning_effort }, menu.csrf_token);
            remember(!finished(result.switch));
            setMenu({ ...menu, latest: result.switch });
            setOpen(false);
            setDismissed(undefined);
        }
        catch (e) {
            setRefusal(detail(e));
            const data = await api.switchMenu(agent.handle).catch(() => undefined);
            if (data)
                remember(!!data.latest && !finished(data.latest));
            setUncertain(!data);
            setMenu(data);
            setOpen(true);
        }
        finally {
            inPost.current = false;
            setBusy(false);
        }
    };
    const recent = latest && (latest.session_id === agent.session_id || latest.successor === agent.session_uuid)
        && dismissed !== latest.id && Date.now() - Date.parse(latest.updated_at) < 600000;
    const locked = busy || pending || uncertain;
    const controls = active && <>
    {slot && createPortal(<button type="button" className="icon-btn model-switch-trigger" aria-label="Switch model" aria-haspopup="dialog" title="Switch model" onClick={() => { setOpen(true); setRefusal(""); setReload(n => n + 1); }}><Icon name="swap" size={16}/></button>, slot)}
    {uncertain && <div className="model-switch-status" role="status">Checking switch status…</div>}
    {latest && (pending || recent) && <div className="model-switch-status" data-failed={latest.status === "failed"}>
      <span role="status">{progress(latest)}{error && pending ? " Reconnecting…" : ""}</span>
      {finished(latest) && <button type="button" className="icon-btn" aria-label="Dismiss switch result" onClick={() => setDismissed(latest.id)}><Icon name="x" size={14}/></button>}
    </div>}
    {open && <Modal title={`Switch model · ${name}`} onClose={() => setOpen(false)}>
      <div className="switch-model-body">
        {(refusal || error) && <p role="alert">{refusal || error}</p>}
        {busy ? <span role="status">Requesting switch…</span> : !menu ? (error || refusal)
                ? <button className="btn secondary" onClick={() => { setRefusal(""); setReload(n => n + 1); }}>Retry</button>
                : <span role="status">Loading models…</span>
                : pending ? <span role="status">{progress(latest!)}</span>
                    : <Choices menu={menu} agent={agent} submit={start}/>}
      </div>
    </Modal>}
  </>;
    return { controls, latest, locked };
}
