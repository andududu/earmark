import type { DB } from "./db.js";
function addressSql(db: DB): string {
    const has = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    const hasColumns = (table: string, ...columns: string[]) => has(table) &&
        columns.every(column => (db.prepare(`PRAGMA table_info(${table})`).all() as {
            name: string;
        }[])
            .some(c => c.name === column));
    const audiences = ["m.to_addr='all'"];
    if (has("projects"))
        audiences.push("EXISTS(SELECT 1 FROM projects audience WHERE 'project:'||audience.id=m.to_addr)");
    if (has("ledger_channels"))
        audiences.push("EXISTS(SELECT 1 FROM ledger_channels audience WHERE 'channel:'||audience.slug=m.to_addr)");
    if (has("machines"))
        audiences.push("EXISTS(SELECT 1 FROM machines audience WHERE 'machine:'||audience.name=m.to_addr)");
    const mentioned = has("ledger_mentions")
        ? `(EXISTS(SELECT 1 FROM ledger_mentions mention WHERE mention.message_id=m.id AND mention.handle=?)
        AND (${audiences.join(" OR ")}))`
        : "(0 AND ?)";
    const excluded: string[] = [];
    if (has("incognito_chats"))
        excluded.push("NOT EXISTS(SELECT 1 FROM incognito_chats priv WHERE priv.handle=m.from_handle)");
    if (has("ignored_sessions") && hasColumns("ledger_agents", "machine", "session_uuid"))
        excluded.push(`NOT EXISTS(SELECT 1 FROM ignored_sessions excluded JOIN ledger_agents sender ON sender.handle=m.from_handle
      WHERE excluded.machine=sender.machine AND excluded.session_uuid=sender.session_uuid)`);
    return `((m.to_addr=? OR ${mentioned})${excluded.map(e => ` AND ${e}`).join("")})`;
}
export function resultAddressSql(db: DB): string {
    return addressSql(db);
}
export function resultAddressParams(handle: string): [
    string,
    string
] {
    return [handle, handle];
}
export function isResultAddressedTo(db: DB, handle: string, messageId: number): boolean {
    return Boolean(db.prepare(`SELECT 1 FROM ledger_messages m WHERE m.id=? AND ${resultAddressSql(db)}`)
        .get(messageId, ...resultAddressParams(handle)));
}
