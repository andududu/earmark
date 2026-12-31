import type { Hono } from "hono";
import type { DB } from "./db.js";
import { UUID } from "./tmux-runtime.js";
import { LIMIT_CAP_MS } from "./provider-limit.js";
import { ignoredSession } from "./ignore.js";
import { blockedAgentParent } from "./draft-blocks.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { antigravityPools, residentAlertHandle } from "./subscription-usage.js";
import { ANTIGRAVITY_CLAUDE_MODELS } from "./launch-defaults.js";
const CLAUDE_MODELS = ANTIGRAVITY_CLAUDE_MODELS.join(", ");
export function agyPoolWarning(db: DB, machine: string, harness: unknown, model: unknown, now = Date.now()): string | null {
    if (harness !== "antigravity" || typeof model !== "string" || !model.startsWith("gemini-"))
        return null;
    const pools = antigravityPools(db, machine, now);
    return pools.gemini === 0 && pools.claude !== null && pools.claude > 0
        ? `agy's Gemini pool on ${machine} is used up; its separate Claude pool has ${pools.claude}% left (${CLAUDE_MODELS}).` : null;
}
export function mountProviderLimits(app: Hono, db: DB, deps: {
    machineOf: (c: any) => {
        ok: boolean;
        machine: string | null;
    };
    isOwnDevice: (machine: string) => boolean;
    now?: () => number;
}): void {
    db.exec(`CREATE TABLE IF NOT EXISTS provider_limit_notices (
    machine TEXT NOT NULL, episode TEXT NOT NULL, session_uuid TEXT NOT NULL, message_id INTEGER,
    PRIMARY KEY(machine,episode))`);
    const notice = (route: string, valid: (b: any, now: number) => boolean, invalid: string, body: (handle: string, machine: string, now: number) => string, fallback?: () => string) => app.post(route, async (c) => {
        const auth = deps.machineOf(c);
        if (!auth.ok || !auth.machine)
            return c.json({ error: "Machine token required." }, 401);
        if (!deps.isOwnDevice(auth.machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const b = await c.req.json().catch(() => null), now = deps.now?.() ?? Date.now();
        if (!b || typeof b.episode !== "string" || !UUID.test(b.episode) || typeof b.session_uuid !== "string" || !UUID.test(b.session_uuid) || !valid(b, now))
            return c.json({ error: invalid }, 400);
        const agents = db.prepare(`SELECT handle FROM ledger_agents WHERE machine=? COLLATE NOCASE AND session_uuid=? COLLATE NOCASE AND harness=? AND external=0 LIMIT 2`)
            .all(auth.machine, b.session_uuid, b.harness) as {
            handle: string;
        }[];
        if (agents.length !== 1 || ignoredSession(db, auth.machine, b.session_uuid))
            return c.json({ error: "No unique visible agent on this device." }, 403);
        const episode = (fallback ? "pool:" : "") + b.episode;
        const result = db.transaction(() => {
            const prior = db.prepare("SELECT message_id FROM provider_limit_notices WHERE machine=? AND episode=?").get(auth.machine, episode) as {
                message_id: number | null;
            } | undefined;
            if (prior)
                return { message_id: prior.message_id, deduped: true };
            const parent = blockedAgentParent(db, { machine: auth.machine!, session_uuid: b.session_uuid, handle: agents[0].handle }) ?? fallback?.();
            if (!parent)
                return null;
            const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body) VALUES('earmark',?,'note','message',?)")
                .run(parent, body(agents[0].handle, auth.machine!, now)).lastInsertRowid);
            recordMessage(db, id, []);
            queuePlatformWake(db, id, parent);
            db.prepare("INSERT INTO provider_limit_notices(machine,episode,session_uuid,message_id) VALUES(?,?,?,?)").run(auth.machine, episode, b.session_uuid.toLowerCase(), id);
            return { message_id: id };
        })();
        return result ? c.json(result) : c.json({ error: "No parent is registered yet." }, 409);
    });
    notice("/api/v1/ledger/provider-limit/capped", (b, now) => ["codex", "claude-code", "antigravity"].includes(b.harness) && Number.isFinite(b.since) && b.since > 0 && now - b.since >= LIMIT_CAP_MS, "A capped provider-limit episode is required.", (handle, machine) => `@${handle} on ${machine} is still held by a provider usage/rate limit after six hours without a parseable reset time. Automatic recovery has reached its six-hour cap. Its wakes remain held until the lane recovers; check its terminal or subscription before continuing it.`);
    notice("/api/v1/ledger/provider-limit/pool", b => b.harness === "antigravity" && b.pool === "gemini", "An Antigravity Gemini-pool episode is required.", (handle, machine, now) => {
        const claude = antigravityPools(db, machine, now).claude;
        return `@${handle} on ${machine} hit Antigravity's Gemini usage pool; its wakes are held until the pool recovers. ` +
            (claude === null ? `agy's separate Claude pool on ${machine}: share left unknown (no current Antigravity usage report). `
                : `agy's separate Claude pool on ${machine} has ${claude}% left per its latest usage report. `) +
            `Suggestion: Resident or Owner can switch-model it to an agy Claude model (${CLAUDE_MODELS}). Switching through switch-model uses no usage credits, and credits stay off.`;
    }, () => residentAlertHandle(db));
}
