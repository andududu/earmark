import { useMemo } from "react";
import type { OwnerGuest } from "../api";
import { guestAgent } from "../guestAgent";
import AgentChat from "./AgentChat";
import "./terminals.css";
import "./guest-chat.css";
export { guestAgent };
export default function GuestChat({ guests, handle }: {
    guests: OwnerGuest[];
    handle: string | null;
}) {
    const guest = guests.find(item => item.handle === handle) ?? (handle ? undefined : guests[0]);
    const agent = useMemo(() => guest ? guestAgent(guest) : null, [guest?.handle, guest?.display_name, guest?.avatar]);
    return <main data-navigation-scroll className="guest-surface" aria-label={agent ? `${agent.display_name} conversation` : "Guest conversation"}>
    {agent ? <AgentChat key={agent.handle} agent={agent} active/> : <p className="muted guest-empty">No direct guest conversation is set up.</p>}
  </main>;
}
