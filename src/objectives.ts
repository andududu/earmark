import { Hono } from "hono";
import { KnowledgeStore, pagePath } from "./knowledge.js";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { helperCounts } from "./launch-parents.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ensureObjectiveRecords, newObjectiveFields, enrolled, RECORD_FIELDS, ACTION_CLASSES, reading, finite, reviewDate, validateParent, line, MAX_OUTCOMES, type ObjectiveFields } from "./objective-records.js";
export type Objective = ObjectiveFields & {
    id: number;
    handle: string;
    title: string;
    status: "open" | "done" | "dropped";
    position: number;
    created_by: string;
    created_at: string;
    updated_at: string;
};
export const MAX_OPEN_OBJECTIVES = 10;
export const POSITION_RANGE = 1000;
export const MAX_CLOSED_OBJECTIVES = 50;
const MAX_BODY_BYTES = 4096;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const STATUSES = ["open", "done", "dropped"];
const title = (v: unknown) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
export function ensureObjectivesSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS lead_objectives (
    id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT NOT NULL, title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dropped')),
    position INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    db.exec("CREATE INDEX IF NOT EXISTS lead_objectives_handle ON lead_objectives(handle, status, position)");
    ensureObjectiveRecords(db);
}
export function listObjectives(db: DB, handle: string, status?: string): Objective[] {
    ensureObjectivesSchema(db);
    return db.prepare(`SELECT * FROM lead_objectives WHERE handle=? AND (? IS NULL OR status=?)
    ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, position, id LIMIT 100`).all(handle, status ?? null, status ?? null) as Objective[];
}
export const topObjectives = (db: DB, handle: string, limit = 3): Objective[] => listObjectives(db, handle, "open").slice(0, Math.max(1, Math.min(limit, MAX_OPEN_OBJECTIVES)));
export function mountObjectives(app: Hono, db: DB, authMachine: (c: any) => {
    ok: boolean;
    machine: string | null;
}, knowledgePath?: string) {
    const base = "/api/v1/ledger/objectives";
    const knowledge = knowledgePath ? new KnowledgeStore(knowledgePath) : null;
    const writer = (c: any, from: unknown): {
        handle: string;
        assistant: boolean;
    } | null => {
        const auth = authMachine(c);
        if (!auth.ok || !auth.machine || typeof from !== "string" || !HANDLE.test(from))
            return null;
        const resident = residentBinding(db)?.handle ?? null;
        if (resident && from === resident) {
            const bound = residentSessionBound(db, auth.machine, c.req.header("x-earmark-resident-session"), (m, s) => ignoredSession(db, m, s));
            return bound.ok ? { handle: from, assistant: true } : null;
        }
        const row = db.prepare("SELECT machine,session_uuid FROM ledger_agents WHERE handle=? AND external=0").get(from) as {
            machine: string | null;
            session_uuid: string | null;
        } | undefined;
        return row?.session_uuid && c.req.header("x-earmark-session")?.toLowerCase() === row.session_uuid.toLowerCase() &&
            !ignoredSession(db, auth.machine, row.session_uuid) && row.machine && row.machine.toLowerCase() === auth.machine.toLowerCase() ? { handle: from, assistant: false } : null;
    };
    const body = async (c: any): Promise<Record<string, unknown> | null | "too_large"> => {
        const raw = await c.req.text().catch(() => "");
        if (Buffer.byteLength(raw) > MAX_BODY_BYTES)
            return "too_large";
        try {
            const v = JSON.parse(raw);
            return v && typeof v === "object" && !Array.isArray(v) ? v : null;
        }
        catch {
            return null;
        }
    };
    const positionOk = (v: unknown) => Number.isInteger(v) && Math.abs(Number(v)) <= POSITION_RANGE;
    const prune = (handle: string) => db.prepare(`DELETE FROM lead_objectives WHERE handle=? AND status!='open' AND id NOT IN
    (SELECT id FROM lead_objectives WHERE handle=? AND status!='open' ORDER BY updated_at DESC, id DESC LIMIT ?)`).run(handle, handle, MAX_CLOSED_OBJECTIVES);
    app.get(base, (c) => {
        if (!authMachine(c).ok)
            return c.json({ error: "auth required" }, 401);
        const handle = c.req.query("handle") ?? "";
        if (!HANDLE.test(handle))
            return c.json({ error: "handle must be an agent handle" }, 400);
        const status = c.req.query("status");
        if (status && !STATUSES.includes(status))
            return c.json({ error: "status is open, done or dropped" }, 400);
        const rows = listObjectives(db, handle, status);
        const counts = helperCounts(db, rows.map(r => r.id));
        return c.json({ handle, objectives: rows.map(r => ({ ...r, helpers: counts.get(r.id) ?? 0 })),
            metric_notice: "self metrics are reported by the lead, not measured by the hub; null means unknown or not reported" });
    });
    app.get(`${base}/history`, c => {
        if (!authMachine(c).ok)
            return c.json({ error: "auth required" }, 401);
        const handle = c.req.query("handle") ?? "";
        const days = c.req.query("days") ?? "90";
        if (!HANDLE.test(handle) || !/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 365)
            return c.json({ error: "handle is required; days must be 1 to 365" }, 400);
        ensureObjectivesSchema(db);
        c.header("Cache-Control", "no-store");
        const since = new Date(Date.now() - Number(days) * 86400000).toISOString();
        return c.json({ handle, outcomes: db.prepare(`SELECT * FROM objective_outcomes WHERE handle=? AND recorded_at>=?
      ORDER BY recorded_at DESC,id DESC LIMIT ?`).all(handle, since, MAX_OUTCOMES),
            metric_notice: "self metrics are reported by the lead; evidence authorship is checked, not the claimed effect" });
    });
    app.post(`${base}/:id/review`, async (c) => {
        const b = await body(c);
        if (b === "too_large")
            return c.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
        const who = writer(c, b?.from);
        if (!who)
            return c.json({ error: "a session-matched objective writer is required" }, 403);
        ensureObjectivesSchema(db);
        const id = Number(c.req.param("id"));
        if (!Number.isSafeInteger(id) || id < 1)
            return c.json({ error: "invalid objective id" }, 400);
        if (typeof b?.request_id !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(b.request_id))
            return c.json({ error: "request_id is required (1 to 80 letters, digits, . _ : -); reuse it on retry" }, 400);
        const previous = db.prepare("SELECT * FROM objective_outcomes WHERE objective_id=? AND request_id=?").get(id, b.request_id) as {
            handle: string;
        } | undefined;
        if (previous) {
            if (previous.handle !== who.handle && !who.assistant)
                return c.json({ error: "you can only review your own objectives" }, 403);
            return c.json({ outcome: previous, replayed: true });
        }
        const row = db.prepare("SELECT * FROM lead_objectives WHERE id=?").get(id) as Objective | undefined;
        if (!row)
            return c.json({ error: "no such objective" }, 404);
        if (row.handle !== who.handle && !who.assistant)
            return c.json({ error: "you can only review your own objectives" }, 403);
        if (!enrolled(db, row.handle))
            return c.json({ error: "objective records require an enrolled lead at stage dry or live" }, 409);
        if (row.status !== "open")
            return c.json({ error: "objective is already closed" }, 409);
        if (db.prepare("SELECT 1 FROM objective_outcomes WHERE handle=? AND request_id=?").get(row.handle, b.request_id))
            return c.json({ error: "request_id already belongs to another objective" }, 409);
        if (typeof b.verdict !== "string" || !["kept", "dropped", "extend"].includes(b.verdict) || typeof b.shipped !== "boolean")
            return c.json({ error: "verdict is kept, dropped or extend; shipped must be boolean (lapse is reserved for a future hub pass)" }, 400);
        if (b.metric_after !== undefined && (!row.metric_name || !reading(b.metric_after)))
            return c.json({ error: "metric_after requires a metric and a finite value or unknown" }, 400);
        for (const key of ["effect", "lesson"])
            if (b[key] !== undefined && typeof b[key] !== "string")
                return c.json({ error: `${key} must be text` }, 400);
        const now = new Date().toISOString();
        let nextReview: string | null = null;
        if (b.verdict === "extend") {
            if (row.review_extensions >= 2)
                return c.json({ error: "at most two review extensions" }, 409);
            try {
                nextReview = reviewDate(b.review_at, now);
            }
            catch (error) {
                return c.json({ error: (error as Error).message }, 400);
            }
            if (row.review_at && nextReview <= row.review_at)
                return c.json({ error: "review_at must move forward" }, 400);
        }
        else if (b.review_at !== undefined)
            return c.json({ error: "review_at is only accepted for extend" }, 400);
        let kind = "none", ref: string | null = null, author: string | null = null;
        if (b.evidence !== undefined) {
            const e = b.evidence as Record<string, unknown> | null;
            if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.kind !== "string" || !["none", "message", "wiki", "pr"].includes(e.kind))
                return c.json({ error: "evidence kind is none, message, wiki or pr" }, 400);
            kind = String(e.kind);
            if (kind === "message") {
                if ((typeof e.ref !== "number" && typeof e.ref !== "string") || !/^[1-9][0-9]{0,14}$/.test(String(e.ref)) || !Number.isSafeInteger(Number(e.ref)))
                    return c.json({ error: "message evidence must be a positive message id" }, 400);
                const message = db.prepare(`SELECT m.from_handle FROM ledger_messages m
          WHERE m.id=? AND (m.from_handle='human' OR EXISTS
            (SELECT 1 FROM ledger_agents a WHERE a.handle=m.from_handle AND a.external=0))`).get(Number(e.ref)) as {
                    from_handle: string;
                } | undefined;
                if (!message)
                    return c.json({ error: "message evidence must exist and be from Owner or an internal agent" }, 400);
                ref = String(e.ref);
                author = message.from_handle;
            }
            else if (kind === "wiki") {
                try {
                    ref = pagePath(e.ref);
                    if (!/^(Agents|Shared)\//.test(ref) || !knowledge)
                        throw new Error("wiki unavailable");
                    await knowledge.read(ref);
                }
                catch {
                    return c.json({ error: "wiki evidence must be an existing Agents/ or Shared/ Markdown page" }, 400);
                }
            }
            else if (kind === "pr") {
                if (typeof e.ref !== "string" || !/^(#[1-9][0-9]{0,8}|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]{0,8})$/.test(e.ref))
                    return c.json({ error: "pr evidence is #N or a GitHub pull URL (link only, not verified)" }, 400);
                ref = e.ref;
            }
            else if (e.ref !== undefined && e.ref !== null)
                return c.json({ error: "none evidence has no ref" }, 400);
        }
        if (b.shipped && kind === "none")
            return c.json({ error: "shipped outcomes need evidence" }, 400);
        if (b.verdict === "kept" && (!b.shipped || kind !== "message" || !author || author === row.handle))
            return c.json({ error: "kept requires shipped=true and an existing message authored by someone other than the lead; wiki/PR links alone do not prove independence" }, 400);
        const outcome = db.transaction(() => {
            const currentWriter = writer(c, b.from);
            if (!currentWriter || (currentWriter.handle !== row.handle && !currentWriter.assistant) || !enrolled(db, row.handle))
                return null;
            const current = db.prepare("SELECT * FROM lead_objectives WHERE id=?").get(id) as Objective | undefined;
            if (!current || JSON.stringify(current) !== JSON.stringify(row))
                return null;
            const after = b.metric_after === undefined ? row.metric_current : finite(b.metric_after) ? b.metric_after : null;
            const parent = row.parent_id ? db.prepare("SELECT title FROM lead_objectives WHERE id=? AND handle=?").get(row.parent_id, row.handle) as {
                title: string;
            } | undefined : undefined;
            const outcomeId = Number(db.prepare(`INSERT INTO objective_outcomes
        (objective_id,handle,request_id,title,parent_title,action_class,metric_name,metric_how,metric_direction,metric_source,
         metric_baseline,metric_target,metric_before,metric_after,review_at,shipped,verdict,effect,lesson,evidence_kind,evidence_ref,evidence_author,recorded_by,recorded_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, row.handle, b.request_id as string, row.title, parent?.title ?? null, row.action_class, row.metric_name, row.metric_how, row.metric_direction, row.metric_source, row.metric_baseline, row.metric_target, row.metric_baseline, after, row.review_at, b.shipped ? 1 : 0, b.verdict === "extend" ? "extended" : String(b.verdict), line(b.effect, 300) || null, line(b.lesson, 300) || null, kind, ref, author, who.handle, now).lastInsertRowid);
            db.prepare(`UPDATE lead_objectives SET status=?,review_at=?,review_extensions=?,metric_current=?,metric_current_at=?,updated_at=? WHERE id=?`)
                .run(b.verdict === "extend" ? "open" : b.verdict === "kept" ? "done" : "dropped", nextReview ?? row.review_at, row.review_extensions + (b.verdict === "extend" ? 1 : 0), after, b.metric_after === undefined ? row.metric_current_at : now, now, id);
            prune(row.handle);
            db.prepare(`DELETE FROM objective_outcomes WHERE handle=? AND id NOT IN
        (SELECT id FROM objective_outcomes WHERE handle=? ORDER BY recorded_at DESC,id DESC LIMIT ?)`)
                .run(row.handle, row.handle, MAX_OUTCOMES);
            return db.prepare("SELECT * FROM objective_outcomes WHERE id=?").get(outcomeId);
        })();
        return outcome ? c.json({ outcome }, 201) : c.json({ error: "objective or writer changed during evidence validation; retry" }, 409);
    });
    app.post(base, async (c) => {
        const b = await body(c);
        if (b === "too_large")
            return c.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
        const who = writer(c, b?.from);
        if (!who)
            return c.json({ error: "from must be your registered handle on this device with x-earmark-session (Resident: with its resident session header)" }, 403);
        const from = who.handle;
        const handle = b?.handle === undefined ? from : b.handle;
        if (typeof handle !== "string" || !HANDLE.test(handle) || (handle !== from && !who.assistant))
            return c.json({ error: "you can only write your own objectives (Resident may write any lead's)" }, 403);
        if (b?.position !== undefined && !positionOk(b.position))
            return c.json({ error: `position must be an integer from -${POSITION_RANGE} to ${POSITION_RANGE}` }, 400);
        const text = title(b?.title);
        if (!text)
            return c.json({ error: "title is required" }, 400);
        ensureObjectivesSchema(db);
        const open = (db.prepare("SELECT COUNT(*) n FROM lead_objectives WHERE handle=? AND status='open'").get(handle) as {
            n: number;
        }).n;
        if (open >= MAX_OPEN_OBJECTIVES)
            return c.json({ error: `at most ${MAX_OPEN_OBJECTIVES} open objectives; mark one done or dropped first` }, 409);
        const now = new Date().toISOString();
        const position = b?.position !== undefined ? Number(b.position)
            : Math.min(POSITION_RANGE, (db.prepare("SELECT COALESCE(MAX(position),0)+1 p FROM lead_objectives WHERE handle=?").get(handle) as {
                p: number;
            }).p);
        let fields: ObjectiveFields;
        try {
            fields = newObjectiveFields(db, handle, b!, now);
        }
        catch (error) {
            return c.json({ error: (error as Error).message }, 400);
        }
        const id = db.transaction(() => {
            const id = Number(db.prepare("INSERT INTO lead_objectives(handle,title,position,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(handle, text, position, from, now, now).lastInsertRowid);
            const keys = Object.keys(fields) as (keyof ObjectiveFields)[];
            db.prepare(`UPDATE lead_objectives SET ${keys.map(k => `${k}=?`).join(",")} WHERE id=?`).run(...keys.map(k => fields[k]), id);
            return id;
        })();
        return c.json({ objective: db.prepare("SELECT * FROM lead_objectives WHERE id=?").get(id) }, 201);
    });
    app.patch(`${base}/:id`, async (c) => {
        const b = await body(c);
        if (b === "too_large")
            return c.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
        const who = writer(c, b?.from);
        if (!who)
            return c.json({ error: "from must be your registered handle on this device with x-earmark-session (Resident: with its resident session header)" }, 403);
        const from = who.handle;
        ensureObjectivesSchema(db);
        const row = db.prepare("SELECT * FROM lead_objectives WHERE id=?").get(Number(c.req.param("id"))) as Objective | undefined;
        if (!row)
            return c.json({ error: "no such objective" }, 404);
        if (row.handle !== from && !who.assistant)
            return c.json({ error: "you can only change your own objectives (Resident may change any lead's)" }, 403);
        const status = b?.status === undefined ? row.status : b.status;
        if (typeof status !== "string" || !STATUSES.includes(status))
            return c.json({ error: "status is open, done or dropped" }, 400);
        if (status === "open" && row.status !== "open" && (db.prepare("SELECT COUNT(*) n FROM lead_objectives WHERE handle=? AND status='open'").get(row.handle) as {
            n: number;
        }).n >= MAX_OPEN_OBJECTIVES)
            return c.json({ error: `at most ${MAX_OPEN_OBJECTIVES} open objectives; mark one done or dropped first` }, 409);
        const text = b?.title === undefined ? row.title : title(b.title);
        if (!text)
            return c.json({ error: "title cannot be empty" }, 400);
        const position = b?.position === undefined ? row.position : positionOk(b.position) ? Number(b.position) : null;
        if (position === null)
            return c.json({ error: `position must be an integer from -${POSITION_RANGE} to ${POSITION_RANGE}` }, 400);
        if (row.metric_name && status !== row.status)
            return c.json({ error: "record a review to close a metric objective; reviewed objectives cannot be reopened", review: `${base}/${row.id}/review` }, 409);
        const changes: Partial<ObjectiveFields> = {};
        const now = new Date().toISOString();
        if (RECORD_FIELDS.some(k => k in b!)) {
            const lead = enrolled(db, row.handle);
            if (!lead)
                return c.json({ error: "objective records require an enrolled lead at stage dry or live" }, 409);
            if (b!.metric !== undefined)
                return c.json({ error: "metric definition is fixed; create a child objective for a new experiment" }, 400);
            try {
                if (b!.action_class !== undefined) {
                    if (typeof b!.action_class !== "string" || !(ACTION_CLASSES as readonly string[]).includes(b!.action_class))
                        throw new Error("invalid action_class");
                    changes.action_class = b!.action_class;
                }
                if (!(changes.action_class ?? row.action_class))
                    throw new Error("action_class is required for objective records");
                if (lead.mode === "propose" && (changes.action_class ?? row.action_class) !== "propose")
                    throw new Error("propose-mode leads may only record propose objectives");
                if (b!.parent_id !== undefined) {
                    validateParent(db, row.handle, row.id, b!.parent_id);
                    changes.parent_id = b!.parent_id as number | null;
                }
                if (b!.metric_current !== undefined) {
                    if (!row.metric_name || !reading(b!.metric_current))
                        throw new Error("metric_current requires a metric and a finite value or unknown");
                    changes.metric_current = finite(b!.metric_current) ? b!.metric_current : null;
                    changes.metric_current_at = now;
                }
                if (b!.review_at !== undefined) {
                    if (row.status !== "open" || row.review_extensions >= 2)
                        throw new Error("review dates may be extended at most twice on an open objective");
                    changes.review_at = reviewDate(b!.review_at, now);
                    if (row.review_at && changes.review_at <= row.review_at)
                        throw new Error("review_at must move forward");
                    changes.review_extensions = row.review_extensions + (row.review_at ? 1 : 0);
                }
            }
            catch (error) {
                return c.json({ error: (error as Error).message }, 400);
            }
        }
        if (row.status !== "open" && Object.keys(changes).length)
            return c.json({ error: "reviewed objective records are immutable; create a new objective" }, 409);
        db.transaction(() => {
            db.prepare("UPDATE lead_objectives SET title=?,status=?,position=?,updated_at=? WHERE id=?").run(text, status, position, now, row.id);
            const keys = Object.keys(changes) as (keyof ObjectiveFields)[];
            if (keys.length)
                db.prepare(`UPDATE lead_objectives SET ${keys.map(k => `${k}=?`).join(",")} WHERE id=?`).run(...keys.map(k => changes[k]!), row.id);
        })();
        if (status !== "open")
            prune(row.handle);
        return c.json({ objective: db.prepare("SELECT * FROM lead_objectives WHERE id=?").get(row.id) });
    });
}
