import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { AGENT_SHARED_SCOPE, GuidanceError, initGuidance, readGuidance, saveGuidance } from "./guidance.js";
import { recordMessage } from "./team-space.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type InternalActorAuth } from "./trusted-internal-actor.js";
export function mountResidentGuidance(app: Hono, db: DB, options: {
    agent: (c: any) => boolean;
    resident: () => {
        handle: string;
        session_uuid: string | null;
        machine: string;
        harness: string;
    };
    auth: (c: any) => InternalActorAuth;
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
}): void {
    initGuidance(db);
    const denied = (c: any) => c.json({ error: "Shared agent guidance requires Resident's bound session and secret or a qualified internal actor." }, 403);
    app.post("/api/v1/ledger/resident/guidance/shared", (c, next) => {
        const auth = options.auth(c);
        return auth.ok && auth.machine ? next() : denied(c);
    }, bodyLimit({ maxSize: 128 * 1024, onError: c => c.json({ error: "Guidance request is too large." }, 413) }), async (c) => {
        const input = await c.req.json().catch(() => null);
        c.header("Cache-Control", "no-store");
        const claimed = input && typeof input === "object" && ("from" in input || "session" in input);
        const resolved = resolveTrustedInternalActor(db, options.auth(c), options.ownDevices(), { from: input?.from, session: input?.session }, options.systemSenders());
        const actor = claimed && resolved.ok ? resolved.actor : null;
        if (claimed ? !actor : options.agent(c) !== true)
            return denied(c);
        try {
            if (!input || typeof input !== "object" || Array.isArray(input) ||
                Object.keys(input).some(k => !["body", "base_revision", "summary", "from", "session"].includes(k)) ||
                !Object.hasOwn(input, "base_revision") || typeof input.summary !== "string" || !input.summary.trim())
                throw new GuidanceError("Send only {body, base_revision, summary, from, session}; this route writes Shared agent guidance only.");
            return db.transaction(() => {
                if (actor ? !recheckTrustedInternalActor(db, () => options.auth(c), options.ownDevices, actor, options.systemSenders).ok
                    : options.agent(c) !== true)
                    return denied(c);
                const resident = options.resident();
                const editor = actor ?? { kind: "resident" as const, handle: resident.handle, session: resident.session_uuid, machine: resident.machine, harness: resident.harness };
                const before = readGuidance(db, AGENT_SHARED_SCOPE);
                const saved = saveGuidance(db, { scope: AGENT_SHARED_SCOPE, body: input.body, base_revision: input.base_revision,
                    summary: input.summary, author: actor ? `agent:${actor.handle}` : `resident:${resident.handle}`, editor });
                if (saved.revision !== before.revision) {
                    const start = saved.updated_at!.slice(0, 10) + "T00:00:00.000Z";
                    const end = new Date(Date.parse(start) + 86400000).toISOString();
                    const count = (db.prepare(`SELECT COUNT(*) n FROM guidance_revisions WHERE scope=? AND author IN (?,?)
              AND editor_json IS NOT NULL AND created_at>=? AND created_at<?`).get(AGENT_SHARED_SCOPE, `agent:${editor.handle}`, `resident:${editor.handle}`, start, end) as {
                        n: number;
                    }).n;
                    if (count > 5)
                        throw new GuidanceError("Shared agent guidance allows five writes per agent per UTC day.", 429);
                    const oldLines = before.body ? before.body.split("\n") : [], newLines = saved.body ? saved.body.split("\n") : [];
                    let head = 0, tail = 0;
                    while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head])
                        head++;
                    while (tail < oldLines.length - head && tail < newLines.length - head && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail])
                        tail++;
                    const notice = `Update: Shared agent guidance revision ${saved.revision} by @${editor.handle} on ${editor.machine} (${editor.harness}, session ${editor.session}).\n` +
                        `${saved.summary}\nDiff: -${oldLines.length - head - tail}/+${newLines.length - head - tail} lines in changed span; ${before.bytes} -> ${saved.bytes} bytes.`;
                    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,priority,body) VALUES(?,?,'note','message','normal',?)")
                        .run(editor.handle, resident.handle, notice).lastInsertRowid);
                    recordMessage(db, id, []);
                }
                return c.json(saved);
            })();
        }
        catch (e) {
            if (e instanceof GuidanceError)
                return c.json({ error: e.message, ...e.detail }, e.status as 400);
            throw e;
        }
    });
}
