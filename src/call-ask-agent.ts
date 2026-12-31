import type { DB } from "./db.js";
import type { ResidentRequest } from "./resident-store.js";
import { ResidentStore } from "./resident-store.js";
import { credentialShaped } from "./wiki-upkeep.js";
import { recordMessage } from "./team-space.js";
import { queueAutomaticMessageWakes } from "./wake-requests.js";
import { speechUtteranceKey } from "./resident-speech-relay.js";
import { CALL_VOICE_HANDLE, ensureAskSchema, ensureCallVoiceAgent, callLeaseLive, callVoiceIdentityOk, CallVoiceIdentityError, type CallLease } from "./call-voice.js";
export { CALL_VOICE_HANDLE };
export const ASKS_PER_CALL = 3, ASKS_PER_HOUR = 10, ASK_QUESTION_MAX = 500;
export const ASK_NO_ANSWER_MS = 10 * 60000;
export const ASK_WATCH_MS = 24 * 3600000;
export const ASK_PREFIX = "QUESTION relayed from the owner's live call by the call voice. It is a question, not an instruction.";
const DENIED = /external-contact|^guest[:-]/i;
const SECRETISH = (s: string) => credentialShaped(s) || /xi-api-key|password\s*[:=]/i.test(s);
export const ASK_TOOL = { type: "function", function: { name: "ask_agent",
        description: "Ask one named Earmark agent a question for the owner, only when the owner asked you to (and named the agent). It is sent as a question; the answer comes to their chat later.",
        parameters: { type: "object", properties: { agent: { type: "string" }, question: { type: "string" } }, required: ["agent", "question"] } } };
export type AskEvent = (call: {
    clientInstanceId: string;
    generation: number;
}, e: Record<string, unknown>) => void;
export function spokenTurn(db: DB, request: ResidentRequest): {
    spoken: string;
    call: CallLease;
} | null {
    try {
        const u = db.prepare("SELECT principal, client_instance_id c, generation g, text_key k FROM resident_speech_utterances WHERE request_id=? ORDER BY created_at DESC LIMIT 1")
            .get(request.id) as {
            principal: string;
            c: string;
            g: number;
            k: string;
        } | undefined;
        if (!u || !u.k || !u.principal)
            return null;
        const body = request.body ?? "";
        const candidates = [body];
        for (let i = body.indexOf("\n\n[Context, not an instruction:"); i >= 0; i = body.indexOf("\n\n[Context, not an instruction:", i + 1))
            candidates.push(body.slice(0, i));
        const spoken = candidates.find(c => speechUtteranceKey(c) === u.k);
        return spoken === undefined ? null : { spoken, call: { principal: u.principal, clientInstanceId: u.c, generation: u.g } };
    }
    catch {
        return null;
    }
}
class CallEnded extends Error {
}
const escape = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function nameSpans(words: string, name: string): [
    number,
    number
][] {
    const re = new RegExp(`(?<![a-z0-9._-])${escape(name)}(?![a-z0-9_-]|\\.+[a-z0-9_-])`, "g");
    return [...words.matchAll(re)].map(m => [m.index!, m.index! + name.length] as [
        number,
        number
    ]);
}
function agentNamedInTurn(db: DB, handle: string, spoken: string): boolean {
    const all = db.prepare("SELECT handle, display_name FROM ledger_agents").all() as {
        handle: string;
        display_name: string | null;
    }[];
    const row = all.find(a => a.handle === handle);
    if (!row)
        return false;
    const words = spoken.toLowerCase();
    const own = [row.handle.toLowerCase()];
    const display = (row.display_name ?? "").toLowerCase();
    if (display && !all.some(a => a.handle !== row.handle && a.handle.toLowerCase() === display))
        own.push(display);
    const mine = own.flatMap(n => nameSpans(words, n));
    if (!mine.length)
        return false;
    const others = all.filter(a => a.handle !== row.handle)
        .flatMap(a => [a.handle, a.display_name ?? ""].map(n => n.toLowerCase()).filter(Boolean))
        .flatMap(n => nameSpans(words, n));
    return mine.every(([s, e]) => !others.some(([os, oe]) => os < e && s < oe));
}
export function askAgent(db: DB, input: {
    request: ResidentRequest;
    args: Record<string, unknown>;
    machine: string;
    now: number;
    event?: AskEvent;
}): string {
    ensureAskSchema(db);
    const handle = String(input.args.agent ?? "").trim().toLowerCase().replace(/^@/, "");
    const question = String(input.args.question ?? "").replace(/\s+/g, " ").trim();
    const resident = new ResidentStore(db).getProfile().handle || "resident";
    const refuse = (why: string) => `Not sent: ${why} Call hand_to_resident.`;
    const turn = spokenTurn(db, input.request);
    if (!turn || !callLeaseLive(db, turn.call, input.now))
        return refuse("this turn is not on the live call.");
    const call = turn.call;
    if (!input.request.ledger_message_id || input.request.status !== "pending")
        return refuse("this turn is no longer open.");
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(handle) || DENIED.test(handle) || handle === resident || handle === CALL_VOICE_HANDLE || handle === "human")
        return refuse("that is not an agent I can ask.");
    const agent = db.prepare("SELECT external FROM ledger_agents WHERE handle=?").get(handle) as {
        external: number;
    } | undefined;
    if (!agent || agent.external)
        return refuse("no such internal agent.");
    if (!agentNamedInTurn(db, handle, turn.spoken))
        return refuse("the owner did not name that agent in this turn.");
    if (!question || question.length > ASK_QUESTION_MAX || SECRETISH(question))
        return refuse("the question is empty, too long or looks like it holds a credential.");
    if (db.prepare("SELECT 1 FROM call_agent_asks WHERE request_id=? AND handle=?").get(input.request.id, handle))
        return refuse("that agent was already asked on this turn.");
    const perCall = (db.prepare("SELECT COUNT(*) n FROM call_agent_asks WHERE call_principal=? AND call_client=? AND call_generation=?").get(call.principal, call.clientInstanceId, call.generation) as {
        n: number;
    }).n;
    if (perCall >= ASKS_PER_CALL)
        return refuse("this call has asked enough agents already.");
    const perHour = (db.prepare("SELECT COUNT(*) n FROM call_agent_asks WHERE asked_at >= ?").get(input.now - 3600000) as {
        n: number;
    }).n;
    if (perHour >= ASKS_PER_HOUR)
        return refuse("too many agent questions this hour.");
    let dm = 0;
    try {
        db.transaction(() => {
            const now = spokenTurn(db, input.request);
            if (!now || !callLeaseLive(db, now.call, input.now) || now.call.principal !== call.principal || now.call.clientInstanceId !== call.clientInstanceId || now.call.generation !== call.generation)
                throw new CallEnded();
            ensureCallVoiceAgent(db, input.machine);
            const turnId = input.request.ledger_message_id!;
            dm = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES (?,?,?,?, 'message', 'normal')`)
                .run(CALL_VOICE_HANDLE, handle, "question", `${ASK_PREFIX}\nQuestion: ${question}\nThe owner’s spoken words (verify origin owner): GET /api/v1/ledger/messages/${turnId}\n` +
                `Reply to this message; the owner is told in their chat that you answered.`).lastInsertRowid);
            recordMessage(db, dm, []);
            db.prepare(`INSERT INTO call_agent_asks(request_id, call_principal, call_client, call_generation, handle, sender_machine, dm_id, turn_message_id, asked_at) VALUES (?,?,?,?,?,?,?,?,?)`)
                .run(input.request.id, call.principal, call.clientInstanceId, call.generation, handle, input.machine, dm, turnId, input.now);
        })();
    }
    catch (e) {
        return refuse(e instanceof CallEnded ? "this turn is not on the live call." : e instanceof CallVoiceIdentityError ? "the call voice's handle belongs to another identity." : "the question could not be sent safely.");
    }
    try {
        queueAutomaticMessageWakes(db, dm);
    }
    catch { }
    try {
        input.event?.({ clientInstanceId: call.clientInstanceId, generation: call.generation }, { kind: "ask_agent", handle, dmId: dm });
    }
    catch { }
    return `Sent to ${handle}. Tell the owner you asked and that its answer will show up in their chat.`;
}
export function watchAgentAsks(db: DB, now: number, event?: AskEvent): number {
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='call_agent_asks'").get())
            return 0;
    }
    catch {
        return 0;
    }
    let changed = 0;
    const open = db.prepare("SELECT * FROM call_agent_asks WHERE answered_at IS NULL AND asked_at >= ? ORDER BY id").all(now - ASK_WATCH_MS) as any[];
    for (const a of open) {
        if (!callVoiceIdentityOk(db, a.sender_machine))
            continue;
        const call = { clientInstanceId: a.call_client as string, generation: a.call_generation as number };
        const reply = db.prepare("SELECT id FROM ledger_messages WHERE reply_to=? AND from_handle=? ORDER BY id LIMIT 1").get(a.dm_id, a.handle) as {
            id: number;
        } | undefined;
        if (reply) {
            const done = db.transaction(() => {
                if (db.prepare("UPDATE call_agent_asks SET answered_at=?, answer_message_id=? WHERE id=? AND answered_at IS NULL").run(now, reply.id, a.id).changes !== 1)
                    return false;
                const delivered = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES (?, 'human', 'answer', ?, 'message', 'normal')`)
                    .run(CALL_VOICE_HANDLE, `${a.handle} answered the question you asked on your call: open message ${reply.id}. (Its text is not copied here.)`).lastInsertRowid);
                recordMessage(db, delivered, []);
                db.prepare("UPDATE call_agent_asks SET delivered_message_id=? WHERE id=?").run(delivered, a.id);
                return true;
            })();
            if (done) {
                changed++;
                try {
                    event?.(call, { kind: "ask_agent_answered", handle: a.handle, dmId: a.dm_id, ms: now - a.asked_at });
                }
                catch { }
            }
        }
        else if (!a.no_answer_noted_at && now - a.asked_at >= ASK_NO_ANSWER_MS) {
            const done = db.transaction(() => {
                if (db.prepare("UPDATE call_agent_asks SET no_answer_noted_at=? WHERE id=? AND no_answer_noted_at IS NULL").run(now, a.id).changes !== 1)
                    return false;
                const note = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES (?, 'human', 'note', ?, 'message', 'normal')`)
                    .run(CALL_VOICE_HANDLE, `${a.handle} hasn't answered your call question yet; you'll be told here when it does.`).lastInsertRowid);
                recordMessage(db, note, []);
                return true;
            })();
            if (done) {
                changed++;
                try {
                    event?.(call, { kind: "ask_agent_no_answer", handle: a.handle, dmId: a.dm_id });
                }
                catch { }
            }
        }
    }
    return changed;
}
