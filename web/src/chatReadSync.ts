export type Reads = Record<string, number>;
export interface ChatReadApi {
    chatReads(): Promise<{
        reads: Reads;
        csrf_token: string | null;
    }>;
    setChatReads(reads: Reads, csrf: string | null): Promise<{
        reads: Reads;
        csrf_token: string | null;
    }>;
}
export const SHAREABLE = /^[A-Za-z0-9._:@#/-]{1,160}$/;
const shareable = (reads: Reads): Reads => Object.fromEntries(Object.entries(reads).filter(([address]) => SHAREABLE.test(address)));
export const WRITE_MAX = 500;
const FLUSH_MS = 400;
export function mergeReads(a: Reads, b: Reads): Reads {
    const result = { ...a };
    for (const [address, id] of Object.entries(b))
        if (Number.isSafeInteger(id) && id > (result[address] ?? 0))
            result[address] = id;
    return result;
}
export function ahead(local: Reads, hub: Reads): Reads {
    return Object.fromEntries(Object.entries(local).filter(([address, id]) => id > (hub[address] ?? 0)));
}
export function createChatReadSync(options: {
    api: ChatReadApi;
    load: () => Reads;
    save: (reads: Reads) => void;
    changed: () => void;
    log?: (line: string) => void;
    setTimer?: (fn: () => void, ms: number) => unknown;
}) {
    const log = options.log ?? (() => { });
    const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    let csrf: string | null = null;
    let hub: Reads = {};
    let queued: Reads = {};
    let timer: unknown = null;
    let pulling: Promise<void> | null = null;
    let writing: Promise<void> | null = null;
    let refused = false;
    const takeIn = (reads: Reads) => {
        hub = mergeReads(hub, reads);
        const local = options.load();
        const next = mergeReads(local, reads);
        if (Object.keys(next).some(address => next[address] !== local[address])) {
            options.save(next);
            options.changed();
        }
    };
    const flush = (): Promise<void> => {
        timer = null;
        if (writing || refused)
            return writing ?? Promise.resolve();
        const send = Object.fromEntries(Object.entries(ahead(queued, hub)).slice(0, WRITE_MAX));
        if (!Object.keys(send).length) {
            queued = {};
            return Promise.resolve();
        }
        writing = (async () => {
            try {
                if (csrf === null) {
                    const got = await options.api.chatReads();
                    csrf = got.csrf_token;
                    takeIn(got.reads);
                }
                const done = await options.api.setChatReads(ahead(send, hub), csrf);
                csrf = done.csrf_token ?? csrf;
                takeIn(done.reads);
                queued = ahead(queued, hub);
            }
            catch (error) {
                csrf = null;
                log(`earmark chat reads: could not save ${Object.keys(send).length} mark(s) to the hub (${error instanceof Error ? error.message : String(error)}); kept to retry`);
            }
            finally {
                writing = null;
            }
            if (Object.keys(ahead(queued, hub)).length && !timer)
                timer = setTimer(() => void flush(), FLUSH_MS * 10);
        })();
        return writing;
    };
    const schedule = () => { if (!timer)
        timer = setTimer(() => void flush(), FLUSH_MS); };
    return {
        pull(): Promise<void> {
            if (pulling)
                return pulling;
            pulling = (async () => {
                try {
                    const got = await options.api.chatReads();
                    refused = false;
                    csrf = got.csrf_token;
                    takeIn(got.reads);
                    const mine = ahead(shareable(options.load()), hub);
                    if (Object.keys(mine).length) {
                        queued = mergeReads(queued, mine);
                        schedule();
                    }
                }
                catch (error) {
                    refused = true;
                    log(`earmark chat reads: hub marks unavailable (${error instanceof Error ? error.message : String(error)}); this browser's marks still work`);
                }
                finally {
                    pulling = null;
                }
            })();
            return pulling;
        },
        mark(address: string, id: number): void {
            if (!SHAREABLE.test(address) || !Number.isSafeInteger(id) || id <= (hub[address] ?? 0) || id <= (queued[address] ?? 0))
                return;
            queued = { ...queued, [address]: id };
            schedule();
        },
        flush,
        state: () => ({ hub: { ...hub }, queued: { ...queued }, csrf, refused }),
    };
}
