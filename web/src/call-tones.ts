export interface CallTones {
    ring(): void;
    connected(): void;
    ended(): void;
    thinking(): void;
    stop(): void;
    close(): void;
}
type Phase = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'ending';
export const RESTORE_AFTER_HANGUP_MS = 900;
export function restoresChat(was: Phase, is: Phase, error: string | null, connected: boolean): boolean {
    return connected && was === 'ending' && is === 'idle' && !error;
}
export function toneFor(was: Phase, is: Phase): 'connected' | 'ended' | null {
    if (was === is)
        return null;
    if (is === 'live' && was === 'connecting')
        return 'connected';
    if ((is === 'ending' || is === 'idle') && (was === 'connecting' || was === 'live' || was === 'reconnecting'))
        return 'ended';
    return null;
}
type Ctx = Pick<AudioContext, 'currentTime' | 'destination' | 'createOscillator' | 'createGain' | 'close' | 'resume' | 'state'>;
const RING_PERIOD_S = 2;
const RING_DELAY_MS = 400;
export function createCallTones(make: () => Ctx = () => new AudioContext({ latencyHint: 'interactive' })): CallTones {
    let ctx: Ctx | null = null, ringing: ReturnType<typeof setInterval> | null = null, delay: ReturnType<typeof setTimeout> | null = null;
    const ringGains = new Set<GainNode>();
    const context = () => {
        try {
            ctx ??= make();
            void ctx.resume().catch(() => { });
            return ctx;
        }
        catch {
            return null;
        }
    };
    const beep = (c: Ctx, at: number, frequency: number[], length: number, volume = 0.05, track?: Set<GainNode>) => {
        const gain = c.createGain();
        track?.add(gain);
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(volume, at + 0.02);
        gain.gain.setValueAtTime(volume, at + length - 0.03);
        gain.gain.linearRampToValueAtTime(0, at + length);
        gain.connect(c.destination);
        for (const f of frequency) {
            const osc = c.createOscillator();
            osc.frequency.value = f;
            osc.connect(gain);
            osc.start(at);
            osc.stop(at + length + 0.01);
        }
    };
    const stopRing = () => {
        if (delay !== null)
            clearTimeout(delay);
        if (ringing !== null)
            clearInterval(ringing);
        delay = ringing = null;
        for (const gain of ringGains) {
            try {
                gain.disconnect();
            }
            catch { }
        }
        ringGains.clear();
    };
    const release = () => {
        const c = ctx;
        ctx = null;
        if (c)
            setTimeout(() => { void c.close().catch(() => { }); }, 600);
    };
    const ringOnce = () => {
        const c = context();
        if (!c)
            return;
        const t = c.currentTime + 0.02;
        beep(c, t, [400, 450], 0.4, 0.05, ringGains);
        beep(c, t + 0.6, [400, 450], 0.4, 0.05, ringGains);
    };
    return {
        ring() {
            if (ringing !== null || delay !== null)
                return;
            context();
            delay = setTimeout(() => { delay = null; ringOnce(); ringing = setInterval(ringOnce, RING_PERIOD_S * 1000); }, RING_DELAY_MS);
        },
        connected() {
            stopRing();
            const c = context();
            if (!c)
                return;
            const t = c.currentTime + 0.02;
            beep(c, t, [660], 0.12, 0.04);
            beep(c, t + 0.14, [880], 0.16, 0.04);
        },
        ended() {
            stopRing();
            const c = ctx;
            if (c) {
                const t = c.currentTime + 0.02;
                beep(c, t, [660], 0.14, 0.04);
                beep(c, t + 0.16, [440], 0.22, 0.04);
            }
            release();
        },
        stop() { stopRing(); release(); },
        thinking() {
            const c = context();
            if (!c)
                return;
            const t = c.currentTime + 0.02;
            beep(c, t, [523], 0.18, 0.025);
            beep(c, t + 0.22, [659], 0.22, 0.025);
        },
        close() { stopRing(); release(); },
    };
}
