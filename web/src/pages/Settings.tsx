import { useCallback, useEffect, useState } from "react";
import { BUILD_ID } from "../buildUpdate";
import { api, fmtWhen, type Machine, type Status, type IgnoredFolder, type ConfigView } from "../api";
import Icon from "../components/Icon";
import { OWNER_NAV_GROUPS, type SettingsSection } from "../homeRoute";
import Modal from "../components/Modal";
import Picker from "../components/Picker";
import PageSections from "../components/PageSections";
import AccessTokensCard from "../components/AccessTokensCard";
import SettingsGuidance from "../components/SettingsGuidance";
import SettingsCredentials from "../components/SettingsCredentials";
import SettingsLogins from "../components/SettingsLogins";
import SettingsNotifications from "../components/SettingsNotifications";
import SettingsVoice from "../components/SettingsVoice";
export default function Settings({ section, username, onAuthChanged }: {
    section: SettingsSection;
    username: string | null;
    onAuthChanged: () => void;
}) {
    const [status, setStatus] = useState<Status | null>(null);
    useEffect(() => { api.status().then(setStatus).catch(() => { }); }, []);
    return <main data-navigation-scroll className="settings-surface settings-page" aria-label="Settings">
    <PageSections label="Settings" sections={[]} active={section} onChange={() => { }} groups={OWNER_NAV_GROUPS} groupActive={`settings:${section}`}>
      {section === "account" && <><AccountCard username={username} onAuthChanged={onAuthChanged}/>{username && <SettingsNotifications />}</>}
      {section === "keys" && <section className="settings-section"><h2>Keys</h2><SettingsCredentials provider="openrouter-doctor"/></section>}
      {section === "voice" && <SettingsVoice />}
      {section === "logins" && <SettingsLogins />}
      {section === "guidelines" && <SettingsGuidance />}
      {section === "guests" && <AccessTokensCard signedIn={!!username}/>}
      {section === "privacy" && <><CollectionSourcesCard /><IgnoredFoldersCard machine={status?.machineName || ""}/></>}
      {section === "data" && <DataCard status={status}/>}
    </PageSections>
  </main>;
}
function CollectionSourcesCard() {
    const [config, setConfig] = useState<ConfigView | null>(null), [error, setError] = useState("");
    useEffect(() => { api.config().then(setConfig).catch(() => setError("Could not load collection settings.")); }, []);
    const sources = [["claudeCode", "Claude Code"], ["codex", "Codex"], ["opencode", "OpenCode"], ["openclaw", "OpenClaw"], ["antigravity", "Antigravity"]] as const;
    return <section className="settings-section" aria-label="Log collection"><h2>Log collection</h2>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {config && <><p className="settings-hint">Collection on {config.machineName}. Other computers keep their own settings.</p>
      {sources.map(([key, label]) => <div className="settings-row" key={key}><div><b>{label}</b>{key === "openclaw" && <p>Off by default. Enabling it can collect personal chats, prompts, replies and tool details.</p>}</div><span>{config.sources[key] === true ? "On" : "Off"}</span></div>)}
    </>}
  </section>;
}
function IgnoredFoldersCard({ machine: current }: {
    machine: string;
}) {
    const [folders, setFolders] = useState<IgnoredFolder[]>([]), [machines, setMachines] = useState<Machine[]>([]);
    const [adding, setAdding] = useState(false), [machine, setMachine] = useState(current), [folder, setFolder] = useState("");
    const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
    const load = useCallback(async () => { try {
        const [f, m] = await Promise.all([api.ignoredFolders(), api.machines()]);
        setFolders(f);
        setMachines(m);
    }
    catch (e) {
        setError((e as Error).message);
    } }, []);
    useEffect(() => { void load(); }, [load]);
    return <section className="settings-section"><div className="settings-section-heading"><h2>Ignored folders</h2><button className="btn secondary" onClick={() => { setMachine(current || machines[0]?.name || ""); setError(""); setAdding(true); }}><Icon name="plus"/> Ignore folder</button></div>
    {message && <p className="settings-success" role="status">{message}</p>}{error && !adding && <p className="settings-error" role="alert">{error}</p>}
    <div className="settings-rules">{folders.map((f) => <div className="settings-rule" key={f.id}><div><code>{f.path}</code><p>{f.machine}</p></div><button className="linkish small" disabled={busy} aria-label={`Stop ignoring ${f.path}`} onClick={async () => { setBusy(true); setError(""); try {
        await api.unignoreFolder(f.id);
        await load();
        setMessage("Removed. Removed history stays excluded.");
    }
    catch (e) {
        setError((e as Error).message);
    }
    finally {
        setBusy(false);
    } }}>Remove</button></div>)}</div>
    {!folders.length && <p className="settings-hint">None.</p>}
    {adding && <Modal title="Ignore a folder" onClose={() => { if (!busy)
            setAdding(false); }}><form className="settings-form" onSubmit={async (e) => { e.preventDefault(); if (busy)
            return; setBusy(true); setError(""); try {
            const r = await api.ignoreFolder(machine, folder);
            await load();
            setAdding(false);
            setFolder("");
            setMessage(`Folder ignored. ${r.removed_sessions} ${r.removed_sessions === 1 ? "session" : "sessions"} removed.`);
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        } }}>
      <label>Device<Picker ariaLabel="Device" value={machine} onChange={setMachine} groups={[{ options: machines.map((m) => ({ value: m.name, label: m.name })) }]}/></label>
      <label>Folder path<input required autoComplete="off" placeholder="/home/example/private-project" value={folder} onChange={(e) => setFolder(e.target.value)}/></label>
      <p className="settings-hint">Deletes its collected history (not from old backups).</p>
      {error && <p className="settings-error" role="alert">{error}</p>}<button className="btn" disabled={busy || !machine || !folder}>{busy ? "Ignoring…" : "Ignore and delete history"}</button>
    </form></Modal>}
  </section>;
}
function AccountCard({ username, onAuthChanged }: {
    username: string | null;
    onAuthChanged: () => void;
}) {
    const [editing, setEditing] = useState(false), [current, setCurrent] = useState(""), [next, setNext] = useState("");
    const [error, setError] = useState(""), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
    return <section className="settings-section"><h2>Account</h2>
    <div className="settings-row"><div><b>{username || "No account yet"}</b>{!username && <p>Create one from the banner above.</p>}</div>{username && <button className="btn secondary" disabled={busy} onClick={async () => { setBusy(true); try {
        await api.logout();
        onAuthChanged();
    }
    catch (e) {
        setError((e as Error).message);
    }
    finally {
        setBusy(false);
    } }}>Sign out</button>}</div>
    <div className="settings-row"><div><b>Version</b><p className="mono">{BUILD_ID ?? "development"}</p></div></div>
    {username && <div className="settings-row"><div><b>Password</b></div><button className="btn secondary" onClick={() => { setError(""); setEditing(true); }}>Change password</button></div>}
    {message && <p role="status" className="settings-success">{message}</p>}{error && !editing && <p role="alert" className="settings-error">{error}</p>}
    {editing && <Modal title="Change password" onClose={() => { if (!busy) {
            setEditing(false);
            setCurrent("");
            setNext("");
        } }}><form className="settings-form" onSubmit={async (e) => { e.preventDefault(); if (busy)
            return; setBusy(true); setError(""); try {
            await api.changePassword(current, next);
            setEditing(false);
            setCurrent("");
            setNext("");
            setMessage("Password changed. Other sign-ins were ended; this browser stays signed in.");
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        } }}>
      <label>Current password<input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)}/></label><label>New password<input aria-label="New password" type="password" autoComplete="new-password" minLength={8} required value={next} onChange={(e) => setNext(e.target.value)}/><small>At least 8 characters. Saving signs out every other browser and renews this sign-in.</small></label>
      {error && <p role="alert" className="settings-error">{error}</p>}<button className="btn" disabled={busy || !current || next.length < 8}>{busy ? "Saving…" : "Save password"}</button>
    </form></Modal>}
  </section>;
}
function DataCard({ status }: {
    status: Status | null;
}) {
    const [busy, setBusy] = useState(false), [message, setMessage] = useState(""), [error, setError] = useState("");
    return <section className="settings-section"><h2>Data</h2>
    <div className="settings-row"><div><b>Backups</b><p>Daily, last 5 kept</p></div><button className="btn secondary" disabled={busy} onClick={async () => { setBusy(true); setError(""); try {
        const result = await api.backupNow();
        setMessage(`Backup saved: ${result.dest}`);
    }
    catch (e) {
        setError((e as Error).message);
    }
    finally {
        setBusy(false);
    } }}>{busy ? "Backing up…" : "Back up now"}</button></div>
    {message && <p role="status" className="settings-success">{message}</p>}{error && <p role="alert" className="settings-error">{error}</p>}
    <p className="settings-subheading">Export</p>
    <div className="settings-row"><div><b>Usage events</b><p>CSV</p></div><a className="linkish small" href="/api/v1/export/events.csv" download>Export CSV →</a></div>
    <div className="settings-row"><div><b>Projects and rules</b><p>JSON</p></div><a className="linkish small" href="/api/v1/export/ontology" download="earmark-ontology.json">Export JSON →</a></div>
    <div className="settings-row"><div><b>Archived workflows</b><p>Retired Todos and Loops</p></div><a className="linkish small" href="/api/v1/export/workflows.json" download>Export archive →</a></div>
    <div className="settings-row"><div><b>Wiki</b><p>Git bundle with history</p></div><a className="linkish small" href="/api/v1/ledger/knowledge/export" download="earmark-knowledge.bundle">Export library →</a></div>
    {status && <details className="settings-details"><summary>Collection details</summary><dl className="fleet-facts"><dt>Events</dt><dd>{status.events.toLocaleString()}</dd><dt>Sessions</dt><dd>{status.sessions.toLocaleString()}</dd><dt>Last event</dt><dd>{fmtWhen(status.lastEvent)}</dd><dt>Backup folder</dt><dd><code>~/.earmark/backups</code></dd></dl></details>}
  </section>;
}
