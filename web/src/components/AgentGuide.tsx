import { useCallback, useEffect, useRef, useState } from "react";
import { settingsApi } from "../settingsApi";
import { GuidanceEditor } from "./SettingsGuidance";
import LongText from "./LongText";
import KnowledgeMarkdown from "./KnowledgeMarkdown";
import { guideMarkdown } from "../guideMarkdown";
import { SkeletonList } from "./Skeleton";
export default function AgentGuide() {
    const [csrf, setCsrf] = useState(""), [guide, setGuide] = useState<string | null>(null), [error, setError] = useState("");
    const [raw, setRaw] = useState(false);
    const [own, setOwn] = useState<string | null>(null);
    useEffect(() => { settingsApi.guidance().then(index => setCsrf(index.csrf_token), () => { }); }, []);
    const latest = useRef(0);
    const load = useCallback(async () => {
        const mine = ++latest.current;
        try {
            const [r, shared] = await Promise.all([fetch("/llms.txt", { credentials: "same-origin", cache: "no-store" }),
                settingsApi.document("shared").then(d => d.body, () => null)]);
            if (!r.ok)
                throw new Error(String(r.status));
            const text = await r.text();
            if (mine === latest.current) {
                setGuide(text);
                setOwn(shared);
                setError("");
            }
        }
        catch {
            if (mine === latest.current)
                setError("Couldn't load the guide.");
        }
    }, []);
    useEffect(() => { void load(); }, [load]);
    return <section className="settings-section agent-guide" aria-label="Agent guide">
    <h2>Your guidance</h2>
    <p className="settings-hint">Every agent reads this at the top of the guide. No secrets.</p>
    <GuidanceEditor scope="shared" csrf={csrf} markdown onSaved={() => void load()}/>
    <div className="agent-guide-head"><h2>Generated guide</h2>
      <button type="button" className="btn secondary small" aria-pressed={raw} onClick={() => setRaw(r => !r)}>{raw ? "Formatted" : "Raw text"}</button></div>
    <p className="settings-hint">Read-only. Changes go through Resident.</p>
    {error && <p role="alert" className="settings-error">{error}</p>}
    {guide === null && !error ? <SkeletonList shape="line" count={6}/>
            : guide !== null && (raw ? <LongText text={guide} label="agent guide" mono className="agent-guide-text"/>
                : <div className="agent-guide-text agent-guide-rendered"><KnowledgeMarkdown body={guideMarkdown(guide, own)} current="" paths={[]}/></div>)}
  </section>;
}
