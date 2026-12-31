export function sharedSse(snapshot: () => unknown, intervalMs = 3000): () => ReadableStream<Uint8Array> {
    const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | null = null;
    let latest: Uint8Array | null = null;
    const stopIfIdle = () => {
        if (subscribers.size)
            return;
        if (timer)
            clearInterval(timer);
        timer = null;
        latest = null;
    };
    const send = (controller: ReadableStreamDefaultController<Uint8Array>) => {
        try {
            if (latest && (controller.desiredSize ?? 0) > 0)
                controller.enqueue(latest);
        }
        catch {
            subscribers.delete(controller);
        }
    };
    const publish = () => {
        try {
            latest = encoder.encode(`data: ${JSON.stringify(snapshot())}\n\n`);
        }
        catch {
            return;
        }
        for (const controller of subscribers)
            send(controller);
        stopIfIdle();
    };
    return () => {
        let own: ReadableStreamDefaultController<Uint8Array>;
        return new ReadableStream<Uint8Array>({
            start(controller) {
                own = controller;
                subscribers.add(controller);
                if (timer)
                    send(controller);
                else {
                    publish();
                    timer = setInterval(publish, intervalMs);
                    timer.unref?.();
                }
            },
            cancel() {
                subscribers.delete(own);
                stopIfIdle();
            },
        });
    };
}
