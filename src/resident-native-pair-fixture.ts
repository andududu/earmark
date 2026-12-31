import type { PairFixtureStores } from "./resident-native-pair-fixture-store.js";
import type { PairIntent } from "./resident-native-pair-state.js";
export const PAIR_FIXTURE_UUID = '00000000-0000-4000-8000-000000000003';
export const PAIR_FIXTURE_SETTINGS = Object.freeze({ model: 'gpt-6-astra', provider: 'openai', effort: 'low', approval: 'never', sandbox: 'dangerFullAccess' });
export const PAIR_FIXTURE_CWD = '/nonexistent/disabled-fixture/fixture';
export const PAIR_CASES = Object.freeze(['draft-empty', 'draft-plain', 'draft-unicode', 'lost-result', 'restart', 'concurrent-claim', 'stop-drain'] as const);
export type PairCase = typeof PAIR_CASES[number];
export interface PairFixtureAllocation {
    schemaVersion: 1;
    allocationId: string;
    authorizationLedgerId: number;
    scheduleLedgerId: number;
    prior: {
        campaignId: string;
        clientId: string;
        receiptSha256: string;
        spent: number;
    };
    totalCeiling: number;
    cases: {
        caseName: PairCase;
        clientId: string;
        token: string;
        allowDelete: boolean;
    }[];
}
export interface PairFixtureWindow {
    scopeFingerprint: string;
    subjectKey: string;
    ownerKey: string;
    ownerStartedAt: number;
    issuedAt: number;
    startBefore: number;
    expiresAt: number;
}
export interface PairFixtureCapability {
    stores: PairFixtureStores;
    scheduleLedgerId: number;
    allowDelete: boolean;
    kind: 'private-pair-case';
    caseName: PairCase;
    clientId: string;
    token: string;
    allocationId: string;
    scopeFingerprint: string;
    subjectKey: string;
    ownerKey: string;
    ownerStartedAt: number;
    startBefore: number;
    expiresAt: number;
    claim: () => boolean;
    complete: (receipt: Readonly<PairIntent>) => void;
}
// Experiment execution is not included in this build. The types and
// synthetic identity constants remain for explicit runtime rejection and
// acceptance-record matching. Construction and every method fail closed.
export class PairFixtureBudget {
    readonly allocation: Readonly<PairFixtureAllocation>;
    constructor(_stores: PairFixtureStores, _input: PairFixtureAllocation) {
        throw Error("Private fixtures are unavailable.");
    }
    capability(_caseName: PairCase, _input: PairFixtureWindow, _stores: PairFixtureStores, _now: () => number = Date.now): Readonly<PairFixtureCapability> {
        throw Error("Private fixtures are unavailable.");
    }
    summary(): never { throw Error("Private fixtures are unavailable."); }
}
export function isPairFixtureCapability(_value: unknown): _value is Readonly<PairFixtureCapability> { return false; }
