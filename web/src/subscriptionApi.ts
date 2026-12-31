import { readShared } from './liveRead';
import { ownerRequest, SettingsError } from './settingsApi';
const BASE = '/api/v1/ledger/subscription-usage';
export interface UsageWindow {
    bucket_id: string;
    label: string | null;
    used_percent: number | null;
    window_minutes: number | null;
    resets_at: string | null;
    observed_at: string | null;
    age_seconds: number | null;
    stale: boolean;
    state: string;
    reason: string | null;
}
export interface SubscriptionDevice {
    machine: string;
    provider: string;
    account: {
        alias: string | null;
        scope: string | null;
        plan: string | null;
        auth_mode: string;
        identity_observed_at: string | null;
        changed_at: string | null;
        previous_alias?: string | null;
        observed_period_end?: string | null;
        label?: string | null;
        agent_label?: string | null;
        agent_alias?: string | null;
        ref: string | null;
        observed_account_ref?: string | null;
        agreement?: 'agreed' | 'mismatch' | 'unknown' | null;
        agreement_reason?: string | null;
        mismatch: boolean;
        declared_alias_available?: false;
        declared_state?: string | null;
        declared_status?: string | null;
        declared_epoch?: number | null;
        association_id?: number | null;
    };
    state: string;
    state_basis: string;
    freshness: string;
    observed_at: string | null;
    age_seconds: number | null;
    quota_observed_at: string | null;
    quota_age_seconds: number | null;
    identity_attributed: boolean;
    usage_permission: 'allowed' | 'blocked' | 'unavailable' | null;
    telemetry: string;
    machine_online: boolean;
    note_code: string | null;
    limit_reached: boolean;
    credits: {
        has_credits: boolean;
        unlimited: boolean;
        balance: number | null;
    } | null;
    reset_credits?: ResetCredits | null;
    windows: UsageWindow[];
    model_windows?: UsageWindow[];
    unknown_buckets: Array<{
        bucket_id: string;
        reason: string | null;
    }>;
    epoch_state?: 'current' | 'superseded' | 'withdrawn' | 'unissued' | 'mixed' | 'unstamped' | 'undeclared' | 'unknown';
    declared_work_gate?: 'blocked' | 'no_declared_obstacle' | 'unknown' | null;
}
export interface ResetCredits {
    available_count: number;
    next_expiry_at: string | null;
    observed_at: string;
    age_seconds: number;
    stale: boolean;
    source: string;
    declared_epoch: number | null;
    machine: string;
}
export interface UsageAlert {
    id: number;
    kind: string;
    machine: string;
    provider: string;
    bucket_id: string | null;
    used_percent: number | null;
    state: string;
    raised_at: string;
    account_alias?: string | null;
    resets_at?: string | null;
    window_instance?: string | null;
}
export interface AccountSighting {
    provider: string;
    alias: string;
    plan: string | null;
    machine: string;
    first_seen_at: string;
    last_seen_at: string;
    current: boolean;
}
export interface SubscriptionStatus {
    operatorView: boolean;
    devices: SubscriptionDevice[];
    alerts: UsageAlert[];
    sightings: AccountSighting[];
}
export const SUBSCRIPTIONS_ABSENT = 404;
const text = (value: unknown) => typeof value === 'string';
const device = (value: unknown): value is SubscriptionDevice => {
    const d = value as SubscriptionDevice;
    return !!d && typeof d === 'object' && text(d.machine) && text(d.provider) && text(d.state)
        && text(d.freshness) && text(d.telemetry) && !!d.account && typeof d.identity_attributed === 'boolean'
        && Array.isArray(d.windows) && Array.isArray(d.unknown_buckets);
};
const sighting = (value: unknown): value is AccountSighting => {
    const s = value as AccountSighting;
    return !!s && typeof s === 'object' && text(s.provider) && text(s.alias) && text(s.machine) && text(s.last_seen_at);
};
const alert = (value: unknown): value is UsageAlert => {
    const a = value as UsageAlert;
    return !!a && typeof a === 'object' && text(a.kind) && text(a.machine) && text(a.provider) && text(a.raised_at);
};
export const SUBSCRIPTION_STATUS_KEY = 'subscriptions:status', RUNBOOK_KEY = 'subscriptions:runbook';
export const subscriptionApi = {
    status: (): Promise<SubscriptionStatus> => readShared(SUBSCRIPTION_STATUS_KEY, readStatus),
};
async function readStatus(signal: AbortSignal): Promise<SubscriptionStatus> {
    const data = await ownerRequest<{
        scope?: {
            view?: unknown;
        };
        devices: unknown;
        alerts: unknown;
        sightings?: unknown;
    }>('', 'GET', undefined, undefined, BASE, signal);
    if (!data || !Array.isArray(data.devices) || !data.devices.every(device) || !Array.isArray(data.alerts) || !data.alerts.every(alert))
        throw new SettingsError(503, { error: 'Couldn’t read the hub’s answer.' });
    const sightings = Array.isArray(data.sightings) ? data.sightings.filter(sighting) : [];
    return { operatorView: data.scope?.view === 'operator', devices: data.devices, alerts: data.alerts, sightings };
}
export interface RunbookAccount {
    key: string;
    provider: string;
    alias: string | null;
    plan: string | null;
    state: string;
    next_reset_at: string | null;
    machines: string[];
    declared_ref: string | null;
    declared_period_end: string | null;
    observed_period_end?: string | null;
}
export interface RunbookDevice {
    machine: string;
    provider: string;
    sign_in: string;
    alias: string | null;
    plan: string | null;
    state: string;
    account_key: string | null;
    declared_ref: string | null;
    platform: 'mac' | 'linux' | 'unknown';
}
export interface SwapGuide {
    provider: string;
    machine: string;
    platform: string;
    steps: Array<{
        text: string;
        command?: string;
    }>;
}
export interface Runbook {
    accounts: RunbookAccount[];
    devices: RunbookDevice[];
    guides: SwapGuide[];
    automatic_swap: {
        available: false;
        reason: string;
    };
}
export interface DeclaredAccount {
    account_ref: string;
    provider: string;
    label: string;
    plan: string | null;
    declared_state: string;
    status: string;
    declared_period_end: string | null;
    revision: number;
    associations: Array<{
        machine: string;
        harness: string;
    }>;
}
export const runbookApi = {
    runbook: (): Promise<Runbook> => readShared(RUNBOOK_KEY, async (signal) => {
        const data = await ownerRequest<Runbook>('', 'GET', undefined, undefined, BASE + '/runbook', signal);
        if (!data || !Array.isArray(data.accounts) || !Array.isArray(data.devices) || !Array.isArray(data.guides) || !data.automatic_swap)
            throw new SettingsError(503, { error: 'The swap runbook is unavailable; the hub answered with something this page cannot read.' });
        return data;
    }),
    accounts: () => ownerRequest<{
        accounts: DeclaredAccount[];
        csrf_token: string | null;
    }>('', 'GET', undefined, undefined, '/api/v1/accounts'),
    setPeriodEnd: (ref: string, date: string | null, revision: number, csrf: string) => ownerRequest<{
        account: DeclaredAccount;
    }>(encodeURIComponent(ref), 'PATCH', { declared_period_end: date, expect_revision: revision }, csrf, '/api/v1/accounts/'),
};
