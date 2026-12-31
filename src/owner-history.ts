import type { DB } from "./db.js";
import { ownerCredentialShaped } from "./owner-conversation.js";
import { resolveTrustedInternalActor, type InternalActorAuth } from "./trusted-internal-actor.js";
import { UUID } from "./tmux-runtime.js";
export function historyReader(db: DB, auth: InternalActorAuth, session: string, devices: string[], systemSenders?: readonly string[]) {
    if (!auth.ok || !auth.machine || !systemSenders || !UUID.test(session))
        return null;
    const agents = db.prepare("SELECT handle FROM ledger_agents WHERE machine=? AND lower(session_uuid)=lower(?) LIMIT 2")
        .all(auth.machine, session) as {
        handle: string;
    }[];
    if (agents.length !== 1)
        return null;
    const bound = resolveTrustedInternalActor(db, auth, devices, { from: agents[0].handle, session }, systemSenders);
    return bound.ok && bound.actor.harness === "codex" ? bound.actor : null;
}
const SIGN_IN_PAIR = /[A-Za-z0-9_-]{32}#[A-Za-z0-9_-]{32}/;
type Entry = {
    id: number;
    ts: string;
    body: string;
};
export function ownerHistory(db: DB, reader: NonNullable<ReturnType<typeof historyReader>>, before: number) {
    const rows = db.prepare(`SELECT id,ts,body FROM ledger_messages
    WHERE from_handle='human' AND to_addr=? AND id<? ORDER BY id DESC LIMIT 101`)
        .iterate(reader.handle, before) as Iterable<Entry>;
    const messages: (Entry | {
        id: number;
        ts: string;
        withheld: true;
    })[] = [];
    let remaining = 30000, older: string | null = null;
    for (const { id, ts, body } of rows) {
        const withheld = ownerCredentialShaped(body) || SIGN_IN_PAIR.test(body);
        if (messages.length >= 100 || (messages.length && !withheld && body.length > remaining)) {
            older = `/api/v1/ledger/owner-history?session=${reader.session}&before=${messages.at(-1)!.id}`;
            break;
        }
        if (withheld)
            messages.push({ id, ts, withheld: true });
        else {
            messages.push({ id, ts, body });
            remaining -= body.length;
        }
    }
    return { label: "Direct history from Owner, oldest first. Earlier requests may be finished or superseded. Missing text does not block work.", messages: messages.reverse(), older };
}
