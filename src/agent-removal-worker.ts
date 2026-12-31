import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { readRemovalPlan, readAndRemoveHubFiles, RemovalError } from './agent-removal.js';
const port = parentPort!;
const db = new Database(workerData.file, { readonly: true, fileMustExist: true, timeout: 1000 });
try {
    db.pragma('query_only=ON');
    db.exec('BEGIN');
    if (workerData.action === 'files') {
        const kept = readAndRemoveHubFiles(db, workerData.files);
        db.exec('ROLLBACK');
        db.close();
        port.postMessage({ kind: 'files', kept });
    }
    else {
        const plan = await readRemovalPlan(db, workerData.target, { storageRoots: workerData.storageRoots,
            ...(workerData.wikiPlaces ? { wiki: async () => workerData.wikiPlaces } : {}) }, true);
        db.exec('ROLLBACK');
        db.close();
        port.postMessage({ kind: 'header', plan: { ...plan, items: [] } });
        for (let offset = 0; offset < plan.items.length; offset += 256) {
            port.postMessage({ kind: 'items', items: plan.items.slice(offset, offset + 256) });
            await new Promise<void>(resolve => port.once('message', () => resolve()));
        }
        port.postMessage({ kind: 'done' });
    }
}
catch (error) {
    if (db.open) {
        if (db.inTransaction)
            db.exec('ROLLBACK');
        db.close();
    }
    port.postMessage({ kind: 'error', error: error instanceof RemovalError ? error.message : 'The preview could not be completed. No stored data was changed.', status: error instanceof RemovalError ? error.status : 503 });
}
finally {
    port.close();
}
