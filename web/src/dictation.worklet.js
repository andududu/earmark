class DictationCapture extends AudioWorkletProcessor {
    constructor() {
        super();
        this.ratio = sampleRate / 16000;
        this.position = 0;
        this.previous = 0;
        this.frame = new Int16Array(1600);
        this.count = 0;
    }
    process(inputs) {
        const input = inputs[0]?.[0];
        if (!input)
            return true;
        for (let i = 0; i < input.length; i++) {
            const sample = Number.isFinite(input[i]) ? input[i] : 0;
            while (this.position <= 1) {
                const v = Math.max(-1, Math.min(1, this.previous + (sample - this.previous) * this.position));
                this.frame[this.count++] = Math.round(v * (v < 0 ? 32768 : 32767));
                if (this.count === this.frame.length) {
                    this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
                    this.frame = new Int16Array(1600);
                    this.count = 0;
                }
                this.position += this.ratio;
            }
            this.position -= 1;
            this.previous = sample;
        }
        return true;
    }
}
registerProcessor('dictation-capture', DictationCapture);
