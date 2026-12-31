export function revocableResponse(response: Response, subscribe: (end: () => void) => () => void): Response {
    if (!response.body)
        return response;
    const reader = response.body.getReader();
    let stop: () => void = () => { };
    let finished = false;
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            stop = subscribe(() => {
                if (finished)
                    return;
                finished = true;
                stop();
                controller.close();
                void reader.cancel().catch(() => { });
            });
        },
        async pull(controller) {
            try {
                const result = await reader.read();
                if (finished)
                    return;
                if (result.done) {
                    finished = true;
                    stop();
                    controller.close();
                }
                else
                    controller.enqueue(result.value);
            }
            catch (error) {
                if (!finished) {
                    finished = true;
                    stop();
                    controller.error(error);
                }
            }
        },
        cancel(reason) { finished = true; stop(); return reader.cancel(reason); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
