import type { LedgerAgent, OwnerGuest } from "./api";
export function guestAgent(guest: OwnerGuest): LedgerAgent {
    return { handle: guest.handle, display_name: guest.display_name, external: 1, machine: null, harness: null, session_uuid: null,
        purpose: null, registered_at: "", last_seen: null, session_id: null, title: null, cwd: null, last_at: null, active: null,
        avatar_url: guest.avatar ?? null };
}
