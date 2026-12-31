import { createPortal } from "react-dom";
import { Suspense, useEffect, useState } from "react";
import useMobileViewport from "../components/useMobileViewport";
import { PageSkeleton } from "../components/Skeleton";
import { homeView } from "../homeRoute";
import { LazyChats as Chats, LazyMessages as Messages } from "../routeChunks";
import AgentMap from "./AgentMap";
import "./home.css";
export default function Home({ visible, route, slot }: {
    visible: boolean;
    route: string;
    slot: HTMLElement | null;
}) {
    useMobileViewport(visible);
    const view = homeView(route);
    const [contextSlot, setContextSlot] = useState<HTMLDivElement | null>(null);
    const [opened, setOpened] = useState(() => new Set([view]));
    useEffect(() => { if (visible)
        setOpened(old => old.has(view) ? old : new Set([...old, view])); }, [visible, view]);
    return <div className={`agents-workspace agents-workspace-${view}`} hidden={!visible}>
    {visible && slot && createPortal(<div className="workspace-context-picker" ref={setContextSlot}/>, slot)}
    {opened.has("map") && <div className="workspace-view" data-navigation-scroll hidden={view !== "map"}><AgentMap active={visible && view === "map"}/></div>}
    {opened.has("terminals") && <div className="workspace-view" hidden={view !== "terminals"}><Suspense fallback={<PageSkeleton kind="chats"/>}><Chats visible={visible && view === "terminals"} mobileSlot={contextSlot}/></Suspense></div>}
    {opened.has("messages") && <div className="workspace-view" hidden={view !== "messages"}><Suspense fallback={<PageSkeleton kind="messages"/>}><Messages active={visible && view === "messages"} mobileSlot={contextSlot}/></Suspense></div>}
  </div>;
}
