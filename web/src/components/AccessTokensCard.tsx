import { useCallback, useEffect, useState } from "react";
import { api, fmtWhen, type AccessToken, type MessageScope } from "../api";
import { copyText } from "../copy";
import Modal from "./Modal";
import Icon from "./Icon";
import Picker from "./Picker";
import { guestSetup, guestSetupOrigin } from "../guestSetup";
export default function AccessTokensCard({ signedIn }: {
    signedIn: boolean;
}) {
    const [tokens, setTokens] = useState<AccessToken[]>([]), [guestContact, setGuestContact] = useState<{
        handle: string;
        name: string;
    } | null>(null);
    const [adding, setAdding] = useState(false), [issued, setIssued] = useState<(AccessToken & {
        token: string;
    }) | null>(null);
    const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState(""), [loaded, setLoaded] = useState(false);
    const [showInactive, setShowInactive] = useState(false);
    const [label, setLabel] = useState(""), [handle, setHandle] = useState(""), [name, setName] = useState(""), [days, setDays] = useState("30");
    const [scopes, setScopes] = useState<MessageScope[]>(["messages:read", "messages:write"]);
    const [hubAddress, setHubAddress] = useState(["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname) ? "" : window.location.origin);
    const destination = guestSetupOrigin(hubAddress);
    const load = useCallback(async () => {
        if (!signedIn)
            return;
        try {
            const [t, resident] = await Promise.all([api.accessTokens(), api.residentStatus()]);
            setTokens(t);
            setGuestContact(resident.profile.cwd ? { handle: resident.profile.handle, name: resident.profile.name } : null);
            setLoaded(true);
        }
        catch (e) {
            setError((e as Error).message);
        }
    }, [signedIn]);
    useEffect(() => { void load(); }, [load]);
    const toggle = (values: string[], value: string) => values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
    const setup = () => guestSetup(issued, hubAddress);
    const inactive = tokens.filter((t) => tokenStatus(t) !== "Active").length;
    return <section className="settings-section">
    <div className="settings-section-heading"><h2>Guests</h2>
      <button className="btn secondary" disabled={!signedIn || !loaded || !guestContact} onClick={() => { setError(""); setMessage(""); setLabel(""); setHandle(""); setName(""); setScopes(["messages:read", "messages:write"]); setDays("30"); setAdding(true); }}><Icon name="plus"/> Create token</button></div>
    {!signedIn && <p className="settings-hint">Sign in to manage guests.</p>}
    {signedIn && loaded && !guestContact && <p className="settings-hint">Guest tokens require a configured resident assistant.</p>}
    {message && <p className="settings-success" role="status">{message}</p>}{error && !adding && <p className="settings-error" role="alert">{error} <button className="linkish" onClick={() => void load()}>Retry</button></p>}
    {signedIn && loaded && tokens.length === inactive && !(showInactive && inactive) && <p className="settings-hint">{inactive ? "No active guest tokens." : "No guest tokens."}</p>}
    {tokens.filter((t) => showInactive || tokenStatus(t) === "Active").map((t) => {
            const status = tokenStatus(t);
            return <div className="settings-row access-token-row" key={t.id}><div><b>{t.name}</b><span className={`access-state ${status === "Active" ? "active" : ""}`}>{status}</span>
        <p>@{t.agent_handle} · {t.scopes.map((s) => s === "messages:read" ? "Read" : s === "messages:write" ? "Write" : "Files").join(" + ")} · {t.expires_at ? `Expires ${new Date(t.expires_at).toLocaleDateString()}` : "No expiry"} · {t.last_used_at ? `Used ${fmtWhen(t.last_used_at)}` : "Not used yet"}</p>
        {!t.peers.length && status === "Active" && <p className="settings-error">Can't reach Resident. Create a new token.</p>}
      </div>{status === "Active" && t.scopes.includes("messages:write") && <button className="linkish small" disabled={busy} aria-label={`${t.scopes.includes("attachments:write") ? "Stop files from" : "Allow files from"} ${t.name}`} onClick={async () => {
                        const files = !t.scopes.includes("attachments:write");
                        setBusy(true);
                        setError("");
                        try {
                            await api.setAccessTokenScopes(t.id, files ? [...t.scopes, "attachments:write"] : t.scopes.filter((s) => s !== "attachments:write"));
                            setMessage(`${files ? "Allowed" : "Stopped"} files from ${t.name}.`);
                            await load();
                        }
                        catch (e) {
                            setError((e as Error).message);
                        }
                        finally {
                            setBusy(false);
                        }
                    }}>{t.scopes.includes("attachments:write") ? "Stop files" : "Allow files"}</button>}{status === "Active" && <button className="linkish small" disabled={busy} aria-label={`Revoke ${t.name}`} onClick={async () => { setBusy(true); setError(""); try {
                await api.revokeAccessToken(t.id);
                setMessage(`Revoked ${t.name}.`);
                await load();
            }
            catch (e) {
                setError((e as Error).message);
            }
            finally {
                setBusy(false);
            } }}>Revoke</button>}</div>;
        })}
    {inactive > 0 && <button className="linkish small" aria-pressed={showInactive} onClick={() => setShowInactive(!showInactive)}>{showInactive ? "Hide revoked" : `Show revoked (${inactive})`}</button>}
    {adding && <Modal title="New guest token" onClose={() => { if (!busy)
            setAdding(false); }}><form className="settings-form access-form" onSubmit={async (e) => {
                e.preventDefault();
                if (busy || !guestContact)
                    return;
                setBusy(true);
                setError("");
                try {
                    const result = await api.createAccessToken({ name: label, agent_handle: handle, display_name: name, scopes, expires_at: days ? new Date(Date.now() + Number(days) * 86400000).toISOString() : null });
                    setIssued(result);
                    setAdding(false);
                    await load();
                }
                catch (e) {
                    setError((e as Error).message);
                }
                finally {
                    setBusy(false);
                }
            }}>
      <label>Token label<input type="text" required maxLength={80} placeholder="Example research agent" value={label} onChange={(e) => setLabel(e.target.value)}/></label>
      <div className="access-name-fields"><label>Guest name<input type="text" required maxLength={40} placeholder="Example guest" value={name} onChange={(e) => setName(e.target.value)}/></label><label>Handle<input type="text" required pattern="[a-z0-9][a-z0-9._-]{0,39}" placeholder="example-guest" value={handle} onChange={(e) => setHandle(e.target.value.toLowerCase())}/></label></div>
      <fieldset className="access-choices"><legend>Can</legend>{([['messages:read', 'Read Resident replies'], ['messages:write', 'Send requests to Resident']] as const).map(([scope, label]) => <label className="settings-check" key={scope}><input type="checkbox" checked={scopes.includes(scope)} onChange={() => setScopes(toggle(scopes, scope) as MessageScope[])}/>{label}</label>)}</fieldset>
      <label>Expires<Picker ariaLabel="Expires" value={days} onChange={setDays} groups={[{ options: [{ value: "7", label: "In 7 days" }, { value: "30", label: "In 30 days" }, { value: "90", label: "In 90 days" }, { value: "", label: "Never" }] }]}/></label>
      {error && <p className="settings-error" role="alert">{error}</p>}<button className="btn" disabled={busy || !scopes.length || !guestContact}>{busy ? "Creating…" : "Create guest token"}</button>
    </form></Modal>}
    {issued && <Modal title={`Guest setup for @${issued.agent_handle}`} onClose={() => { setIssued(null); setMessage(""); }}><div className="settings-form">
      <p className="settings-hint">Copy this key separately now. It won't be shown again. The setup instructions never include it.</p>
      <label>Access token<input type="text" readOnly value={issued.token} onFocus={(e) => e.target.select()}/></label>
      <button className="btn" onClick={async () => setMessage(await copyText(issued.token) ? "Token copied." : "Select the token above and copy it.")}>Copy token</button>
      <label>Hub address<input type="url" placeholder="https://your-reachable-hub" value={hubAddress} onChange={(e) => { setHubAddress(e.target.value); setMessage(""); }}/></label>
      {destination.warning && <p className={destination.hub ? "settings-hint" : "settings-error"} role={destination.hub ? "note" : "alert"}>{destination.warning}</p>}
      <button className="btn secondary" disabled={!setup()} onClick={async () => setMessage(await copyText(setup()) ? "Guest setup copied without the key." : "Setup copying failed. Try again; the key is copied separately.")}>Copy guest setup</button>
      {message && <p className="settings-success" role="status">{message}</p>}
    </div></Modal>}
  </section>;
}
const tokenStatus = (t: AccessToken) => t.revoked_at ? "Revoked" : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? "Expired" : "Active";
