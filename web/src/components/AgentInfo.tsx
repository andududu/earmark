import AgentTooltip from "./AgentTooltip";
import type { LedgerAgent } from "../api";
import { agentProjectLabel } from "./agentProject";
export default function AgentInfo({ name, description, note, pinnedBy, agent }: {
    name: string;
    description: string;
    note?: string;
    pinnedBy?: string;
    agent?: Pick<LedgerAgent, "project" | "external" | "incognito" | "owner_run">;
}) {
    const project = !agent?.incognito && !agent?.external ? agentProjectLabel(agent) : "";
    const ownerRun = !agent?.incognito && !agent?.external ? agent?.owner_run : null;
    return <AgentTooltip interactive={Boolean(ownerRun)} label={`What ${name} is working on`} title={name} icon={<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="10" cy="10" r="7.5"/><path d="M10 9v5M10 5.5v1.5"/>
    </svg>}><div>{description.replace(/\s+/g, " ").trim()}</div>{project && <div className="chat-agent-info-note">Project: {project}</div>}{ownerRun && <div className="chat-agent-info-note">Run by Owner · {ownerRun.note} <a href={`/#messages?message=${ownerRun.owner_message_id}`}>Owner's message</a></div>}{note && <div className="chat-agent-info-note">Note: {note}</div>}{pinnedBy && <div className="chat-agent-info-note">Pinned by {pinnedBy}</div>}</AgentTooltip>;
}
