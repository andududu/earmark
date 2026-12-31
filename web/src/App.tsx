import SavedRemovalDialog from './components/SavedRemovalDialog';
import OpenAgentRemovals from './components/OpenAgentRemovals';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, fmtUsd, type OwnerGuest } from "./api";
import Icon from "./components/Icon";
import MainNav from "./components/MainNav";
import { agentAvatarUri } from "./components/AgentAvatar";
import { useVitals } from "./live";
import Login from "./pages/Login";
import Home from "./pages/Home";
import ForYouButton from "./components/ForYou";
import "./components/CallAssistant.css";
import { SURFACE_VIEWS, navigationHash, forYouRoute, guestRoute, meetingsRoute, normalizeHash, primaryView, residentHandle, subscribeResidentHandle, beginResidentLookup, resetResidentRouting, settingsHref, settingsSection, statusRoute } from "./homeRoute";
import { navigateDestination, rememberDestination } from "./navigation";
import { CALLS_ENABLED } from "./features";
import { rememberResidentName } from "./residentName";
import { AUTH_RETRY_DELAYS, probeAuth, type AuthState } from "./authCheck";
import { LazyKnowledge as Knowledge, LazySettings as Settings, LazyOperations as Operations, LazyStats as Stats, LazyPhoneStatus as PhoneStatus, LazyForYouPage as ForYouPage, LazyGuestChat as GuestChat, LazyMeetings as Meetings, prefetchHandlers, prefetchIdle } from "./routeChunks";
import { PageSkeleton, ShellSkeleton } from "./components/Skeleton";
import { skeletonKindForHash } from "./bootSkeleton";
import { allowLastKnown, purgeLastKnown } from "./lastKnown";
import { forgetEarly, warmRead } from "./earlyFetch";
import { forgetLastKnown as forgetMapSnapshot } from "./components/mapSnapshot";
import { forgetNotes } from "./notesRead";
import { forgetAgentAccounts } from "./agentAccount";
const CallAssistant = lazy(() => import("./components/CallAssistant"));
type AuthView = AuthState | "unavailable" | "checking" | null;
function LiveTitle() {
    const vitals = useVitals();
    useEffect(() => { document.title = vitals && vitals.active > 0 ? `● ${vitals.active} live · ${fmtUsd(vitals.burnHour)}/hr — earmark` : "earmark"; }, [vitals]);
    return null;
}
export default function App() {
    const [route, setRoute] = useState(() => navigationHash(window.location.hash));
    const tab = primaryView(route);
    const settings = settingsSection(route);
    const status = statusRoute(route);
    const forYou = forYouRoute(route);
    const guest = guestRoute(route);
    const meeting = meetingsRoute(route);
    const ownerArea = !!settings || (!status && !forYou && !guest && !meeting && (tab === "Operations" || tab === "Stats"));
    const inWorkspace = (hash: string) => !settingsSection(hash) && !statusRoute(hash) && !forYouRoute(hash) && !guestRoute(hash) && !meetingsRoute(hash) && !SURFACE_VIEWS.includes(primaryView(hash));
    const [workspaceOpened, setWorkspaceOpened] = useState(inWorkspace(route));
    const [menuOpen, setMenuOpen] = useState(false);
    const menuButton = useRef<HTMLButtonElement>(null);
    const [workspaceSlot, setWorkspaceSlot] = useState<HTMLDivElement | null>(null);
    const warmResident = prefetchHandlers("#chats", () => residentHandle() && warmRead(`/api/v1/ledger/messages?${new URLSearchParams({ peer: residentHandle(), participant: "human", view: "conversation" })}`));
    const currentResident = useSyncExternalStore(subscribeResidentHandle, residentHandle);
    const assistantConversation = !!currentResident && tab === "Chats" && new URLSearchParams(normalizeHash(route).split("?")[1]).get("agent") === currentResident;
    useEffect(() => {
        const changed = () => {
            const next = navigationHash(window.location.hash);
            if (window.location.hash !== next)
                window.history.replaceState(null, "", next);
            rememberDestination(next);
            setRoute(next);
            setMenuOpen(false);
            if (inWorkspace(next))
                setWorkspaceOpened(true);
        };
        changed();
        window.addEventListener("hashchange", changed);
        return () => window.removeEventListener("hashchange", changed);
    }, []);
    useEffect(() => {
        if (!menuOpen)
            return;
        const outside = (e: Event) => { if (!(e.target as Element | null)?.closest?.("#main-navigation, .mobile-nav-toggle"))
            setMenuOpen(false); };
        const escape = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) {
            setMenuOpen(false);
            menuButton.current?.focus({ preventScroll: true });
        } };
        document.addEventListener("pointerdown", outside);
        document.addEventListener("keydown", escape);
        return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
    }, [menuOpen]);
    const [auth, setAuth] = useState<AuthView>(null);
    const [authDetail, setAuthDetail] = useState("");
    const checkVersion = useRef(0);
    const checking = useRef<AbortController | null>(null);
    const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const loadAuth = useCallback((attempt = 0) => {
        if (checking.current)
            return;
        if (retryTimer.current !== null) {
            clearTimeout(retryTimer.current);
            retryTimer.current = null;
        }
        resetResidentRouting();
        setAuth(old => typeof old === "object" && old?.authenticated ? null : old);
        const version = ++checkVersion.current, controller = new AbortController();
        checking.current = controller;
        void probeAuth(controller.signal).then((probe) => {
            checking.current = null;
            if (version !== checkVersion.current || probe.kind === "aborted")
                return;
            if (probe.kind === "ready") {
                if (probe.status.authenticated)
                    allowLastKnown();
                else {
                    purgeLastKnown();
                    forgetMapSnapshot();
                    forgetNotes();
                    forgetAgentAccounts();
                }
                setAuth(probe.status);
                setAuthDetail("");
                return;
            }
            setAuthDetail(probe.detail);
            if (probe.transient && attempt < AUTH_RETRY_DELAYS.length) {
                setAuth("checking");
                retryTimer.current = setTimeout(() => { retryTimer.current = null; loadAuth(attempt + 1); }, AUTH_RETRY_DELAYS[attempt]);
                return;
            }
            setAuth("unavailable");
        });
    }, []);
    useEffect(() => {
        loadAuth();
        return () => {
            resetResidentRouting();
            checkVersion.current += 1;
            checking.current?.abort();
            checking.current = null;
            if (retryTimer.current !== null) {
                clearTimeout(retryTimer.current);
                retryTimer.current = null;
            }
        };
    }, [loadAuth]);
    useEffect(() => {
        if (auth !== null && auth !== "unavailable" && auth !== "checking")
            return;
        const resume = () => { if (document.visibilityState !== "hidden")
            loadAuth(); };
        window.addEventListener("online", resume);
        document.addEventListener("visibilitychange", resume);
        return () => { window.removeEventListener("online", resume); document.removeEventListener("visibilitychange", resume); };
    }, [auth, loadAuth]);
    const [residentNotice, setResidentNotice] = useState("Looking up the resident assistant…");
    const waitingForResident = route.split("?")[0] === "#resident" && !currentResident;
    const [confirmedName, setResidentName] = useState("Resident");
    const residentName = currentResident ? confirmedName : "Resident";
    const residentAvatar = agentAvatarUri(residentName);
    const signedIn = typeof auth === "object" && auth !== null && auth.usersExist && auth.authenticated;
    useEffect(() => { if (signedIn)
        prefetchIdle(); }, [signedIn]);
    useEffect(() => {
        if (!signedIn)
            return;
        const controller = new AbortController();
        const finish = beginResidentLookup();
        setResidentName("Resident");
        setResidentNotice("Looking up the resident assistant…");
        api.residentStatus(controller.signal).then(status => {
            if (controller.signal.aborted)
                return;
            const result = finish(status?.profile);
            if (result === "stale")
                return;
            if (result === "invalid") {
                setResidentNotice("No resident assistant is configured. Open Chats to choose an agent.");
                return;
            }
            const name = status.profile.name;
            setResidentName(rememberResidentName(typeof name === "string" && name.trim() ? name : "Resident"));
            setResidentNotice("");
            if (window.location.hash.split("?")[0].toLowerCase() === "#resident")
                window.dispatchEvent(new HashChangeEvent("hashchange"));
        }, () => {
            if (!controller.signal.aborted && finish(null) !== "stale")
                setResidentNotice("Could not load the resident assistant. Reload to try again.");
        });
        return () => {
            controller.abort();
            resetResidentRouting();
        };
    }, [signedIn, auth]);
    const [ownerGuests, setOwnerGuests] = useState<OwnerGuest[]>([]);
    useEffect(() => {
        if (!signedIn)
            return;
        const controller = new AbortController();
        api.ownerGuests(controller.signal).then(r => { if (Array.isArray(r?.guests))
            setOwnerGuests(r.guests); }, () => { });
        return () => controller.abort();
    }, [signedIn]);
    const openGuest = guest ? ownerGuests.find(g => g.handle === guest.handle) ?? (guest.handle ? undefined : ownerGuests[0]) : undefined;
    if (auth === null)
        return <ShellSkeleton kind={skeletonKindForHash(route)}/>;
    if (auth === "checking")
        return <div className="card auth-unavailable" role="status">
    <b>Checking whether you are signed in…</b>
    <p className="small">{authDetail} Nothing has changed about your account. Earmark is trying again by itself.</p>
  </div>;
    if (auth === "unavailable")
        return <div className="card auth-unavailable" role="alert">
    <b>Earmark could not check whether you are signed in.</b>
    <p className="small">{authDetail} Nothing has changed about your account. The hub may be restarting or unreachable from this browser.</p>
    <button className="btn" onClick={() => loadAuth()}>Try again</button>
  </div>;
    if (!auth.usersExist || !auth.authenticated)
        return <Login usersExist={auth.usersExist} setupManaged={auth.setupManaged} onDone={() => {
                forgetEarly("/api/v1/");
                loadAuth();
            }}/>;
    return <>
    <LiveTitle />
    {CALLS_ENABLED && auth.authenticated && !!currentResident && <Suspense fallback={null}><CallAssistant name={residentName}/></Suspense>}
    <header className="topbar workspace-topbar">
      
      <a className="brand" href="#chats" aria-label="earmark, open Chats" onClick={event => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
        return; event.preventDefault(); setMenuOpen(false); navigateDestination("#chats"); }}><Icon name="tag" size={15}/> earmark</a>
      
      <button ref={menuButton} className="mobile-nav-toggle" aria-label="Main menu" aria-expanded={menuOpen} aria-controls="main-navigation" onClick={() => setMenuOpen(!menuOpen)}><Icon name={menuOpen ? "x" : "menu"}/><span>{settings ? "Settings" : status ? "Status" : forYou ? "For you" : meeting ? "Meetings" : guest ? openGuest?.display_name ?? "Guest" : tab === "Channels" ? "Messages" : tab}</span></button>
      <MainNav route={route} tab={tab} settings={!!settings || status || !!forYou || !!guest || !!meeting} status={status} meetings={!!meeting} logins={settings === "logins"} mobileOpen={menuOpen} onNavigate={href => { setMenuOpen(false); navigateDestination(href); }}/>
      <div className="workspace-controls" ref={setWorkspaceSlot}/>
      
      {auth.authenticated && <ForYouButton active={!!forYou} onNavigate={() => { setMenuOpen(false); navigateDestination("#for-you"); }}/>}
      
      <button disabled={!currentResident} {...warmResident} className={`owner-tools-button assistant-shortcut ${assistantConversation ? "active" : ""}`} aria-label={`Talk to ${residentName}`} title={`Talk to ${residentName}`} aria-current={assistantConversation ? "page" : undefined} onClick={() => { setMenuOpen(false); if (residentHandle()) window.location.hash = "#resident"; }}>
        <Icon name="bot"/>{residentAvatar && <img className="assistant-shortcut-avatar" src={residentAvatar} alt="" width={24} height={24}/>}<span className="assistant-shortcut-label">{residentName}</span>
      </button>
      <SavedRemovalDialog><OpenAgentRemovals /></SavedRemovalDialog>
      <button {...prefetchHandlers(settingsHref())} className={`owner-tools-button ${ownerArea ? "active" : ""}`} aria-label="Settings" title="Settings" aria-current={ownerArea ? "page" : undefined} onClick={() => { setMenuOpen(false); navigateDestination(settingsHref()); }}><Icon name="sliders"/></button>
    </header>
    
    {menuOpen && <div className="nav-backdrop" aria-hidden="true" onClick={() => setMenuOpen(false)}/>}
    {waitingForResident && <p role="status">{residentNotice || "Opening the resident assistant…"} <a href="#chats">Chats</a></p>}
    {workspaceOpened && <Home visible={!waitingForResident && inWorkspace(route)} route={route} slot={workspaceSlot}/>}
    <Suspense fallback={<PageSkeleton kind={skeletonKindForHash(route)}/>}>
      {guest && <GuestChat guests={ownerGuests} handle={guest.handle}/>}
      {meeting && <Meetings id={meeting.id} panel={meeting.panel}/>}
      {!settings && !status && !forYou && !guest && !meeting && tab === "Wiki" && <div data-navigation-scroll className="wiki-surface"><Knowledge /></div>}
      {!settings && !status && !forYou && !guest && !meeting && tab === "Operations" && <Operations visible/>}
      {!settings && !status && !forYou && !guest && !meeting && tab === "Stats" && <Stats visible/>}
      {status && <PhoneStatus />}
      {forYou && <ForYouPage id={forYou.id} tab={forYou.tab} update={forYou.update ?? null}/>}
      {settings && <Settings section={settings} username={auth.username} onAuthChanged={() => loadAuth()}/>}
    </Suspense>
  </>;
}
