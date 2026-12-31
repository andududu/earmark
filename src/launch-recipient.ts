import type { DB } from "./db.js";
import { ignoredSession, ignoresPath, incognitoPath } from "./ignore.js";
export const LAUNCH_NAME_WINDOW_MS = 24 * 3600000;
export const LAUNCH_NAME_RETRY_SECONDS = 30;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export type LaunchRecipient = {
    kind: "resolved";
    launch_id: number;
    address: string;
} | {
    kind: "starting";
    launch_id: number;
} | {
    kind: "ambiguous";
    launch_ids: number[];
};
type Row = {
    id: number;
    machine: string;
    cwd: string | null;
    child: string | null;
};
export function launchRecipient(db: DB, name: string, now = Date.now()): LaunchRecipient | null {
    const wanted = name.trim().toLowerCase();
    if (!wanted || wanted.includes(":") || wanted.length > 80)
        return null;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launch_parents'").get())
        return null;
    const since = new Date(now - LAUNCH_NAME_WINDOW_MS).toISOString();
    const incognito = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get()
        ? " AND NOT EXISTS (SELECT 1 FROM incognito_chats ic WHERE ic.launch_id=l.id)" : "";
    const rows = (db.prepare(`SELECT l.id, l.machine, l.cwd, p.child_session_uuid AS child
      FROM launches l LEFT JOIN launch_parents p ON p.launch_id=l.id
      WHERE lower(l.agent_name)=? AND l.created_at>? AND l.status IN ('pending','claimed','launched')${incognito}
      ORDER BY l.id DESC LIMIT 6`).all(wanted, since) as Row[])
        .filter(r => !(r.cwd && (incognitoPath(r.cwd) || ignoresPath(db, r.machine, r.cwd))))
        .filter(r => !(r.child && ignoredSession(db, r.machine, r.child)));
    if (!rows.length)
        return null;
    if (rows.length > 1)
        return { kind: "ambiguous", launch_ids: rows.map(r => r.id) };
    const [only] = rows;
    return only.child && UUID.test(only.child)
        ? { kind: "resolved", launch_id: only.id, address: `session:${only.child.toLowerCase()}` }
        : { kind: "starting", launch_id: only.id };
}
