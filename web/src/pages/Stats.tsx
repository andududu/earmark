import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api, type StatsReport, type StatsUsage } from "../api";
import { useLiveRead } from "../liveRead";
import { statsPreviewExpiry, statsTransportFailure, validStatsPreview } from "../statsPreviewState";
import { OWNER_NAV_GROUPS, STATS_SECTIONS, chatHref } from "../homeRoute";
import PageSections, { usePageSection } from "../components/PageSections";
import Dropdown from "../components/Dropdown";
import "./stats.css";
const RANGES = [{ value: "24h", label: "Last 24 hours" }, { value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }, { value: "90", label: "Last 90 days" }];
const RANGE_KEY = "earmark.stats.days";
const HARNESS_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", openclaw: "OpenClaw", antigravity: "Antigravity" };
const HARNESS_ORDER = ["claude-code", "codex", "opencode", "openclaw", "antigravity"];
const harnessLabel = (key: string) => HARNESS_LABEL[key] ?? key;
const harnessSeries = (key: string) => { const i = HARNESS_ORDER.indexOf(key); return i < 0 ? "var(--other)" : `var(--series-${i + 1})`; };
const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usdCents = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat();
export const fmtUsd = (n: number) => n > 0 && n < 0.01 ? "<$0.01" : n >= 100 ? usd.format(n) : usdCents.format(n);
export const fmtTokens = (n: number) => compact.format(n);
const fmtDay = (day: string, long = false) => day.includes("T")
    ? new Date(`${day}:00:00Z`).toLocaleTimeString(undefined, { timeZone: "UTC", ...(long ? { weekday: "short" } : {}), hour: "2-digit", minute: "2-digit" })
    : new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { timeZone: "UTC", ...(long ? { weekday: "short" } : {}), day: "numeric", month: "short" });
const rangeText = (data: StatsReport) => data.hours ? `last ${data.hours} hours` : `last ${data.days} days`;
function readRange(): string {
    try {
        const saved = localStorage.getItem(RANGE_KEY);
        return RANGES.some(r => r.value === saved) ? saved! : "30";
    }
    catch {
        return "30";
    }
}
const rangeQuery = (range: string) => range === "24h" ? "hours=24" : `days=${range}`;
function useStatsPreview(range: string, tz: number, visible: boolean) {
    const key = `${range}:${tz}`;
    const [state, setState] = useState<{
        key: string;
        data?: StatsReport;
        error?: unknown;
        loading: boolean;
    }>({ key, loading: true });
    useEffect(() => {
        if (!visible || state.key !== key || !state.data)
            return;
        const timer = setTimeout(() => {
            setState(old => old.key === key && old.data && !validStatsPreview(old.data, range, tz, Date.now())
                ? { ...old, data: undefined, loading: !old.error } : old);
        }, Math.max(1, statsPreviewExpiry(state.data) - Date.now() + 1));
        return () => clearTimeout(timer);
    }, [key, range, tz, visible, state.key, state.data]);
    useEffect(() => {
        if (!visible) {
            setState({ key, loading: true });
            return;
        }
        let gone = false, timer: ReturnType<typeof setTimeout>;
        let opening = true;
        let controller: AbortController;
        setState({ key, loading: true });
        const read = async () => {
            const now = Date.now(), day = (at: number) => Math.floor((at + tz * 60000) / 86400000);
            setState(old => old.data && !validStatsPreview(old.data, range, tz, now)
                ? { key, loading: true } : old);
            controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 20000);
            let again = 60000;
            try {
                const data = await api.statsPreview(rangeQuery(range), tz, controller.signal, opening);
                opening = false;
                if (gone)
                    return;
                if (data && (data.tz !== tz || (data.hours ? `${data.hours}h` : String(data.days)) !== range))
                    throw new Error("The hub returned Stats for a different period. Please try again.");
                if (data && !validStatsPreview(data, range, tz, Date.now()))
                    throw new Error("Stats are unavailable. Please try again.");
                setState({ key, data, loading: !data });
                if (!data)
                    again = 500;
                else if (data.refreshing)
                    again = 2000;
                if (data)
                    again = Math.min(again, Math.max(1, statsPreviewExpiry(data) - Date.now() + 1));
            }
            catch (error) {
                again = 3000;
                if (!gone)
                    setState(old => ({ key, error, loading: false,
                        data: statsTransportFailure(error) && old.key === key && validStatsPreview(old.data, range, tz, Date.now()) ? old.data : undefined }));
            }
            finally {
                clearTimeout(timeout);
                const midnight = (day(Date.now()) + 1) * 86400000 - tz * 60000;
                if (!gone)
                    timer = setTimeout(() => void read(), Math.min(again, Math.max(1, midnight - Date.now() + 1)));
            }
        };
        void read();
        return () => { gone = true; clearTimeout(timer); controller?.abort(); };
    }, [key, range, tz, visible]);
    return state.key === key ? state : { key, loading: true };
}
export default function Stats({ visible }: {
    visible: boolean;
}) {
    const [active, select] = usePageSection("stats", STATS_SECTIONS);
    const [range, setRange] = useState(readRange);
    const tz = -new Date().getTimezoneOffset();
    const { data: shown, error, loading } = useStatsPreview(range, tz, visible);
    const pick = (value: string) => {
        setRange(value);
        try {
            localStorage.setItem(RANGE_KEY, value);
        }
        catch { }
    };
    return <main data-navigation-scroll className="ops-surface settings-page stats-page" hidden={!visible}>
    <PageSections label="Stats" sections={STATS_SECTIONS} active={active} onChange={select} groups={OWNER_NAV_GROUPS} groupActive="stats">
      <div className="section-header stats-header">
        <h1>Stats</h1>
        <div className="stats-freshness small muted">
          {shown ? <time dateTime={shown.generated_at} data-validated-at={shown.validated_at}>As of {new Date(shown.generated_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</time> : <span aria-hidden="true">&nbsp;</span>}
          <span role="status">{loading ? "Loading…" : shown?.refreshing ? "Updating…" : ""}</span>
        </div>
        <Dropdown ariaLabel="Time range" value={range} onChange={pick} options={RANGES}/>
      </div>
      {error ? <p className="settings-error" role="alert">{statsTransportFailure(error) ? "Stats could not update. Trying again shortly." : error instanceof Error ? error.message : "Stats are unavailable."}</p> : null}
      {!error && shown?.refresh_error && <p className="settings-error" role="alert">Stats could not update. The report time is shown above.</p>}
      {active === "overview" && <Overview data={shown} loading={loading} range={range} visible={visible}/>}
      {active === "agents" && <Breakdown data={shown} kind="agents"/>}
      {active === "models" && <Breakdown data={shown} kind="models"/>}
      {active === "devices" && <Breakdown data={shown} kind="devices"/>}
      {active === "projects" && <Breakdown data={shown} kind="projects"/>}
    </PageSections>
  </main>;
}
function UnpricedNote({ data }: {
    data: StatsReport;
}) {
    const unpriced = data.unpriced ?? [];
    if (!unpriced.length)
        return null;
    return <p className="small muted" data-testid="stats-unpriced">No price for {unpriced.map(u => `${u.model} (${fmtTokens(u.tokens)} tokens)`).join(", ")}: cost unknown, not included.</p>;
}
function Overview({ data, loading, range, visible }: {
    data: StatsReport | undefined;
    loading: boolean;
    range: string;
    visible: boolean;
}) {
    const selected = RANGES.find(r => r.value === range)!;
    const tiles: [
        string,
        string,
        StatsUsage | undefined
    ][] = [
        [selected.label, range === "24h" ? "rolling" : range === "7" ? "week" : range === "30" ? "month" : "quarter", data?.totals],
        ["Today", "today", data?.glance.today],
        range === "7" ? ["Last 30 days", "month", data?.glance.month] : ["Last 7 days", "week", data?.glance.week],
    ];
    return <>
    <div className="stats-tiles">
      {tiles.map(([label, key, u]) => {
            return <section key={key} className="stats-tile" aria-label={label}>
          <h2>{label}</h2>
          {u ? <>
            <p className="stats-tile-cost" data-testid={`stats-${key}-cost`}>{fmtUsd(u.cost)}</p>
            <p className="stats-tile-sub"><span title={`${whole.format(u.tokens)} tokens`}>{fmtTokens(u.tokens)} tokens</span><span>{whole.format(u.sessions)} {u.sessions === 1 ? "session" : "sessions"}</span></p>
          </> : <><span className="skeleton stats-skel-cost"/><span className="skeleton stats-skel-sub"/></>}
        </section>;
        })}
    </div>
    <p className="settings-hint stats-note">Recorded harness usage at API prices. Bills and subscription fees are separate.</p>
    <section className="fleet-section" aria-labelledby="stats-daily-title">
      <div className="fleet-section-head"><h2 id="stats-daily-title">{range === "24h" ? "Hourly cost" : "Daily cost"}{data ? <span>{rangeText(data)}</span> : null}</h2></div>
      <DailyChart data={data} loading={loading}/>
    </section>
    <section className="fleet-section" aria-labelledby="stats-harness-title">
      <div className="fleet-section-head"><h2 id="stats-harness-title">By harness</h2></div>
      <Breakdown data={data} kind="harnesses"/>
      
      {data && <UnpricedNote data={data}/>}
    </section>
    <LeadMetricsSection range={range} visible={visible}/>
  </>;
}
const idleText = (minutes: number) => minutes >= 120 ? `${whole.format(Math.round(minutes / 60))} h` : `${whole.format(minutes)} min`;
const weekLabel = (week: string) => new Date(`${week}T12:00:00Z`).toLocaleDateString(undefined, { timeZone: "UTC", day: "numeric", month: "short" });
function LeadMetricsSection({ range, visible }: {
    range: string;
    visible: boolean;
}) {
    const days = range === "24h" ? 1 : Number(range);
    const { data, error } = useLiveRead(`stats-leads:${days}`, signal => api.leadMetrics(days, signal), { active: visible, everyMs: 60000 });
    if (error && !data)
        return <section className="fleet-section" aria-labelledby="stats-leads-title">
    <div className="fleet-section-head"><h2 id="stats-leads-title">Leads</h2></div>
    <p className="small muted">Lead metrics are not available on this hub.</p>
  </section>;
    const h = data?.helpers;
    return <section className="fleet-section stats-leads" aria-labelledby="stats-leads-title" data-testid="stats-leads">
    <div className="fleet-section-head"><h2 id="stats-leads-title">Leads{data ? <span>{days === 1 ? "last 24 hours" : `last ${days} days`}</span> : null}</h2></div>
    {!data || !h ? <span className="skeleton stats-skel-table"/> : <>
      <dl className="stats-lead-figures">
        <div><dt>Helpers per task</dt><dd data-testid="stats-leads-median">{h.tasks ? whole.format(h.median) : "none"}</dd>
          <small>{h.tasks ? `median of ${whole.format(h.tasks)} tasks, ${whole.format(h.five_plus)} with five or more` : "no agent launches"}</small></div>
        <div><dt>Idle lead time</dt><dd data-testid="stats-leads-idle">{data.idle.passes ? idleText(data.idle.minutes) : "none yet"}</dd>
          <small>{data.idle.since ? `recorded since ${new Date(data.idle.since).toLocaleDateString(undefined, { day: "numeric", month: "short" })}` : "recording starts with the idle-lead check"}</small></div>
        <div><dt>Corrections from Owner</dt><dd data-testid="stats-leads-corrections">{data.corrections.length ? whole.format(data.corrections.at(-1)!.count) : "none reported"}</dd>
          <small>{data.corrections.length ? `week of ${weekLabel(data.corrections.at(-1)!.week)}` : "waiting for Resident's weekly count"}</small></div>
      </dl>
      {h.leads.length > 0 && <div className="stats-table-wrap"><table className="stats-table" data-testid="stats-table-leads">
        <thead><tr><th className="stats-name-col">Lead</th><th className="num">Launches</th><th className="num">Tasks</th><th className="num stats-wide">Largest</th><th className="num stats-wide">Five or more</th><th className="num">Idle</th></tr></thead>
        <tbody>{h.leads.map(l => <tr key={l.handle}>
          <td className="stats-name-col"><div className="stats-name"><span>{l.handle}</span></div></td>
          <td className="num">{whole.format(l.launches)}</td><td className="num">{whole.format(l.tasks)}</td>
          <td className="num stats-wide">{whole.format(l.max)}</td><td className="num stats-wide">{whole.format(l.five_plus)}</td>
          <td className="num">{idleText(data.idle.leads.find(i => i.handle === l.handle)?.minutes ?? 0)}</td></tr>)}</tbody>
        {h.other_leads > 0 && <tfoot><tr><td colSpan={6}>{whole.format(h.other_leads)} more leads</td></tr></tfoot>}
      </table></div>}
      {data.corrections.length > 1 && <p className="small muted" data-testid="stats-leads-weeks">Corrections by week: {data.corrections.map(c => `${weekLabel(c.week)} ${whole.format(c.count)}`).join(", ")}</p>}
    </>}
  </section>;
}
function DailyChart({ data, loading }: {
    data: StatsReport | undefined;
    loading: boolean;
}) {
    const box = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(0);
    const [pick, setPick] = useState<number | null>(null);
    const [table, setTable] = useState(false);
    useEffect(() => {
        const el = box.current;
        if (!el)
            return;
        const ro = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
        ro.observe(el);
        return () => ro.disconnect();
    }, [table]);
    const days = data?.by_day ?? [];
    const harnesses = useMemo(() => {
        const seen = new Set<string>();
        for (const d of days)
            for (const [h, c] of Object.entries(d.by_harness))
                if (c > 0)
                    seen.add(h);
        return [...seen].sort((a, b) => (HARNESS_ORDER.indexOf(a) + 1 || 99) - (HARNESS_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
    }, [days]);
    useEffect(() => setPick(null), [data?.days]);
    const max = niceMax(Math.max(0, ...days.map(d => d.cost)));
    const height = 180, axis = 52;
    const plot = Math.max(0, width - axis);
    const slot = days.length ? plot / days.length : 0;
    const bar = Math.max(2, Math.min(28, slot * 0.68));
    const step = [1, 2, 7, 14, 30].find(s => s * slot >= LABEL_PX + 8) ?? 30;
    const tick = (n: number) => max >= 10 ? usd.format(n) : usdCents.format(n);
    const shown = days.length ? days[pick ?? days.length - 1] : undefined;
    const onKey = (e: KeyboardEvent) => {
        if (!days.length || (e.key !== "ArrowLeft" && e.key !== "ArrowRight"))
            return;
        e.preventDefault();
        const at = pick ?? days.length - 1;
        setPick(Math.max(0, Math.min(days.length - 1, at + (e.key === "ArrowLeft" ? -1 : 1))));
    };
    return <div className="stats-chart">
    <div className="stats-chart-top">
      <ul className="stats-legend" aria-label="Harnesses">
        {harnesses.map(h => <li key={h}><i style={{ background: harnessSeries(h) }}/>{harnessLabel(h)}</li>)}
      </ul>
      <button type="button" className="btn secondary stats-view-toggle" aria-pressed={table} onClick={() => setTable(!table)}>{table ? "Chart" : "Table"}</button>
    </div>
    <p className="stats-readout" aria-live="polite">{shown ? <>
      <b>{fmtDay(shown.day, true)}</b> <span>{fmtUsd(shown.cost)}</span> <span className="muted">{fmtTokens(shown.tokens)} tokens</span>
      {harnesses.filter(h => shown.by_harness[h]).map(h => <span key={h} className="muted"> · {harnessLabel(h)} {fmtUsd(shown.by_harness[h])}</span>)}
    </> : loading ? " " : "No usage in this range."}</p>
    {table ? <div className="stats-table-wrap stats-day-table"><table className="stats-table">
      <thead><tr><th scope="col">{data?.hours ? "Hour" : "Day"}</th><th scope="col" className="num">Cost</th><th scope="col" className="num">Tokens</th></tr></thead>
      <tbody>{[...days].reverse().map(d => <tr key={d.day}><td>{fmtDay(d.day, true)}</td><td className="num">{fmtUsd(d.cost)}</td><td className="num">{fmtTokens(d.tokens)}</td></tr>)}</tbody>
    </table></div> : <div ref={box} className="stats-plot" style={{ height }} tabIndex={0} onKeyDown={onKey} role="img" aria-label={days.length ? `Daily cost at API prices, ${fmtDay(days[0].day)} to ${fmtDay(days[days.length - 1].day)}, highest ${fmtUsd(Math.max(...days.map(d => d.cost)))}. Use the arrow keys to read each day.` : "Daily cost"}>
      {width > 0 && days.length > 0 && <svg width={width} height={height} aria-hidden="true">
        {[0, 0.5, 1].map(f => {
                    const y = Math.round(8 + (height - 30) * (1 - f)) + 0.5;
                    return <g key={f}>
            <line x1={axis} x2={width} y1={y} y2={y} className={f === 0 ? "stats-baseline" : "stats-grid"}/>
            <text x={axis - 8} y={y + 4} textAnchor="end" className="stats-axis">{tick(max * f)}</text>
          </g>;
                })}
        {days.map((d, i) => {
                    const x = axis + i * slot + (slot - bar) / 2;
                    const base = 8 + (height - 30);
                    let top = base;
                    const parts = harnesses.filter(h => (d.by_harness[h] ?? 0) > 0);
                    const other = Math.max(0, d.cost - parts.reduce((s, h) => s + d.by_harness[h], 0));
                    const segs: [
                        string,
                        number
                    ][] = [...parts.map(h => [harnessSeries(h), d.by_harness[h]] as [
                            string,
                            number
                        ]), ...(other > max * 0.002 ? [["var(--other)", other] as [
                                string,
                                number
                            ]] : [])];
                    return <g key={d.day} className={pick === i ? "picked" : ""}>
            {segs.map(([fill, cost], k) => {
                            const h = max ? (cost / max) * (height - 30) : 0;
                            const y = top - h;
                            top = y;
                            const gap = k > 0 ? 2 : 0;
                            const hh = Math.max(0, h - gap);
                            if (hh < 0.5)
                                return null;
                            return k === segs.length - 1 ? <path key={k} d={roundTop(x, y, bar, hh, Math.min(4, bar / 2, hh))} fill={fill}/>
                                : <rect key={k} x={x} y={y + gap} width={bar} height={hh} fill={fill}/>;
                        })}
            {(days.length - 1 - i) % step === 0 && (() => {
                            const mid = axis + i * slot + slot / 2;
                            const [at, anchor]: [
                                number,
                                "start" | "end" | "middle"
                            ] = mid - LABEL_PX / 2 < axis ? [axis, "start"] : mid + LABEL_PX / 2 > width ? [width, "end"] : [mid, "middle"];
                            return <text x={at} y={height - 6} textAnchor={anchor} className="stats-axis">{fmtDay(d.day)}</text>;
                        })()}
            <rect x={axis + i * slot} y={0} width={slot} height={height} fill="transparent" onPointerEnter={() => setPick(i)} onClick={() => setPick(i)}/>
          </g>;
                })}
      </svg>}
    </div>}
  </div>;
}
const LABEL_PX = 40;
function roundTop(x: number, y: number, w: number, h: number, r: number) {
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
function niceMax(n: number) {
    if (n <= 0)
        return 1;
    const p = 10 ** Math.floor(Math.log10(n));
    return ([1, 2, 2.5, 5, 10].find(m => m * p >= n) ?? 10) * p;
}
type Kind = "agents" | "harnesses" | "models" | "devices" | "projects";
type Row = StatsUsage & {
    key: string;
    label: string;
    href?: string;
    detail?: string;
};
type SortKey = "label" | "cost" | "tokens" | "output" | "sessions";
const TITLES: Record<Kind, string> = { agents: "Agent", harnesses: "Harness", models: "Model", devices: "Device", projects: "Project" };
function rowsFor(data: StatsReport, kind: Kind): Row[] {
    switch (kind) {
        case "agents": return data.by_agent.map(a => ({ ...a, key: a.handle, label: a.name, href: chatHref(a.handle),
            detail: [a.machine, a.harness && harnessLabel(a.harness)].filter(Boolean).join(" · ") }));
        case "harnesses": return data.by_harness.map(r => ({ ...r, label: harnessLabel(r.key) }));
        case "models": return data.by_model;
        case "devices": return data.by_device;
        case "projects": return data.by_project;
    }
}
function Breakdown({ data, kind }: {
    data: StatsReport | undefined;
    kind: Kind;
}) {
    const [sort, setSort] = useState<{
        key: SortKey;
        desc: boolean;
    }>({ key: "cost", desc: true });
    if (!data)
        return <div className="stats-table-wrap"><span className="skeleton stats-skel-table"/></div>;
    const rows = rowsFor(data, kind);
    const sorted = [...rows].sort((a, b) => {
        const d = sort.key === "label" ? a.label.localeCompare(b.label) : a[sort.key] - b[sort.key];
        return (sort.desc ? -d : d) || a.key.localeCompare(b.key);
    });
    const total = data.totals.cost || 1;
    const head = (key: SortKey, label: string, cls = "") => {
        const on = sort.key === key;
        return <th scope="col" className={cls} aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button type="button" onClick={() => setSort({ key, desc: on ? !sort.desc : key !== "label" })}>
        {label}<span className="stats-sort" aria-hidden="true">{on ? (sort.desc ? "↓" : "↑") : ""}</span>
      </button>
    </th>;
    };
    const un = data.unregistered;
    const other = data.other_agents;
    return <div className="stats-table-wrap">
    {kind !== "harnesses" && <p className="stats-range-total">{fmtUsd(data.totals.cost)} · {fmtTokens(data.totals.tokens)} tokens in the {rangeText(data)}{kind === "agents" && data.by_agent.length >= 50 ? " · top 50 agents" : ""}</p>}
    {kind !== "harnesses" && <UnpricedNote data={data}/>}
    {!rows.length ? <p className="small muted">No usage in this range.</p> : <table className="stats-table" data-testid={`stats-table-${kind}`}>
      <thead><tr>
        {head("label", TITLES[kind], "stats-name-col")}
        {head("cost", "Cost", "num")}
        {head("tokens", "Tokens", "num")}
        {head("output", "Output", "num stats-wide")}
        {head("sessions", "Sessions", "num stats-wide")}
      </tr></thead>
      <tbody>{sorted.map(r => <tr key={r.key}>
        <td className="stats-name-col">
          <div className="stats-name">{r.href ? <a href={r.href}>{r.label}</a> : <span>{r.label}</span>}{r.detail && <small>{r.detail}</small>}</div>
          <div className="stats-share" aria-hidden="true"><i style={{ width: `${Math.min(100, (r.cost / total) * 100)}%` }}/></div>
        </td>
        <td className="num">{fmtUsd(r.cost)}<small className="stats-pct">{Math.round((r.cost / total) * 100)}%</small></td>
        <td className="num" title={`${whole.format(r.tokens)} tokens`}>{fmtTokens(r.tokens)}</td>
        <td className="num stats-wide">{fmtTokens(r.output)}</td>
        <td className="num stats-wide">{whole.format(r.sessions)}</td>
      </tr>)}</tbody>
      {kind === "agents" && (un.sessions > 0 || (other && other.agents > 0)) && <tfoot>{other && other.agents > 0 && <tr>
        <td className="stats-name-col"><div className="stats-name"><span>{whole.format(other.agents)} other agents</span></div></td>
        <td className="num">{fmtUsd(other.cost)}</td><td className="num">{fmtTokens(other.tokens)}</td>
        <td className="num stats-wide">{fmtTokens(other.output)}</td><td className="num stats-wide">{whole.format(other.sessions)}</td>
      </tr>}{un.sessions > 0 && <tr>
        <td className="stats-name-col"><div className="stats-name"><span>Sessions without an agent name</span></div></td>
        <td className="num">{fmtUsd(un.cost)}</td><td className="num">{fmtTokens(un.tokens)}</td>
        <td className="num stats-wide">{fmtTokens(un.output)}</td><td className="num stats-wide">{whole.format(un.sessions)}</td>
      </tr>}</tfoot>}
    </table>}
  </div>;
}
