export const SYNC_START = "\x1b[?2026h", SYNC_END = "\x1b[?2026l";
export function terminalOutput(send: (data: string) => void, options: {
    quietMs?: number;
    maxWaitMs?: number;
    maxChars?: number;
} = {}) {
    const quietMs = options.quietMs ?? 6, maxWaitMs = options.maxWaitMs ?? 32, maxChars = options.maxChars ?? 16384, maxBuffer = 262144;
    let buffer = "", timer: ReturnType<typeof setTimeout> | undefined, deadline: number | undefined, closed = false;
    const flush = () => {
        if (timer)
            clearTimeout(timer);
        timer = undefined;
        deadline = undefined;
        if (closed || !buffer)
            return;
        const data = SYNC_START + buffer + SYNC_END;
        buffer = "";
        for (let n = 0; n < data.length;) {
            let end = Math.min(data.length, n + maxChars);
            if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]))
                end--;
            send(data.slice(n, end));
            n = end;
        }
    };
    return {
        write(data: string) {
            if (closed || !data)
                return;
            buffer += data;
            if (buffer.length >= maxBuffer) {
                flush();
                return;
            }
            const now = Date.now();
            if (deadline === undefined)
                deadline = now + maxWaitMs;
            if (timer)
                clearTimeout(timer);
            timer = setTimeout(flush, Math.max(0, Math.min(quietMs, deadline - now)));
        },
        flush,
        close() { closed = true; buffer = ""; if (timer)
            clearTimeout(timer); timer = undefined; deadline = undefined; },
    };
}
