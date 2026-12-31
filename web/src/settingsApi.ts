import { takeEarly } from './earlyFetch';
export interface GuidanceDocument {
    scope: string;
    title: string;
    revision: number | null;
    body: string;
    updated_at: string | null;
    summary?: string;
    cleared?: boolean;
    csrf_token?: string;
}
export interface GuidanceRevision {
    revision: number;
    created_at: string;
    author: string;
    summary: string;
    bytes: number;
    cleared: boolean;
}
export interface CredentialStatus {
    provider: string;
    machine: string;
    settings_key_configured: boolean;
    disabled: boolean;
    disabled_at: string | null;
    effective_source: 'env' | 'vault' | 'settings_file' | 'legacy_config' | null;
    effective_available: boolean;
    updated_at: string | null;
    reason: string | null;
    env_override: boolean;
    legacy_inline_key: boolean;
    storage: {
        kind: string;
        encrypted: boolean;
        interim: boolean;
    };
    csrf_token: string;
}
export type CredentialProviderId = 'openrouter' | 'openrouter-doctor';
export interface CredentialMutation extends CredentialStatus {
    ok?: boolean;
    replaced?: boolean;
    removed?: boolean;
}
export class SettingsError extends Error {
    constructor(readonly status: number, readonly detail: Record<string, unknown>) { super(typeof detail.error === 'string' ? detail.error : 'Settings request failed.'); }
}
export const knownRejection = (e: unknown): SettingsError | null => e instanceof SettingsError && e.status >= 400 && e.status < 500 ? e : null;
export async function ownerRequest<T>(path: string, method = 'GET', body?: unknown, csrf?: string, base = '/api/v1/settings/', signal?: AbortSignal): Promise<T> {
    const send = () => fetch(base + path, {
        method, credentials: 'same-origin', cache: 'no-store', signal,
        headers: { ...(method === 'GET' ? {} : { 'content-type': 'application/json' }), ...(csrf ? { 'x-earmark-csrf': csrf } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const early = method === 'GET' ? takeEarly(base + path) : null;
    const response = early ? await early.catch(send) : await send();
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
        throw new SettingsError(response.status, data);
    return data as T;
}
const request = ownerRequest;
const scopePath = (scope: string) => 'guidance/' + encodeURIComponent(scope);
export const settingsApi = {
    guidance: () => request<{
        documents: {
            scope: string;
            title: string;
            revision: number;
            updated_at: string;
            summary: string;
            bytes: number;
        }[];
        devices?: string[];
        csrf_token: string;
    }>('guidance'),
    document: (scope: string, revision?: number) => request<GuidanceDocument>(scopePath(scope) + (revision === undefined ? '' : '?revision=' + revision)),
    history: (scope: string, offset = 0) => request<{
        revisions: GuidanceRevision[];
        more: boolean;
    }>(scopePath(scope) + '/history?offset=' + offset + '&limit=30'),
    save: (scope: string, body: string, base_revision: number | null, summary: string, csrf: string) => request<GuidanceDocument>(scopePath(scope), 'PUT', { body, base_revision, summary }, csrf),
    clear: (scope: string, base_revision: number | null, csrf: string) => request<GuidanceDocument>(scopePath(scope), 'DELETE', { base_revision }, csrf),
    credential: async (provider: CredentialProviderId = 'openrouter') => {
        const status = await request<CredentialStatus>('credentials/' + provider);
        if (typeof status.settings_key_configured !== 'boolean' || typeof status.disabled !== 'boolean' || typeof status.effective_available !== 'boolean' || ![null, 'env', 'vault', 'settings_file', 'legacy_config'].includes(status.effective_source) || typeof status.csrf_token !== 'string')
            throw new SettingsError(503, { error: 'Connection status is unavailable.' });
        return status;
    },
    setCredential: (value: string, csrf: string, provider: CredentialProviderId = 'openrouter') => request<CredentialMutation>('credentials/' + provider, 'PUT', { value }, csrf),
    setProviderDisabled: (disabled: boolean, csrf: string, provider: CredentialProviderId = 'openrouter') => request<CredentialMutation>('credentials/' + provider + '/disabled', 'PUT', { disabled }, csrf),
    removeCredential: (csrf: string, provider: CredentialProviderId = 'openrouter') => request<CredentialMutation>('credentials/' + provider, 'DELETE', undefined, csrf),
};
