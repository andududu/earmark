import { useEffect, useRef, useState } from "react";
import { api, ApiError, type AgentNudge, type LedgerAgent } from "../api";
import Icon from "./Icon";
const WAITING = new Set(["busy", "stalled", "draft_held", "cooldown", "provider_limit", "ambiguous", "quiet_lock"]);
const POLL_MS = 5000, POLLS = 12;
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
export function nudgeLabel(nudge: AgentNudge | null, paneState?: string): string | null {
    if (!nudge)
        return null;
    if (nudge.status === "pending" && nudge.reason === "scrolling")
        return "queued: somebody is scrolling";
    if (["unavailable", "expired"].includes(nudge.status))
        return "nudge not delivered";
    if (nudge.status === "pending" && (WAITING.has(nudge.reason) || (nudge.reason === "queued" && paneState && paneState !== "idle")))
        return "queued: pane busy";
    return `nudged ${clock(nudge.created_at)}`;
}
export function canNudge(agent: LedgerAgent, resident: boolean, running: boolean): boolean {
    return !agent.incognito && !agent.external && !resident && running && !!agent.session_uuid && ["codex", "claude-code", "antigravity"].includes(agent.harness ?? "");
}
export default function NudgeButton({ handle, name }: {
    handle: string;
    name: string;
}) {
    const [label, setLabel] = useState<string | null>(null), [sending, setSending] = useState(false);
    const [detail, setDetail] = useState<string | null>(null);
    const csrf = useRef<string | null>(null), timer = useRef<number | undefined>(undefined), alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        api.agentNudge(handle).then(r => {
            if (!alive.current)
                return;
            csrf.current = r.csrf_token;
            if (r.nudge && Date.now() - Date.parse(r.nudge.created_at) < 3600000)
                setLabel(nudgeLabel(r.nudge));
        }).catch(() => { });
        return () => { alive.current = false; window.clearTimeout(timer.current); };
    }, [handle]);
    const follow = (paneState: string, left: number) => {
        window.clearTimeout(timer.current);
        if (left <= 0)
            return;
        timer.current = window.setTimeout(() => {
            api.agentNudge(handle).then(r => {
                if (!alive.current || !r.nudge)
                    return;
                setLabel(nudgeLabel(r.nudge, paneState));
                if (["pending", "attempting"].includes(r.nudge.status))
                    follow(paneState, left - 1);
            }).catch(() => follow(paneState, left - 1));
        }, POLL_MS);
    };
    const nudge = async (trusted: boolean) => {
        setSending(true);
        setDetail(null);
        try {
            if (!csrf.current)
                csrf.current = (await api.agentNudge(handle)).csrf_token;
            const r = await api.nudgeAgent(handle, csrf.current, trusted);
            setLabel(nudgeLabel(r.nudge, r.pane_state));
            follow(r.pane_state, POLLS);
        }
        catch (e) {
            if (e instanceof ApiError && e.status === 429) {
                const r = await api.agentNudge(handle).catch(() => null);
                setLabel(r?.nudge ? nudgeLabel(r.nudge) : "nudged just now");
            }
            else {
                setLabel("can't nudge");
                setDetail(e instanceof Error ? e.message : "Could not nudge.");
            }
        }
        finally {
            if (alive.current)
                setSending(false);
        }
    };
    const tone = sending ? "sending" : label === "can't nudge" || label === "nudge not delivered" ? "failed" : label?.startsWith("queued") ? "queued" : label ? "done" : "idle";
    const tip = sending ? "Nudging…" : detail ?? (label ? `${label[0].toUpperCase()}${label.slice(1)}. Nudge again` : "Nudge: ask this agent to read its inbox and answer you");
    return <span className="agent-chat-nudge">
    <button type="button" className="icon-btn agent-chat-nudge-button" data-state={tone} aria-label={`Nudge ${name}`} title={tip} disabled={sending} onClick={event => { void nudge(event.isTrusted); }}><Icon name="nudge" size={15}/></button>
    <span role="status" className="agent-chat-nudge-state">{sending ? "Nudging…" : detail ?? label ?? ""}</span>
  </span>;
}
