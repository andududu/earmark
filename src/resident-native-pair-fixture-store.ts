import fs from "node:fs";
import os from "node:os";
import Database from "better-sqlite3";
import type { DB } from "./db.js";
import { pairSha, pairFingerprint } from "./resident-native-pair-state.js";
export const PAIR_FIXTURE_BUDGET_SCHEMA = `CREATE TABLE IF NOT EXISTS native_pair_case_allocation(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,record TEXT NOT NULL,imported_spent INTEGER NOT NULL CHECK(imported_spent=1));
 CREATE TABLE IF NOT EXISTS native_pair_case_attempts(case_name TEXT PRIMARY KEY,client_id TEXT NOT NULL UNIQUE,token TEXT NOT NULL UNIQUE,scope_key TEXT NOT NULL,subject_key TEXT NOT NULL,owner_key TEXT NOT NULL,owner_started INTEGER NOT NULL,deadline INTEGER NOT NULL,state TEXT NOT NULL,receipt_sha TEXT);`;
export interface PairFixtureStores {
    readonly kind: 'isolated-pair-stores';
    readonly runtime: DB;
    readonly budget: DB;
    readonly testOnly: boolean;
    readonly anchored: boolean;
    readonly fingerprint: string;
    readonly allocationFingerprint: string;
    close: () => void;
}
type Binding = {
    runtime: DB;
    budget: DB;
    verify: () => boolean;
    testOnly: boolean;
};
const bindings = new WeakMap<object, Binding>();
const fail = (): never => { throw Error('Isolated pair fixture store identity unverified'); };
const pin = (file: string) => { const st = fs.lstatSync(file); if (!st.isFile() || st.isSymbolicLink() || fs.realpathSync(file) !== file || st.uid !== process.getuid?.() || (st.mode & 0o077))
    fail(); return { path: file, dev: String(st.dev), ino: String(st.ino) }; };
function bind(runtime: DB, budget: DB, verify: () => boolean, testOnly: boolean, identity: unknown, allocationFingerprint: string, anchored = false): PairFixtureStores {
    if (!pairSha(allocationFingerprint))
        fail();
    const value = Object.freeze({ kind: 'isolated-pair-stores' as const, runtime, budget, testOnly, anchored, allocationFingerprint, fingerprint: pairFingerprint(identity), close: () => { if (runtime.open)
            runtime.close(); if (budget.open)
            budget.close(); } });
    bindings.set(value, { runtime, budget, verify, testOnly });
    return value;
}
export function pairFixtureStoresMatch(stores: unknown, runtime?: DB, budget?: DB): boolean { const b = stores && typeof stores === 'object' ? bindings.get(stores) : null; try {
    return !!b && (!runtime || b.runtime === runtime) && (!budget || b.budget === budget) && b.runtime.open && b.budget.open && b.verify();
}
catch {
    return false;
} }
export function openPairFixtureStores(allocationFingerprint: string): PairFixtureStores {
    throw new Error("Private fixture stores are unavailable.");
}
export function _bindPairFixtureStoresForTest(runtime: DB, budget: DB, allocationFingerprint: string): PairFixtureStores {
    const temp = fs.realpathSync(os.tmpdir()), pins: any[] = [];
    for (const db of [runtime, budget]) {
        if (!(db instanceof Database))
            fail();
        if (db.name !== ':memory:') {
            const name = fs.realpathSync(db.name);
            if (!name.startsWith(temp + '/') || name !== db.name)
                fail();
            pins.push(pin(name));
        }
    }
    return bind(runtime, budget, () => pins.every(p => pairFingerprint(pin(p.path)) === pairFingerprint(p)), true, { pins: pins.length ? pins : ['memory-stores'], allocationFingerprint }, allocationFingerprint);
}
