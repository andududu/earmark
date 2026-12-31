import type { DB } from "../db.js";
export const CLASSIFIER_PROJECTS = `SELECT p.id,
  CASE WHEN c.project_id IS NULL THEN p.name ELSE c.name END name,
  CASE WHEN c.project_id IS NULL THEN p.description ELSE c.description END description,
  p.archived, p.ignored
  FROM projects p LEFT JOIN project_classifier_labels c ON c.project_id=p.id`;
export function classifierProjects(db: DB, activeOnly = false): {
    id: number;
    name: string;
    description: string | null;
}[] {
    return db.prepare(`SELECT id,name,description FROM (${CLASSIFIER_PROJECTS})
    WHERE name IS NOT NULL ${activeOnly ? "AND archived=0 AND COALESCE(ignored,0)=0" : ""} ORDER BY id`).all() as {
        id: number;
        name: string;
        description: string | null;
    }[];
}
