export function canForceReviveSql(session = "s"): string {
    return `COALESCE((
    ${session}.harness IN ('codex','claude-code','antigravity')
    AND length(${session}.session_uuid)=36
    AND ${session}.cwd IS NOT NULL AND ${session}.cwd!=''
  ),0)`;
}
export function canReviveSql(session = "s", machine = "m.name"): string {
    return `COALESCE((
    ${canForceReviveSql(session)} AND (
      ${session}.last_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')
      OR (
        ${session}.tmux_target IS NOT NULL AND ${session}.tmux_target!=''
        AND EXISTS (
          SELECT 1 FROM tmux_inventory observed
          WHERE observed.machine=${machine}
            AND observed.updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')
            AND observed.updated_at>=${session}.last_at
            AND NOT EXISTS (
              SELECT 1 FROM json_each(observed.panes_json) occupying
              WHERE json_extract(occupying.value,'$.target')=${session}.tmux_target
                AND json_extract(occupying.value,'$.dead')=0
            )
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM tmux_inventory runtime, json_each(runtime.panes_json) pane
      WHERE runtime.machine=${machine}
        AND runtime.updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')
        AND json_extract(pane.value,'$.session_uuid')=${session}.session_uuid
        AND json_extract(pane.value,'$.harness')=${session}.harness
        AND json_extract(pane.value,'$.dead')=0
    )
  ),0)`;
}
export const FRESH_PANES_CTE = `fresh_inventory AS MATERIALIZED (
    SELECT machine, updated_at, panes_json FROM tmux_inventory
    WHERE updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')
  ),
  fresh_panes AS MATERIALIZED (
    SELECT inv.machine, json_extract(pane.value,'$.target') target, json_extract(pane.value,'$.session_uuid') session_uuid,
      json_extract(pane.value,'$.harness') harness, json_extract(pane.value,'$.dead') dead
    FROM fresh_inventory inv, json_each(inv.panes_json) pane
  )`;
export function canReviveFromPanesSql(session = "s", machine = "m.name"): string {
    return `COALESCE((
    ${canForceReviveSql(session)} AND (
      ${session}.last_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')
      OR (
        ${session}.tmux_target IS NOT NULL AND ${session}.tmux_target!=''
        AND EXISTS (
          SELECT 1 FROM fresh_inventory observed
          WHERE observed.machine=${machine}
            AND observed.updated_at>=${session}.last_at
            AND NOT EXISTS (
              SELECT 1 FROM fresh_panes occupying
              WHERE occupying.machine=observed.machine
                AND occupying.target=${session}.tmux_target
                AND occupying.dead=0
            )
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM fresh_panes pane
      WHERE pane.machine=${machine}
        AND pane.session_uuid=${session}.session_uuid
        AND pane.harness=${session}.harness
        AND pane.dead=0
    )
  ),0)`;
}
export function antigravityLastLaunch(db: {
    prepare(sql: string): {
        get(...args: unknown[]): unknown;
    };
}, machine: string, uuid: string): {
    model: string | null;
    reasoning_effort: string | null;
    launch_mode: string | null;
} | undefined {
    return lastLaunch(db, machine, "antigravity", uuid);
}
export function lastLaunch(db: {
    prepare(sql: string): {
        get(...args: unknown[]): unknown;
    };
}, machine: string, harness: string, uuid: string): {
    id: number;
    model: string | null;
    reasoning_effort: string | null;
    launch_mode: string | null;
} | undefined {
    const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const column = (name: string, col: string) => !!db.prepare(`SELECT 1 FROM pragma_table_info('${name}') WHERE name=?`).get(col);
    const switches = (table("fable_fallbacks")
        ? "AND NOT EXISTS (SELECT 1 FROM fable_fallbacks f WHERE f.switch_id IS NOT NULL AND l.requested_by='model-switch:'||f.switch_id) " : "")
        + (table("model_switches") && column("model_switches", "limit_fallback")
            ? "AND NOT EXISTS (SELECT 1 FROM model_switches s WHERE s.limit_fallback=1 AND l.requested_by='model-switch:'||s.id)" : "");
    return db.prepare(`SELECT l.id,COALESCE(l.fallback_from,l.model) model,l.reasoning_effort,l.launch_mode FROM launches l LEFT JOIN launch_parents p ON p.launch_id=l.id
    WHERE lower(l.machine)=lower(?) AND l.harness=? AND l.status='launched' ${switches}
      AND (lower(p.child_session_uuid)=lower(?) OR lower(l.resume_uuid)=lower(?)) ORDER BY l.id DESC LIMIT 1`)
        .get(machine, harness, uuid, uuid) as {
        id: number;
        model: string | null;
        reasoning_effort: string | null;
        launch_mode: string | null;
    } | undefined;
}
