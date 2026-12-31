import type { Hono, Context } from "hono";
import type { DB } from "./db.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type InternalActorAuth } from "./trusted-internal-actor.js";
export function projectLabelWrite(method: string, path: string): boolean {
    return (method === "POST" && path === "/api/v1/projects") ||
        (method === "PATCH" && /^\/api\/v1\/projects\/[^/]+$/.test(path));
}
type Labels = {
    id: number;
    name: string;
    description: string | null;
    label_revision: number;
};
export function mountProjectLabels(app: Hono, db: DB, options: {
    owner: (c: Context) => {
        actor: string;
    } | Response;
    authenticate: (c: Context) => InternalActorAuth;
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
}): void {
    const write = (create: boolean) => async (c: Context) => {
        let b: Record<string, unknown>;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Invalid project JSON" }, 400);
        }
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Expected a project object" }, 400);
        const bearer = /^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim());
        const resolved = bearer ? resolveTrustedInternalActor(db, options.authenticate(c), options.ownDevices(), { from: b.from, session: b.session }, options.systemSenders()) : null;
        if (resolved && !resolved.ok)
            return c.json({ error: "Trusted internal actor required", reason: resolved.reason }, 403);
        const internal = resolved?.ok ? resolved.actor : null;
        if (!internal) {
            const owner = options.owner(c);
            if (owner instanceof Response)
                return owner;
        }
        if (internal && Object.keys(b).some(k => !["name", "description", "from", "session", ...(create ? [] : ["expected_revision"])].includes(k)))
            return c.json({ error: "Internal agents may write name and description only" }, 403);
        if ((create && (typeof b.name !== "string" || !b.name)) ||
            (internal && "name" in b && (typeof b.name !== "string" || !b.name)) ||
            (internal && "description" in b && typeof b.description !== "string"))
            return c.json({ error: "Expected a nonempty name and a string description" }, 400);
        if (!create && internal && !("name" in b || "description" in b))
            return c.json({ error: "A label field is required" }, 400);
        if ((!create && internal && b.expected_revision === undefined) ||
            (b.expected_revision !== undefined && (!Number.isSafeInteger(b.expected_revision) || (b.expected_revision as number) < 0)))
            return c.json({ error: "expected_revision must be a nonnegative integer" }, 400);
        const id = create ? null : Number(c.req.param("id"));
        if (!create && (!Number.isSafeInteger(id) || id! <= 0))
            return c.json({ error: "Invalid project id" }, 400);
        try {
            return db.transaction(() => {
                let actor: object;
                if (internal) {
                    const current = recheckTrustedInternalActor(db, () => options.authenticate(c), options.ownDevices, internal, options.systemSenders);
                    if (!current.ok)
                        return c.json({ error: "Internal actor is no longer qualified", reason: current.reason }, 403);
                    actor = current.actor;
                    if (create && (db.prepare(`SELECT COUNT(*) n FROM project_label_changes
            WHERE operation='create' AND created_at>=strftime('%Y-%m-%dT00:00:00.000Z','now')
              AND json_extract(actor_json,'$.kind')='internal' AND json_extract(actor_json,'$.handle')=?`)
                        .get(current.actor.handle) as {
                        n: number;
                    }).n >= 5)
                        return c.json({ error: "Internal project creation is limited to five per agent per UTC day" }, 429);
                }
                else {
                    const owner = options.owner(c);
                    if (owner instanceof Response)
                        return owner;
                    actor = { kind: "owner", actor: owner.actor };
                }
                const before = create ? null : db.prepare("SELECT id,name,description,label_revision FROM projects WHERE id=?").get(id) as Labels | undefined;
                if (!create && !before)
                    return c.json({ error: "not found" }, 404);
                if (!create && b.expected_revision !== undefined && b.expected_revision !== before!.label_revision)
                    return c.json({ error: "Project labels changed", revision: before!.label_revision }, 409);
                if (internal && typeof b.name === "string" && db.prepare("SELECT 1 FROM projects WHERE LOWER(name)=LOWER(?) AND id<>? LIMIT 1")
                    .get(b.name.slice(0, 80), id ?? -1))
                    return c.json({ error: "name already exists" }, 409);
                if (internal && before && typeof b.name === "string" && b.name.slice(0, 80) !== before.name && (db.prepare("SELECT 1 FROM rules WHERE project_id=? LIMIT 1").get(id) ||
                    db.prepare("SELECT 1 FROM assignments WHERE project_id=? LIMIT 1").get(id) ||
                    db.prepare("SELECT 1 FROM ledger_messages WHERE project_id=? OR to_addr=? LIMIT 1").get(id, `project:${id}`) ||
                    db.prepare("SELECT 1 FROM access_tokens WHERE EXISTS (SELECT 1 FROM json_each(channels_json) WHERE value=?) LIMIT 1").get(`project:${id}`)))
                    return c.json({ error: "This project name is an attribution or routing key; edit its description only" }, 403);
                let projectId = id;
                if (create) {
                    projectId = Number(db.prepare("INSERT INTO projects(name,description,auto) VALUES(?,?,0)")
                        .run((b.name as string).slice(0, 80), String(b.description ?? "").slice(0, 500)).lastInsertRowid);
                    if (internal)
                        db.prepare("INSERT INTO project_classifier_labels(project_id,name,description) VALUES(?,NULL,'')").run(projectId);
                }
                else {
                    if (internal) {
                        db.prepare("INSERT OR IGNORE INTO project_classifier_labels(project_id,name,description) VALUES(?,?,?)")
                            .run(id, before!.name, before!.description);
                    }
                    else {
                        if (typeof b.name === "string" && b.name)
                            db.prepare("UPDATE project_classifier_labels SET name=? WHERE project_id=?").run(b.name.slice(0, 80), id);
                        if (typeof b.description === "string")
                            db.prepare("UPDATE project_classifier_labels SET description=? WHERE project_id=?").run(b.description.slice(0, 500), id);
                    }
                    db.prepare("UPDATE projects SET name=?,description=?,label_revision=label_revision+? WHERE id=?")
                        .run(typeof b.name === "string" && b.name ? b.name.slice(0, 80) : before!.name, typeof b.description === "string" ? b.description.slice(0, 500) : before!.description, (typeof b.name === "string" && b.name) || typeof b.description === "string" ? 1 : 0, id);
                    if (!internal)
                        for (const key of ["archived", "hidden", "ignored"] as const)
                            if (typeof b[key] === "boolean")
                                db.prepare(`UPDATE projects SET ${key}=? WHERE id=?`).run(b[key] ? 1 : 0, id);
                }
                const after = db.prepare("SELECT id,name,description,label_revision FROM projects WHERE id=?").get(projectId) as Labels;
                db.prepare("INSERT INTO project_label_changes(project_id,operation,actor_json,before_json,after_json) VALUES(?,?,?,?,?)")
                    .run(projectId, create ? "create" : "patch", JSON.stringify(actor), before ? JSON.stringify(before) : null, JSON.stringify(after));
                return c.json(create ? { id: projectId, revision: after.label_revision } : { ok: true, revision: after.label_revision });
            })();
        }
        catch (error) {
            if ((error as {
                code?: string;
            }).code === "SQLITE_CONSTRAINT_UNIQUE")
                return c.json({ error: "name already exists" }, 409);
            throw error;
        }
    };
    app.post("/api/v1/projects", write(true));
    app.patch("/api/v1/projects/:id", write(false));
}
