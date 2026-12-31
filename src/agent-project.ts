function agentProjectColumnSql(agent: string, column: "name" | "id"): string {
    return `(SELECT project.${column} FROM sessions project_session
    LEFT JOIN assignments project_assignment ON project_assignment.session_id=project_session.id
    LEFT JOIN projects project ON project.id=project_assignment.project_id
    WHERE project_session.id=(SELECT matched_project.id FROM sessions matched_project
      WHERE matched_project.session_uuid=${agent}.session_uuid
        AND matched_project.machine_id=(SELECT id FROM machines WHERE name=${agent}.machine)
        AND (${agent}.harness IS NULL OR matched_project.harness=${agent}.harness)
      ORDER BY matched_project.last_at DESC, matched_project.id LIMIT 1)
      AND COALESCE(${agent}.external,0)=0
      AND NOT EXISTS (SELECT 1 FROM ignored_sessions project_ignored
        WHERE project_ignored.machine=${agent}.machine AND project_ignored.session_uuid=${agent}.session_uuid))`;
}
export const agentProjectSql = (agent = "a"): string => agentProjectColumnSql(agent, "name");
export const agentProjectIdSql = (agent = "a"): string => agentProjectColumnSql(agent, "id");
