import type { DB } from "./db.js";
import type { GuestAccess } from "./access-tokens.js";
export function residentGuestContact(db: DB): {
    handle: string;
    display_name: string;
} | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() ||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_agents'").get())
        return null;
    return db.prepare(`SELECT a.handle,COALESCE(NULLIF(a.display_name,''),p.name,a.handle) display_name
    FROM resident_profile p JOIN ledger_agents a ON a.handle=p.handle
    WHERE p.id='resident' AND TRIM(p.cwd)!='' AND a.external=0`).get() as {
        handle: string;
        display_name: string;
    } | undefined ?? null;
}
export function effectiveGuestAccess(db: DB, access: GuestAccess): GuestAccess {
    const resident = residentGuestContact(db);
    return { ...access, channels: [], peers: resident && Array.isArray(access.peers) && access.peers.includes(resident.handle) ? [resident.handle] : [] };
}
export const GUEST_REPLY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export function guestPinnedContacts(db: DB, access: GuestAccess, allowed: readonly string[], ownDevices: readonly string[] = [], now = Date.now(), recentOnly = true): string[] {
    const resident = residentGuestContact(db);
    if (!allowed.includes(access.agent_handle) || !resident || !access.peers.includes(resident.handle) || !ownDevices.length)
        return [];
    return (db.prepare(`SELECT DISTINCT a.handle FROM ledger_messages m
    JOIN ledger_agents a ON a.handle=m.from_handle
    WHERE m.to_addr=? AND m.ts>? AND m.ts<=? AND a.external=0
      AND a.machine IN (${ownDevices.map(() => "?").join(",")})
      AND a.handle NOT IN (?,?,'human','earmark','all') ORDER BY a.handle`)
        .all(access.agent_handle, recentOnly ? new Date(now - GUEST_REPLY_WINDOW_MS).toISOString() : "", new Date(now).toISOString(), ...ownDevices, resident.handle, access.agent_handle) as {
        handle: string;
    }[]).map(a => a.handle);
}
export const OWNER_ADDRESS = "human";
export function guestOwnerContact(access: Pick<GuestAccess, "agent_handle">, allowed: readonly unknown[] | null | undefined): boolean {
    return Array.isArray(allowed) && allowed.some(h => typeof h === "string" && h.trim().toLowerCase() === access.agent_handle);
}
export function ownerContactHandles(allowed: readonly unknown[] | null | undefined): string[] {
    return Array.isArray(allowed) ? [...new Set(allowed.filter((h): h is string => typeof h === "string").map(h => h.trim().toLowerCase()).filter(Boolean))] : [];
}
