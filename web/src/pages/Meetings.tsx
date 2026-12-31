import { useCallback, useEffect, useRef, useState } from "react";
import { meetingsHref } from "../homeRoute";
import usePageVisible from "../components/usePageVisible";
import "./meetings.css";
type Status = "requested" | "starting" | "recording" | "uploading" | "transcribing" | "done" | "failed" | "expired" | "declined";
interface Meeting {
    id: string;
    machine: string;
    title: string;
    status: Status;
    started_at: string | null;
    stopped_at: string | null;
    requested_at: string;
    stop_requested_at: string | null;
    error: string | null;
    live: boolean;
}
interface Segment {
    seq: number;
    channel: "me" | "others";
    speaker: string | null;
    start_ms: number;
    end_ms: number;
    text: string;
}
interface Detail {
    meeting: Meeting;
    segments: Segment[];
    live_transcript: boolean;
    csrf_token: string | null;
    notes: {
        summary: string;
        decisions: string[];
        action_items: string[];
        author: string;
        updated_at: string;
    } | null;
    my_notes: {
        text: string;
        updated_at: string;
    } | null;
    live: {
        segments: Segment[];
        pieces: {
            done: number;
            silent: number;
            failed: number;
            dropped: number;
            waiting: number;
        };
        last_error: string | null;
        mode?: "stream" | "pieces" | null;
        partial?: Partial<Record<"me" | "others", string>>;
    };
}
interface Refusal {
    retry_transcribed?: boolean;
    retry_uploaded?: number;
    retry_removed?: number;
    retry_missing?: number;
    retry_error?: string | null;
    partial_only?: number;
    machine: string;
    id: string;
    recorded_at: string;
    duration_ms: number;
    location: string;
    visible_at: string | null;
    delete_after: string | null;
    choice: "pending" | "keep" | "delete";
    applied: number;
}
interface List {
    refused_recordings?: Refusal[];
    enabled: boolean;
    live_transcript: boolean;
    meetings: Meeting[];
    csrf_token: string | null;
}
const BASE = "/api/v1/ledger/meetings";
const ACTIVE: Status[] = ["requested", "starting", "recording", "uploading", "transcribing"];
const read = async <T,>(url: string): Promise<T> => {
    const r = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (!r.ok)
        throw Object.assign(new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`), { status: r.status });
    return r.json() as Promise<T>;
};
const write = async <T,>(url: string, method: string, csrf: string, body: unknown, keepalive = false): Promise<T> => {
    const r = await fetch(url, { method, credentials: "same-origin", keepalive, headers: { "content-type": "application/json", "x-earmark-csrf": csrf }, body: JSON.stringify(body) });
    if (!r.ok)
        throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
    return r.json() as Promise<T>;
};
const clock = (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
};
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const length = (m: Meeting, now: number) => m.started_at ? clock((m.status === "recording" ? now : Date.parse(m.stopped_at ?? m.started_at)) - Date.parse(m.started_at)) : null;
const title = (m: Meeting) => m.title || "Meeting";
const STATUS: Record<Status, string> = { requested: "Waiting for the Mac", starting: "Starting", recording: "Recording", uploading: "Uploading",
    transcribing: "Transcribing", done: "Done", failed: "Failed", expired: "Not started", declined: "Declined" };
const who = (s: Segment) => s.channel === "me" ? "Me" : s.speaker ? `Others · ${s.speaker.replace(/^speaker_(\d+)$/, (_, n) => `speaker ${Number(n) + 1}`)}` : "Others";
function StatusChip({ m }: {
    m: Meeting;
}) {
    const tone = m.status === "recording" ? "recording" : m.status === "failed" ? "failed" : m.status === "done" ? "done" : "";
    return <span className={`chip meeting-status ${tone}`}>{m.status === "recording" && <span className="meeting-dot" aria-hidden="true"/>}{STATUS[m.status]}</span>;
}
function useNow(on: boolean) {
    const [now, setNow] = useState(Date.now());
    useEffect(() => { if (!on)
        return; const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, [on]);
    return now;
}
export default function Meetings({ id, panel = false }: {
    id: string | null;
    panel?: boolean;
}) {
    return id ? <MeetingPage key={id} id={id} panel={panel}/> : <MeetingList />;
}
const PANEL_WIDTH = 440;
function popOut(id: string): boolean {
    const s = window.screen as Screen & {
        availLeft?: number;
        availTop?: number;
    };
    const width = Math.min(PANEL_WIDTH, s.availWidth), left = (s.availLeft ?? 0) + s.availWidth - width, top = s.availTop ?? 0;
    const opened = window.open(`${window.location.pathname}${meetingsHref(id, true)}`, `earmark-meeting-${id}`, `popup,width=${width},height=${s.availHeight},left=${left},top=${top}`);
    opened?.focus();
    return !!opened;
}
function MeetingList() {
    const [list, setList] = useState<List | null>(null);
    const [error, setError] = useState("");
    const visible = usePageVisible();
    const active = !!list?.meetings.some(m => ACTIVE.includes(m.status));
    const now = useNow(active);
    useEffect(() => {
        if (!visible)
            return;
        let stop = false;
        const load = () => read<List>(BASE).then(v => { if (!stop) {
            setList(v);
            setError("");
        } }, e => { if (!stop)
            setError(e.message); });
        void load();
        const t = window.setInterval(load, active ? 5000 : 30000);
        return () => { stop = true; window.clearInterval(t); };
    }, [visible, active]);
    return <main data-navigation-scroll className="meetings-surface" aria-label="Meetings">
    <div className="meetings-column">
      <h1>Meetings</h1>
      {error && <p className="meetings-error" role="alert">{error}</p>}
      {!list && !error && <p className="small">Loading…</p>}
      {list?.refused_recordings?.map(r => <RefusalNotice key={`${r.machine}/${r.id}`} recording={r} csrf={list.csrf_token} onChange={value => setList(current => current ? { ...current, refused_recordings: current.refused_recordings?.map(old => old.machine === value.machine && old.id === value.id ? value : old) } : current)}/>)}
      {list && !list.enabled && <p className="small">Meeting recording is off on this hub.</p>}
      {list && list.enabled && !list.meetings.length && <p className="small">No meetings yet. Start one from the Earmark menu on a Mac: Record meeting.</p>}
      {!!list?.meetings.length && <ul className="meetings-list">{list.meetings.map(m => <li key={m.id}><a className="meetings-row" href={meetingsHref(m.id)}>
          <span className="meetings-row-title">{title(m)}</span>
          <span className="meetings-row-meta">{when(m.started_at ?? m.requested_at)} · {m.machine}{length(m, now) ? ` · ${length(m, now)}` : ""}</span>
          <StatusChip m={m}/>
        </a></li>)}</ul>}
    </div>
  </main>;
}
function RefusalNotice({ recording: r, csrf, onChange }: {
    recording: Refusal;
    csrf: string | null;
    onChange: (r: Refusal) => void;
}) {
    const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
    const attempted = useRef(false), visible = usePageVisible();
    const dated = (iso: string) => new Date(iso).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    useEffect(() => {
        if (!visible || !csrf || r.visible_at || attempted.current)
            return;
        attempted.current = true;
        void write<{
            refusal: Refusal;
        }>(`${BASE}/refused/visible`, "POST", csrf, { machine: r.machine, id: r.id })
            .then(v => onChange(v.refusal), () => setProblem("Could not confirm the deletion date. Reload to check."));
    }, [visible, csrf, r.machine, r.id, r.visible_at, onChange]);
    const choose = async (choice: "keep" | "delete") => {
        if (!csrf)
            return;
        setBusy(true);
        setProblem("");
        try {
            const v = await write<{
                refusal: Refusal;
            }>(`${BASE}/refused/choice`, "POST", csrf, { machine: r.machine, id: r.id, choice });
            onChange(v.refusal);
        }
        catch (e) {
            setProblem((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    };
    return <section className="meeting-refusal" aria-label={(r.retry_uploaded || r.retry_transcribed) ? "Local recording copy" : r.partial_only ? "Recording ending not uploaded" : "Recording not uploaded"}>
    <h2>{(r.retry_uploaded || r.retry_transcribed) ? "Local recording copy" : r.partial_only ? "Recording ending not uploaded" : "Recording not uploaded"}</h2>
    {!!r.retry_uploaded && <p>Uploaded to the hub. A copy is still on this computer.</p>}
    {r.retry_transcribed && !r.retry_uploaded && !r.retry_missing && <p>The transcript is on the hub. A copy of the audio is still on this computer.</p>}
    {!!r.partial_only && <p>The rest of this recording was uploaded.</p>}
    <p>{dated(r.recorded_at)} · {clock(r.duration_ms)} · {r.machine}</p>
    <p className="meeting-refusal-path">{r.location}</p>
    <p>{r.choice === "keep" ? r.applied ? "Kept on this computer until you delete it." : "Keep requested. Waiting for this computer."
            : r.choice === "delete" ? r.applied ? "Deleted from this computer." : "Delete requested. Waiting for this computer."
                : r.delete_after ? `Deleted automatically after ${dated(r.delete_after)} unless you choose Keep.` : "The deletion countdown has not started."}</p>
    {csrf && r.choice !== "delete" && <div className="meeting-refusal-actions">
      {r.choice === "pending" && <button className="btn secondary" disabled={busy} onClick={() => void choose("keep")}>Keep</button>}
      <button className="btn secondary" disabled={busy} onClick={() => void choose("delete")}>Delete</button>
    </div>}
    {r.retry_removed ? <p className="meetings-error">This meeting was removed from the hub. The recording is still on this computer. Automatic retry has stopped.</p>
            : !!r.retry_missing && <p className="meetings-error">{r.retry_transcribed ? "The transcript is on the hub. This is the only copy of the audio." : "The hub no longer has this recording. This is the only copy."}</p>}
    {r.retry_error && <p className="meetings-error">Automatic retry stopped: {r.retry_error}</p>}
    {problem && <p className="meetings-error" role="alert">{problem}</p>}
  </section>;
}
type Tab = "notes" | "transcript" | "summary";
function MeetingPage({ id, panel }: {
    id: string;
    panel: boolean;
}) {
    const [detail, setDetail] = useState<Detail | null>(null);
    const [error, setError] = useState("");
    const [failedReads, setFailedReads] = useState(0);
    const [tab, setTab] = useState<Tab>("notes");
    const picked = useRef(false);
    const pick = (t: Tab) => { picked.current = true; setTab(t); };
    const visible = usePageVisible();
    const status = detail?.meeting.status;
    const busy = !!status && ACTIVE.includes(status);
    const now = useNow(status === "recording");
    const load = useCallback(() => read<Detail>(`${BASE}/${id}`).then(v => { setDetail(v); setError(""); setFailedReads(0); }, e => {
        const code = (e as {
            status?: number;
        }).status;
        if (code === 404)
            setError("This recording has not reached the hub yet.");
        else if (code === 401)
            setError(e.message);
        setFailedReads(n => n + 1);
    }), [id]);
    const waiting = !detail && failedReads < 40;
    useEffect(() => {
        if (!visible)
            return;
        void load();
        const t = window.setInterval(load, status === "recording" ? 1000 : busy || waiting ? 3000 : 30000);
        return () => window.clearInterval(t);
    }, [visible, busy, waiting, status, load]);
    useEffect(() => {
        if (!picked.current && status && ["requested", "starting", "recording"].includes(status)) {
            picked.current = true;
            setTab("transcript");
        }
    }, [status]);
    const surface = `meetings-surface${panel ? " meetings-panel" : ""}`;
    const back = panel ? null : <a className="meetings-back" href={meetingsHref()}>All meetings</a>;
    if (error && !detail)
        return <main className={surface}><div className="meetings-column">
    {back}<p className={waiting ? "small" : "meetings-error"} role="alert">{error}</p></div></main>;
    if (!detail)
        return <main className={surface}><div className="meetings-column"><p className="small">Loading…</p></div></main>;
    const m = detail.meeting;
    return <main data-navigation-scroll className={surface} aria-label={title(m)}>
    <div className="meetings-column">
      {back}
      <header className="meeting-head">
        <div className="meeting-title-row">
          <h1>{title(m)}</h1>
          {!panel && <button className="btn secondary meeting-popout" title="Open in a window on the right of the screen" onClick={() => popOut(id)}>Pop out</button>}
        </div>
        <div className="meeting-meta">
          <StatusChip m={m}/>
          <span>{when(m.started_at ?? m.requested_at)} · {m.machine}{length(m, now) ? ` · ${length(m, now)}` : ""}</span>
          {failedReads > 1 && <span className="meetings-warn">Not updating</span>}
        </div>
        {m.status === "failed" && m.error && <p className="meetings-error">{m.error}</p>}
      </header>
      <div className="meeting-tabs" role="tablist">
        {(["notes", "transcript", "summary"] as Tab[]).map(t => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => pick(t)}>
          {t === "notes" ? "My notes" : t === "transcript" ? "Transcript" : "Summary"}</button>)}
      </div>
      <div hidden={tab !== "notes"}><MyNotes id={id} detail={detail}/></div>
      {tab === "transcript" && <Transcript detail={detail}/>}
      {tab === "summary" && <Summary detail={detail}/>}
      {m.status === "recording" && detail.csrf_token && <StopBar id={id} meeting={m} csrf={detail.csrf_token} onDone={load}/>}
    </div>
  </main>;
}
function MyNotes({ id, detail }: {
    id: string;
    detail: Detail;
}) {
    const [text, setText] = useState(detail.my_notes?.text ?? "");
    const [state, setState] = useState<"saved" | "editing" | "saving" | "error">("saved");
    const [problem, setProblem] = useState("");
    const pending = useRef<string | null>(null), timer = useRef<number | null>(null), csrf = useRef(detail.csrf_token);
    csrf.current = detail.csrf_token;
    const save = useCallback(async (keepalive = false) => {
        if (timer.current) {
            window.clearTimeout(timer.current);
            timer.current = null;
        }
        const value = pending.current;
        if (value === null || !csrf.current)
            return;
        pending.current = null;
        setState("saving");
        try {
            await write(`${BASE}/${id}/my-notes`, "PUT", csrf.current, { text: value }, keepalive);
            if (pending.current === null)
                setState("saved");
        }
        catch (e) {
            if (pending.current === null)
                pending.current = value;
            setState("error");
            setProblem((e as Error).message);
        }
    }, [id]);
    useEffect(() => {
        const flush = () => { if (pending.current !== null)
            void save(true); };
        window.addEventListener("pagehide", flush);
        return () => { window.removeEventListener("pagehide", flush); flush(); };
    }, [save]);
    const change = (v: string) => {
        setText(v);
        pending.current = v;
        setState("editing");
        if (timer.current)
            window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => void save(), 800);
    };
    if (!detail.csrf_token)
        return <div className="meeting-notes">
    {text ? <p className="meeting-notes-read">{text}</p> : <p className="small">No notes.</p>}
    <p className="small">Notes are written from the signed-in dashboard.</p></div>;
    return <div className="meeting-notes">
    <textarea aria-label="My notes" value={text} placeholder="Write your notes here. They go into the summary at the end." maxLength={20000} onChange={e => change(e.target.value)} onBlur={() => void save()}/>
    <p className={`small meeting-save ${state}`} aria-live="polite">{state === "saving" ? "Saving…" : state === "editing" ? "" : state === "error" ? `Not saved: ${problem}` : text ? "Saved" : ""}</p>
  </div>;
}
function Transcript({ detail }: {
    detail: Detail;
}) {
    const m = detail.meeting, provisional = !detail.segments.length && !!detail.live.segments.length;
    const segments = detail.segments.length ? detail.segments : detail.live.segments;
    const end = useRef<HTMLDivElement>(null), follow = useRef(true);
    useEffect(() => {
        const onScroll = () => {
            const box = end.current?.closest<HTMLElement>(".meetings-panel");
            follow.current = box ? box.scrollTop + box.clientHeight >= box.scrollHeight - 120 : window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
        };
        window.addEventListener("scroll", onScroll, { passive: true, capture: true });
        return () => window.removeEventListener("scroll", onScroll, { capture: true });
    }, []);
    const recording = ["recording", "uploading"].includes(m.status);
    const partial = recording ? (["me", "others"] as const).filter(t => detail.live.partial?.[t]).map(t => ({ channel: t, text: detail.live.partial![t]! })) : [];
    useEffect(() => { if (follow.current && m.status === "recording")
        end.current?.scrollIntoView({ block: "end" }); }, [segments.length, partial.map(p => p.text).join("|"), m.status]);
    const note = recording ? (!detail.live_transcript ? "Live text is off on this hub. The transcript appears after you stop."
        : detail.live.mode === "stream" ? "Live. The full transcript replaces it when you stop."
            : "Live, about half a minute behind. The full transcript replaces it when you stop.")
        : m.status === "transcribing" ? "Making the full transcript…" : provisional ? "The full transcript did not finish; this is the live one." : "";
    return <section className="meeting-transcript" aria-label="Transcript">
    {note && <p className="small">{note}</p>}
    {detail.live.last_error && recording && <p className="meetings-warn">Some live text is missing: {detail.live.last_error}</p>}
    {!segments.length && !note && <p className="small">No transcript.</p>}
    <ol>{segments.map(s => <li key={`${provisional ? "l" : "f"}${s.seq}`} className={s.channel}>
      <span className="meeting-turn-head"><b>{who(s)}</b><time>{clock(s.start_ms)}</time></span>
      <span className="meeting-turn-text">{s.text}</span></li>)}
      {partial.map(p => <li key={`p-${p.channel}`} className={`${p.channel} partial`} aria-live="polite">
        <span className="meeting-turn-head"><b>{p.channel === "me" ? "Me" : "Others"}</b></span>
        <span className="meeting-turn-text">{p.text}</span></li>)}</ol>
    <div ref={end}/>
  </section>;
}
function Summary({ detail }: {
    detail: Detail;
}) {
    const n = detail.notes;
    if (!n)
        return <section className="meeting-summary"><p className="small">{detail.meeting.status === "done" ? "No summary yet." : "The summary is written after the meeting."}</p></section>;
    return <section className="meeting-summary" aria-label="Summary">
    <p>{n.summary}</p>
    {!!n.decisions.length && <><h2>Decisions</h2><ul>{n.decisions.map((d, i) => <li key={i}>{d}</li>)}</ul></>}
    {!!n.action_items.length && <><h2>Action items</h2><ul>{n.action_items.map((d, i) => <li key={i}>{d}</li>)}</ul></>}
    <p className="small">By {n.author}, from the transcript and your notes.</p>
  </section>;
}
function StopBar({ id, meeting, csrf, onDone }: {
    id: string;
    meeting: Meeting;
    csrf: string;
    onDone: () => void;
}) {
    const [sending, setSending] = useState(false), [problem, setProblem] = useState("");
    const asked = !!meeting.stop_requested_at;
    const stop = async () => {
        setSending(true);
        setProblem("");
        try {
            await write(`${BASE}/${id}/stop`, "POST", csrf, {});
            onDone();
        }
        catch (e) {
            setProblem((e as Error).message);
        }
        finally {
            setSending(false);
        }
    };
    return <div className="meeting-stopbar">
    <button className="btn secondary" disabled={sending || asked} onClick={() => void stop()}>{asked ? "Stopping…" : "Stop recording"}</button>
    {problem && <span className="meetings-error">{problem}</span>}
  </div>;
}
