import { useCallback, useEffect, useState } from "react";
import { fmtWhen } from "../api";
import { currentSubscription, disablePush, enablePush, pushApi, pushSupport, type PushCategory, type PushStatus } from "../pushClient";
const LABELS: Record<PushCategory, string> = {
    assistant_reply: "Resident's replies", for_you: "For you questions", alert: "Alerts", assistant_progress: "Resident's progress notes",
    digest: "Hourly digest", agent_message: "Other agent messages", agent_files: "Agents' images and files", test: "Tests",
};
const ROUTING: Record<PushStatus["routing"], string> = {
    telegram: "Telegram only (app paused)", both: "Telegram and this app", app_first: "App first, Telegram as fallback", app: "App only",
};
export default function SettingsNotifications() {
    const [status, setStatus] = useState<PushStatus | null>(null);
    const [subscribed, setSubscribed] = useState(false);
    const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
    const load = useCallback(async () => {
        try {
            const [s, sub] = await Promise.all([pushApi.status(), currentSubscription().catch(() => null)]);
            setSubscribed(!!sub && s.subscriptions.some(d => d.active));
            setStatus(s);
        }
        catch (e) {
            setError((e as {
                status?: number;
            }).status === 404 ? "Not available on this hub." : (e as Error).message);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);
    const support = pushSupport();
    const act = async (fn: () => Promise<unknown>, done: string) => {
        if (!status || busy)
            return;
        setBusy(true);
        setError("");
        setMessage("");
        try {
            await fn();
            setMessage(done);
            await load();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    };
    if (!status)
        return error ? <section className="settings-section"><h2>Notifications</h2><p role="alert" className="settings-error">{error}</p></section> : null;
    const on = (Object.keys(LABELS) as PushCategory[]).filter(c => c !== "test" && status.categories[c]).map(c => LABELS[c]);
    const active = status.subscriptions.filter(d => d.active);
    return <section className="settings-section"><h2>Notifications</h2>
    <div className="settings-row"><div><b>This device</b>
      <p>{!status.enabled ? "Not enabled on this hub yet." : !support.ok ? support.reason : subscribed ? "On" : "Off"}{message && <span role="status"> · {message}</span>}</p></div>
      {status.enabled && support.ok && (subscribed
            ? <span className="settings-actions">
            <button className="btn secondary" disabled={busy} onClick={() => act(() => pushApi.test(status.csrf_token), "test sent")}>Send test</button>
            <button className="btn secondary" disabled={busy} onClick={() => act(() => disablePush(status.csrf_token), "")}>Turn off</button>
          </span>
            : <button className="btn" disabled={busy} onClick={() => act(() => enablePush(status.csrf_token), "this device")}>{busy ? "Turning on…" : "Turn on notifications"}</button>)}
    </div>
    {error && <p role="alert" className="settings-error">{error}</p>}
    <div className="settings-row"><div><b>Delivery</b><p>{ROUTING[status.routing]}</p></div></div>
    <div className="settings-row"><div><b>Sent</b><p>{on.join(", ") || "Nothing"}</p></div></div>
    <div className="settings-row"><div><b>Quiet hours</b><p>{status.quiet.start === status.quiet.end ? "Off" : `${status.quiet.start}–${status.quiet.end} (${status.quiet.timeZone}), except replies and alerts`}</p></div></div>
    {active.length > 0 && <details className="settings-details"><summary>Devices ({active.length})</summary>
      <dl className="fleet-facts">{active.map(d => <div key={d.id}><dt>{d.label || d.service}</dt><dd>{d.last_error ? `Failing: ${d.last_error}` : d.last_success_at ? `Last delivered ${fmtWhen(d.last_success_at)}` : "Nothing sent yet"}</dd></div>)}</dl>
    </details>}
  </section>;
}
