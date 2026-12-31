import { useEffect, useState } from "react";
import { useLiveRead } from "../liveRead";
import { fmtWhen } from "../api";
import { OPS_SECTIONS, OWNER_NAV_GROUPS, settingsHref } from "../homeRoute";
import { errorText, opsApi, unavailable, type DoctorStatus } from "../opsApi";
import { knownRejection, ownerRequest, type CredentialStatus } from "../settingsApi";
import PageSections, { usePageSection } from "../components/PageSections";
import AgentAvatar from "../components/AgentAvatar";
import SubscriptionStatus from "../components/SubscriptionStatus";
import OpsJobs from "../components/OpsJobs";
import AgentGuide from "../components/AgentGuide";
import Devices from "./Devices";
import { Skeleton, SkeletonList } from "../components/Skeleton";
import { holdText, imagesText, lastRestartText, type RestartReadBack } from "../recoveryText";
import MoveResident from "../components/MoveResident";
export default function Operations({ visible }: {
    visible: boolean;
}) {
    const [active] = usePageSection("operations", OPS_SECTIONS);
    return <main data-navigation-scroll className="ops-surface settings-page" hidden={!visible}>
    <PageSections label="Operations" sections={[]} active={active} onChange={() => { }} groups={OWNER_NAV_GROUPS} groupActive={`ops:${active}`}>
      {active === "devices" && <Devices visible={visible}/>}
      {active === "jobs" && <OpsJobs visible={visible}/>}
      {active === "subscriptions" && <SubscriptionStatus />}
      {active === "doctor" && <Doctor visible={visible}/>}
      {active === "guide" && <AgentGuide />}
    </PageSections>
  </main>;
}
function usePolled<T>(key: string, visible: boolean, load: (signal: AbortSignal) => Promise<T>, everyMs = 30000) {
    const { data, error } = useLiveRead(key, load, { active: visible, everyMs });
    const served = !(error && unavailable(error));
    return { data: data ?? null, served, error: error && served ? errorText(error) : "" };
}
const RUN_STATUS: Record<string, string> = { running: "Running", diagnosed: "Diagnosed", incomplete: "Incomplete", cap_reached: "Cap reached" };
const loadDoctor = (signal: AbortSignal) => opsApi.doctor(signal);
function Doctor({ visible }: {
    visible: boolean;
}) {
    const { data, served, error } = usePolled<DoctorStatus>("ops:doctor", visible, loadDoctor, 60000);
    const [key, setKey] = useState<CredentialStatus | null | "absent">(null);
    useEffect(() => {
        if (!visible || served)
            return;
        ownerRequest<CredentialStatus>("credentials/openrouter-doctor").then(setKey, e => setKey(knownRejection(e) ? "absent" : null));
    }, [visible, served]);
    if (!served)
        return <section className="fleet-section"><h2>Doctor</h2>
    <p className="settings-hint">Not available on this hub.</p>
    {key && key !== "absent" && <p className="small">{key.disabled ? "Key disabled" : key.effective_available ? "Key set" : "No key"} · <a href={settingsHref("keys")}>Keys</a></p>}
  </section>;
    const share = data ? Math.min(1, data.month_spend_usd / Math.max(data.month_cap_usd, 0.01)) : 0;
    const month = data && /^\d{4}-\d{2}$/.test(data.month) ? new Date(`${data.month}-15T12:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : data?.month;
    return <section className="fleet-section" aria-labelledby="ops-doctor-title">
    <div className="fleet-section-head"><div><h2 id="ops-doctor-title">Doctor</h2></div></div>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {!data && !error && <div role="status" aria-busy="true" aria-label="Loading doctor"><Skeleton shape="line" width="40%" height={20}/><Skeleton shape="line" height={8}/><SkeletonList shape="line" count={3}/></div>}
    {data && <>
      <ul className="ops-facts">
        <li className={data.enabled ? "" : "warn"}>{data.enabled ? "On" : "Off"}</li>
        {data.model && <li>{data.model}</li>}
        <li className={data.key_configured ? "" : "warn"}>{data.key_configured ? "Key set" : "No key"} · <a href={settingsHref("keys")}>Keys</a></li>
      </ul>
      <div className="ops-meter" role="meter" aria-valuemin={0} aria-valuemax={data.month_cap_usd} aria-valuenow={data.month_spend_usd} aria-label={`Spend in ${month}`}>
        <div style={{ width: `${share * 100}%` }} className={share >= 0.8 ? "warn" : ""}/>
      </div>
      <p className="small">${data.month_spend_usd.toFixed(2)} of ${data.month_cap_usd.toFixed(2)} in {month}</p>
      <h3>Runs</h3>
      {!data.runs.length ? <p className="small muted">No runs.</p> : <ul className="ops-history">{data.runs.map(r => <li key={r.id}>
        <span className={`ops-status ${r.status}`}>{RUN_STATUS[r.status] ?? r.status}</span>
        <span className="muted">{fmtWhen(r.finished_at ?? r.started_at)} · {r.kind.replace(/_/g, " ")}{typeof r.usd === "number" ? ` · $${r.usd.toFixed(2)}` : ""}{r.steps ? ` · ${r.steps} steps` : ""}</span>
        {(r.reason || (r.notice_status && r.notice_status !== "sent")) && <small>{[r.reason?.replace(/_/g, " "), r.notice_status && r.notice_status !== "sent" && `notice ${r.notice_status}`].filter(Boolean).join(" · ")}</small>}
      </li>)}</ul>}
    </>}
    <Recovery visible={visible}/>
    <MoveResident visible={visible}/>
  </section>;
}
type RecoveryStatus = {
    enabled: boolean;
    manual_pending: {
        requestedAt: number;
    } | null;
    csrf_token: string | null;
    idle_restart_pending?: {
        requestedAt: number;
        reason?: string;
    } | null;
    restart?: RestartReadBack;
    log: {
        id: number;
        at: number;
        step: string;
        reason: string;
    }[];
    update?: {
        installed: string;
        state: "held" | "restarting" | "done";
        at: number;
    } | null;
};
const IDLE_RESTART_REASON = "Owner asked from the Doctor page";
const RECOVERY_STEP: Record<string, string> = { interrupt: "Interrupted", kill: "Stopped", resume: "Resumed", alert: "Told Owner", owner_revive: "Revive asked" };
const RECOVERY_RECENT_MS = 30 * 60000;
const plainReason = (r: string) => { const t = r.replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b|\b[0-9a-f]{12,}\b|#\d+/gi, "").replace(/\s{2,}/g, " ").trim(); return t ? t[0].toUpperCase() + t.slice(1) : "—"; };
const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
function Recovery({ visible }: {
    visible: boolean;
}) {
    const [data, setData] = useState<RecoveryStatus | null>(null);
    const [note, setNote] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [planning, setPlanning] = useState(false);
    const load = () => ownerRequest<RecoveryStatus>("recovery", "GET", undefined, undefined, "/api/v1/ledger/resident/")
        .then(d => setData(d && typeof d.enabled === "boolean" && Array.isArray(d.log) ? d : null), () => setData(null));
    useEffect(() => { if (visible)
        load(); }, [visible]);
    if (!data)
        return null;
    const revive = () => ownerRequest("recovery/revive", "POST", {}, data.csrf_token ?? undefined, "/api/v1/ledger/resident/")
        .then(() => { setNote("Reviving Resident."); load(); }, e => setNote(errorText(e)));
    const planRestart = (method: "POST" | "DELETE") => {
        setPlanning(true);
        ownerRequest("recovery/restart-when-idle", method, method === "POST" ? { reason: IDLE_RESTART_REASON } : {}, data.csrf_token ?? undefined, "/api/v1/ledger/resident/")
            .then(() => { setNote(method === "POST" ? "Restart planned for when Resident is idle." : "Planned restart cancelled."); load(); }, e => setNote(errorText(e)))
            .finally(() => setPlanning(false));
    };
    const restart = data.restart && typeof data.restart === "object" ? data.restart : null;
    const idleHold = data.idle_restart_pending && restart?.idle_held_by ? holdText(restart.idle_held_by) : null;
    const updateHold = data.update?.state === "held" && restart?.update_held_by ? holdText(restart.update_held_by) : null;
    const images = restart ? imagesText(restart.running, restart.installed) : null;
    const lastRestart = restart ? lastRestartText(restart.last_restart) : null;
    const log = data.log.filter(e => Number.isFinite(e.at));
    const latest = log[0];
    const recent = latest && Date.now() - latest.at < RECOVERY_RECENT_MS;
    const updating = data.update?.state === "restarting" && Number.isFinite(data.update.at) && Date.now() - data.update.at < RECOVERY_RECENT_MS;
    const planned = recent && latest.step === "kill" && latest.reason.startsWith("Restarting while idle");
    const state = data.manual_pending ? { tone: "busy", text: "Reviving Resident…" }
        : updating ? { tone: "busy", text: `Restarting Resident for Claude Code ${data.update!.installed}` }
            : planned ? { tone: "busy", text: "Restarting Resident (planned)" }
                : data.idle_restart_pending ? { tone: "busy", text: "Restart planned for when Resident is idle" }
                    : recent && latest.step === "resume" ? { tone: "busy", text: `Resident was restarted at ${clock(latest.at)}` }
                        : recent ? { tone: "warn", text: `Resident seems stuck since ${clock(latest.at)}` }
                            : { tone: "idle", text: data.enabled ? "No recovery needed in the last 30 minutes" : "Automatic recovery is off" };
    return <>
    <h3>Recovery</h3>
    <div className="rec-card">
      <div className={`rec-status ${state.tone}`} role="status">
        <AgentAvatar name="Resident"/>
        <strong>{state.text}</strong>
      </div>
      <div className="rec-revive">
        <p className="small muted">Stops Resident's session and starts it again where it left off.</p>
        {confirming && !data.manual_pending
            ? <div className="ops-actions">
            <button className="btn" onClick={() => { setConfirming(false); revive(); }} disabled={!data.csrf_token}>Yes, revive Resident</button>
            <button className="btn secondary" onClick={() => setConfirming(false)}>Cancel</button>
          </div>
            : <div className="ops-actions">
            <button className="btn" onClick={() => setConfirming(true)} disabled={!!data.manual_pending || !data.csrf_token}>{data.manual_pending ? "Reviving…" : "Revive Resident"}</button>
            {data.idle_restart_pending
                    ? <button className="btn secondary" onClick={() => planRestart("DELETE")} disabled={planning || !data.csrf_token}>Cancel planned restart</button>
                    : <button className="btn secondary" onClick={() => planRestart("POST")} disabled={planning || !data.enabled || !data.csrf_token} title={data.enabled ? undefined : "Needs automatic recovery on: it starts Resident again after the stop."}>Restart Resident when idle</button>}
          </div>}
        {data.idle_restart_pending && <p className="small rec-hold" role="status">Restart planned…{idleHold ? ` ${idleHold}` : ""}</p>}
        {note && <p className="small" role="status">{note}</p>}
      </div>
      {data.update && typeof data.update.installed === "string" && Number.isFinite(data.update.at) && <p className="small muted rec-detail" role="status">
        {data.update.state === "held"
                ? `Claude Code ${data.update.installed} is installed; Resident hasn't restarted onto it yet.${updateHold ? ` ${updateHold}` : ""}`
                : data.update.state === "restarting" ? `Restarting Resident for Claude Code ${data.update.installed} (since ${clock(data.update.at)}).`
                    : `Resident restarted for Claude Code ${data.update.installed} at ${clock(data.update.at)}.`}
      </p>}
      {(images || lastRestart) && <p className="small muted rec-detail">{[images, lastRestart].filter(Boolean).join(" ")}</p>}
      <p className="rec-auto"><span>Automatic recovery</span><strong className={data.enabled ? "on" : "off"}>{data.enabled ? "On" : "Off"}</strong></p>
    </div>
    {!log.length ? <p className="small muted">Nothing needed yet.</p> : <ol className="rec-timeline">{log.slice(0, 10).map(e => <li key={e.id}>
      <time dateTime={new Date(e.at).toISOString()}>{fmtWhen(new Date(e.at).toISOString())}</time>
      <span className="rec-step">{RECOVERY_STEP[e.step] ?? e.step}</span>
      <small>{plainReason(e.reason)}</small>
    </li>)}</ol>}
  </>;
}
