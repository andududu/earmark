import type { DB } from "./db.js";
export function agentPresence(db: DB, agents: Record<string, any>[], now = Date.now(), inPlace = false) {
    const snapshots = new Map((db.prepare("SELECT * FROM tmux_inventory").all() as Record<string, any>[])
        .map((r) => [r.machine, { at: r.updated_at, panes: JSON.parse(r.panes_json) as Record<string, any>[] }]));
    let stops: Map<string, string> | null = null;
    const ascii = (value: string) => value.replace(/[A-Z]+/g, part => part.toLowerCase());
    const stoppedSince = (machine: string, uuid: string, since: string) => {
        stops ??= new Map((db.prepare(`SELECT lower(machine) || char(31) || lower(session_uuid) key, MAX(done_at) at FROM kills
      WHERE status='done' AND done_at IS NOT NULL GROUP BY key`).all() as {
            key: string | null;
            at: string;
        }[])
            .filter(row => row.key !== null).map(row => [row.key!, row.at]));
        const at = stops.get(`${ascii(machine)}\u001f${ascii(uuid)}`);
        return at !== undefined && at >= since;
    };
    return agents.map((a) => {
        const snapshot = snapshots.get(a.machine);
        const fresh = snapshot && Date.parse(snapshot.at) > now - 90000;
        const pane = fresh && a.session_uuid && !a.external ? snapshot.panes.find((p) => !p.dead && p.session_uuid === a.session_uuid && p.harness === (a.session_harness || a.harness)) : undefined;
        const stopped = !!pane && stoppedSince(a.machine, a.session_uuid, a.last_at ?? "");
        const fields = { running: !!pane && !stopped, runtime_seen_at: snapshot?.at ?? null,
            runtime_state: pane?.state ?? null, ...(pane?.target ? { tmux_target: pane.target } : {}) };
        return inPlace ? Object.assign(a, fields) : { ...a, ...fields };
    });
}
export function runtimeRevision(db: DB, now = Date.now()): number {
    const rows = db.prepare("SELECT machine, panes_json, updated_at FROM tmux_inventory ORDER BY machine").all() as {
        machine: string;
        panes_json: string;
        updated_at: string;
    }[];
    let key = "";
    for (const r of rows) {
        let panes: Record<string, any>[] = [];
        try {
            const parsed = JSON.parse(r.panes_json);
            if (Array.isArray(parsed))
                panes = parsed;
        }
        catch { }
        const live = Date.parse(r.updated_at) > now - 90000
            ? panes.filter((p) => !p.dead && p.session_uuid).map((p) => `${p.harness}:${p.session_uuid}`).sort().join(",") : "stale";
        key += `${r.machine}=${live};`;
    }
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++)
        hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193) >>> 0;
    return hash;
}
