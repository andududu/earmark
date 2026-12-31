import { TmuxRuntime, type Pane } from "./tmux-runtime.js";
import { observedTmuxAgents } from "./tmux-observed.js";
export interface ActiveSession {
    uuid: string;
    harness: string;
    cwd: string;
    startedAt: string | null;
}
export type ObservePanes = (runtime: TmuxRuntime, allowed: (cwd: string) => boolean, options: {
    managed?: Set<string>;
    recordsOnly?: boolean;
}) => Pane[];
const EVERY_PANE = { has: () => true } as unknown as Set<string>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function mapSessionsToPanes(sessions: ActiveSession[], allowed: (cwd: string) => boolean, observe: ObservePanes = observedTmuxAgents, runtime: TmuxRuntime = new TmuxRuntime()): Map<string, string> {
    const out = new Map<string, string>();
    if (!sessions.length)
        return out;
    let panes: Pane[];
    try {
        panes = observe(runtime, allowed, { managed: EVERY_PANE, recordsOnly: true });
    }
    catch {
        return out;
    }
    for (const s of sessions) {
        if (!UUID.test(s.uuid))
            continue;
        const uuid = s.uuid.toLowerCase();
        const mine = panes.filter(p => !p.dead && p.harness === s.harness && UUID.test(p.session_uuid ?? "") && p.session_uuid!.toLowerCase() === uuid);
        if (mine.length !== 1)
            continue;
        try {
            out.set(s.uuid, runtime.target(mine[0].id));
        }
        catch { }
    }
    return out;
}
