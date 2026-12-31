import { ApiError, api } from './api';
export interface AuthState {
    usersExist: boolean;
    authenticated: boolean;
    username: string | null;
    setupManaged?: boolean;
}
export type AuthProbe = {
    kind: 'ready';
    status: AuthState;
} | {
    kind: 'aborted';
} | {
    kind: 'failed';
    transient: boolean;
    detail: string;
};
export const AUTH_RETRY_DELAYS = [1000, 2000, 4000] as const;
export const validAuth = (value: unknown): value is AuthState => {
    const auth = value as AuthState | null;
    return !!auth && typeof auth === 'object'
        && typeof auth.usersExist === 'boolean' && typeof auth.authenticated === 'boolean'
        && (auth.setupManaged === undefined || typeof auth.setupManaged === 'boolean')
        && (typeof auth.username === 'string' || auth.username === null);
};
export async function probeAuth(signal?: AbortSignal): Promise<AuthProbe> {
    try {
        const status = await api.authStatus(signal);
        return validAuth(status)
            ? { kind: 'ready', status }
            : { kind: 'failed', transient: false, detail: 'The hub answered, but not with something this page can read.' };
    }
    catch (error) {
        if (signal?.aborted || (error as Error | null)?.name === 'AbortError')
            return { kind: 'aborted' };
        if (!(error instanceof ApiError))
            return { kind: 'failed', transient: true, detail: 'The hub could not be reached from this browser.' };
        if (error.status >= 500 || error.status === 408 || error.status === 429)
            return { kind: 'failed', transient: true, detail: `The hub answered with an error (${error.status}).` };
        return { kind: 'failed', transient: false, detail: `The hub refused the check (${error.status}).` };
    }
}
