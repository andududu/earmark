class ResidentVoiceMeter extends AudioWorkletProcessor {
    constructor() {
        super();
        this.mic = [];
        this.reference = [];
        this.sum = 0;
        this.refSum = 0;
        this.crossings = 0;
        this.count = 0;
        this.last = 0;
        this.down = 0;
        this.downMic = 0;
        this.downRef = 0;
        this.step = Math.max(1, Math.round(sampleRate / 1000));
        this.pcmEnabled = false;
        this.pcmToken = 0;
        this.pcmCount = 0;
        this.pcmAwaiting = [];
        this.pcmSequence = 0;
        this.pcmSize = Math.round(sampleRate * .02);
        this.pcm = new ArrayBuffer(this.pcmSize * 2);
        this.pcmView = new DataView(this.pcm);
        this.port.onmessage = event => {
            const p = event.data;
            if (p?.type === 'pcm' && typeof p.enabled === 'boolean' && Number.isSafeInteger(p.token) && p.token > 0) {
                this.pcmToken = p.token;
                this.pcmEnabled = p.enabled;
                this.pcmCount = 0;
                this.pcmAwaiting = [];
                this.pcmSequence = 0;
            }
            else if (p?.type === 'pcm_ack' && p.token === this.pcmToken && p.sequence === this.pcmAwaiting[0])
                this.pcmAwaiting.shift();
        };
    }
    process(inputs) {
        const mic = inputs[0]?.[0], reference = inputs[1]?.[0];
        const n = mic?.length || reference?.length || 128;
        for (let i = 0; i < n; i++) {
            const a = mic?.[i] || 0, b = reference?.[i] || 0;
            if (this.pcmEnabled) {
                const v = Number.isFinite(a) ? Math.max(-1, Math.min(1, a)) : 0;
                this.pcmView.setInt16(this.pcmCount++ * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
                if (this.pcmCount === this.pcmSize) {
                    if (this.pcmAwaiting.length >= 8) {
                        this.pcmEnabled = false;
                        this.port.postMessage({ type: 'pcm_fault', token: this.pcmToken });
                    }
                    else {
                        this.pcmAwaiting.push(++this.pcmSequence);
                        this.port.postMessage({ sequence: this.pcmSequence, type: 'pcm', token: this.pcmToken, bytes: this.pcm }, [this.pcm]);
                        this.pcm = new ArrayBuffer(this.pcmSize * 2);
                        this.pcmView = new DataView(this.pcm);
                    }
                    this.pcmCount = 0;
                }
            }
            this.sum += a * a;
            this.refSum += b * b;
            if ((a >= 0) !== (this.last >= 0))
                this.crossings++;
            this.last = a;
            this.count++;
            this.downMic += a;
            this.downRef += b;
            if (++this.down >= this.step) {
                this.mic.push(this.downMic / this.down);
                this.reference.push(this.downRef / this.down);
                if (this.mic.length > 80)
                    this.mic.shift();
                if (this.reference.length > 320)
                    this.reference.shift();
                this.down = this.downMic = this.downRef = 0;
            }
        }
        if (this.count >= sampleRate * 0.02) {
            let echo = 0;
            const length = Math.min(60, this.mic.length), end = this.reference.length;
            if (length >= 40) {
                for (let delay = 0; delay <= 220; delay += 2) {
                    const start = end - length - delay;
                    if (start < 0)
                        break;
                    let aa = 0, bb = 0, ab = 0;
                    for (let k = 0; k < length; k++) {
                        const a = this.mic[this.mic.length - length + k], b = this.reference[start + k];
                        aa += a * a;
                        bb += b * b;
                        ab += a * b;
                    }
                    if (aa > 1e-10 && bb > 1e-10)
                        echo = Math.max(echo, Math.abs(ab) / Math.sqrt(aa * bb));
                }
            }
            this.port.postMessage({ input: Math.sqrt(this.sum / this.count), output: Math.sqrt(this.refSum / this.count), echo, crossings: this.crossings / this.count });
            this.sum = this.refSum = this.crossings = this.count = 0;
        }
        return true;
    }
}
registerProcessor('resident-voice-meter', ResidentVoiceMeter);
