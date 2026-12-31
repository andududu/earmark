import type { EarmarkConfig } from "./types.js";
import type { collectCheckoutFacts } from "./device-checkout.js";

export interface AutoUpdateDeps {
    checkout?: typeof collectCheckoutFacts;
    busy?: () => boolean;
}
export async function runAutoUpdatePass(_cfg: EarmarkConfig, _release: unknown, _deps: AutoUpdateDeps = {}) {
    return { holdJobs: false, restart: false };
}
