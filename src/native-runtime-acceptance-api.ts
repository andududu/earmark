import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import { lookupNativeAcceptance, storeNativeAcceptance, validateNativeAcceptance, } from "./native-runtime-acceptance.js";
export function mountNativeRuntimeAcceptance(app: Hono, db: DB, options: {
    operator: (c: any) => boolean;
    machine: string;
    residentSession: () => string | null;
}): void {
    const base = "/api/v1/ledger/resident/runtime/acceptance";
    const guard = async (c: any, next: () => Promise<void>) => {
        if (!options.operator(c))
            return c.json({ error: "Hub operator access required." }, 403);
        c.header("Cache-Control", "no-store");
        await next();
    };
    const limit = bodyLimit({ maxSize: 24128, onError: c => c.json({ error: "Acceptance record is too large." }, 413) });
    const envelope = (value: unknown, key: string): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === 1 && Object.hasOwn(value, key);
    const response = (result: unknown) => ({ reportedOnly: true, affectsCurrentTransport: false, result });
    app.post(base, guard, limit, async (c) => {
        const body: unknown = await c.req.json().catch(() => null);
        if (!envelope(body, "record"))
            return c.json({ error: "Supply one acceptance record." }, 400);
        const checked = validateNativeAcceptance(body.record);
        if (!checked.record)
            return c.json({ error: "Invalid native acceptance record." }, 400);
        if (checked.record.subject.machine !== options.machine)
            return c.json({ error: "Acceptance imports are scoped to this hub's machine." }, 403);
        if (checked.record.fixture.fixtureUUID === options.residentSession())
            return c.json({ error: "Use a private disposable fixture, not the bound resident." }, 409);
        try {
            return c.json(response(storeNativeAcceptance(db, checked.record)));
        }
        catch {
            return c.json({ error: "Evidence conflicts, is stale, or its storage needs inspection." }, 409);
        }
    });
    app.post(base + "/lookup", guard, limit, async (c) => {
        const body: unknown = await c.req.json().catch(() => null);
        if (!envelope(body, "subject"))
            return c.json({ error: "Supply the observed runtime subject." }, 400);
        if (!body.subject || typeof body.subject !== "object" || body.subject.machine !== options.machine)
            return c.json({ error: "Acceptance lookups are scoped to this hub's machine." }, 403);
        return c.json(response(lookupNativeAcceptance(db, body.subject)));
    });
}
