import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { createCallTones, toneFor, restoresChat, RESTORE_AFTER_HANGUP_MS } from '../call-tones';
import { ContinuousCallController } from '../continuous-call';
import { browserContinuousEnvironment } from '../continuous-browser';
import AudioPathControl from './AudioPathControl';
import ScreenContextPanel from './ScreenContextPanel';
import './CallAssistant.css';
import { assistantCallRoute } from '../homeRoute';
function Mic({ off = false }: {
    off?: boolean;
}) { return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M8.5 10V6a3.5 3.5 0 0 1 7 0v4a3.5 3.5 0 0 1-7 0Z"/><path d="M5.5 10a6.5 6.5 0 0 0 13 0M12 16.5V21m-4 0h8"/>{off && <path d="m3 3 18 18" strokeWidth="2"/>}</svg>; }
function EndIcon() { return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M4 14c0-5.5 16-5.5 16 0v3h-4v-3H8v3H4Z"/></svg>; }
export default function CallAssistant({ name, screenContext }: {
    name: string;
    screenContext?: ReactNode;
}) {
    const [open, setOpen] = useState(() => assistantCallRoute(location.hash));
    const [controller] = useState(() => new ContinuousCallController(browserContinuousEnvironment()));
    const view = useSyncExternalStore(controller.subscribe, controller.snapshot);
    const [screenShared, setScreenShared] = useState(false);
    const contextProof = controller.contextProof();
    const [now, setNow] = useState(Date.now());
    const [tones] = useState(() => createCallTones());
    const lastPhase = useRef(view.phase);
    const closeRef = useRef<() => void>(() => { });
    const connectedRef = useRef(false);
    useEffect(() => {
        const was = lastPhase.current, is = view.phase;
        lastPhase.current = is;
        if (was === is)
            return;
        if (is === 'connecting')
            connectedRef.current = false;
        if (is === 'live')
            connectedRef.current = true;
        const tone = toneFor(was, is);
        if (tone === 'connected')
            tones.connected();
        else if (tone === 'ended')
            tones.ended();
        if (is === 'idle' && view.error && was !== 'idle')
            setOpen(true);
        if (restoresChat(was, is, view.error, connectedRef.current)) {
            const timer = setTimeout(() => closeRef.current(), RESTORE_AFTER_HANGUP_MS);
            return () => clearTimeout(timer);
        }
    }, [view.phase, view.error, tones]);
    useEffect(() => () => tones.close(), [tones]);
    useEffect(() => {
        if (!open)
            return;
        document.body.classList.add('assistant-call-open');
        const key = (e: KeyboardEvent) => { if (e.key === 'Escape') {
            e.preventDefault();
            close();
        } };
        window.addEventListener('keydown', key);
        return () => { document.body.classList.remove('assistant-call-open'); window.removeEventListener('keydown', key); };
    }, [open]);
    const live = view.phase === 'live' || view.phase === 'reconnecting';
    const sharing = screenShared && view.phase === 'live';
    useEffect(() => {
        const root = document.documentElement;
        if (live)
            root.dataset.assistantCall = 'live';
        else
            delete root.dataset.assistantCall;
        if (sharing)
            root.dataset.assistantScreen = 'shared';
        else
            delete root.dataset.assistantScreen;
        window.dispatchEvent(new CustomEvent('assistant-call', { detail: { active: live, screenShared: sharing } }));
    }, [live, sharing]);
    useEffect(() => () => { const root = document.documentElement; delete root.dataset.assistantCall; delete root.dataset.assistantScreen; }, []);
    const connect = () => { tones.ring(); void controller.connect().finally(() => { if (controller.snapshot().phase === 'idle')
        tones.stop(); }); };
    useEffect(() => {
        const hash = () => { if (assistantCallRoute(location.hash))
            setOpen(true); };
        const leave = () => { void controller.end(); };
        const visible = () => { controller.checkExpiry(); if (document.visibilityState === 'visible')
            void controller.resumeDevice(); };
        window.addEventListener('hashchange', hash);
        window.addEventListener('pagehide', leave);
        document.addEventListener('visibilitychange', visible);
        void controller.refresh();
        return () => { window.removeEventListener('hashchange', hash); window.removeEventListener('pagehide', leave); document.removeEventListener('visibilitychange', visible); void controller.end(); };
    }, [controller]);
    useEffect(() => { if (view.startedAt === null)
        return; const timer = setInterval(() => { setNow(Date.now()); controller.checkExpiry(); }, 1000); return () => clearInterval(timer); }, [controller, view.startedAt]);
    useEffect(() => { if (open && view.phase === 'idle')
        void controller.refresh(); }, [controller, open, view.phase]);
    const active = view.phase === 'live' || view.phase === 'reconnecting';
    const connecting = view.phase === 'connecting', ending = view.phase === 'ending';
    const duration = view.startedAt === null ? 0 : Math.max(0, Math.floor((now - view.startedAt) / 1000));
    const time = `${Math.floor(duration / 60)}:${String(duration % 60).padStart(2, '0')}`;
    const close = () => { setOpen(false); if (assistantCallRoute(location.hash))
        location.hash = "#resident"; };
    closeRef.current = close;
    const waited = view.waitingSince === null ? 0 : Math.max(0, Math.floor((now - view.waitingSince) / 1000));
    const waitingLabel = `${view.assistant === 'working' ? `${name} is finishing something else` : view.assistant === 'paused' || view.assistant === 'offline' ? `${name} is not running` : `Waiting for ${name}`}${waited >= 3 ? ` · ${waited} s` : ''}`;
    const slow = active && view.waitingSince !== null && waited >= 30;
    const cuedFor = useRef<number | null>(null);
    useEffect(() => {
        if (view.phase !== 'live' || view.waitingSince === null || waited < 3 || cuedFor.current === view.waitingSince)
            return;
        cuedFor.current = view.waitingSince;
        tones.thinking();
    }, [view.phase, view.waitingSince, waited, tones]);
    const status = view.phase === 'reconnecting' ? 'Reconnecting' : connecting ? 'Connecting' : ending ? 'Ending' : !active ? ''
        : view.devicePaused ? 'Paused by your phone' : view.muted ? 'Microphone muted' : view.activity === 'speaking' ? `${name} is speaking` : view.activity === 'receiving' ? `${name} is speaking`
            : view.partial ? 'Listening' : view.activity === 'waiting' ? (view.turns.at(-1)?.intakeAt === null ? 'Sending' : waitingLabel) : view.microphoneActive ? 'Listening' : 'Starting mic';
    const style = { '--assistant-input': view.inputLevel, '--assistant-output': view.outputLevel } as CSSProperties;
    return <>
    {active && !open && <div className="assistant-active-call" role="status"><button type="button" onClick={() => { setOpen(true); location.hash = '#resident?call=1'; }}>{name} call · {view.muted ? 'microphone muted' : 'microphone active'}</button>{sharing && <span className="assistant-screen-badge" role="status" aria-label="Screen sharing active" title="Screen sharing active"><svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2" y="3" width="16" height="11" rx="2"/><path d="M10 14v3m-4 0h8"/></svg></span>}<button type="button" aria-label={`End active ${name} call`} onClick={() => void controller.end()}>End call</button></div>}
    <section hidden={!open} id="call-assistant-panel" className={`call-assistant-panel assistant-presence is-${view.activity} ${active ? 'is-connected' : ''}`} style={style} aria-label={`Call ${name}`}>
      <header className="assistant-call-header"><div className="assistant-wordmark">{name}</div>{sharing && <span className="assistant-screen-live" role="status" aria-label="Screen sharing active" title="Screen sharing active"><svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2" y="3" width="16" height="11" rx="2"/><path d="M10 14v3m-4 0h8"/></svg>Sharing screen</span>}<button className="assistant-close" aria-label={active ? 'Minimise call' : 'Close call panel'} onClick={close}>×</button></header>
      <div className="assistant-presence-stage">
        <svg className="assistant-orb" aria-hidden="true" viewBox="0 0 240 240"><defs>
          <radialGradient id="assistant-lens"><stop offset="0" stopColor="#ff9880"/><stop offset=".18" stopColor="#ff4032"/><stop offset=".45" stopColor="#8e151d"/><stop offset="1" stopColor="#150a0f"/></radialGradient>
          <radialGradient id="assistant-glass"><stop offset="0" stopColor="#1e252c"/><stop offset=".72" stopColor="#101318"/><stop offset="1" stopColor="#050608"/></radialGradient>
          <filter id="assistant-halo"><feGaussianBlur stdDeviation="8"/></filter>
        </defs>
        <circle className="assistant-orbit" cx="120" cy="120" r="104"/><circle className="assistant-orbit-detail" cx="120" cy="120" r="94"/>
        <circle className="assistant-response-halo" cx="120" cy="120" r="68" filter="url(#assistant-halo)"/>
        <circle className="assistant-shell" cx="120" cy="120" r="73" fill="url(#assistant-glass)"/><circle cx="120" cy="120" r="64" className="assistant-shell-inner"/>
        <circle className="assistant-lens-glow" cx="120" cy="120" r="43" fill="url(#assistant-lens)"/>
        <circle cx="120" cy="120" r="13" fill="#ff5045" opacity=".12"/><circle cx="114" cy="111" r="5" fill="#ffb3a5" opacity=".65"/>
        <path className="assistant-cyan-arc" d="M45 120a75 75 0 0 1 28-58M195 120a75 75 0 0 1-28 58"/>
        <path className="assistant-registration" d="M120 8v8m0 208v8M8 120h8m208 0h8"/>
        </svg>
        <span className="assistant-call-state">{active ? 'LIVE' : connecting ? 'CONNECTING' : ''}</span>
        {status && <h2 role="status" aria-live="polite">{status}</h2>}
        {active && <div className="assistant-signal" aria-label={view.muted ? 'Microphone off' : view.microphoneActive ? 'Microphone listening' : 'Microphone not listening'}><i className={view.microphoneActive ? 'is-on' : ''}/><span>{`${time} · ${view.muted ? 'mic off' : view.microphoneActive ? 'mic live' : 'mic paused'}`}</span></div>}
      </div>
      <AudioPathControl />
      {active && !view.available?.voice.available && <p className="assistant-call-notice">Text only: voice unavailable.</p>}
      {view.error && <div className="assistant-call-error" role="alert">{view.error}</div>}
      {view.notice && <p className="assistant-call-notice">{view.notice}</p>}
      {slow && <p className="assistant-call-notice" role="status">{name} is taking a while. Keep talking if you like; the answer will also be in the chat.</p>}
      <p id="assistant-call-disclosure" className="assistant-call-notice assistant-call-disclosure">Calls stream audio to the selected transcription service. Live previews reach Earmark and, with paid answers enabled, OpenRouter with recent call history, including words never added to chat.</p>
      <div className="assistant-call-controls">
        {!active && !connecting && !ending ? <button className="assistant-connect" aria-describedby="assistant-call-disclosure" disabled={!view.available?.available || !view.features.supported} onClick={connect}><Mic />Connect to {name}</button> : <>
          {active && <button className={`assistant-icon-control ${view.muted ? 'is-muted' : ''}`} aria-label={view.muted ? 'Unmute microphone' : 'Mute microphone'} aria-pressed={view.muted} onClick={() => void controller.setMuted(!view.muted)}><Mic off={view.muted}/></button>}
          <button className="assistant-icon-control assistant-end" aria-label={connecting ? 'Cancel call' : 'End call'} disabled={ending} onClick={() => void controller.end()}><EndIcon /></button>
        </>}
      </div>
      {!active && !connecting && !ending && <p className="assistant-device-note">{!view.features.supported ? view.features.reason : !view.available?.available ? view.available?.unavailableReason || 'Checking…' : ''}</p>}
      {active && view.devicePaused && <button className="assistant-secondary" onClick={() => void controller.resumeDevice()}>Resume call</button>}
      {view.retryAudio && <button className="assistant-secondary" onClick={() => controller.playReply()}>Play voice</button>}
      {!active && view.error && <button className="assistant-secondary" onClick={() => void controller.refresh()}>Retry</button>}
      {(view.partial || view.turns.length > 0) && <div className="assistant-call-conversation" aria-label="Call transcript">
        {view.turns.slice(-6).map(turn => <article className="assistant-call-turn" key={turn.utteranceId}><div className="assistant-speaker">YOU <span>{turn.status === 'held' ? 'WAITING TO ADD TO CHAT' : turn.status === 'unsent' ? 'NOT ADDED TO CHAT · copy it' : turn.status === 'saving' ? 'adding to chat' : turn.status === 'unconfirmed' ? 'CHAT SAVE UNCONFIRMED' : turn.status === 'waiting' ? 'waiting' : turn.status === 'cancelled' ? 'cancelled' : ''}</span></div><p>{turn.text}</p>
          {turn.reply && <><div className="assistant-speaker assistant-speaker-reply">{name}</div><p className="assistant-reply-text">{turn.reply}</p></>}
        </article>)}
        {view.partial && <div className="assistant-live-transcript"><span>{view.phase === 'idle' ? 'NOT ADDED TO CHAT' : view.phase === 'reconnecting' || view.muted ? 'WAITING TO ADD TO CHAT' : 'LIVE TRANSCRIPT'}</span><p>{view.partial}{view.phase === 'live' && !view.muted && <i />}</p></div>}
      </div>}
      <footer className="assistant-call-footer"><span className={`assistant-voice-label ${view.available?.voice.available ? '' : 'is-unavailable'}`}>VOICE · {view.available?.voice.available ? 'ELEVENLABS' : view.available?.voice.reason || 'ElevenLabs unavailable · text only'}</span>
        <details><summary>Privacy & screen</summary><p>Mic stays on during the call, even while {name} speaks. The selected transcriber receives audio: ElevenLabs or the hub’s local transcription service. If paid call answers are enabled, OpenRouter can receive previews and recent call history before the final voice decision. Discarded previews can still incur charges. “Not added to chat” describes message creation, not whether words have left this device.</p><div className="assistant-screen-seam">{screenContext ?? <ScreenContextPanel proof={contextProof} onSharingChange={setScreenShared}/>}</div><a href="#resident" onClick={close}>Open text conversation</a></details>
      </footer>
    </section>
  </>;
}
