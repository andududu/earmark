import { PAIR_FIXTURE_UUID } from "./resident-native-pair-fixture.js";
import type { DB } from "./db.js";
import { pairSnapshot, pairSubjectKey, pairSha, pairUuid, type PairSubject } from "./resident-native-pair-state.js";
export const PAIR_ACCEPTANCE_KEY = 'resident_native_pair_acceptance:v1';
export const PAIR_ACCEPTANCE_CASES = Object.freeze(['pair-consumption', 'identity', 'usage', 'draft-empty', 'draft-plain', 'draft-unicode', 'lost-result', 'restart', 'concurrent-claim', 'stop-before-write', 'stop-after-consumed', 'stop-pending-drain'] as const);
export interface PairAcceptanceRecord {
    schemaVersion: 1;
    evidenceKind: 'reported-private-pair-fixture';
    subject: PairSubject;
    observedAt: number;
    fixtureUuid: string;
    artifact: {
        sha256: string;
        size: number;
    };
    cases: Partial<Record<typeof PAIR_ACCEPTANCE_CASES[number], 'pass' | 'fail' | 'not-tested'>>;
}
const exact = (v: any, k: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === k.split(',').sort().join(',');
function validate(value: PairAcceptanceRecord, now: number): Readonly<PairAcceptanceRecord> {
    const r = pairSnapshot(value);
    if (!exact(r, 'schemaVersion,evidenceKind,subject,observedAt,fixtureUuid,artifact,cases') || r.schemaVersion !== 1 || r.evidenceKind !== 'reported-private-pair-fixture' || !Number.isSafeInteger(r.observedAt) || r.observedAt <= 0 || r.observedAt > now || !pairUuid(r.fixtureUuid) || r.fixtureUuid !== PAIR_FIXTURE_UUID || !exact(r.artifact, 'sha256,size') || !pairSha(r.artifact.sha256) || !Number.isSafeInteger(r.artifact.size) || r.artifact.size <= 0 || !r.cases || typeof r.cases !== 'object' || Array.isArray(r.cases) || Object.keys(r.cases).some(k => !PAIR_ACCEPTANCE_CASES.includes(k as any)) || Object.values(r.cases).some(v => !['pass', 'fail', 'not-tested'].includes(v)))
        throw Error('Invalid reported native pair acceptance');
    pairSubjectKey(r.subject);
    return r;
}
function read(db: DB, now: number): Readonly<PairAcceptanceRecord>[] { const row = db.prepare('SELECT v FROM meta WHERE k=?').get(PAIR_ACCEPTANCE_KEY) as {
    v: string;
} | undefined; if (!row)
    return []; if (row.v.length > 1000000)
    throw Error('Native pair acceptance storage exceeds bound'); const rows = JSON.parse(row.v); if (!Array.isArray(rows) || rows.length > 100)
    throw Error('Invalid native pair acceptance storage'); const checked = rows.map(r => validate(r, now)); if (new Set(checked.map(r => pairSubjectKey(r.subject))).size !== checked.length)
    throw Error('Duplicate native pair acceptance subjects'); return checked; }
export function storePairAcceptance(db: DB, input: PairAcceptanceRecord, now = Date.now()): void { const record = validate(input, now), key = pairSubjectKey(record.subject); if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() && (db.prepare("SELECT session_uuid FROM resident_profile WHERE id='resident'").get() as {
    session_uuid: string | null;
} | undefined)?.session_uuid === record.fixtureUuid)
    throw Error('The bound resident is not private acceptance evidence'); db.transaction(() => { const rows = read(db, now).filter(r => pairSubjectKey(r.subject) !== key); rows.push(record); if (rows.length > 100)
    throw Error('Native pair acceptance storage full'); db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(PAIR_ACCEPTANCE_KEY, JSON.stringify(rows)); }).immediate(); }
export function lookupPairAcceptance(db: DB, subject: PairSubject, now = Date.now()): {
    outcome: 'passed' | 'partial' | 'failed' | 'unverified';
    missing: readonly string[];
} { try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() && (db.prepare("SELECT session_uuid FROM resident_profile WHERE id='resident'").get() as {
        session_uuid: string | null;
    } | undefined)?.session_uuid === PAIR_FIXTURE_UUID)
        return { outcome: 'unverified', missing: PAIR_ACCEPTANCE_CASES };
    const key = pairSubjectKey(subject), r = read(db, now).find(r => pairSubjectKey(r.subject) === key);
    if (!r)
        return { outcome: 'unverified', missing: PAIR_ACCEPTANCE_CASES };
    const missing = PAIR_ACCEPTANCE_CASES.filter(k => r.cases[k] !== 'pass');
    return { outcome: Object.values(r.cases).includes('fail') ? 'failed' : missing.length ? 'partial' : 'passed', missing };
}
catch {
    return { outcome: 'unverified', missing: PAIR_ACCEPTANCE_CASES };
} }
