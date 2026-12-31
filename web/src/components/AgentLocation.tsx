import { chatHref, residentHandle } from "../homeRoute";
import { fmtWhen, type LedgerAgent } from "../api";
import AgentTooltip from "./AgentTooltip";
import { knowledgeSpaceHref } from "./knowledgeLinks";
import Icon from "./Icon";
import { JumpInCommand } from "./JumpIn";
export default function AgentLocation({ name, agent }: {
    name: string;
    agent?: LedgerAgent;
}) {
    if (agent?.external)
        return null;
    const purpose = agent?.purpose?.trim(), bio = agent?.bio?.trim(), described = agent?.description?.trim();
    return <AgentTooltip interactive label={`Where ${name} is running`} title={name} icon={<Icon name="chat" size={14}/>}>
    {(described || purpose || bio) && <div className="chat-location-profile">
      {described && <><span className="chat-info-label">Owner's description</span><p>{described}</p></>}
      {purpose && <><span className="chat-info-label">Working on</span><p>{purpose}</p></>}
      {bio && bio !== purpose && <><span className="chat-info-label">About</span><p>{bio}</p></>}
    </div>}
    {agent?.handle && <div className="chat-location-actions">
      <a className="chat-location-action" href={chatHref(agent.handle)}><Icon name="chat" size={13}/> Chat</a>
      <a className="chat-location-action" href={knowledgeSpaceHref(`agent:${agent.handle}`)}><Icon name="doc" size={13}/> Wiki space</a>
    </div>}
    {agent?.handle && <JumpInCommand agent={agent} resident={agent.handle === residentHandle()}/>}
    <dl className="chat-location-details">{[["Device", agent?.machine], ["Session", agent?.session_uuid]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || <span className="muted">—</span>}</dd></div>)}</dl>
    <p className="chat-location-seen">{agent?.last_at ? <>Active <time dateTime={agent.last_at} title={new Date(agent.last_at).toLocaleString()}>{fmtWhen(agent.last_at)}</time></> : "No activity"}</p>
  </AgentTooltip>;
}
