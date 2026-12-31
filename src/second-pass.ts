import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { recordMessage } from "./team-space.js";
import { importantTask } from "./work-policy.js";
import { checkedSince } from "./presend-check.js";
import { SECOND_PASS_PROMPT, queueSecondPassWake } from "./wake-requests.js";
import { TAIL_TEXT_MAX, type TailEntry } from "./types.js";
import { matchOwnerRows, ownerRowsText, type OwnerRow } from "./owner-map.js";
import { parseAnswer } from "./fleet-checkin.js";
export type SecondPassConfig = {
    enabled: boolean;
    exclude: string[];
    minAnswerChars: number;
    recentMinutes: number;
    cooldownMinutes: number;
    settleSeconds: number;
};
export const SECOND_PASS_DEFAULTS: SecondPassConfig = { enabled: false, exclude: [], minAnswerChars: 200, recentMinutes: 30, cooldownMinutes: 20, settleSeconds: 60 };
export function secondPassConfig(raw: unknown): SecondPassConfig {
    const c = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const num = (k: keyof SecondPassConfig, min: number) => typeof c[k] === "number" && Number.isFinite(c[k]) && (c[k] as number) >= min ? c[k] as number : SECOND_PASS_DEFAULTS[k] as number;
    return {
        enabled: c.afterAnswer === true,
        exclude: Array.isArray(c.exclude) ? c.exclude.filter((x): x is string => typeof x === "string").map(x => x.toLowerCase()) : [],
        minAnswerChars: num("minAnswerChars", 0), recentMinutes: num("recentMinutes", 1), cooldownMinutes: num("cooldownMinutes", 0), settleSeconds: num("settleSeconds", 0),
    };
}
export function ensureSecondPassSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS second_pass_prompts (
    answer_key TEXT PRIMARY KEY, machine TEXT NOT NULL, session_uuid TEXT NOT NULL, handle TEXT NOT NULL, launch_id INTEGER,
    answer_ts TEXT NOT NULL, answer_hash TEXT NOT NULL, rule TEXT NOT NULL, message_id INTEGER NOT NULL, wake_id INTEGER, created_at TEXT NOT NULL)`);
    db.exec("CREATE INDEX IF NOT EXISTS idx_second_pass_session ON second_pass_prompts(session_uuid, created_at)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_second_pass_message ON second_pass_prompts(message_id)");
}
type Row = Record<string, any>;
type Pane = {
    id?: string;
    dead?: boolean;
    managed?: boolean;
    heartbeat?: boolean;
    state?: string;
    harness?: string;
    session_uuid?: string;
    launch_id?: number | null;
};
export type SecondPassDecision = {
    machine: string;
    pane: string;
    handle: string | null;
    outcome: "prompted" | "skipped";
    reason: string;
    message_id?: number;
    wake_id?: number;
    owner_rows?: string[];
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const table = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const ADDRESSED = /^Earmark addressed wake: claimed ledger message IDs: ([\d, ]+)\./;
const EARMARK_INPUT = /^(Earmark heartbeat:|Earmark addressed wake:|Owner nudged you:|Before you hand this over, think again\.)/;
export function replyToSecondPass(db: DB, sessionUuid: string, handle: string, answer: TailEntry, input: TailEntry): boolean {
    const answerAt = Date.parse(answer.ts);
    if (!Number.isFinite(answerAt))
        return false;
    const prior = (db.prepare(`SELECT message_id,created_at FROM second_pass_prompts WHERE lower(session_uuid)=lower(?)
    ORDER BY created_at DESC LIMIT 20`).all(sessionUuid) as Row[])
        .find(r => Date.parse(r.created_at) <= answerAt);
    if (!prior)
        return false;
    if (!EARMARK_INPUT.test(input.text.trimStart()))
        return false;
    const mail = db.prepare(`SELECT m.id,m.ts FROM ledger_messages m WHERE lower(m.to_addr)=lower(?) AND m.id>?
    AND COALESCE(m.topic,'message')!='status' AND NOT EXISTS(SELECT 1 FROM second_pass_prompts p WHERE p.message_id=m.id)
    ORDER BY m.id LIMIT 50`).all(handle, prior.message_id) as Row[];
    return !mail.some(m => Date.parse(m.ts) <= answerAt);
}
const QUIET_CHECKIN = new Set(["standing", "waiting"]);
export function fleetCheckinTurn(db: DB, input: TailEntry, handle: string): boolean {
    const addressed = ADDRESSED.exec(input.text);
    if (!addressed || !table(db, "fleet_checkin_asks"))
        return false;
    const ids = addressed[1].split(",").map(s => Number(s.trim())).filter(id => Number.isSafeInteger(id) && id > 0);
    const asked = db.prepare("SELECT 1 FROM fleet_checkin_asks WHERE message_id=? LIMIT 1");
    if (!ids.length || !ids.every(id => !!asked.get(id)))
        return false;
    const reply = db.prepare(`SELECT body FROM ledger_messages WHERE from_handle=? AND reply_to IN (${ids.map(() => "?").join(",")})
    ORDER BY id DESC LIMIT 1`).get(handle, ...ids) as {
        body?: unknown;
    } | undefined;
    return typeof reply?.body === "string" && QUIET_CHECKIN.has(parseAnswer(reply.body).status);
}
const RECOVERY_LINE = /^RECOVERY: (?:clear|busy(?:\b[^\n]{0,200})?)$/;
export const RECOVERY_LEAD_MS = 10 * 60000;
export function recoveryClearanceTurn(db: DB, handle: string, input: TailEntry, answer: TailEntry, previous?: TailEntry | null): boolean {
    const at = Date.parse(input.ts), to = Date.parse(answer.ts), before = previous ? Date.parse(previous.ts) : NaN;
    if (!Number.isFinite(at) || !Number.isFinite(to))
        return false;
    const from = Math.max(at - RECOVERY_LEAD_MS, Number.isFinite(before) && before <= at ? before + 1 : -Infinity);
    const sent = db.prepare(`SELECT body FROM ledger_messages WHERE from_handle=? AND ts>=? AND ts<=? AND COALESCE(topic,'message')!='status'
    ORDER BY id LIMIT 20`).all(handle, new Date(from).toISOString(), new Date(to + 60000).toISOString()) as {
        body: unknown;
    }[];
    return sent.length > 0 && sent.every(m => typeof m.body === "string" && RECOVERY_LINE.test(m.body.trim()));
}
export function answeredTurn(tail: TailEntry[], isSecondPassMessage: (id: number) => boolean, minAnswerChars: number): {
    answer: TailEntry;
    input: TailEntry;
    tools: number;
} | {
    skip: string;
} {
    const last = tail.at(-1);
    if (!last)
        return { skip: "no_transcript" };
    if (last.role !== "assistant")
        return { skip: last.role === "tool" ? "mid_tool" : "awaiting_reply" };
    let i = tail.length - 1;
    while (i >= 0 && tail[i].role !== "user")
        i--;
    if (i < 0)
        return { skip: "no_input" };
    const input = tail[i], tools = tail.slice(i + 1).filter(t => t.role === "tool").length;
    if (input.text.startsWith(SECOND_PASS_PROMPT.slice(0, 40)))
        return { skip: "reply_to_second_pass" };
    const addressed = ADDRESSED.exec(input.text);
    if (addressed && addressed[1].split(",").map(s => Number(s.trim())).some(id => Number.isSafeInteger(id) && isSecondPassMessage(id)))
        return { skip: "reply_to_second_pass" };
    const text = last.text.trim();
    if (text.length < TAIL_TEXT_MAX && /\?\s*\**\s*$/.test(text))
        return { skip: "question_back" };
    if (tools < 3 && text.length < minAnswerChars)
        return { skip: "not_substantive" };
    return { answer: last, input, tools };
}
export function secondPassPass(db: DB, config: SecondPassConfig, now = Date.now(), ownerRows: OwnerRow[] = []): SecondPassDecision[] {
    if (!config.enabled || !table(db, "tmux_inventory"))
        return [];
    ensureSecondPassSchema(db);
    const decisions: SecondPassDecision[] = [];
    if (table(db, "resident_voice_calls") && db.prepare("SELECT 1 FROM resident_voice_calls WHERE phase!='closed' LIMIT 1").get())
        return [];
    const resident = table(db, "resident_profile") ? db.prepare("SELECT handle,machine,session_uuid FROM resident_profile WHERE id='resident'").get() as Row | undefined : undefined;
    const isSecondPassMessage = (id: number) => !!db.prepare("SELECT 1 FROM second_pass_prompts WHERE message_id=?").get(id);
    for (const inv of db.prepare("SELECT machine,panes_json FROM tmux_inventory").all() as Row[]) {
        let panes: Pane[] = [];
        try {
            panes = JSON.parse(inv.panes_json);
        }
        catch {
            continue;
        }
        for (const pane of panes) {
            if (!pane || pane.dead || pane.managed === false || !pane.heartbeat || !["claude-code", "codex"].includes(pane.harness ?? "") || !pane.session_uuid)
                continue;
            const skip = (handle: string | null, reason: string) => { decisions.push({ machine: inv.machine, pane: pane.id ?? "?", handle, outcome: "skipped", reason }); };
            if (resident?.session_uuid && pane.session_uuid.toLowerCase() === String(resident.session_uuid).toLowerCase()) {
                skip(resident.handle ?? null, "assistant");
                continue;
            }
            const agent = db.prepare("SELECT handle,machine,harness,session_uuid,external FROM ledger_agents WHERE lower(session_uuid)=lower(?) AND harness=? AND lower(machine)=lower(?)")
                .get(pane.session_uuid, pane.harness, inv.machine) as Row | undefined;
            if (!agent) {
                skip(null, "no_registered_agent");
                continue;
            }
            if (agent.external || agent.handle === resident?.handle) {
                skip(agent.handle, "not_internal");
                continue;
            }
            if (pane.state !== "idle") {
                skip(agent.handle, "busy");
                continue;
            }
            const launch = pane.launch_id ? db.prepare("SELECT id,prompt,system_prompt FROM launches WHERE id=? AND lower(machine)=lower(?)").get(pane.launch_id, inv.machine) as Row | undefined : undefined;
            const job = launch && table(db, "device_job_launches") ? db.prepare("SELECT j.name,j.description FROM device_job_launches l JOIN device_jobs j ON j.id=l.job_id WHERE l.launch_id=?").get(launch.id) as Row | undefined : undefined;
            if (config.exclude.includes(String(agent.handle).toLowerCase()) || (job && config.exclude.includes(String(job.name).toLowerCase()))) {
                skip(agent.handle, "excluded");
                continue;
            }
            const session = db.prepare(`SELECT s.tail_json,s.first_prompt FROM sessions s JOIN machines m ON m.id=s.machine_id
        WHERE lower(m.name)=lower(?) AND lower(s.session_uuid)=lower(?) AND s.harness=? ORDER BY s.last_at DESC LIMIT 1`).get(inv.machine, pane.session_uuid, pane.harness) as Row | undefined;
            const task = launch ? { prompt: String(launch.prompt ?? ""), system: launch.system_prompt as string | null, job: job ? { name: job.name as string, description: job.description as string } : null }
                : { prompt: String(session?.first_prompt ?? ""), job: null };
            const important = importantTask(task);
            if (!important.important) {
                skip(agent.handle, `routine_task:${important.rule}`);
                continue;
            }
            let tail: TailEntry[] = [];
            try {
                tail = JSON.parse(session?.tail_json ?? "[]");
            }
            catch { }
            const turn = answeredTurn(Array.isArray(tail) ? tail : [], isSecondPassMessage, config.minAnswerChars);
            if ("skip" in turn) {
                skip(agent.handle, turn.skip);
                continue;
            }
            if (replyToSecondPass(db, pane.session_uuid, agent.handle, turn.answer, turn.input)) {
                skip(agent.handle, "reply_to_second_pass");
                continue;
            }
            if (fleetCheckinTurn(db, turn.input, agent.handle)) {
                skip(agent.handle, "fleet_checkin");
                continue;
            }
            const inputAt = tail.indexOf(turn.input);
            if (recoveryClearanceTurn(db, agent.handle, turn.input, turn.answer, inputAt > 0 ? tail[inputAt - 1] : null)) {
                skip(agent.handle, "recovery_clearance");
                continue;
            }
            if (checkedSince(db, pane.session_uuid, turn.input.ts)) {
                skip(agent.handle, "checked_before_send");
                continue;
            }
            const at = Date.parse(turn.answer.ts);
            if (!Number.isFinite(at) || now - at > config.recentMinutes * 60000) {
                skip(agent.handle, "answer_too_old");
                continue;
            }
            if (now - at < config.settleSeconds * 1000) {
                skip(agent.handle, "settling");
                continue;
            }
            if (table(db, "for_you_questions") && db.prepare("SELECT 1 FROM for_you_questions WHERE asker=? AND state='open' LIMIT 1").get(agent.handle)) {
                skip(agent.handle, "question_back");
                continue;
            }
            const key = sha(`${inv.machine.toLowerCase()}|${pane.session_uuid.toLowerCase()}|${turn.answer.ts}|${turn.answer.text}`);
            if (db.prepare("SELECT 1 FROM second_pass_prompts WHERE answer_key=?").get(key)) {
                skip(agent.handle, "already_prompted");
                continue;
            }
            const since = new Date(now - config.cooldownMinutes * 60000).toISOString();
            if (db.prepare("SELECT 1 FROM second_pass_prompts WHERE lower(session_uuid)=lower(?) AND created_at>? LIMIT 1").get(pane.session_uuid, since)) {
                skip(agent.handle, "cooldown");
                continue;
            }
            const owners = matchOwnerRows(ownerRows, `${task}\n${turn.answer.text}`);
            const body = owners.length ? `${SECOND_PASS_PROMPT}\n\n${ownerRowsText(owners)}` : SECOND_PASS_PROMPT;
            const done = db.transaction((): {
                message_id: number;
                wake_id: number;
            } | null => {
                const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES ('earmark',?,'instruction',?,'message','normal')`)
                    .run(agent.handle, body).lastInsertRowid);
                recordMessage(db, id, []);
                const wake = queueSecondPassWake(db, id, agent.handle);
                if (!wake)
                    throw Object.assign(new Error("not_wakeable"), { secondPass: true });
                db.prepare(`INSERT INTO second_pass_prompts(answer_key,machine,session_uuid,handle,launch_id,answer_ts,answer_hash,rule,message_id,wake_id,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(key, inv.machine, pane.session_uuid!.toLowerCase(), agent.handle, launch?.id ?? null, turn.answer.ts, sha(turn.answer.text), important.rule, id, wake.id, new Date(now).toISOString());
                return { message_id: id, wake_id: wake.id };
            });
            let result: ReturnType<typeof done>;
            try {
                result = done();
            }
            catch (e) {
                if ((e as {
                    secondPass?: boolean;
                }).secondPass) {
                    skip(agent.handle, "not_wakeable");
                    continue;
                }
                throw e;
            }
            decisions.push({ machine: inv.machine, pane: pane.id ?? "?", handle: agent.handle, outcome: "prompted", reason: important.rule, ...result!, owner_rows: owners.map(r => r.system) });
        }
    }
    return decisions;
}
export function secondPassLogger(log: (line: string) => void = console.log): (decisions: SecondPassDecision[]) => void {
    const last = new Map<string, string>();
    return decisions => {
        for (const d of decisions) {
            const id = `${d.machine}|${d.pane}`, line = d.outcome === "prompted"
                ? `earmark second pass: prompted @${d.handle} on ${d.machine} ${d.pane} (${d.reason}; message ${d.message_id}, wake ${d.wake_id}${d.owner_rows?.length ? `; owner map: ${d.owner_rows.join(", ")}` : ""})`
                : `earmark second pass: skipped ${d.handle ? "@" + d.handle : "pane"} on ${d.machine} ${d.pane}: ${d.reason}`;
            if (d.outcome === "prompted" || last.get(id) !== d.reason)
                log(line);
            last.set(id, d.outcome === "prompted" ? "prompted" : d.reason);
        }
    };
}
