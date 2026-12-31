import Icon from "./Icon";
import { OPEN_LINK_PANEL, panelLink } from "../linkPanel";
export default function OpenInPanel({ href, label }: {
    href?: string;
    label?: string;
}) {
    if (!href || typeof window === "undefined" || !panelLink(href, window.location))
        return null;
    return <button type="button" className="open-in-panel" aria-label={`Open ${label || "link"} beside the chat`} title="Open beside the chat" onClick={event => { event.preventDefault(); event.stopPropagation(); window.dispatchEvent(new CustomEvent(OPEN_LINK_PANEL, { detail: href })); }}>
    <Icon name="panel-right" size={12}/></button>;
}
