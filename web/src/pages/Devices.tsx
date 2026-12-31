import { useEffect, useState } from "react";
import { api, fmtWhen, type Machine } from "../api";
import { copyText } from "../copy";
import Icon from "../components/Icon";
import DeviceGlyph from "../components/DeviceGlyph";
import "./devices-logos.css";
import HarnessFallbackControl from "../components/HarnessFallbackControl";
import Modal from "../components/Modal";
import { useLiveRead } from "../liveRead";
import LongText from "../components/LongText";
import { requesterLabel, taskKindLabel } from "../opsText";
import { DEVICES_KEY, errorText, opsApi, unavailable, type DeviceHealth, type DeviceTask, type Drift } from "../opsApi";
export const machineOnline = (m: Machine) => Boolean(m.last_seen && Date.now() - Date.parse(m.last_seen) < 600000);
function infoOf(machine: Machine): {
    platform?: string;
    reported?: string;
    ips?: string[];
} {
    try {
        const info = JSON.parse(machine.info_json || "{}");
        const reported = typeof info?.platform === "string" && info.platform.trim() ? info.platform.trim() : undefined;
        const os = reported?.split(/\s+/)[0].toLowerCase() ?? "";
        const arch = typeof info?.arch === "string" ? info.arch : "";
        return { platform: ({ darwin: "macOS", win32: "Windows", linux: "Linux" } as Record<string, string>)[os] || reported,
            reported: reported && [reported, arch].filter(Boolean).join(" · "),
            ips: Array.isArray(info?.ips) ? info.ips.filter((ip: unknown) => typeof ip === "string") : [] };
    }
    catch {
        return {};
    }
}
const DRIFT: Record<Drift["state"], string> = {
    current: "Current", restart_required: "Restart needed", behind: "Behind",
    ahead: "Ahead", diverged: "Different branch", unknown: "Build unknown",
};
const TASK: Record<string, string> = {
    pending: "Queued", claimed: "Picked up", running: "Running", succeeded: "Done",
    failed: "Failed", lost: "Lost", expired: "Expired", refused: "Refused", skipped: "Skipped",
};
export default function Devices({ visible }: {
    visible: boolean;
}) {
    const registry = useLiveRead("machines", api.machines, { active: visible });
    const devices = useLiveRead(DEVICES_KEY, opsApi.devices, { active: visible });
    const machines: Machine[] = Array.isArray(registry.data) ? registry.data : [];
    const health = Array.isArray(devices.data?.devices) ? { devices: devices.data.devices, supported: devices.data.supported_version, csrf: devices.data.csrf_token ?? null } : null;
    const served = !(devices.data && !health) && !(devices.error && unavailable(devices.error));
    const error = devices.error && !unavailable(devices.error) ? errorText(devices.error) : "";
    const loading = devices.loading;
    const [notice, setNotice] = useState("");
    const [detail, setDetail] = useState<string | null>(null), [adding, setAdding] = useState(false), [busy, setBusy] = useState("");
    const load = async () => { await Promise.all([registry.refresh(), devices.refresh()]); };
    const request = async (machine: string, kind: "check" | "update" | "restart") => {
        if (kind !== "check" && !window.confirm(`${kind === "update" ? "Update" : "Restart"} Earmark on ${machine}? Running jobs may stop.`))
            return;
        setBusy(`${machine}:${kind}`);
        setNotice("");
        try {
            const { created } = await opsApi.deviceTask(machine, kind, health?.csrf || "");
            setNotice(created ? `${kind === "check" ? "Health check" : kind === "update" ? "Update" : "Restart"} queued for ${machine}.` : `Already queued for ${machine}.`);
            await load();
        }
        catch (e) {
            setNotice(errorText(e));
        }
        finally {
            setBusy("");
        }
    };
    const byName = new Map(health?.devices.map(d => [d.machine, d]) ?? []);
    const behind = health?.devices.filter(d => !d.hub && d.drift.state !== "current").length ?? 0;
    const names = [...new Set([...machines.map(m => m.name), ...byName.keys()])].sort();
    const selected = detail ? { machine: machines.find(m => m.name === detail), health: byName.get(detail) } : null;
    return <section className="fleet-section" aria-labelledby="ops-devices-title">
    <div className="fleet-section-head"><div><h2 id="ops-devices-title">Devices <span>{names.length}</span></h2>
      
      {health ? <p>{behind ? `${behind} not on the hub's build` : "All on the hub's build"}</p> : loading && <p aria-hidden="true">&nbsp;</p>}</div>
      <button className="btn secondary" onClick={() => setAdding(true)}><Icon name="plus"/> Add device</button></div>
    {!served && <p className="settings-hint">Health checks and updates not available on this hub.</p>}
    {error && <p className="settings-error" role="alert">{error}</p>}
    {notice && <p className="settings-success" role="status">{notice}</p>}
    <div className="fleet-devices" aria-busy={loading}>
      {loading && [0, 1, 2].map(i => <div key={i} className="skeleton skeleton-card" aria-hidden="true"/>)}
      {!loading && names.map(name => {
            const m = machines.find(item => item.name === name), d = byName.get(name), info = m ? infoOf(m) : {};
            const online = d ? d.online : !!m && machineOnline(m);
            const open = d?.open ?? [];
            return <article className="fleet-device" key={name}>
          <div className="fleet-device-heading"><span className="fleet-device-icon" title={info.platform}><DeviceGlyph platform={info.reported}/></span>
            <div><h3>{name}</h3><span className="small muted">{d?.hub ? "Hub" : "Device"}{info.platform ? ` · ${info.platform}` : ""}</span></div>
            <button className="fleet-icon-action" aria-label={`Device details: ${name}`} onClick={() => setDetail(name)}><Icon name="sliders"/></button></div>
          {d && <ul className="ops-facts">
            <li className={d.drift.state === "current" ? "" : "warn"}>{DRIFT[d.drift.state] ?? d.drift.state}</li>
            <li className={d.check && (d.check.failed || d.check.error) ? "warn" : ""}>{d.check ? d.check.status === "succeeded"
                        ? `Checked ${fmtWhen(d.check.finished_at)}: ${d.check.failed || 0} failing, ${d.check.warned || 0} warnings` : `Check ${TASK[d.check.status] ?? d.check.status}`.toLowerCase() : "Not checked"}</li>
            {d.harness_fallback?.active && <li>Harness fallback on</li>}
            {d.jobs?.killed && <li className="warn">Jobs killed</li>}
            {d.jobs && !d.jobs.killed && !d.jobs.enabled && <li>Jobs off</li>}
            {open.map(task => <li key={task.id}>{task.kind}: {(TASK[task.status] ?? task.status).toLowerCase()}</li>)}
          </ul>}
          <div className="fleet-device-footer"><span className={`fleet-state ${online ? "up" : "quiet"}`}><i />{online ? "Reporting" : "Quiet"}</span>
            <span className="small muted">{(d?.last_seen ?? m?.last_seen) ? `Seen ${fmtWhen(d?.last_seen ?? m?.last_seen ?? null)}` : "Never seen"}</span></div>
          {d && <div className="ops-actions">
            <button className="btn secondary small" disabled={!!busy} onClick={() => void request(name, "check")}>{busy === `${name}:check` ? "Queuing…" : "Run check"}</button>
            {!d.hub && d.drift.update_available && <button className="btn secondary small" disabled={!!busy} onClick={() => void request(name, "update")}>Update</button>}
            {!d.hub && d.drift.restart_available && <button className="btn secondary small" disabled={!!busy} onClick={() => void request(name, "restart")}>Restart</button>}
          </div>}
        </article>;
        })}
    </div>
    {!names.length && !loading && <p className="fleet-empty">No devices.</p>}
    {selected && <DeviceDetail name={detail!} machine={selected.machine} health={selected.health} csrf={health?.csrf ?? ""} onChanged={load} onClose={() => setDetail(null)}/>}
    {adding && <AddDevice machines={machines} onClose={() => setAdding(false)} onChanged={() => void load()}/>}
  </section>;
}
function DeviceDetail({ name, machine, health, csrf, onChanged, onClose }: {
    name: string;
    machine?: Machine;
    health?: DeviceHealth;
    csrf: string;
    onChanged: () => Promise<void>;
    onClose: () => void;
}) {
    const [history, setHistory] = useState<DeviceTask[] | null>(null);
    useEffect(() => { if (health)
        opsApi.tasks({ machine: name, limit: 10 }).then(r => setHistory(r.tasks.filter(t => t.kind !== "job")), () => setHistory([])); }, [name, !!health]);
    const drift = health?.drift, info = machine ? infoOf(machine) : {};
    return <Modal title={name} onClose={onClose}>
    <dl className="fleet-facts">
      <dt>Role</dt><dd>{health?.hub ? "Hub" : "Device"}</dd>
      <dt>Platform</dt><dd>{info.platform ? <span className="device-platform"><DeviceGlyph platform={info.reported} size={14}/>{info.platform}
        {info.reported !== info.platform && <span className="muted">{info.reported}</span>}</span> : "Not reported"}</dd>
      {drift && <><dt>Build</dt><dd>{DRIFT[drift.state] ?? drift.state}</dd></>}
      <dt>Addresses</dt><dd className="mono">{info.ips?.join("\n") || "Not reported"}</dd>
      <dt>Last seen</dt><dd>{fmtWhen(health?.last_seen ?? machine?.last_seen ?? null)}</dd>
    </dl>
    {health?.harness_fallback && <HarnessFallbackControl key={`${name}:${health.harness_fallback.since}:${health.harness_fallback.active}`} machine={name} state={health.harness_fallback} csrf={csrf} onSaved={onChanged}/>}
    
    <details className="fleet-build-details"><summary>Build details</summary><dl className="fleet-facts">
      <dt>Running</dt><dd className="mono">{drift?.running ?? machine?.agent_version ?? "Not reported"}</dd>
      {drift && <><dt>Hub build</dt><dd className="mono">{drift.supported}</dd>
        <dt>Why</dt><dd>{drift.reason}</dd>
        <dt>Checkout</dt><dd className="mono">{drift.checkout ?? "Not reported"}{drift.branch ? ` · ${drift.branch}` : ""}{drift.local_changes ? ` · ${drift.local_changes} local changes` : ""}</dd></>}
    </dl></details>
    {health?.check && health.check.problems.length > 0 && <><h4>Problems</h4>
      <ul className="ops-problems">{health.check.problems.map((p, i) => <li key={i} className={p.state}><b>{p.section}</b> {p.text}</li>)}</ul></>}
    {health?.check?.error && <LongText text={health.check.error} label="check error" className="settings-error"/>}
    {history && history.length > 0 && <><h4>History</h4>
      <ul className="ops-history">{history.map(t => <li key={t.id}><span>{taskKindLabel(t.kind)}</span><span className={`ops-status ${t.status}`}>{TASK[t.status] ?? t.status}</span><span className="muted">{fmtWhen(t.finished_at ?? t.created_at)} · {requesterLabel(t.requested_by)}</span>{t.error && <LongText text={t.error} label="error" className="settings-error"/>}</li>)}</ul></>}
  </Modal>;
}
function AddDevice({ machines, onClose, onChanged }: {
    machines: Machine[];
    onClose: () => void;
    onChanged: () => void;
}) {
    const [name, setName] = useState("");
    const [minted, setMinted] = useState<{
        name: string;
        token: string;
    } | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [copied, setCopied] = useState(false);
    const existing = machines.some((m) => m.name.toLowerCase() === name.trim().toLowerCase());
    return <Modal title="Add device" onClose={onClose}>
    {minted ? <div className="fleet-connect-result">
      <p>Collector token for <b>{minted.name}</b>. Shown once.</p>
      <code>{minted.token}</code>
      <button className="btn secondary" onClick={async () => { const ok = await copyText(minted.token); setCopied(ok); if (!ok)
            setError("Copy failed. Select the token to copy it."); }}><Icon name="copy"/>{copied ? "Copied" : "Copy token"}</button>
      {error && <p role="status" className="muted small">{error}</p>}
    </div> : <form className="fleet-form" onSubmit={async (e) => {
                e.preventDefault();
                if (busy)
                    return;
                setBusy(true);
                setError("");
                try {
                    setMinted(await api.mintToken(name.trim().toLowerCase()));
                    onChanged();
                }
                catch (err) {
                    setError(String(err));
                }
                finally {
                    setBusy(false);
                }
            }}>
      <label>Device name<input autoFocus required pattern="[a-zA-Z0-9][a-zA-Z0-9._-]*" placeholder="e.g. work-laptop" value={name} onChange={(e) => setName(e.target.value)}/></label>
      {existing && <p className="cap">Exists. A new token replaces the old one.</p>}
      {error && <p className="fleet-error" role="alert">{error}</p>}
      <button className="btn" disabled={busy || !name.trim()}>{busy ? "Creating…" : existing ? "Replace token" : "Create token"}</button>
    </form>}
  </Modal>;
}
