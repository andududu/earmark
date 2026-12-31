import Icon, { type IconName } from "./Icon";
import { settingsHref, type PrimaryView } from "../homeRoute";
import { prefetchHandlers } from "../routeChunks";
import "../nav.css";
import CapacityBar from "./CapacityBar";
type Item = {
    label: string;
    href: string;
    icon: IconName;
    current: boolean;
    phoneOnly?: boolean;
};
export default function MainNav({ tab, settings, status = false, meetings = false, logins = false, mobileOpen, onNavigate }: {
    route: string;
    tab: PrimaryView;
    settings: boolean;
    status?: boolean;
    meetings?: boolean;
    logins?: boolean;
    mobileOpen: boolean;
    onNavigate: (href: string) => void;
}) {
    const here = (view: PrimaryView) => !settings && tab === view;
    const items: Item[] = [
        { label: "Map", href: "#map", icon: "network", current: here("Map") },
        { label: "Chats", href: "#chats", icon: "chat", current: here("Chats") },
        { label: "Status", href: "#status", icon: "chart", current: status, phoneOnly: true },
        { label: "Meetings", href: "#meetings", icon: "mic", current: meetings },
        { label: "Wiki", href: "#wiki", icon: "doc", current: here("Wiki") },
        { label: "Logins", href: settingsHref("logins"), icon: "box", current: logins },
    ];
    return <nav id="main-navigation" aria-label="Main navigation" className={`main-nav ${mobileOpen ? "mobile-open" : ""}`} onClick={event => {
            const link = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
            if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
                return;
            event.preventDefault();
            onNavigate(link.hash);
        }}>
    
    <span className="main-nav-label main-nav-phone-only">Go to</span>
    {items.map(entry => <a key={entry.href} href={entry.href} {...prefetchHandlers(entry.href)} className={`main-nav-link ${entry.current ? "active" : ""} ${entry.phoneOnly ? "main-nav-phone-only" : ""}`} aria-current={entry.current ? "page" : undefined}><Icon name={entry.icon} className="main-nav-icon"/>{entry.label}</a>)}
    <CapacityBar />
  </nav>;
}
