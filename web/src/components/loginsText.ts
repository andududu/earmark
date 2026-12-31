import { SettingsError } from '../settingsApi';
import type { LoginItem, VaultAccessEntry } from '../vaultApi';
export const errorText = (e: unknown, fallback: string) => e instanceof SettingsError ? e.message : fallback;
export const fieldLabel = (field: string | null, item?: LoginItem | null): string => {
    if (!field)
        return '';
    if (field.includes(','))
        return field.split(',').map(f => fieldLabel(f, item)).join(', ');
    if (field === 'password')
        return 'Password';
    if (field === 'username')
        return 'Username';
    if (field === 'totp')
        return 'TOTP';
    if (field === 'notes')
        return 'Notes';
    const custom = /^field-(\d+)$/.exec(field);
    if (custom)
        return item?.fields.custom.find(f => f.n === Number(custom[1]))?.label ?? `Custom field ${custom[1]}`;
    const prev = /^password-prev-(\d+)$/.exec(field);
    if (prev)
        return `Previous password ${prev[1]}`;
    return field;
};
export const actorLabel = (e: VaultAccessEntry) => e.actor_kind === 'owner' ? 'You' : e.actor_handle ? `@${e.actor_handle}` : 'Unregistered session';
