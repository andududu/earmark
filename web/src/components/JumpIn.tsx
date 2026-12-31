import { useState } from "react";
import type { LedgerAgent } from "../api";
import { copyText } from "../copy";
import { isAgentRunning } from "./AgentPresence";
import Icon from "./Icon";
import Modal from "./Modal";
import { jumpInCommands } from "./sessionCommand";
function CmdRow({ label, cmd }: {
    label: string;
    cmd: string;
}) {
    const [copied, setCopied] = useState(false);
    return (<div className="cmd-row">
      <div className="small muted">{label}</div>
      <div className="cmd-line">
        <code>{cmd}</code>
        <button className="btn secondary" onClick={async () => {
            if (await copyText(cmd)) {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
            }
            else {
                window.prompt("Copy manually:", cmd);
            }
        }}>
          <Icon name="copy"/> {copied ? "copied" : "copy"}
        </button>
      </div>
    </div>);
}
function commandsFor(agent: LedgerAgent, resident?: boolean) {
    if (agent.incognito)
        return null;
    const { attach, resume } = jumpInCommands(agent, isAgentRunning(agent));
    const allowed = { attach, resume: resident ? null : resume };
    return allowed.attach || allowed.resume ? allowed : null;
}
export function JumpInCommand({ agent, resident }: {
    agent: LedgerAgent;
    resident?: boolean;
}) {
    const commands = commandsFor(agent, resident);
    if (!commands)
        return null;
    const device = agent.machine || "its device";
    return <>
    {commands.attach && <CmdRow label={`Attach on ${device}`} cmd={commands.attach}/>}
    {commands.resume && <CmdRow label={`Resume on ${device}`} cmd={commands.resume}/>}
  </>;
}
export default function JumpIn({ agent, name, resident }: {
    agent: LedgerAgent;
    name: string;
    resident?: boolean;
}) {
    const [open, setOpen] = useState(false);
    if (!commandsFor(agent, resident))
        return null;
    return <>
    <button className="btn secondary small" onClick={() => setOpen(true)}><Icon name="enter"/> Jump in</button>
    {open && <Modal title={`Jump into ${name}`} icon={<Icon name="enter"/>} onClose={() => setOpen(false)}>
      <JumpInCommand agent={agent} resident={resident}/>
    </Modal>}
  </>;
}
