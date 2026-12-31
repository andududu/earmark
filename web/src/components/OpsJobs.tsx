import { useEffect, useMemo, useState } from "react";
import { api, fmtWhen } from "../api";
import { chatHref } from "../homeRoute";
import { useLiveRead } from "../liveRead";
import { modelPhrase, personLabel, requesterLabel } from "../opsText";
import { DEVICES_KEY, errorText, opsApi, unavailable, type DeviceHealth, type DeviceJob, type DeviceTask } from "../opsApi";
import { knownRejection } from "../settingsApi";
import HarnessIcon from "./HarnessIcon";
import Icon from "./Icon";
import JobForm from "./JobForm";
import LongText from "./LongText";
import { scheduleText } from "./scheduleText";
import { SkeletonList } from "./Skeleton";
const RUN: Record<string, string> = {
    pending: "Queued", claimed: "Picked up", running: "Running", succeeded: "Succeeded",
    failed: "Failed", lost: "Lost", expired: "Expired", refused: "Refused", skipped: "Skipped",
};
const quote = (arg: string) => /^[A-Za-z0-9_./:=@%+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'"'"'`)}'`;
type Sessions = Map<string, string | null>;
function RunResult({ task, sessions }: {
    task: DeviceTask;
    sessions: Sessions;
}) {
    const r = (task.result && typeof task.result === "object" ? task.result : {}) as Record<string, unknown>;
    const agent = (r.agent && typeof r.agent === "object" ? r.agent : {}) as Record<string, unknown>;
    const session = typeof agent.session_uuid === "string" ? agent.session_uuid.toLowerCase() : null;
    const handle = typeof agent.handle === "string" ? agent.handle : (session && sessions.get(session)) || null;
    return <div className="ops-run-result">
    {typeof r.exit_code === "number" && <span>Exit {r.exit_code}</span>}
    {typeof r.signal === "string" && <span>Signal {r.signal}</span>}
    {r.timed_out === true && <span className="warn">Timed out</span>}
    {typeof agent.path === "string" && <span>{agent.path === "launch" ? "Started a new agent" : agent.path === "revive" ? "Revived the agent" : "Woke the agent"}</span>}
    {typeof r.reason === "string" && <span>{r.reason.replace(/_/g, " ")}</span>}
    {typeof r.duration_ms === "number" && <span>{(r.duration_ms / 1000).toFixed(1)} s</span>}
    {handle && <a href={chatHref(handle)}><Icon name="chat" size={12}/> {handle}</a>}
    {task.error && <small className="settings-error">{task.error}</small>}
    {typeof r.stdout_tail === "string" && r.stdout_tail && <LongText text={r.stdout_tail} label="output" mono/>}
    {typeof r.stderr_tail === "string" && r.stderr_tail && <LongText text={r.stderr_tail} label="errors" mono className="warn"/>}
  </div>;
}
function JobHistory({ job, sessions }: {
    job: DeviceJob;
    sessions: Sessions;
}) {
    const [runs, setRuns] = useState<DeviceTask[] | null>(null), [error, setError] = useState("");
    useEffect(() => { opsApi.tasks({ kind: "job", job: job.id, limit: 10 }).then(r => setRuns(r.tasks), e => setError(errorText(e))); }, [job.id, job.runs.last?.id, job.runs.last?.status]);
    if (error)
        return <p className="settings-error">{error}</p>;
    if (!runs)
        return <SkeletonList shape="line" count={2}/>;
    if (!runs.length)
        return <p className="small muted">No runs.</p>;
    return <ul className="ops-history">{runs.map(t => <li key={t.id}>
    <span className={`ops-status ${t.status}`}>{RUN[t.status] ?? t.status}</span>
    <span className="muted">{fmtWhen(t.finished_at ?? t.created_at)} · {requesterLabel(t.requested_by)}</span>
    <RunResult task={t} sessions={sessions}/>
  </li>)}</ul>;
}
export default function OpsJobs({ visible }: {
    visible: boolean;
}) {
    const jobsRead = useLiveRead("ops:jobs", opsApi.jobs, { active: visible });
    const devicesRead = useLiveRead(DEVICES_KEY, opsApi.devices, { active: visible });
    const agents = useLiveRead("ledger:agents", () => api.ledgerAgents(false, true), { active: visible, everyMs: 60000, maxAgeMs: 60000 });
    const jobs = jobsRead.data?.jobs ?? null, csrf = devicesRead.data?.csrf_token || "", devices: DeviceHealth[] = devicesRead.data?.devices ?? [];
    const served = !(jobsRead.error && unavailable(jobsRead.error));
    const error = jobsRead.error && served ? errorText(jobsRead.error) : "";
    const [editing, setEditing] = useState<DeviceJob | "new" | null>(null);
    const [notice, setNotice] = useState("");
    const [open, setOpen] = useState<string | null>(null), [busy, setBusy] = useState("");
    const sessions = useMemo(() => {
        const map: Sessions = new Map();
        for (const a of agents.data ?? []) {
            const key = a.session_uuid?.toLowerCase();
            if (!key || a.external)
                continue;
            map.set(key, map.has(key) && map.get(key) !== a.handle ? null : a.handle);
        }
        return map;
    }, [agents.data]);
    const names = useMemo(() => new Map((agents.data ?? []).filter(a => a.display_name).map(a => [a.handle, a.display_name!] as [
        string,
        string
    ])), [agents.data]);
    const load = async () => { await Promise.all([jobsRead.refresh(), devicesRead.refresh()]); };
    const act = async (job: DeviceJob, what: "on" | "off" | "run") => {
        setBusy(`${job.id}:${what}`);
        setNotice("");
        try {
            if (what === "run") {
                const { created } = await opsApi.runJob(job, csrf);
                setNotice(created ? `${job.name} queued on ${job.machine}.` : `${job.name} is already queued.`);
                setOpen(job.id);
            }
            else {
                await opsApi.setJobEnabled(job, what === "on", csrf);
                setNotice(`${job.name} switched ${what}.`);
            }
            await load();
        }
        catch (e) {
            const refused = knownRejection(e);
            setNotice(refused?.status === 409 && refused.detail.skipped ? `${job.name} skipped: still busy.` : errorText(e));
            await load();
        }
        finally {
            setBusy("");
        }
    };
    if (!served)
        return <section className="fleet-section"><h2>Scheduled jobs</h2><p className="settings-hint">Not available on this hub.</p></section>;
    const machines = [...new Set((jobs ?? []).map(j => j.machine))].sort();
    return <section className="fleet-section" aria-labelledby="ops-jobs-title">
    <div className="fleet-section-head"><div><h2 id="ops-jobs-title">Scheduled jobs <span>{jobs?.length ?? ""}</span></h2></div>
      <button className="btn secondary" disabled={!csrf || !devices.length} onClick={() => { setNotice(""); setEditing("new"); }}><Icon name="plus"/> New job</button></div>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {notice && <p className="settings-success" role="status">{notice}</p>}
    {jobs && !jobs.length && <p className="fleet-empty">No jobs.</p>}
    {!jobs && !error && <div className="fleet-devices" aria-busy="true">{[0, 1].map(i => <div key={i} className="skeleton skeleton-row" aria-hidden="true"/>)}</div>}
    {jobs && jobs.length > 0 && !csrf && <p className="settings-hint">Read-only here. Open the dashboard at its verified address to change jobs.</p>}
    {machines.map(machine => <div key={machine} className="ops-group"><h3>{machine}</h3>
      {jobs!.filter(j => j.machine === machine).map(job => {
                const last = job.runs.last, agent = job.kind === "agent" ? job.agent : null;
                const fallback = job.harness_fallback, usingFallback = !!agent?.fallback && fallback?.active && (!fallback.until || Date.parse(fallback.until) > Date.now());
                const selected = usingFallback ? { ...agent, ...agent!.fallback } : agent;
                return <article key={job.id} className={`ops-job ${job.enabled ? "" : "off"}`}>
          <div className="ops-job-head">
            <div><b>{job.name}</b>{job.description && <LongText text={job.description} label={`${job.name} description`}/>}</div>
            <label className="ops-switch"><input type="checkbox" checked={job.enabled} disabled={!!busy || !csrf} onChange={e => void act(job, e.target.checked ? "on" : "off")}/><span>{job.enabled ? "On" : "Off"}</span></label>
          </div>
          {selected ? <p className="ops-job-what"><HarnessIcon harness={selected.harness || ""}/>{selected.mode === "resume" ? "Resumes" : "Starts"} {selected.agent_name || "a new agent"}{selected.model ? ` · ${modelPhrase(selected.model, selected.effort)}` : ""}</p>
                        : job.argv && <code className="ops-job-what">{job.argv.map(quote).join(" ")}</code>}
          {usingFallback && <span className="ops-fallback-badge">Running on {selected?.harness === "codex" ? "Codex" : "Claude Code"} (fallback{fallback?.until ? ` until ${new Date(fallback.until).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}` : ""})</span>}
          {agent?.prompt && <LongText text={agent.prompt} label={`${job.name} prompt`}/>}
          {agent?.system_prompt && <div className="ops-prompt"><span className="small muted">System prompt</span><LongText text={agent.system_prompt} label={`${job.name} system prompt`}/></div>}
          <ul className="ops-facts">
            <li>{scheduleText(job.schedule)}</li>
            <li>Missed runs: {job.catch_up === "once" ? "run once" : "skipped"}</li>
            <li className={last && ["failed", "lost", "expired", "refused", "skipped"].includes(last.status) ? "warn" : ""}>{last ? `Last run ${(RUN[last.status] ?? last.status).toLowerCase()} ${fmtWhen(last.finished_at ?? last.created_at)}` : "Never run"}</li>
            {job.enabled && job.runs.next_slot && <li>Next {fmtWhen(job.runs.next_slot)}</li>}
            {job.runs.consecutive_failures > 1 && <li className="warn">{job.runs.consecutive_failures} failures in a row</li>}
            {(agent?.report_to || job.notify) && <li>Reports to {personLabel((agent?.report_to || job.notify)!, names)}</li>}
          </ul>
          <div className="ops-actions">
            <button className="btn secondary small" disabled={!!busy || !csrf} onClick={() => void act(job, "run")}>{busy === `${job.id}:run` ? "Queuing…" : "Run now"}</button>
            {job.kind === "agent" && <button className="btn secondary small" disabled={!!busy || !csrf} onClick={() => { setNotice(""); setEditing(job); }}>Fallback</button>}
            {job.kind !== "agent" && <button className="btn secondary small" disabled={!!busy || !csrf} onClick={() => { setNotice(""); setEditing(job); }}>Edit</button>}
            <button className="linkish small" aria-expanded={open === job.id} onClick={() => setOpen(open === job.id ? null : job.id)}>{open === job.id ? "Hide runs" : "Runs"}</button>
          </div>
          {open === job.id && <JobHistory job={job} sessions={sessions}/>}
        </article>;
            })}
    </div>)}
    {editing && <JobForm job={editing === "new" ? null : editing} devices={devices} csrf={csrf} onClose={() => setEditing(null)} onSaved={(outcome, warning) => { setNotice((outcome === "created" ? "Job created, switched off." : outcome === "deleted" ? "Job deleted." : "Job saved.") + (warning ? ` ${warning}` : "")); setEditing(null); void load(); }}/>}
  </section>;
}
