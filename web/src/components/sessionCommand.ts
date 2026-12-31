type Location = {
    tmux_target?: string | null;
    session_uuid?: string | null;
    session_harness?: string | null;
    harness?: string | null;
    cwd?: string | null;
};
const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
export function sessionCommand(agent?: Location): {
    label: string;
    command: string;
} | null {
    if (agent?.tmux_target)
        return { label: "Jump into tmux", command: `tmux attach-session -t ${quote(agent.tmux_target)}` };
    const id = agent?.session_uuid;
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(id))
        return null;
    const harness = agent.session_harness ?? agent.harness;
    const resume = harness === "codex" ? `codex resume ${quote(id)}` : harness === "claude-code" ? `claude --resume ${quote(id)}` : null;
    if (!resume)
        return null;
    return { label: "Resume session", command: `${agent.cwd ? `cd -- ${quote(agent.cwd)} && ` : ""}${resume}` };
}
export function jumpInCommands(agent: Location, running: boolean): {
    attach: string | null;
    resume: string | null;
} {
    if (running)
        return { attach: agent.tmux_target ? sessionCommand({ tmux_target: agent.tmux_target })?.command ?? null : null, resume: null };
    return { attach: null, resume: sessionCommand({ ...agent, tmux_target: null })?.command ?? null };
}
