import type { DB } from './db.js';
export function initAttemptStore(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS unit_attempts (
    loop TEXT NOT NULL, unit_id TEXT NOT NULL, "check" TEXT NOT NULL,
    failure_sig TEXT NOT NULL, attempt INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(loop, unit_id, "check", attempt)
  )`);
}
export function attemptTail(db: DB, loop: string, unitId: string, check: string): {
    attempt: number;
    consecutiveSameSig: number;
    signatures: string[];
} {
    const last = db.prepare('SELECT attempt,failure_sig FROM unit_attempts WHERE loop=? AND unit_id=? AND "check"=? ORDER BY attempt DESC LIMIT 1')
        .get(loop, unitId, check) as {
        attempt: number;
        failure_sig: string;
    } | undefined;
    if (!last)
        return { attempt: 0, consecutiveSameSig: 0, signatures: [] };
    const different = db.prepare('SELECT MAX(attempt) n FROM unit_attempts WHERE loop=? AND unit_id=? AND "check"=? AND failure_sig!=?')
        .get(loop, unitId, check, last.failure_sig) as {
        n: number | null;
    };
    const consecutiveSameSig = last.attempt - (different.n ?? 0);
    return { attempt: last.attempt, consecutiveSameSig, signatures: Array(Math.min(3, consecutiveSameSig)).fill(last.failure_sig) };
}
export function recordAttempt<S extends string>(db: DB, input: {
    loop: string;
    unitId: string;
    check: string;
    failureSig: S;
    createdAt: number;
}, signatures: readonly S[]): {
    attempt: number;
    consecutiveSameSig: number;
} {
    if (!signatures.includes(input.failureSig))
        throw new Error('Attempt signature must be a known enum value');
    return db.transaction(() => {
        const previous = attemptTail(db, input.loop, input.unitId, input.check);
        const attempt = previous.attempt + 1;
        db.prepare('INSERT INTO unit_attempts(loop,unit_id,"check",failure_sig,attempt,created_at) VALUES (?,?,?,?,?,?)')
            .run(input.loop, input.unitId, input.check, input.failureSig, attempt, input.createdAt);
        return { attempt, consecutiveSameSig: attemptTail(db, input.loop, input.unitId, input.check).consecutiveSameSig };
    }).immediate();
}
