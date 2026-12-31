import { useState } from 'react';
import { opsApi, type DeviceHealth, type DeviceJob, type JobInput, type HarnessSpec } from '../opsApi';
import { knownRejection } from '../settingsApi';
import Modal from './Modal';
import Picker from './Picker';
type JobFormProps = {
    job: DeviceJob | null;
    devices: Pick<DeviceHealth, 'machine' | 'hub'>[];
    csrf: string;
    onClose: () => void;
    onSaved: (outcome: 'created' | 'saved' | 'deleted', warning?: string) => void;
};
export default function JobForm(props: JobFormProps) {
    return props.job?.kind === 'agent' ? <AgentFallbackForm job={props.job} csrf={props.csrf} onClose={props.onClose} onSaved={props.onSaved}/> : <CommandJobForm {...props}/>;
}
function CommandJobForm({ job, devices, csrf, onClose, onSaved }: JobFormProps) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const [name, setName] = useState(job?.name ?? ''), [machine, setMachine] = useState(job?.machine ?? devices.find(d => !d.hub)?.machine ?? devices[0]?.machine ?? '');
    const originalCommand = job?.argv?.join('\n');
    const [argv, setArgv] = useState(originalCommand ?? ''), [cwd, setCwd] = useState(job?.cwd ?? '');
    const [kind, setKind] = useState<'interval' | 'daily'>(job?.schedule.kind === 'daily' ? 'daily' : 'interval');
    const [minutes, setMinutes] = useState(job?.schedule.kind === 'interval' ? String(job.schedule.seconds / 60) : '60');
    const [time, setTime] = useState(job?.schedule.kind === 'daily' ? `${String(job.schedule.hour).padStart(2, '0')}:${String(job.schedule.minute).padStart(2, '0')}` : '07:30');
    const [timeZone, setTimeZone] = useState(job?.schedule.kind === 'daily' ? job.schedule.timeZone : zone);
    const [timeout, setTimeoutS] = useState(String(job?.timeout_s ?? 600)), [notify, setNotify] = useState(job ? job.notify ?? '' : 'human');
    const [description, setDescription] = useState(job?.description ?? ''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const submit = async () => {
        setBusy(true);
        setError('');
        const [hour, minute] = time.split(':').map(Number);
        const unchangedSchedule = job?.schedule.kind === 'interval' && kind === 'interval' && job.schedule.seconds === Number(minutes) * 60;
        const body: JobInput = { name: name.trim(), machine, description, cwd: cwd.trim() || null,
            ...(argv === originalCommand ? {} : { argv: argv.split('\n') }),
            timeout_s: Number(timeout), notify: notify.trim() || null,
            ...(unchangedSchedule ? {} : { schedule: kind === 'interval' ? { kind, seconds: Math.round(Number(minutes) * 60) } : { kind, timeZone, hour, minute } }) };
        try {
            if (job) {
                await opsApi.editJob(job.id, { ...body, revision: job.revision }, csrf);
                onSaved('saved');
            }
            else {
                const saved = await opsApi.createJob(body, csrf);
                onSaved('created', saved.warnings?.map(w => w.message).join(' '));
            }
        }
        catch (e) {
            setError(knownRejection(e)?.message ?? 'Not confirmed. Check the list before retrying.');
        }
        finally {
            setBusy(false);
        }
    };
    return <Modal title={job ? `Edit ${job.name}` : 'New job'} onClose={onClose}>
    <form className="settings-form" onSubmit={e => { e.preventDefault(); if (!busy)
        void submit(); }}>
      <label>Name<input required value={name} onChange={e => setName(e.target.value)} placeholder="daily-report"/></label>
      <label>Device<Picker ariaLabel="Device" value={machine} onChange={setMachine} groups={[{ options: devices.map(d => ({ value: d.machine, label: d.machine })) }]}/></label>
      <label>Program and arguments, one per line<textarea required rows={4} className="mono" value={argv} onChange={e => setArgv(e.target.value)} placeholder={'/usr/bin/python3\n/home/example/Development/daily-report/snapshot.py'}/>
        <small>The first line is the program's absolute path. Spaces are preserved. Each blank line adds an empty argument. Nothing runs through a shell.</small></label>
      <label>Folder<input value={cwd} onChange={e => setCwd(e.target.value)} placeholder="Home folder"/></label>
      <label>Schedule<Picker ariaLabel="Schedule" value={kind} onChange={value => setKind(value as 'interval' | 'daily')} groups={[{ options: [{ value: 'interval', label: 'Every few minutes' }, { value: 'daily', label: 'Daily' }] }]}/></label>
      {kind === 'interval' ? <label>Minutes between runs<input type="number" min={1} value={minutes} onChange={e => setMinutes(e.target.value)}/></label>
            : <><label>Time<input type="time" value={time} onChange={e => setTime(e.target.value)}/></label>
          <label>Time zone<input value={timeZone} onChange={e => setTimeZone(e.target.value)}/></label></>}
      <label>Timeout in seconds<input type="number" min={10} value={timeout} onChange={e => setTimeoutS(e.target.value)}/></label>
      <label>Alert on failure<input value={notify} onChange={e => setNotify(e.target.value)} placeholder="human, a handle, or project:name"/>
        <small>Leave empty for no alerts.</small></label>
      <label>Description<input value={description} onChange={e => setDescription(e.target.value)}/></label>
      {!job && <p className="settings-hint">New jobs start switched off.</p>}
      {error && <p role="alert" className="settings-error">{error}</p>}
      <div className="ops-actions">
        <button className="btn" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        {job && (deleting
            ? <button type="button" className="btn secondary" disabled={busy} onClick={() => {
                    setBusy(true);
                    setError('');
                    void opsApi.deleteJob(job.id, job.revision, csrf)
                        .then(() => onSaved('deleted'), e => setError(knownRejection(e)?.message ?? 'Not confirmed. Check the list before retrying.')).finally(() => setBusy(false));
                }}>{busy ? 'Deleting…' : 'Confirm delete'}</button>
            : <button type="button" className="btn secondary" onClick={() => setDeleting(true)}>Delete</button>)}
      </div>
    </form>
  </Modal>;
}
function AgentFallbackForm({ job, csrf, onClose, onSaved }: {
    job: DeviceJob;
    csrf: string;
    onClose: () => void;
    onSaved: (outcome: 'saved') => void;
}) {
    const [enabled, setEnabled] = useState(!!job.agent?.fallback);
    const [harness, setHarness] = useState<HarnessSpec['harness']>(job.agent?.fallback?.harness ?? (job.agent?.harness === 'codex' ? 'claude-code' : 'codex'));
    const [model, setModel] = useState(job.agent?.fallback?.model ?? (harness === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-5'));
    const [effort, setEffort] = useState(job.agent?.fallback?.effort ?? 'medium');
    const [error, setError] = useState(''), [busy, setBusy] = useState(false);
    return <Modal title={`Fallback · ${job.name}`} onClose={onClose}>
    <form className="settings-form" onSubmit={async (e) => {
            e.preventDefault();
            if (busy)
                return;
            setBusy(true);
            setError('');
            try {
                await opsApi.editJob(job.id, { revision: job.revision, agent: { fallback: enabled ? { harness, model, effort } : null } }, csrf);
                onSaved('saved');
            }
            catch (e) {
                setError(knownRejection(e)?.message ?? 'Not confirmed. Check the list before retrying.');
            }
            finally {
                setBusy(false);
            }
        }}>
      <label className="ops-switch"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)}/>Use fallback on this job</label>
      {enabled && <>
        <label>Fallback harness<Picker ariaLabel="Fallback harness" value={harness} onChange={value => { setHarness(value as HarnessSpec['harness']); setModel(value === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-5'); setEffort('medium'); }} groups={[{ options: [{ value: 'codex', label: 'Codex' }, { value: 'claude-code', label: 'Claude Code' }] }]}/></label>
        <label>Fallback model<input required value={model} onChange={e => setModel(e.target.value)}/></label>
        <label>Fallback effort<Picker ariaLabel="Fallback effort" value={effort} onChange={setEffort} groups={[{ options: (harness === 'codex' ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] : ['medium', 'high', 'xhigh', 'max']).map(value => ({ value, label: value })) }]}/></label>
      </>}
      {error && <p role="alert" className="settings-error">{error}</p>}
      <div className="ops-actions"><button className="btn" disabled={busy || !csrf}>{busy ? 'Saving…' : 'Save'}</button></div>
    </form>
  </Modal>;
}
