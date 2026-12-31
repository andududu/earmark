import { createHash } from "node:crypto";
import type { DB } from "./db.js";
export const PAIR_PENDING = "resident_native_pair_pending:v1";
export const PAIR_SELECTION = "resident_native_pair_selection:v1";
export const PAIR_CONFLICT = "resident_native_pair_conflict:v1";
export const RESIDENT_LIFECYCLE = "resident_native_lifecycle:v1";
export const PAIR_VOICE = "resident_native_pair_voice:v1";
export const PAIR_RECEIPTS = "resident_native_pair_receipts:v1";
const KEYS = ["resident_wake_pending", "resident_steering_pending", PAIR_PENDING, PAIR_SELECTION, PAIR_CONFLICT, RESIDENT_LIFECYCLE, PAIR_VOICE] as const;
export const ACTIVE_STEER_PENDING = "resident_active_steering_pending:v1";
const ACTIVE_COLUMNS = ['id', 'request_id', 'revision', 'binding_key', 'binding_json', 'scope_key', 'checkpoint_json', 'turn_id', 'client_id', 'text_sha256', 'created_at', 'state', 'reason', 'canonical_user_at'];
const ACTIVE_BINDING_COLUMNS = ['machine', 'sessionUuid', 'launchId', 'nativePid', 'nativeStartedAt', 'peerPid', 'peerStartedAt', 'socketDev', 'socketIno', 'subjectKey', 'transcriptFile', 'transcriptDev', 'transcriptIno'];
export const ACTIVE_STEER_CLAIM_SELECT = `SELECT substr(id,1,37) id,request_id,substr(revision,1,65) revision,substr(binding_key,1,65) binding_key,
  substr(binding_json,1,16385) binding_json,substr(scope_key,1,65) scope_key,substr(checkpoint_json,1,16385) checkpoint_json,
  substr(turn_id,1,201) turn_id,substr(client_id,1,37) client_id,substr(text_sha256,1,65) text_sha256,
  created_at,substr(state,1,32) state,substr(reason,1,64) reason,canonical_user_at FROM resident_active_steers`;
export function activeSteerBindingFingerprint(binding: object): string {
    return createHash('sha256').update(JSON.stringify(ACTIVE_BINDING_COLUMNS.map(k => (binding as Record<string, unknown>)[k]))).digest('hex');
}
export function activeSteerClaimFingerprint(row: Record<string, unknown>): string {
    return createHash('sha256').update(JSON.stringify(ACTIVE_COLUMNS.map(k => row[k]))).digest('hex');
}
export function assertActiveSteerSchema(db: DB): void {
    const cols = db.prepare('PRAGMA table_info(resident_active_steers)').all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
    }[];
    if (cols.length !== ACTIVE_COLUMNS.length)
        throw Error('Active steering schema unavailable');
    for (const name of ACTIVE_COLUMNS) {
        const col = cols.find(c => c.name === name), integer = ['request_id', 'created_at', 'canonical_user_at'].includes(name);
        if (!col || col.type.toUpperCase() !== (integer ? 'INTEGER' : 'TEXT') || col.pk !== (name === 'id' ? 1 : 0) ||
            col.notnull !== (['id', 'reason', 'canonical_user_at'].includes(name) ? 0 : 1))
            throw Error('Active steering schema unavailable');
    }
    const indexes = db.prepare('PRAGMA index_list(resident_active_steers)').all() as {
        name: string;
        unique: number;
        partial: number;
    }[];
    const keys = (name: string) => (db.prepare(`PRAGMA index_info("${name.replaceAll('"', '""')}")`).all() as {
        name: string;
    }[]).map(c => c.name).join(',');
    for (const key of ['id', 'client_id', 'request_id,revision'])
        if (!indexes.some(i => i.unique === 1 && i.partial === 0 && keys(i.name) === key))
            throw Error('Active steering uniqueness unavailable');
    const index = indexes.find(i => i.name === 'resident_active_steer_inflight');
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='resident_active_steer_inflight' AND tbl_name='resident_active_steers'").get() as {
        sql: string;
    } | undefined)?.sql;
    if (index?.unique !== 1 || index.partial !== 1 || keys(index.name) !== 'scope_key' ||
        sql?.replace(/\s+/g, '').toLowerCase() !== "createuniqueindexresident_active_steer_inflightonresident_active_steers(scope_key)wherestatein('reserved','submitting','accepted','uncertain')")
        throw Error('Active steering inflight constraint unavailable');
}
const ACTIVE_EVIDENCE_RULES = {
    reserved: { terminal: false, canonical: false, reasons: 'diagnostic' },
    submitting: { terminal: false, canonical: false, reasons: 'diagnostic' },
    accepted: { terminal: false, canonical: false, reasons: 'diagnostic' },
    uncertain: { terminal: false, canonical: false, reasons: 'diagnostic' },
    observed: { terminal: true, canonical: true, reasons: [null] },
    rejected: { terminal: true, canonical: false, reasons: ['turn_mismatch', 'no_active_turn', 'local_not_written'] },
} as const;
const safeTime = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
export function activeSteerEvidenceValid(row: Record<string, unknown>): boolean {
    const rule = typeof row.state === 'string' && Object.hasOwn(ACTIVE_EVIDENCE_RULES, row.state) ? ACTIVE_EVIDENCE_RULES[row.state as keyof typeof ACTIVE_EVIDENCE_RULES] : null;
    if (!rule || !safeTime(row.created_at))
        return false;
    const reason = rule.reasons === 'diagnostic' ? row.reason === null || typeof row.reason === 'string' && row.reason.length <= 63 :
        (rule.reasons as readonly unknown[]).includes(row.reason);
    return reason && (rule.canonical ? safeTime(row.canonical_user_at) && row.canonical_user_at >= row.created_at : row.canonical_user_at === null);
}
const validTimeSql = (column: string) => `typeof(${column})='integer' AND ${column} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}`;
const terminalSql = Object.entries(ACTIVE_EVIDENCE_RULES).filter(([, rule]) => rule.terminal).map(([state, rule]) => {
    const reasons = (rule.reasons as readonly (string | null)[]).map(reason => reason === null ? 'reason IS NULL' : `reason COLLATE BINARY='${reason}'`).join(' OR ');
    const at = rule.canonical ? `${validTimeSql('canonical_user_at')} AND canonical_user_at>=created_at` : 'canonical_user_at IS NULL';
    return `(state COLLATE BINARY='${state}' AND (${reasons}) AND ${at})`;
}).join(' OR ');
export const ACTIVE_STEER_PENDING_WHERE = `NOT COALESCE((${validTimeSql('created_at')}) AND (${terminalSql}),0)`;
function activeClaims(db: DB, own?: {
    id: string;
    fingerprint: string;
}): unknown {
    const installed = db.prepare("SELECT type FROM sqlite_master WHERE name='resident_active_steers'").get() as {
        type: string;
    } | undefined;
    if (!installed)
        return null;
    try {
        if (installed.type !== 'table')
            throw Error();
        assertActiveSteerSchema(db);
        const rows = db.prepare(`${ACTIVE_STEER_CLAIM_SELECT} WHERE ${ACTIVE_STEER_PENDING_WHERE} LIMIT 51`).all() as Record<string, unknown>[];
        if (rows.length > 50)
            throw Error();
        const kept = [];
        for (const row of rows) {
            const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
            const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
            if (!uuid(row.id) || !uuid(row.client_id) || !['binding_key', 'scope_key', 'revision', 'text_sha256'].every(k => hash(row[k])) ||
                !Number.isSafeInteger(row.request_id) || (row.request_id as number) < 1 || !activeSteerEvidenceValid(row) ||
                typeof row.turn_id !== 'string' || !row.turn_id || row.turn_id.length > 200 || row.canonical_user_at !== null ||
                !['reserved', 'submitting', 'accepted', 'uncertain'].includes(row.state as string) || typeof row.binding_json !== 'string' || row.binding_json.length > 16384 ||
                typeof row.checkpoint_json !== 'string' || row.checkpoint_json.length > 16384 || !JSON.parse(row.binding_json) || !JSON.parse(row.checkpoint_json))
                throw Error();
            const b = JSON.parse(row.binding_json), cp = JSON.parse(row.checkpoint_json);
            if (typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== ACTIVE_BINDING_COLUMNS.length || ACTIVE_BINDING_COLUMNS.some(k => !(k in b)) ||
                !uuid(b.sessionUuid) || typeof b.machine !== 'string' || !b.machine || !hash(b.subjectKey) ||
                !['launchId', 'nativePid', 'peerPid', 'nativeStartedAt', 'peerStartedAt'].every(k => Number.isSafeInteger(b[k]) && b[k] > 0) ||
                !['transcriptDev', 'transcriptIno'].every(k => Number.isSafeInteger(b[k]) && b[k] >= 0) ||
                typeof b.socketDev !== 'string' || !/^\d+$/.test(b.socketDev) || typeof b.socketIno !== 'string' || !/^\d+$/.test(b.socketIno) ||
                typeof b.transcriptFile !== 'string' || b.transcriptFile.length > 4096 || !b.transcriptFile.endsWith(b.sessionUuid + '.jsonl') ||
                row.binding_key !== activeSteerBindingFingerprint(b) || row.scope_key !== createHash('sha256').update(JSON.stringify([b.machine, b.sessionUuid, b.launchId])).digest('hex') ||
                !cp || typeof cp !== 'object' || Array.isArray(cp) || Object.keys(cp).some(k => !['file', 'dev', 'ino', 'offset', 'cursor', 'skipping', 'nativeSince'].includes(k)) ||
                cp.file !== b.transcriptFile || cp.dev !== b.transcriptDev || cp.ino !== b.transcriptIno || !Number.isSafeInteger(cp.offset) || cp.offset < 0 || cp.cursor !== cp.offset || cp.skipping !== false)
                throw Error();
            const fingerprint = activeSteerClaimFingerprint(row);
            if (own && row.id === own.id && fingerprint === own.fingerprint)
                continue;
            kept.push({ id: row.id, fingerprint });
        }
        return kept.length ? kept : null;
    }
    catch {
        return 'unavailable';
    }
}
export interface ResidentInputState {
    lifecycle: boolean;
    voice: boolean;
    legacyWake: boolean;
    steering: boolean;
    activeSteering: boolean;
    pairPending: boolean;
    pairSelected: boolean;
    pairConflict: boolean;
    conflictingPending: boolean;
    fingerprint: string;
    lifecycleInputFingerprint: string;
}
export function residentInputState(db: DB, ownActiveSteer?: {
    id: string;
    fingerprint: string;
}): Readonly<ResidentInputState> {
    const rows = db.prepare("SELECT k,v FROM meta WHERE k IN (?,?,?,?,?,?,?) ORDER BY k")
        .all(...KEYS) as {
        k: string;
        v: unknown;
    }[];
    const claims = activeClaims(db, ownActiveSteer);
    if (claims !== null)
        rows.push({ k: ACTIVE_STEER_PENDING, v: claims });
    const present = new Set(rows.map(row => row.k));
    const activeSteering = claims !== null, legacyWake = present.has(KEYS[0]), legacySteering = present.has(KEYS[1]), steering = legacySteering || activeSteering, pairPending = present.has(PAIR_PENDING);
    let calls: unknown = null, voice = present.has(PAIR_VOICE);
    try {
        const installed = db.prepare("SELECT type,name FROM sqlite_master WHERE name IN ('resident_voice_calls','resident_voice_sequence','resident_voice_receipts','resident_voice_items') ORDER BY name").all();
        if (installed.length) {
            if (installed.length !== 4 || installed.some(row => (row as {
                type: string;
            }).type !== 'table'))
                throw new Error('Voice schema unavailable');
            const pending = db.prepare("SELECT id,generation,phase,binding_json,revision FROM resident_voice_calls WHERE phase IS NOT 'closed' ORDER BY id LIMIT 2").all();
            calls = { installed, pending };
            voice ||= pending.length > 0;
        }
    }
    catch {
        voice = true;
        calls = 'unavailable';
    }
    let lifecycle = present.has(RESIDENT_LIFECYCLE);
    try {
        lifecycle ||= lifecycleRowHeld(db);
    }
    catch {
        lifecycle = true;
    }
    return Object.freeze({
        voice, lifecycle, legacyWake, steering, activeSteering, pairPending, pairSelected: present.has(PAIR_SELECTION), pairConflict: present.has(PAIR_CONFLICT),
        conflictingPending: present.has(PAIR_CONFLICT) || claims === 'unavailable' || Array.isArray(claims) && claims.length > 1 || [legacyWake, legacySteering, activeSteering, pairPending].filter(Boolean).length > 1,
        lifecycleInputFingerprint: createHash("sha256").update(JSON.stringify([rows.filter(row => row.k !== RESIDENT_LIFECYCLE), calls])).digest("hex"),
        fingerprint: createHash("sha256").update(JSON.stringify([rows, calls, lifecycle])).digest("hex"),
    });
}
function lifecycleRowHeld(db: DB): boolean {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_native_lifecycle_v1'").get())
        return false;
    return Boolean(db.prepare(`SELECT 1 FROM resident_native_lifecycle_v1
    WHERE phase NOT IN ('bound','rolled-back','cancelled') OR active_slot IS NOT NULL LIMIT 1`).get());
}
export function pairOwnsInputRoute(db: DB): boolean {
    const state = residentInputState(db);
    return state.voice || state.lifecycle || state.pairPending || state.pairSelected || state.pairConflict || state.activeSteering;
}
export function assertLegacyInputRoute(db: DB): void {
    if (pairOwnsInputRoute(db))
        throw new Error("Selected native pair input requires its own reconciliation; legacy input is blocked.");
}
