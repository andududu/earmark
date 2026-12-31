export const RESEND_DELAYS: readonly number[] = [1000, 2000, 4000, 8000, 15000];
export function resendable(error: unknown): boolean {
    const status = (error as {
        status?: unknown;
    } | null)?.status;
    if (typeof status === "number")
        return status >= 500 || status === 408 || status === 429;
    return (error as {
        name?: unknown;
    } | null)?.name !== "AbortError";
}
export interface ResendOptions {
    delays?: readonly number[];
    wait?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, error: unknown) => void;
    cancelled?: () => boolean;
}
export async function sendUntilAnswered<T>(send: () => Promise<T>, options: ResendOptions = {}): Promise<T> {
    const delays = options.delays ?? RESEND_DELAYS;
    const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    for (let attempt = 0;; attempt++) {
        try {
            return await send();
        }
        catch (error) {
            if (attempt >= delays.length || !resendable(error) || options.cancelled?.())
                throw error;
            options.onRetry?.(attempt + 1, error);
            await wait(delays[attempt]);
            if (options.cancelled?.())
                throw error;
        }
    }
}
