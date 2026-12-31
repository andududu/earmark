export function coalescer(run: () => void, gap: number | (() => number), now: () => number = Date.now) {
    let last = -Infinity, timer: ReturnType<typeof setTimeout> | null = null;
    const fire = () => { timer = null; last = now(); run(); };
    return {
        request() {
            if (timer)
                return;
            const wait = last + (typeof gap === "function" ? gap() : gap) - now();
            if (wait <= 0)
                fire();
            else
                timer = setTimeout(fire, wait);
        },
        cancel() { if (timer)
            clearTimeout(timer); timer = null; },
    };
}
