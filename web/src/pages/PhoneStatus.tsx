import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { DEVICES_KEY, opsApi } from "../opsApi";
import { lastKnown, readShared } from "../liveRead";
import { pushApi } from "../pushClient";
import { statusRows, type Read, type Row } from "../phoneStatusRows";
import usePageVisible from "../components/usePageVisible";
import "./phone-status.css";
const settle = <T,>(p: Promise<T>, stale?: () => T | undefined): Promise<Read<T>> => p.then(v => ({ state: "ok" as const, v }), (e: unknown) => (e as {
    status?: unknown;
} | null)?.status === 404 ? { state: "missing" as const } : { state: "failed" as const, stale: stale?.() });
const forYouOpen = () => fetch("/api/v1/ledger/for-you?state=open", { credentials: "same-origin", cache: "no-store" })
    .then(r => r.ok ? r.json() as Promise<{
    questions?: {
        urgent: boolean;
    }[];
}> : Promise.reject({ status: r.status }));
export default function PhoneStatus() {
    const [rows, setRows] = useState<Row[] | null>(null);
    const [updated, setUpdated] = useState<Date | null>(null);
    const [failures, setFailures] = useState(0);
    const [pull, setPull] = useState(0);
    const visible = usePageVisible();
    const busy = useRef(false);
    const load = useCallback(async () => {
        if (busy.current)
            return;
        busy.current = true;
        try {
            const [assistant, forYou, devices, push] = await Promise.all([settle(api.residentStatus()), settle(forYouOpen()),
                settle(readShared(DEVICES_KEY, opsApi.devices, 15000), () => lastKnown(DEVICES_KEY)), settle(pushApi.status())]);
            const result = statusRows({ assistant, forYou, devices, push });
            setRows(result.rows);
            setFailures(result.failed);
            if (result.loaded)
                setUpdated(new Date());
        }
        finally {
            busy.current = false;
        }
    }, []);
    useEffect(() => {
        if (!visible)
            return;
        void load();
        const timer = window.setInterval(() => void load(), 30000);
        return () => window.clearInterval(timer);
    }, [visible, load]);
    const start = useRef<number | null>(null);
    const onTouchStart = (e: React.TouchEvent) => { start.current = window.scrollY <= 0 && e.currentTarget.scrollTop <= 0 ? e.touches[0].clientY : null; };
    const onTouchMove = (e: React.TouchEvent) => { if (start.current !== null)
        setPull(Math.max(0, Math.min(90, e.touches[0].clientY - start.current))); };
    const onTouchEnd = () => { if (pull > 70)
        void load(); start.current = null; setPull(0); };
    return <main data-navigation-scroll className="phone-status" aria-label="Status" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}>
    <div className="phone-status-pull" style={{ height: pull }} aria-hidden="true">{pull > 70 ? "Release to refresh" : pull > 10 ? "Pull to refresh" : ""}</div>
    <h1>Status</h1>
    {!rows ? <p className="phone-status-updated">Loading…</p> : <ul className="phone-status-rows">
      {rows.map(r => <li key={r.key}><a className={`phone-status-row tone-${r.tone}`} href={r.href}>
        <span className="phone-status-dot" aria-hidden="true"/>
        <span className="phone-status-text"><b>{r.label}</b>{r.detail && <small>{r.detail}</small>}</span>
        <span className="phone-status-value">{r.value}</span>
      </a></li>)}
    </ul>}
    {(updated || failures > 0) && <p className="phone-status-updated">
      {updated ? `Updated ${updated.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Nothing loaded yet"}
      {failures > 0 && ` · ${failures} couldn't load`}</p>}
  </main>;
}
