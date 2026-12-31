import type { Hono } from "hono";
import { basicUser, cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import type { DB } from "./db.js";
import { AGENT_SHARED_SCOPE, clearGuidance, GuidanceError, guidanceHistory, initGuidance, listGuidance, readGuidance, saveGuidance } from "./guidance.js";
import { credentialPath, credentialProvider, CredentialError, credentialStatus, credentialValue, deleteProviderCredential, setCredentialDisabled, vaultBacked } from "./provider-credentials.js";
import { doctorStatus, residentDoctorConfig, type ResidentDoctorConfig } from "./resident-doctor.js";
import { vaultRefusal, vaultUsability, type ProviderVault } from "./provider-credential-vault.js";
export interface SettingsOptions {
    originPolicy: () => BrowserOriginPolicy;
    machine: () => string;
    legacyInlineKey: () => boolean;
    credentialRoot?: string;
    providerVault?: ProviderVault;
    doctorConfig?: () => ResidentDoctorConfig;
    guidanceDevices?: () => string[];
}
export function decided<T>(value: T, what: string): T {
    if (value !== null && value !== undefined && typeof (value as {
        then?: unknown;
    }).then === "function")
        throw new Error(`${what} returned a thenable: Settings authorization must decide synchronously`);
    return value;
}
export function mountSettings(app: Hono, db: DB, options: SettingsOptions): void {
    initGuidance(db);
    const root = options.credentialRoot;
    const account = (c: any) => (c.req.header("authorization")?.toLowerCase().startsWith("bearer ") ? null
        : decided(cookieUser(c, db), "cookieUser") ?? decided(basicUser(c, db), "basicUser"));
    const signedIn = (c: any) => (decided(account(c), "account") ? null : c.json({ error: "Sign in to the dashboard to manage settings." }, 401));
    const editor = (c: any) => {
        const principal = decided(ownerBrowserSession(c, db), "ownerBrowserSession");
        const origin = decided(verifiedBrowserOrigin(c, options.originPolicy()), "verifiedBrowserOrigin");
        if (!principal || !origin)
            return null;
        if (!decided(sameBrowserOrigin(c, origin), "sameBrowserOrigin"))
            return null;
        if (!decided(validBrowserCsrf(c, principal), "validBrowserCsrf"))
            return null;
        return decided(cookieUser(c, db), "cookieUser");
    };
    const needsEditor = (c: any) => c.json({ error: "Changing settings requires the signed-in same-origin dashboard and its CSRF token." }, 403);
    const csrf = (c: any) => {
        const principal = decided(ownerBrowserSession(c, db), "ownerBrowserSession");
        return principal && decided(verifiedBrowserOrigin(c, options.originPolicy()), "verifiedBrowserOrigin")
            ? browserCsrf(principal) : null;
    };
    const mutation = async (c: any, effect: (user: {
        username: string;
    }, input: Record<string, unknown>) => Response): Promise<Response> => {
        if (!decided(editor(c), "editor"))
            return needsEditor(c);
        let input: Record<string, unknown>;
        try {
            input = await body(c);
        }
        catch (e) {
            return fail(c, e) as Response;
        }
        const user = decided(editor(c), "editor");
        if (!user)
            return needsEditor(c);
        return effect(user, input);
    };
    const body = async (c: any) => {
        const parsed = await c.req.json().catch(() => null);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw new GuidanceError("Send a JSON object.");
        return parsed as Record<string, unknown>;
    };
    const fail = (c: any, e: unknown) => {
        if (e instanceof GuidanceError)
            return c.json({ error: e.message, ...e.detail }, e.status as 400);
        if (e instanceof CredentialError)
            return c.json({ error: e.message }, e.status as 400);
        throw e;
    };
    app.use("/api/v1/settings/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
    const guidanceDevices = () => options.guidanceDevices?.() ?? [];
    const ownDevice = (scope: string) => {
        if (scope === AGENT_SHARED_SCOPE)
            throw new GuidanceError("Use the Shared agent guidance route for agent-authored additions.", 400);
        if (scope.startsWith("device:") && !guidanceDevices().includes(scope.slice(7)))
            throw new GuidanceError("That isn't one of Owner's devices.", 400);
    };
    app.get("/api/v1/settings/guidance", (c) => decided(signedIn(c), "signedIn") ?? c.json({
        documents: listGuidance(db).filter(d => d.scope !== AGENT_SHARED_SCOPE),
        agent_shared: readGuidance(db, AGENT_SHARED_SCOPE),
        system: { source: "/llms.txt", editable: false },
        devices: guidanceDevices(),
        csrf_token: csrf(c),
    }));
    app.get("/api/v1/settings/guidance/:scope", (c) => {
        const denied = decided(signedIn(c), "signedIn");
        if (denied)
            return denied;
        const asked = c.req.query("revision");
        try {
            return c.json(readGuidance(db, c.req.param("scope"), asked === undefined ? null : Number(asked)));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get("/api/v1/settings/guidance/:scope/history", (c) => {
        const denied = decided(signedIn(c), "signedIn");
        if (denied)
            return denied;
        try {
            return c.json(guidanceHistory(db, c.req.param("scope"), Number(c.req.query("offset") ?? 0), Number(c.req.query("limit") ?? 30)));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.put("/api/v1/settings/guidance/:scope", (c) => mutation(c, (user, input) => {
        try {
            ownDevice(c.req.param("scope"));
            return c.json(saveGuidance(db, { scope: c.req.param("scope"), body: input.body, base_revision: input.base_revision, summary: input.summary, author: user.username }));
        }
        catch (e) {
            return fail(c, e) as Response;
        }
    }));
    app.delete("/api/v1/settings/guidance/:scope", (c) => mutation(c, (user, input) => {
        try {
            ownDevice(c.req.param("scope"));
            return c.json(clearGuidance(db, { scope: c.req.param("scope"), base_revision: input.base_revision, summary: input.summary, author: user.username }));
        }
        catch (e) {
            return fail(c, e) as Response;
        }
    }));
    const vaultSignals = (provider: ReturnType<typeof credentialProvider>) => {
        const vault = options.providerVault;
        if (!vault || !vaultBacked(provider))
            return undefined;
        const saved = vault.saved(provider);
        return { saved: saved !== null, usable: vaultUsability(vault.keyStatus()), updated_at: saved?.updatedAt ?? null };
    };
    const status = (c: any) => {
        const provider = credentialProvider(c.req.param("provider"));
        return { ...credentialStatus(provider, { legacyInlineKey: options.legacyInlineKey(), root, vault: vaultSignals(provider) }),
            machine: options.machine(), csrf_token: csrf(c) };
    };
    const noVault = (c: any) => c.json({ error: "Encrypted storage is not set up on this machine, so nothing was saved." }, 503);
    const stillOwner = (c: any, username: string) => () => {
        const again = decided(editor(c), "editor");
        return !!again && again.username === username;
    };
    app.get("/api/v1/settings/doctor", (c) => {
        const denied = decided(signedIn(c), "signedIn");
        if (denied)
            return denied;
        try {
            const key = credentialStatus("openrouter-doctor", { root, vault: vaultSignals("openrouter-doctor") });
            return c.json(doctorStatus(db, options.doctorConfig?.() ?? residentDoctorConfig(undefined), Date.now(), key.effective_available));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get("/api/v1/settings/credentials/:provider", (c) => {
        const denied = decided(signedIn(c), "signedIn");
        if (denied)
            return denied;
        try {
            return c.json(status(c));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.put("/api/v1/settings/credentials/:provider", (c) => mutation(c, (user, input) => {
        let provider: ReturnType<typeof credentialProvider>;
        try {
            provider = credentialProvider(c.req.param("provider"));
        }
        catch (e) {
            return fail(c, e) as Response;
        }
        const vault = options.providerVault;
        if (!vault)
            return noVault(c);
        return writeToVault(c, vault, provider, user.username, input);
    }));
    const writeToVault = async (c: any, vault: ProviderVault, provider: ReturnType<typeof credentialProvider>, username: string, input: Record<string, unknown>): Promise<Response> => {
        let value: string;
        try {
            value = credentialValue(input.value);
        }
        catch (e) {
            return fail(c, e) as Response;
        }
        const expect = input.expect_revision;
        if (expect !== undefined && expect !== null && !(typeof expect === "number" && Number.isSafeInteger(expect) && expect >= 1))
            return c.json({ error: "Send the revision you read, or omit it." }, 400);
        const had = vault.saved(provider) !== null;
        try {
            const saved = await vault.put(provider, value, { guard: stillOwner(c, username),
                ...(expect === undefined ? {} : { expectRevision: expect as number | null }) });
            return c.json({ ok: true, replaced: had, revision: saved.revision, ...status(c) });
        }
        catch (e) {
            const refusal = vaultRefusal(e);
            return c.json({ error: refusal.reason }, refusal.status as 400);
        }
    };
    app.put("/api/v1/settings/credentials/:provider/disabled", (c) => mutation(c, (_user, input) => {
        try {
            const provider = credentialProvider(c.req.param("provider"));
            if (typeof input.disabled !== "boolean")
                throw new CredentialError("Send disabled: true or false.");
            setCredentialDisabled(provider, input.disabled, root);
            return c.json({ ok: true, ...status(c) });
        }
        catch (e) {
            return fail(c, e) as Response;
        }
    }));
    app.delete("/api/v1/settings/credentials/:provider", async (c) => {
        const user = decided(editor(c), "editor");
        if (!user)
            return needsEditor(c);
        try {
            const provider = credentialProvider(c.req.param("provider"));
            if (vaultBacked(provider)) {
                const vault = options.providerVault;
                if (!vault)
                    return noVault(c);
                try {
                    const removed = vault.remove(provider, { guard: stillOwner(c, user.username) });
                    try {
                        deleteProviderCredential(provider, root);
                    }
                    catch (e) {
                        return c.json({ error: "The encrypted key was deleted, but a plaintext key file from an earlier version could not be removed from "
                                + credentialPath(provider, root) + ". Remove it on this machine." }, 409);
                    }
                    return c.json({ ok: true, removed, ...status(c) });
                }
                catch (e) {
                    const refusal = vaultRefusal(e);
                    return c.json({ error: refusal.reason }, refusal.status as 400);
                }
            }
            const { removed } = deleteProviderCredential(provider, root);
            return c.json({ ok: true, removed, ...status(c) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
}
