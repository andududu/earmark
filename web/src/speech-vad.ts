export interface VoiceSample {
    at: number;
    input: number;
    output: number;
    echo: number;
    crossings: number;
}
export const BARGE_OVER_ECHO = 3, BARGE_MIN_OF_PLAYBACK = 0.15, OUTPUT_HOLD_MS = 600;
export const ENV_FRAMES = 30, ENV_MAX_LAG = 20, ENV_ECHO = 0.8;
export function envelopeCorrelation(a: number[], b: number[], n = ENV_FRAMES, maxLag = ENV_MAX_LAG): number | null {
    if (a.length < n || b.length < n)
        return null;
    let best = -1;
    for (let lag = 0; lag <= maxLag; lag++) {
        if (b.length < n + lag)
            break;
        let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
        for (let k = 0; k < n; k++) {
            const x = a[a.length - n + k], y = b[b.length - n - lag + k];
            sa += x;
            sb += y;
            saa += x * x;
            sbb += y * y;
            sab += x * y;
        }
        const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
        if (va <= 1e-9 || vb <= 1e-9)
            continue;
        best = Math.max(best, (sab - sa * sb / n) / Math.sqrt(va * vb));
    }
    return best;
}
export class LocalVoiceGate {
    private noise = 0.003;
    private outputs: {
        at: number;
        level: number;
    }[] = [];
    private ins: number[] = [];
    private played = 0;
    private outs: number[] = [];
    coupling = 0.1;
    private learned = 0;
    private high = 0;
    private quiet = 0;
    private previous = 0;
    private active = false;
    lastVoiceAt = -Infinity;
    last: {
        input: number;
        hold: number;
        coupling: number;
        envelope: number | null;
        threshold: number;
        echo: boolean;
    } | null = null;
    reset() { this.high = this.quiet = this.previous = 0; this.active = false; this.lastVoiceAt = -Infinity; this.outputs = []; this.ins = []; this.outs = []; this.played = 0; this.last = null; }
    push(s: VoiceSample, playing: boolean): {
        onset: boolean;
        active: boolean;
        echo: boolean;
    } {
        if (![s.at, s.input, s.output, s.echo, s.crossings].every(Number.isFinite))
            return { onset: false, active: this.active, echo: false };
        const elapsed = this.previous ? Math.max(0, Math.min(40, s.at - this.previous)) : 20;
        this.previous = s.at;
        const echo = playing && s.echo >= 0.62;
        let threshold = Math.max(playing ? 0.018 : 0.012, this.noise * 3.6);
        if (playing) {
            this.outputs.push({ at: s.at, level: s.output });
            while (this.outputs.length && this.outputs[0].at < s.at - OUTPUT_HOLD_MS)
                this.outputs.shift();
            this.ins.push(s.input);
            this.outs.push(s.output);
            this.played++;
            if (this.ins.length > ENV_FRAMES + ENV_MAX_LAG) {
                this.ins.shift();
                this.outs.shift();
            }
            const hold = Math.max(...this.outputs.map(o => o.level));
            const env = this.ins.length >= ENV_FRAMES + ENV_MAX_LAG ? envelopeCorrelation(this.ins, this.outs) : null;
            const echoLike = echo || (env !== null && env >= ENV_ECHO);
            if (hold > 0.004) {
                const ratio = s.input / hold;
                if (!this.active && echoLike && s.input > 0.004 && ((this.learned < 25 && this.played < 75) || ratio < this.coupling * 2.5)) {
                    this.coupling = Math.min(1.5, Math.max(0.02, this.coupling * 0.9 + ratio * 0.1));
                    this.learned++;
                }
                threshold = Math.max(threshold, hold * Math.max(BARGE_MIN_OF_PLAYBACK, this.coupling * BARGE_OVER_ECHO, env === null ? 1 : 0));
            }
        }
        else {
            this.outputs = [];
            this.ins = [];
            this.outs = [];
            this.played = 0;
        }
        this.last = { input: s.input, hold: this.outputs.length ? Math.max(...this.outputs.map(o => o.level)) : 0, coupling: this.coupling, envelope: playing && this.ins.length >= ENV_FRAMES + ENV_MAX_LAG ? envelopeCorrelation(this.ins, this.outs) : null, threshold, echo };
        const voice = !echo && s.input >= threshold && s.crossings > 0.002 && s.crossings < 0.48;
        if (!playing && !this.active && s.input < threshold)
            this.noise = this.noise * 0.98 + Math.min(s.input, 0.012) * 0.02;
        let onset = false;
        if (voice) {
            this.high += elapsed;
            this.quiet = 0;
            if (!this.active && this.high >= 60) {
                this.active = true;
                onset = true;
            }
            if (this.active)
                this.lastVoiceAt = s.at;
        }
        else {
            this.high = 0;
            this.quiet += elapsed;
            if (this.quiet >= 160)
                this.active = false;
        }
        return { onset, active: this.active, echo };
    }
}
