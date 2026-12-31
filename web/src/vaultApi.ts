import { ownerRequest } from './settingsApi';
export interface LoginCustomField {
    n: number;
    label: string;
    hidden: boolean;
}
export interface LoginFields {
    password: boolean;
    totp: boolean;
    notes: boolean;
    custom: LoginCustomField[];
    previous: number;
}
export interface LoginItem {
    id: string;
    title: string;
    origins: string[];
    folder: string | null;
    tags: string[];
    username: string | null;
    fields: LoginFields;
    created_by: string;
    updated_by: string;
    revision: number;
    created_at: string;
    updated_at: string;
}
export interface VaultAccessEntry {
    id: number;
    at: string;
    actor_kind: 'owner' | 'agent';
    actor_handle: string | null;
    machine: string | null;
    session_uuid: string | null;
    item_id: string | null;
    item_title: string | null;
    field: string | null;
    action: string;
    via: string | null;
    outcome: string;
    detail: string | null;
}
export type VaultKeyState = 'ready' | 'missing' | 'locked' | 'denied' | 'unavailable' | 'mismatched';
export interface LoginInput {
    title?: string;
    origins?: string[];
    folder?: string | null;
    tags?: string[];
    username?: string | null;
    password?: string | null;
    totp?: string | null;
    notes?: string | null;
    fields?: {
        label: string;
        value: string;
        hidden: boolean;
    }[];
}
const request = <T>(path: string, method = 'GET', body?: unknown, csrf?: string) => ownerRequest<T>(path, method, body, csrf, '/api/v1/vault/');
const at = (id: string) => 'logins/' + encodeURIComponent(id);
export const vaultApi = {
    list: (q = '') => request<{
        items: LoginItem[];
        key: {
            state: VaultKeyState;
        };
        csrf_token: string;
    }>('logins' + (q ? '?q=' + encodeURIComponent(q) : '')),
    get: (id: string) => request<{
        item: LoginItem;
    }>(at(id)),
    create: (input: LoginInput, csrf: string) => request<{
        item: LoginItem;
    }>('logins', 'POST', input, csrf),
    update: (id: string, expect_revision: number, input: LoginInput, csrf: string) => request<{
        item: LoginItem;
    }>(at(id), 'PUT', { ...input, expect_revision }, csrf),
    remove: (id: string, expect_revision: number, csrf: string) => request<{
        deleted: true;
    }>(at(id), 'DELETE', { expect_revision }, csrf),
    reveal: (id: string, field: string, csrf: string) => request<{
        field: string;
        value: string;
        revealed_at: string;
    }>(at(id) + '/reveal', 'POST', { field }, csrf),
    totp: (id: string, csrf: string) => request<{
        code: string;
        expires_in: number;
    }>(at(id) + '/totp', 'POST', {}, csrf),
    access: (filter: {
        item?: string;
        actor?: string;
        before?: number;
        limit?: number;
    } = {}) => {
        const q = new URLSearchParams();
        for (const [k, v] of Object.entries(filter))
            if (v !== undefined && v !== '')
                q.set(k, String(v));
        return request<{
            entries: VaultAccessEntry[];
        }>('access' + (q.toString() ? '?' + q : ''));
    },
};
