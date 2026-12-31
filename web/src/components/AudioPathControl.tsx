import { useSyncExternalStore } from 'react';
import { audioPathLabel, audioPathStatus, setAudioPathPreference, subscribeAudioPath } from '../call-audio-path';
export default function AudioPathControl() {
    const s = useSyncExternalStore(subscribeAudioPath, audioPathStatus, audioPathStatus);
    const element = s.requested === 'element';
    return <div className="assistant-audio-path">
    <span role="status" data-audio-path={s.active ?? 'none'}>{audioPathLabel(s)}</span>
    {s.override ? <span className="assistant-audio-path-note">set by the link</span>
            : <button type="button" aria-pressed={element} aria-label={element ? 'Use normal audio for the next call' : 'Use element audio for the next call'} onClick={() => setAudioPathPreference(element ? 'web' : 'element')}>{element ? 'Use normal' : 'Try element'}</button>}
  </div>;
}
