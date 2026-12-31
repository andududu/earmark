import { useEffect, useRef, useState, type FormEvent } from "react";
import { ownerRequest, SettingsError } from "../settingsApi";
import type { LedgerAgent } from "../api";
export const agentSummary = (agent: Pick<LedgerAgent, "description" | "bio" | "purpose"> | null | undefined): string => agent?.description?.trim() || agent?.bio?.trim() || agent?.purpose?.trim() || "";
const API = "/api/v1/ledger/agents/";
export default function AgentDescription({ agent, className = "", onSaved }: {
    agent: LedgerAgent;
    className?: string;
    onSaved?: () => void;
}) {
    const [editing, setEditing] = useState(false), [text, setText] = useState(""), [csrf, setCsrf] = useState<string | null>(null);
    const [busy, setBusy] = useState(false), [error, setError] = useState("");
    const [saved, setSaved] = useState<string | null | undefined>(undefined);
    useEffect(() => { setSaved(undefined); }, [agent.description]);
    const description = (saved !== undefined ? saved : agent.description)?.trim() || "";
    const fallback = agent.bio?.trim() || agent.purpose?.trim() || "";
    const typed = useRef(false);
    const generation = useRef(0);
    const [ready, setReady] = useState(false);
    const close = () => { generation.current++; setEditing(false); setReady(false); setCsrf(null); };
    const open = async () => {
        const mine = ++generation.current;
        setError("");
        setText(description);
        setEditing(true);
        setReady(false);
        setCsrf(null);
        typed.current = false;
        try {
            const current = await ownerRequest<{
                csrf_token: string | null;
                description: string | null;
            }>(`${encodeURIComponent(agent.handle)}/description`, "GET", undefined, undefined, API);
            if (generation.current !== mine)
                return;
            setCsrf(current.csrf_token);
            if (!typed.current)
                setText(current.description ?? "");
            setSaved(current.description);
            setReady(true);
        }
        catch (e) {
            if (generation.current === mine)
                setError(e instanceof SettingsError ? e.message : "Couldn't load the description.");
        }
    };
    const save = async (event: FormEvent) => {
        event.preventDefault();
        if (!csrf || !ready || busy)
            return;
        generation.current++;
        setBusy(true);
        setError("");
        try {
            const r = await ownerRequest<{
                description: string | null;
            }>(`${encodeURIComponent(agent.handle)}/description`, "PUT", { description: text.trim() }, csrf, API);
            setSaved(r.description);
            setEditing(false);
            setReady(false);
            setCsrf(null);
            onSaved?.();
        }
        catch (e) {
            setError(e instanceof SettingsError ? e.message : "Not saved.");
        }
        finally {
            setBusy(false);
        }
    };
    if (editing)
        return <form className={`agent-description editing ${className}`} onSubmit={save} aria-label={`Description of ${agent.display_name ?? agent.handle}`}>
    <input type="text" aria-label="Description" placeholder="What this agent is working on" maxLength={280} value={text} autoFocus onChange={e => { typed.current = true; setText(e.target.value); }} onKeyDown={e => { if (e.key === "Escape")
            close(); }} disabled={busy}/>
    <button className="btn small" type="submit" disabled={busy || !csrf || !ready}>Save</button>
    <button className="btn secondary small" type="button" onClick={close} disabled={busy}>Cancel</button>
    {error && <span role="alert" className="small chat-error">{error}</span>}
  </form>;
    return <p className={`agent-description ${className}`}>
    {description ? <span className="agent-description-text">{description}</span> : fallback ? <span className="muted">{fallback}</span> : null}
    <button type="button" className="linkish small agent-description-edit" onClick={() => void open()} aria-label={`${description ? "Edit" : "Add"} description of ${agent.display_name ?? agent.handle}`}>{description ? "Edit" : "Add description"}</button>
  </p>;
}
