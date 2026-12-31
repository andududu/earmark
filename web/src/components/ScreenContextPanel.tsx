import { useEffect, useLayoutEffect, useState } from 'react';
import { ScreenContext, type ScreenEnvironment, type ScreenProof } from '../screen-context';
import { browserScreenEnvironment } from '../screen-context-browser';
import './ScreenContextPanel.css';
export default function ScreenContextPanel({ proof, environment, onSharingChange }: {
    proof: ScreenProof | null;
    environment?: ScreenEnvironment;
    onSharingChange?: (sharing: boolean) => void;
}) {
    const [controller] = useState(() => new ScreenContext(environment ?? browserScreenEnvironment()));
    const [state, setState] = useState(controller.state);
    useLayoutEffect(() => { controller.setProof(proof); return () => controller.setProof(null); }, [controller, proof?.clientInstanceId, proof?.generation, proof?.csrfToken]);
    useEffect(() => controller.subscribe(setState), [controller]);
    useLayoutEffect(() => { onSharingChange?.(state.sharing); }, [onSharingChange, state.sharing]);
    useEffect(() => () => { onSharingChange?.(false); }, [onSharingChange]);
    const sharing = state.sharing || state.phase === 'choosing';
    return <section className="screen-context-panel" aria-label="Optional screen context">
    <div className="screen-context-heading"><strong>Screen context</strong><span className={state.sharing ? 'screen-context-live' : ''}>{state.sharing ? 'SHARING' : 'OFF'}</span></div>
    <p>Text from the screen you pick goes with your next message and stays in the conversation. Images stay here. Stop clears only the latest.</p>
    <div role="status" aria-live={['choosing', 'loading', 'error', 'held'].includes(state.phase) ? 'polite' : 'off'} className="screen-context-status" data-phase={state.phase}>{state.message}
      {state.updatedAt && <span> · {state.chars.toLocaleString()} characters{state.truncated ? ' · shortened' : ''}</span>}
    </div>
    <div className="screen-context-actions"><button type="button" disabled={!proof || sharing || state.clear === 'pending'} onClick={() => { void controller.start(); }}>Share screen</button>
      <button type="button" disabled={!sharing} onClick={() => { void controller.stop(); }}>Stop sharing</button>
      {state.clear === 'failed' && <button type="button" onClick={() => { void controller.retryClear(); }}>Retry clearing context</button>}</div>
  </section>;
}
