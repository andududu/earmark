import type { LedgerAgent } from "../api";
import { agentProjectLabel } from "./agentProject";
export default function AgentName({ name, agent, project, decorated = true, showProject = true, alias = null }: {
    name: string;
    agent?: Pick<LedgerAgent, "project" | "external" | "incognito">;
    project?: string | null;
    decorated?: boolean;
    showProject?: boolean;
    alias?: string | null;
}) {
    if (!decorated)
        return <>{name}</>;
    const label = showProject || agent?.incognito || agent?.external ? agentProjectLabel(agent, project) : "";
    return <span className="agent-name"><span className="agent-display-name">{name}</span>{alias && <span className="agent-project agent-alias" title={`Launched as ${alias}`}>({alias})</span>}{label && <span className="agent-project" title={label}>{label}</span>}</span>;
}
