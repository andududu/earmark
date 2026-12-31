import type { AudioPath } from './speech-audio';
export const AUDIO_PATH_KEY = 'earmark.callAudioPath';
const valid = (v: unknown): v is AudioPath => v === 'web' || v === 'element';
export function audioPathPreference(search?: string, storage?: Pick<Storage, 'getItem'> | null): AudioPath {
    try {
        const flag = new URLSearchParams(search ?? globalThis.location?.search ?? '').get('audioPath');
        if (valid(flag))
            return flag;
    }
    catch { }
    try {
        const stored = (storage === undefined ? globalThis.localStorage : storage)?.getItem(AUDIO_PATH_KEY);
        if (valid(stored))
            return stored;
    }
    catch { }
    return 'web';
}
export interface AudioPathStatus {
    requested: AudioPath;
    active: AudioPath | null;
    reason: string | null;
    override: AudioPath | null;
}
const urlOverride = (): AudioPath | null => { try {
    const f = new URLSearchParams(globalThis.location?.search ?? '').get('audioPath');
    return valid(f) ? f : null;
}
catch {
    return null;
} };
const shared = ((globalThis as Record<symbol, unknown>)[Symbol.for('earmark.callAudioPath.store.v2')] ??= (() => {
    const choice = audioPathPreference('', undefined), override = urlOverride();
    return { choice, status: { requested: override ?? choice, active: null, reason: null, override } as AudioPathStatus, listeners: new Set<() => void>() };
})()) as {
    choice: AudioPath;
    status: AudioPathStatus;
    listeners: Set<() => void>;
    gen?: number;
};
const listeners = shared.listeners;
const emit = () => { for (const l of [...listeners]) {
    try {
        l();
    }
    catch { }
} };
export const audioPathStatus = () => shared.status;
export const subscribeAudioPath = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function setAudioPathPreference(path: AudioPath, storage?: Pick<Storage, 'setItem'> | null) {
    shared.choice = path;
    try {
        (storage === undefined ? globalThis.localStorage : storage)?.setItem(AUDIO_PATH_KEY, path);
    }
    catch { }
    shared.status = { ...shared.status, requested: shared.status.override ?? path };
    emit();
}
export function audioPathOpening(): AudioPath {
    shared.gen = (shared.gen ?? 0) + 1;
    const override = urlOverride(), requested = override ?? shared.choice;
    shared.status = { requested, active: null, reason: null, override };
    emit();
    return requested;
}
export function noteAudioRecord(record: unknown) {
    const r = record as {
        kind?: string;
        path?: unknown;
        fellBack?: unknown;
        to?: unknown;
        reason?: unknown;
    } | null;
    if (r?.kind === 'audio' && valid(r.path))
        shared.status = { ...shared.status, active: r.path, reason: typeof r.fellBack === 'string' ? r.fellBack : null };
    else if (r?.kind === 'audio-path' && valid(r.to))
        shared.status = { ...shared.status, active: r.to, reason: typeof r.reason === 'string' ? r.reason : null };
    else
        return;
    emit();
}
export const audioPathGeneration = () => shared.gen ?? 0;
export function audioPathEnded(gen?: number) { if (gen !== undefined && gen !== audioPathGeneration())
    return; shared.status = { ...shared.status, active: null, reason: null }; emit(); }
const name = (p: AudioPath) => p === 'element' ? 'element' : 'normal';
export function audioPathLabel(s: AudioPathStatus): string {
    if (s.active === null)
        return `audio: ${name(s.requested)} (next call)`;
    const fell = s.reason ? ` (fell back: ${s.reason})` : '';
    return `audio: ${name(s.active)}${fell}${s.requested !== s.active && !s.reason ? ` · next call: ${name(s.requested)}` : ''}`;
}
