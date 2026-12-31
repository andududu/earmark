import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";
import type { PanelLink } from "../linkPanel";
import "./LinkPanel.css";
export default function LinkPanel({ link, onClose }: {
    link: PanelLink;
    onClose: () => void;
}) {
    const [reloads, setReloads] = useState(0);
    const close = useRef<HTMLButtonElement>(null);
    useEffect(() => { console.info(`earmark chat: link panel opened ${link.host}${link.mixed ? " (http under https: the browser may block it)" : ""}`); }, [link.url, link.host, link.mixed]);
    const path = link.url.replace(/^https?:\/\//, "");
    return <aside className="chat-link-panel" aria-label={`Page: ${link.host}`} onKeyDown={event => { if (event.key === "Escape" && event.target instanceof HTMLElement && event.target.closest(".chat-link-bar"))
        onClose(); }}>
    <div className="chat-link-bar">
      <span className="chat-link-address" title={link.url}>{path}</span>
      <button type="button" className="chat-link-action" aria-label="Reload page" title="Reload" onClick={() => setReloads(n => n + 1)}><Icon name="refresh" size={14}/></button>
      <a className="chat-link-action" href={link.url} target="_blank" rel="noreferrer" aria-label="Open in new tab" title="Open in new tab"><Icon name="external" size={14}/></a>
      <button type="button" ref={close} className="chat-link-action" aria-label="Close page" title="Close" onClick={onClose}><Icon name="x" size={15}/></button>
    </div>
    {link.mixed && <p className="chat-link-hint">Blank? This page is plain http and the browser blocks it inside Earmark's https page. <a href={link.url} target="_blank" rel="noreferrer">Open in new tab</a></p>}
    <iframe key={`${link.url}#${reloads}`} className="chat-link-frame" src={link.url} title={link.host} referrerPolicy="no-referrer"/>
  </aside>;
}
