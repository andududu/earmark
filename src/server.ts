import { mountMachineAccess } from "./machine-access.js";
import { mountResidentProof, residentProofMode } from "./resident-secret.js";
import { currentHarnessWindow } from "./digest.js";
import { codexHelperTail } from "./codex-agent-message.js";
import type { HubPerformance } from "./hub-performance.js";
import { DIRECTORY_MEMO_MS } from "./agent-directory.js";
import { sharedSse } from "./shared-sse.js";
import { liveCapacity } from "./device-capacity.js";
import { residentDoctorConfig } from "./resident-doctor.js";
import { publicBrowserOrigin, allowedBrowserOrigins, extraBrowserOrigins, MAX_EXTRA_ORIGINS, verifiedBrowserOrigin, ownerBrowserSession, browserCsrf, sameBrowserOrigin, validBrowserCsrf } from "./browser-security.js";
import type { TerminalHub } from "./terminal-hub.js";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { jsonTransport } from "./json-transport.js";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomBytes } from "node:crypto";
import { basicUser, cookieUser, initializeAuth, legacyHubLogin, mountAuth, usersExist } from "./auth.js";
import { firstAccountSetup } from "./first-account.js";
import { mountAccessTokens, resolveBearer } from "./access-tokens.js";
import { mountSettings } from "./settings-api.js";
import { backupNow, exportOntology } from "./backup.js";
import { EARMARK_DIR, KNOWLEDGE_PATH, saveConfig } from "./config.js";
import { mountLedger } from "./ledger.js";
import { runtimeRevision } from "./agent-presence.js";
import { swarmWorkerMachines } from "./launch-parents.js";
import { fleetCheckinConfig, goalInDigest } from "./fleet-checkin.js";

import { contextCompactConfig } from "./context-compact.js";
import { mountEmailAccounts } from "./email-accounts.js";
import { callAudioKeySource, openRouterKeySource, providerVault, useClassifierVault, type ProviderVault } from "./provider-credential-vault.js";
import { credentialStatus, resolveOpenRouterKey, inlineClassifierKey } from "./provider-credentials.js";
import { mountWikiAutoformat, type AutoformatConfig, type AutoformatDeps } from "./wiki-autoformat.js";
import { VaultStore } from "./vault.js";
import { loginVault, mountVaultLogins, OwnerSecretSave, vaultAgentMachines, type LoginVault } from "./vault-logins.js";
import { mountVaultImport } from "./vault-import.js";
import { hostVaultKeyProvider } from "./vault-key-provider.js";
import { callAudioConfigFromSettings } from "./resident-call-audio.js";
import { createCallResponder, openRouterClient } from "./call-responder.js";
import { postUpdate } from "./for-you-updates.js";
import { elevenCallAudioProvider } from "./resident-call-audio-eleven.js";
import { localCallAudioProvider, localVoiceConfig, wholeTrimmedProvider } from "./resident-call-audio-local.js";
import { CallRecorder, callRecordingConfig } from "./call-recorder.js";
import { meetingsConfig } from "./meetings.js";
import { clipCleaner, dictateConfig } from "./dictate.js";
import type { LocalSttProxy } from "./call-stt-local.js";
import { canReviveSql, canForceReviveSql } from "./revival.js";
import { VERSION } from "./version.js";
import { sameBuild } from "./device-drift.js";
import { mountAttachedDevices } from "./attached-devices.js";
import { accountRegistry, mountAccountRegistry } from "./account-registry.js";
import { mountForYou } from "./for-you.js";
import { queueAutomaticMessageWakes } from "./wake-requests.js";
import { configureOwnerDictation, currentDictationCleaner, dictationCleanupConfig } from "./owner-dictation.js";
import { mountAgentPins } from "./agent-pins.js";
import { mountOwnerChatReads } from "./owner-chat-reads.js";
import { mountShortcuts } from "./shortcuts.js";
import { mountShortcutPreviews } from "./shortcut-previews.js";
import { mountAgentNudge } from "./agent-nudge.js";
import { mountOwnerWakes } from "./owner-wakes.js";
import { updatesRevision } from "./for-you-updates.js";
import { KnowledgeStore } from "./knowledge.js";
import { addIgnoredFolder, ignoredFolders, incognitoPath } from "./ignore.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditRuleAssigned, classifyUnassigned, makeLlm } from "./classify/engine.js";
import { may, outboundFetch } from "./outbound.js";
import type { DB } from "./db.js";
import type { Ingestor } from "./ingest.js";
import type { EarmarkConfig, IngestBatch } from "./types.js";
import { MODEL_SLUG } from "./launch-defaults.js";
import { canonicalMachine } from "./machines.js";
import { readConversationMessages } from "./conversation-store.js";
import { archiveTextAccess, requestConversationRefresh } from "./path-evidence.js";
import { mountAutonomy } from "./autonomy-api.js";
import { residentOwnerNotifier } from "./resident-notifications.js";
import type { SubscriptionAvailabilityLookup } from "./autonomy-enrollment.js";
import { DEFAULT_POLICY, deviceStatuses, subscriptionAvailabilityForTarget, type AccountRegistry } from "./subscription-usage.js";
import { routingBinding, sharedAvailabilityForTarget } from "./routing-availability.js";
import type { RoutingDeps } from "./launch-routing.js";
import { suggestAgentName, takenAgentNames } from "./agent-names.js";
import { mountPush, useHubPushVault } from "./push.js";
import { resolveTrustedInternalActor } from "./trusted-internal-actor.js";
import { mountStats, noteStatsDashboardOpen } from "./stats.js";
import { mountProjectLabels, projectLabelWrite } from "./project-labels.js";
import { mountLeadMetrics } from "./lead-metrics.js";
import { pushVault, type PushVault } from "./push-vault.js";
export function sha256(s: string): string {
    return createHash("sha256").update(s).digest("hex");
}
const EV_CTE = `WITH ev AS (
  SELECT e.ts, e.cost_usd, e.model, e.harness, e.machine_id, e.session_id,
         e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_w5m_tokens,
         e.cache_w1h_tokens, e.cached_input_tokens,
         a.project_id pid
  FROM events e
  LEFT JOIN assignments a ON a.session_id = e.session_id
)`;
export function createApp(db: DB, cfg: EarmarkConfig, ingestor: Ingestor, options: {
    knowledgePath?: string;
    checkKnowledgeOnStart?: boolean;
    terminals?: TerminalHub;
    webDist?: string;
    saveConfig?: typeof saveConfig;
    onFirstAccountCode?: (code: string) => void;
    localSetupOnly?: boolean;
    setupManaged?: boolean;
    performance?: HubPerformance;
    sttLocal?: LocalSttProxy;
    providerVault?: ProviderVault;
    credentialRoot?: string;
    loginVault?: LoginVault;
    wikiAutoformat?: Partial<Pick<AutoformatDeps, "fetch" | "url" | "timeoutMs" | "log" | "now" | "key" | "keyAvailable">>;
    pushVault?: PushVault;
    subscriptionAvailability?: SubscriptionAvailabilityLookup;
    subscriptionRegistry?: AccountRegistry | null;
    launchRouting?: (() => RoutingDeps | null) | null;
} = {}): Hono {
    const app = new Hono();
    if (options.performance)
        app.use("*", (c, next) => options.performance!.request(c.req.method, () => c.req.routePath, next));
    app.use("*", async (c, next) => { c.header("X-Frame-Options", "DENY"); c.header("Content-Security-Policy", "frame-ancestors 'none'"); await next(); });
    mountMachineAccess(app, db, { machineName: cfg.machineName });
    app.use(jsonTransport);
    mountResidentProof(app, db, residentProofMode(cfg.residentProofMode, console.info, db));
    initializeAuth(db);
    const first = firstAccountSetup(() => usersExist(db), { announce: options.onFirstAccountCode });
    app.use("*", async (c, next) => {
        if (options.localSetupOnly && !verifiedBrowserOrigin(c, { port: cfg.hub.port }))
            return c.json({ error: "Use the local loopback dashboard during first account setup." }, 403);
        if (usersExist(db))
            return next();
        const p = c.req.path;
        if ((c.req.method === "GET" && ["/api/v1/auth/status", "/api/v1/auth/browser-origin"].includes(p)) ||
            (c.req.method === "POST" && p === "/api/v1/auth/register"))
            return next();
        if (["GET", "HEAD"].includes(c.req.method) && !p.startsWith("/api/") &&
            c.req.matchedRoutes.every(route => route.path === "*" || route.path === "/*" || route.path === "/assets/*"))
            return next();
        const authorization = c.req.header("authorization") ?? "";
        if (/^Bearer\s+\S+$/i.test(authorization) && db.prepare("SELECT 1 FROM machines WHERE token_hash=?").get(sha256(authorization.replace(/^Bearer\s+/i, ""))))
            return next();
        if (legacyHubLogin(db, authorization, cfg.hub.password))
            return next();
        return c.json({ error: "Complete first account setup in the local dashboard before using this hub.", setupRequired: true }, 401);
    });
    const subscriptionRegistry: AccountRegistry | undefined = Object.hasOwn(options, "subscriptionRegistry") ? options.subscriptionRegistry ?? undefined : accountRegistry(db);
    const subscriptionAvailability: SubscriptionAvailabilityLookup | undefined = Object.hasOwn(options, "subscriptionAvailability")
        ? options.subscriptionAvailability
        : target => subscriptionAvailabilityForTarget(deviceStatuses(db, Date.now(), DEFAULT_POLICY, subscriptionRegistry), target);
    mountAutonomy(app, db, { originPolicy: () => ({ port: cfg.hub.port, publicOrigin: cfg.hub.publicOrigin, extraOrigins: cfg.hub.extraOrigins, trustLoopbackProxy: cfg.hub.trustLoopbackProxy }),
        archiveTextAccess, subscriptionAvailability, ownerNotification: residentOwnerNotifier(db, cfg.machineName),
        ownerNoticesInDigest: goalId => { const checkin = fleetCheckinConfig(cfg.fleetCheckin); return checkin.enabled && checkin.goals && goalInDigest(db, goalId); } });
    const ownDevices = () => [...new Set([cfg.machineName, ...swarmWorkerMachines(cfg.swarm), ...vaultAgentMachines(cfg.vaultLogins)])];
    const systemSenders = (): readonly string[] => {
        const sender = fleetCheckinConfig(cfg.fleetCheckin).sender;
        return sender ? [sender] : [];
    };
    mountAccessTokens(app, db, { pinnedContacts: () => cfg.hub.guestPinnedContacts ?? [], ownDevices: () => ownDevices(),
        ownerContacts: () => cfg.hub.guestOwnerContacts ?? [] });
    const browserOriginPolicy = () => options.localSetupOnly ? { port: cfg.hub.port } : ({ port: cfg.hub.port, publicOrigin: cfg.hub.publicOrigin, extraOrigins: cfg.hub.extraOrigins, trustLoopbackProxy: cfg.hub.trustLoopbackProxy });
    mountAuth(app, db, browserOriginPolicy, first, options.setupManaged);
    let store: VaultStore | null = null;
    const shared = () => (store ??= new VaultStore(db, hostVaultKeyProvider()));
    mountEmailAccounts(app, db, { originPolicy: browserOriginPolicy, vault: shared() });
    const logins = mountVaultLogins(app, db, { originPolicy: browserOriginPolicy, vault: options.loginVault ?? loginVault(shared()),
        agentMachines: () => vaultAgentMachines(cfg.vaultLogins) });
    mountVaultImport(app, db, { originPolicy: browserOriginPolicy, logins });
    const forYouSecrets = new OwnerSecretSave(logins, db, browserOriginPolicy);
    const pushSigner = options.pushVault ?? pushVault(db, shared());
    useHubPushVault(pushSigner);
    const pushAuth = (c: any): {
        ok: boolean;
        machine: string | null;
    } => {
        const header = c.req.header("authorization") ?? "";
        if (/^Bearer\s+/i.test(header)) {
            const m = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(sha256(header.replace(/^Bearer\s+/i, ""))) as {
                name: string;
            } | undefined;
            return { ok: !!m, machine: m?.name ?? null };
        }
        return { ok: !!(cookieUser(c, db) || basicUser(c, db)), machine: null };
    };
    mountPush(app, db, pushAuth, { originPolicy: browserOriginPolicy, config: () => cfg.push ?? {}, vault: pushSigner,
        ownDevices: () => ownDevices() });
    const dataOwner = (c: Context): {
        actor: string;
    } | Response => {
        if (/^Bearer(?:\s|$)/i.test((c.req.header("authorization") ?? "").trim()))
            return c.json({ error: "authentication required" }, 401);
        const user = cookieUser(c, db) || basicUser(c, db);
        if (user)
            return { actor: `user:${user.username}` };
        if (!cfg.hub.password && !usersExist(db))
            return { actor: "bootstrap" };
        if (legacyHubLogin(db, c.req.header("authorization") ?? "", cfg.hub.password))
            return { actor: "legacy-owner" };
        return c.json({ error: "authentication required" }, 401);
    };
    app.use("*", async (c, next) => {
        const p = c.req.path;
        if (c.req.method === "GET" && p === "/" && !/^Bearer(?:\s|$)/i.test(c.req.header("authorization") ?? "")
            && cookieUser(c, db))
            noteStatsDashboardOpen(db);
        if (!p.startsWith("/api/"))
            return next();
        if (p === "/api/v1/ingest" || p.startsWith("/api/v1/ledger/") || p.startsWith("/api/v1/auth/"))
            return next();
        if (projectLabelWrite(c.req.method, p))
            return next();
        if (p === "/api/v1/stats" && c.req.method === "GET" && /^Bearer(?:\s|$)/i.test(c.req.header("authorization") ?? ""))
            return next();
        if (cookieUser(c, db) || basicUser(c, db))
            return next();
        if (!usersExist(db) && !cfg.hub.password)
            return next();
        const allowed = dataOwner(c);
        return allowed instanceof Response ? allowed : next();
    });
    app.get("/api/v1/terminals", c => {
        if (!cookieUser(c, db))
            return c.json({ error: "Dashboard login required" }, 401);
        return c.json({ devices: options.terminals?.status() ?? [] });
    });
    app.post("/api/v1/ingest", async (c, next) => {
        const auth = c.req.header("authorization") ?? "";
        if (!/^Bearer\s+/i.test(auth) || !db.prepare("SELECT 1 FROM machines WHERE token_hash=?").get(sha256(auth.replace(/^Bearer\s+/i, ""))))
            return c.json({ error: "machine authentication required" }, 401);
        return next();
    }, bodyLimit({ maxSize: 32 * 1024 * 1024, onError: c => c.json({ error: "Ingest batch exceeds 32 MiB; split the batch" }, 413) }), async (c) => {
        const auth = c.req.header("authorization") ?? "";
        const token = auth.replace(/^Bearer\s+/i, "");
        if (!token)
            return c.json({ error: "missing bearer token" }, 401);
        const m = db.prepare("SELECT id, name FROM machines WHERE token_hash = ?").get(sha256(token)) as {
            id: number;
            name: string;
        } | undefined;
        if (!m)
            return c.json({ error: "unknown token" }, 401);
        let batch: IngestBatch;
        try {
            batch = await c.req.json() as IngestBatch;
        }
        catch {
            return c.json({ error: "Invalid ingest JSON" }, 400);
        }
        if (!batch || typeof batch !== "object" || Array.isArray(batch))
            return c.json({ error: "Invalid ingest batch" }, 400);
        batch.machineName = m.name;
        if (c.req.header("x-earmark-spool-replay") === "1")
            batch.spoolReplay = true;
        try {
            return c.json(ingestor.ingest(batch));
        }
        catch (error) {
            if (error instanceof Error && /conversation|Conversation|Invalid ingest session identity/.test(error.message))
                return c.json({ error: "Invalid conversation archive batch" }, 400);
            throw error;
        }
    });
    app.get("/api/v1/overview", (c) => {
        const to = c.req.query("to") ?? new Date().toISOString();
        const from = c.req.query("from") ?? new Date(Date.now() - 30 * 86400000).toISOString();
        const args = { from, to };
        const totals = db
            .prepare(`SELECT COUNT(*) n, SUM(cost_usd) cost, SUM(MAX(input_tokens - cached_input_tokens, 0)) input, SUM(output_tokens) output,
                SUM(cache_read_tokens + cached_input_tokens) cache_read,
                SUM(cache_w5m_tokens + cache_w1h_tokens) cache_write
         FROM events WHERE ts BETWEEN @from AND @to`)
            .get(args);
        const byProjectDay = db
            .prepare(`${EV_CTE}
         SELECT substr(ev.ts,1,10) day, COALESCE(p.name,'Unassigned') project, SUM(ev.cost_usd) cost
         FROM ev LEFT JOIN projects p ON p.id = ev.pid
         WHERE ev.ts BETWEEN @from AND @to
         GROUP BY day, project ORDER BY day`)
            .all(args);
        const byHarness = db
            .prepare(`SELECT harness, SUM(cost_usd) cost, SUM(output_tokens) output_tokens, COUNT(DISTINCT session_id) sessions
         FROM events WHERE ts BETWEEN @from AND @to GROUP BY harness ORDER BY cost DESC`)
            .all(args);
        const byModel = db
            .prepare(`SELECT model, SUM(cost_usd) cost, SUM(input_tokens+cache_read_tokens+cache_w5m_tokens+cache_w1h_tokens) input_all,
                SUM(output_tokens) output_tokens
         FROM events WHERE ts BETWEEN @from AND @to GROUP BY model ORDER BY cost DESC LIMIT 20`)
            .all(args);
        const byProject = db
            .prepare(`${EV_CTE}
         SELECT COALESCE(p.name,'Unassigned') project, p.id project_id, SUM(ev.cost_usd) cost,
                COUNT(DISTINCT ev.session_id) sessions
         FROM ev LEFT JOIN projects p ON p.id = ev.pid
         WHERE ev.ts BETWEEN @from AND @to
         GROUP BY project ORDER BY cost DESC`)
            .all(args);
        return c.json({ from, to, totals, byProjectDay, byHarness, byModel, byProject });
    });
    mountLeadMetrics(app, db);
    app.get("/api/v1/projects", (c) => {
        const rows = db
            .prepare(`${EV_CTE}
         SELECT p.id, p.name, p.description, p.auto, p.archived, p.hidden, p.ignored, p.created_at, p.label_revision,
                COUNT(DISTINCT ev.session_id) sessions,
                COALESCE(SUM(ev.cost_usd),0) cost_total,
                COALESCE(SUM(CASE WHEN ev.ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days') THEN ev.cost_usd END),0) cost_7d,
                COALESCE(SUM(CASE WHEN ev.ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') THEN ev.cost_usd END),0) cost_30d,
                MAX(ev.ts) last_active
         FROM projects p LEFT JOIN ev ON ev.pid = p.id
         GROUP BY p.id ORDER BY cost_30d DESC`)
            .all();
        return c.json(rows);
    });
    app.get("/api/v1/projects/:id/breakdown", (c) => {
        const id = Number(c.req.param("id"));
        const args = { id };
        const q = (group: string, label: string) => db
            .prepare(`${EV_CTE}
           SELECT ${group} AS name, SUM(ev.cost_usd) cost, SUM(ev.output_tokens) output_tokens,
                  SUM(ev.input_tokens + ev.cache_read_tokens + ev.cache_w5m_tokens + ev.cache_w1h_tokens) input_all,
                  COUNT(DISTINCT ev.session_id) sessions
           FROM ev ${label === "machine" ? "JOIN machines m ON m.id = ev.machine_id" : ""}
           WHERE ev.pid = @id GROUP BY name ORDER BY cost DESC`)
            .all(args);
        const totals = db
            .prepare(`${EV_CTE}
         SELECT COALESCE(SUM(ev.cost_usd),0) cost, COALESCE(SUM(MAX(ev.input_tokens - ev.cached_input_tokens, 0)),0) input_tokens,
                COALESCE(SUM(ev.output_tokens),0) output_tokens,
                COALESCE(SUM(ev.cache_read_tokens + ev.cached_input_tokens),0) cache_read,
                COALESCE(SUM(ev.cache_w5m_tokens + ev.cache_w1h_tokens),0) cache_write,
                COUNT(DISTINCT ev.session_id) sessions
         FROM ev WHERE ev.pid = @id`)
            .get(args);
        const byDay = db
            .prepare(`${EV_CTE}
         SELECT substr(ev.ts,1,10) day, SUM(ev.cost_usd) cost FROM ev
         WHERE ev.pid = @id AND ev.ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-60 days')
         GROUP BY day ORDER BY day`)
            .all(args);
        return c.json({
            totals,
            byModel: q("ev.model", "model"),
            byHarness: q("ev.harness", "harness"),
            byMachine: q("m.name", "machine"),
            byDay,
        });
    });
    app.delete("/api/v1/sessions/:id/tags/:projectId", (c) => {
        const id = c.req.param("id");
        const projectId = Number(c.req.param("projectId"));
        const info = db.prepare("DELETE FROM session_tags WHERE session_id = ? AND project_id = ?").run(id, projectId);
        if (info.changes) {
            const s = db.prepare("SELECT title, first_prompt FROM sessions WHERE id=?").get(id) as {
                title: string | null;
                first_prompt: string | null;
            } | undefined;
            const evidence = (s?.title ?? s?.first_prompt ?? "").slice(0, 160);
            if (evidence)
                db.prepare("INSERT INTO classifier_feedback (session_id, project_id, kind, evidence) VALUES (?,?,'not',?)").run(id, projectId, evidence);
        }
        return info.changes ? c.json({ ok: true }) : c.json({ error: "tag not found" }, 404);
    });
    app.get("/api/v1/export/ontology", (c) => c.json(exportOntology(db)));
    app.get("/api/v1/export/events.csv", (c) => {
        const to = c.req.query("to") ?? new Date().toISOString();
        const from = c.req.query("from") ?? "1970-01-01";
        const rows = db
            .prepare(`${EV_CTE}
         SELECT ev.ts, ev.harness, m.name machine, ev.model, COALESCE(p.name,'Unassigned') project,
                s.title, MAX(ev.input_tokens - ev.cached_input_tokens, 0) input_tokens, ev.output_tokens,
                (ev.cache_read_tokens + ev.cached_input_tokens) cache_read,
                (ev.cache_w5m_tokens + ev.cache_w1h_tokens) cache_write, ev.cost_usd
         FROM ev
         JOIN machines m ON m.id = ev.machine_id
         LEFT JOIN sessions s ON s.id = ev.session_id
         LEFT JOIN projects p ON p.id = ev.pid
         WHERE ev.ts BETWEEN ? AND ? ORDER BY ev.ts`)
            .all(from, to) as Array<Record<string, unknown>>;
        const esc = (v: unknown) => {
            const s = v == null ? "" : String(v);
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const header = "ts,harness,machine,model,project,session_title,input_tokens,output_tokens,cache_read,cache_write,cost_usd";
        const csv = [header, ...rows.map((r) => Object.values(r).map(esc).join(","))].join("\n");
        return c.body(csv, 200, {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="earmark-events-${from.slice(0, 10)}-${to.slice(0, 10)}.csv"`,
        });
    });
    mountProjectLabels(app, db, { owner: dataOwner, authenticate: pushAuth,
        ownDevices: () => ownDevices(), systemSenders: () => systemSenders() });
    app.post("/api/v1/projects/:id/merge", async (c) => {
        const from = Number(c.req.param("id"));
        const { into } = await c.req.json();
        const projectId = db.prepare("SELECT id FROM projects WHERE id=?").pluck();
        const target = projectId.get(into);
        if (target === undefined || projectId.get(from) === undefined)
            return c.json({ error: "project not found" }, 404);
        if (from === target)
            return c.json({ error: "cannot merge a project into itself" }, 400);
        const tx = db.transaction(() => {
            db.prepare("UPDATE assignments SET project_id=? WHERE project_id=?").run(into, from);
            db.prepare("UPDATE OR IGNORE rules SET project_id=? WHERE project_id=?").run(into, from);
            db.prepare("DELETE FROM rules WHERE project_id=?").run(from);
            db.prepare("DELETE FROM projects WHERE id=?").run(from);
        });
        tx();
        return c.json({ ok: true });
    });
    app.get("/api/v1/sessions", (c) => {
        const q = c.req.query("q");
        const projectId = c.req.query("project_id");
        const harness = c.req.query("harness");
        const machineId = c.req.query("machine_id");
        const unassigned = c.req.query("unassigned") === "1";
        const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
        const offset = Number(c.req.query("offset") ?? 0);
        const where: string[] = [];
        const args: Record<string, unknown> = { limit, offset };
        if (q) {
            where.push(`(s.title LIKE @q OR s.cwd LIKE @q OR s.first_prompt LIKE @q OR s.git_remote LIKE @q OR s.session_uuid LIKE @q OR m.name LIKE @q
        OR EXISTS (SELECT 1 FROM ledger_agents la WHERE la.session_uuid=s.session_uuid AND la.machine=m.name AND (la.harness=s.harness OR la.harness IS NULL) AND (la.display_name LIKE @q OR la.handle LIKE @q)))`);
            args.q = `%${q}%`;
        }
        if (c.req.query("resumable") === "1")
            where.push(canReviveSql());
        if (projectId) {
            where.push("a.project_id = @project_id");
            args.project_id = Number(projectId);
        }
        if (harness) {
            where.push("s.harness = @harness");
            args.harness = harness;
        }
        if (machineId) {
            where.push("s.machine_id = @machine_id");
            args.machine_id = Number(machineId);
        }
        if (unassigned)
            where.push("a.session_id IS NULL");
        if (!projectId && c.req.query("include_hidden") !== "1")
            where.push("COALESCE(p.hidden, 0) = 0");
        const rows = db
            .prepare(`SELECT s.id, s.harness, s.cwd, s.git_remote, s.git_branch, s.title, s.first_prompt, ${canReviveSql()} can_revive, ${canForceReviveSql()} can_force_revive,
                (SELECT la.display_name FROM ledger_agents la WHERE la.session_uuid=s.session_uuid AND la.machine=m.name AND (la.harness=s.harness OR la.harness IS NULL) LIMIT 1) agent_name,
                s.started_at, s.last_at, s.model_main, s.session_uuid, s.tmux_target,
                m.name machine, m.info_json machine_info,
                p.id project_id, p.name project, a.source assign_source, a.confidence,
                COALESCE((SELECT SUM(cost_usd) FROM events e WHERE e.session_id = s.id),0) cost,
                COALESCE((SELECT SUM(output_tokens) FROM events e WHERE e.session_id = s.id),0) output_tokens,
                (SELECT json_group_array(json_object('project_id', t.project_id, 'project', pt.name,
                        'share', t.share, 'confidence', t.confidence))
                 FROM session_tags t JOIN projects pt ON pt.id = t.project_id
                 WHERE t.session_id = s.id) tags_json
         FROM sessions s
         JOIN machines m ON m.id = s.machine_id
         LEFT JOIN assignments a ON a.session_id = s.id
         LEFT JOIN projects p ON p.id = a.project_id
         ${where.length ? "WHERE " + where.join(" AND ") : ""}
         ORDER BY s.last_at DESC
         LIMIT @limit OFFSET @offset`)
            .all(args);
        return c.json(rows);
    });
    app.post("/api/v1/sessions/:id/assign", async (c) => {
        const id = c.req.param("id");
        const b = await c.req.json();
        const projectId = Number(b.project_id);
        if (!db.prepare("SELECT id FROM projects WHERE id=?").get(projectId))
            return c.json({ error: "project not found" }, 404);
        const s = db.prepare("SELECT id, cwd, git_remote, title, first_prompt FROM sessions WHERE id=?").get(id) as {
            id: string;
            cwd: string | null;
            git_remote: string | null;
            title: string | null;
            first_prompt: string | null;
        } | undefined;
        if (!s)
            return c.json({ error: "session not found" }, 404);
        const prev = db.prepare("SELECT project_id, source FROM assignments WHERE session_id=?").get(id) as {
            project_id: number;
            source: string;
        } | undefined;
        const evidence = (s.title ?? s.first_prompt ?? "").slice(0, 160);
        if (evidence) {
            const fb = db.prepare("INSERT INTO classifier_feedback (session_id, project_id, kind, evidence) VALUES (?,?,?,?)");
            fb.run(id, projectId, "assign", evidence);
            if (prev && prev.source === "llm" && prev.project_id !== projectId)
                fb.run(id, prev.project_id, "not", evidence);
            db.prepare("DELETE FROM classifier_feedback WHERE id NOT IN (SELECT id FROM classifier_feedback ORDER BY id DESC LIMIT 100)").run();
        }
        db.prepare(`INSERT INTO assignments (session_id, project_id, source, confidence) VALUES (?,?,'manual',1.0)
       ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id, source='manual',
         confidence=1.0, classified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(id, projectId);
        if (b.make_rule === "git_remote" && s.git_remote) {
            db.prepare(`INSERT INTO rules (kind, pattern, project_id, priority) VALUES ('git_remote', ?, ?, 5)
         ON CONFLICT(kind, pattern) DO UPDATE SET project_id=excluded.project_id, priority=5`).run(s.git_remote, projectId);
            ingestor.reapplyAllRules();
        }
        else if (b.make_rule === "cwd_prefix" && s.cwd) {
            db.prepare(`INSERT INTO rules (kind, pattern, project_id, priority) VALUES ('cwd_prefix', ?, ?, 5)
         ON CONFLICT(kind, pattern) DO UPDATE SET project_id=excluded.project_id, priority=5`).run(s.cwd, projectId);
            ingestor.reapplyAllRules();
        }
        return c.json({ ok: true });
    });
    app.post("/api/v1/classify/run", async (c) => {
        const report = await classifyUnassigned(db, cfg);
        return c.json(report);
    });
    app.post("/api/v1/classify/audit", async (c) => {
        const b = await c.req.json().catch(() => ({}));
        const report = await auditRuleAssigned(db, cfg, {
            projectId: b.project_id ? Number(b.project_id) : undefined,
            limit: b.limit ? Math.min(Number(b.limit), 100) : undefined,
        });
        return c.json(report);
    });
    app.post("/api/v1/sessions/:id/summary", async (c) => {
        const id = c.req.param("id");
        const row = db
            .prepare(`SELECT s.id, s.title, s.cwd, s.prompts_json, s.first_prompt, s.summary, s.summary_at, s.last_at, p.name project
         FROM sessions s LEFT JOIN assignments a ON a.session_id = s.id LEFT JOIN projects p ON p.id = a.project_id
         WHERE s.id = ?`)
            .get(id) as Record<string, any> | undefined;
        if (!row)
            return c.json({ error: "session not found" }, 404);
        if (row.summary && c.req.query("regenerate") !== "1" && row.summary_at >= (row.last_at ?? "")) {
            return c.json({ summary: row.summary, summary_at: row.summary_at, cached: true });
        }
        if (!may("summary", cfg))
            return c.json({ error: "Session summaries are off; choose a summary service and credential in outbound settings." }, 400);
        const prompts = row.prompts_json ? JSON.parse(row.prompts_json) : [];
        if (!prompts.length && !row.first_prompt)
            return c.json({ error: "no prompt timeline for this session" }, 400);
        const model = cfg.classifier.provider === "openrouter" ? "google/gemini-3.1-flash-lite" : "claude-haiku-4-5";
        const llm = makeLlm(cfg, model, db, { use: "summary" });
        try {
            const text = await llm("You summarize an AI coding session's trajectory from its user prompts (assistant replies are not available). " +
                "Write 2-4 plain sentences: what the user set out to do, how the work evolved, and — from the most recent prompts — where it appears to stand now. No preamble, no markdown.", JSON.stringify({
                title: row.title,
                project: row.project,
                cwd: row.cwd,
                prompts: prompts.length ? prompts.map((p: any) => ({ at: p.ts?.slice(11, 16), text: p.text })) : [{ text: row.first_prompt }],
            }));
            const summary = text.trim().slice(0, 2000);
            db.prepare("UPDATE sessions SET summary = ?, summary_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(summary, id);
            return c.json({ summary, cached: false });
        }
        catch (e) {
            return c.json({ error: `summary failed: ${e instanceof Error ? e.message : e}` }, 502);
        }
    });
    app.get("/api/v1/sessions/:id/peek", (c) => {
        const row = db.prepare("SELECT harness, tail_json, prompts_json, last_at FROM sessions WHERE id = ?").get(c.req.param("id")) as {
            harness: string;
            tail_json: string | null;
            prompts_json: string | null;
            last_at: string | null;
        } | undefined;
        if (!row)
            return c.json({ error: "session not found" }, 404);
        try {
            if (row.tail_json) {
                const tail = JSON.parse(row.tail_json);
                return c.json({ source: "tail", last_at: row.last_at, items: row.harness === "codex" ? codexHelperTail(tail) : tail });
            }
            const prompts = row.prompts_json ? (JSON.parse(row.prompts_json) as Array<{
                ts: string;
                text: string;
            }>) : [];
            return c.json({
                source: "prompts",
                last_at: row.last_at,
                items: prompts.map((p) => ({ ts: p.ts, role: "user", text: p.text })),
            });
        }
        catch {
            return c.json({ source: "prompts", last_at: row.last_at, items: [] });
        }
    });
    app.get("/api/v1/loops", (c) => c.json(db
        .prepare(`SELECT lo.*, l.status launch_status, l.tmux_target launch_tmux, l.error launch_error
           FROM loops lo LEFT JOIN launches l ON l.id = lo.last_launch_id ORDER BY lo.id`)
        .all()));
    app.get("/api/v1/todos", (c) => {
        const rows = db
            .prepare(`SELECT t.*, p.name project, g.title group_title,
                l.status launch_status, l.tmux_target launch_tmux, l.machine launch_machine
         FROM todos t JOIN projects p ON p.id = t.project_id
         LEFT JOIN todo_groups g ON g.id = t.group_id
         LEFT JOIN launches l ON l.id = t.launch_id
         ORDER BY t.status = 'done', t.project_id, t.group_id NULLS LAST, t.id`)
            .all();
        const cwds = db
            .prepare(`SELECT a.project_id pid, s.cwd FROM sessions s JOIN assignments a ON a.session_id = s.id
         WHERE s.cwd IS NOT NULL AND a.project_id IS NOT NULL
         GROUP BY a.project_id HAVING MAX(s.last_at)`)
            .all();
        return c.json({ todos: rows, project_cwds: Object.fromEntries((cwds as any[]).map((r) => [r.pid, r.cwd])) });
    });
    const retiredWorkflow = (c: Context) => c.json({
        error: "Todos and Loops have been retired. Saved data remains available for export.",
        code: "workflow_retired",
        export_url: "/api/v1/export/workflows.json",
    }, 410);
    app.on("POST", ["/api/v1/todos", "/api/v1/todos/group", "/api/v1/todos/dispatch", "/api/v1/loops", "/api/v1/loops/:id/run"], retiredWorkflow);
    app.on(["PATCH", "DELETE"], ["/api/v1/todos/:id", "/api/v1/loops/:id"], retiredWorkflow);
    app.get("/api/v1/export/workflows.json", c => {
        const data = db.transaction(() => ({
            format: "earmark-retired-workflows-v1",
            exported_at: new Date().toISOString(),
            loops: db.prepare("SELECT * FROM loops ORDER BY id").all(),
            todos: db.prepare("SELECT * FROM todos ORDER BY id").all(),
            todo_groups: db.prepare("SELECT * FROM todo_groups ORDER BY id").all(),
        }))();
        c.header("Cache-Control", "private, no-store");
        c.header("Content-Disposition", 'attachment; filename="earmark-retired-workflows.json"');
        return c.json(data);
    });
    app.get("/api/v1/sessions/:id/prompts", (c) => {
        const row = db.prepare("SELECT prompts_json FROM sessions WHERE id = ?").get(c.req.param("id")) as {
            prompts_json: string | null;
        } | undefined;
        if (!row)
            return c.json({ error: "session not found" }, 404);
        try {
            return c.json(row.prompts_json ? JSON.parse(row.prompts_json) : []);
        }
        catch {
            return c.json([]);
        }
    });
    app.get("/api/v1/sessions/:id/conversation", c => {
        c.header("Cache-Control", "private, no-store");
        if (!cookieUser(c, db) && !basicUser(c, db) && (usersExist(db) || !cfg.hub.password))
            return c.json({ error: "Operator authentication required" }, 401);
        const row = db.prepare("SELECT s.machine_id,s.session_uuid,s.harness,m.name machine FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.id=?")
            .get(c.req.param("id")) as {
            machine_id: number;
            session_uuid: string;
            harness: string;
            machine: string;
        } | undefined;
        if (!row)
            return c.json({ error: "session not found" }, 404);
        if (!["codex", "claude-code"].includes(row.harness) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.session_uuid))
            return c.json({ schemaVersion: 1, authority: "archive_only", supported: false, messages: [] });
        const limit = c.req.query("limit") === undefined ? 20 : Number(c.req.query("limit"));
        const before = c.req.query("before") === undefined ? undefined : Number(c.req.query("before"));
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || before !== undefined && (!Number.isSafeInteger(before) || before < 1))
            return c.json({ error: "Use limit 1–100 and a positive before sequence" }, 400);
        const access = archiveTextAccess(db, { machineId: row.machine_id, machine: row.machine, harness: row.harness, sessionUuid: row.session_uuid });
        const askForRefresh = (reason: Parameters<typeof requestConversationRefresh>[3]) => requestConversationRefresh(db, row.machine, `${row.harness}:${row.session_uuid}`, reason);
        if (!access.allowed) {
            if (access.refreshable)
                askForRefresh(access.reason);
            return c.json({ schemaVersion: 1, authority: "archive_only", selected_text_only: true,
                coverage: { complete: false, reason: "Source coverage is not established by an archive page" },
                attachments: "native_source_references", messages: [], next_before: null,
                withheld: { reason: access.reason, refreshable: access.refreshable, detail: access.detail } });
        }
        const page = readConversationMessages(db, row.machine_id, row.session_uuid, { limit, before });
        const messages = page.filter(message => access.covers(message));
        if (messages.length !== page.length)
            askForRefresh("path_evidence_legacy");
        return c.json({ schemaVersion: 1, authority: "archive_only", selected_text_only: true,
            coverage: { complete: false, reason: "Source coverage is not established by an archive page" },
            attachments: "native_source_references", messages, next_before: page.at(-1)?.sequence ?? null,
            ...(messages.length === page.length ? {} : { withheld: { reason: "path_evidence_legacy" as const, refreshable: true,
                    rows: page.length - messages.length,
                    detail: "Some rows on this page were captured from a source this device has not re-established; they stay withheld until it does." } }) });
    });
    app.get("/api/v1/rules", (c) => c.json(db
        .prepare(`SELECT r.id, r.kind, r.pattern, r.priority, r.project_id, r.machine_id, m.name machine, p.name project
           FROM rules r JOIN projects p ON p.id = r.project_id LEFT JOIN machines m ON m.id = r.machine_id
           ORDER BY r.priority, r.kind, r.pattern`)
        .all()));
    app.post("/api/v1/rules", async (c) => {
        const b = await c.req.json();
        if (b.kind !== "git_remote" && b.kind !== "cwd_prefix")
            return c.json({ error: "kind must be git_remote|cwd_prefix" }, 400);
        const pattern = String(b.pattern ?? "").trim();
        if (!pattern)
            return c.json({ error: "pattern required" }, 400);
        if (!db.prepare("SELECT id FROM projects WHERE id=?").get(Number(b.project_id)))
            return c.json({ error: "project not found" }, 404);
        let machineId: number | null = null;
        if (b.machine_id != null) {
            if (!db.prepare("SELECT id FROM machines WHERE id=?").get(Number(b.machine_id)))
                return c.json({ error: "machine not found" }, 404);
            machineId = Number(b.machine_id);
        }
        const priority = Number.isInteger(b.priority) && b.priority >= 1 && b.priority <= 99 ? b.priority : 5;
        db.prepare(`INSERT INTO rules (kind, pattern, project_id, priority, machine_id) VALUES (?,?,?,?,?)
       ON CONFLICT(kind, pattern) DO UPDATE SET project_id=excluded.project_id, priority=excluded.priority, machine_id=excluded.machine_id`).run(b.kind, pattern, Number(b.project_id), priority, machineId);
        ingestor.reapplyAllRules();
        return c.json({ ok: true });
    });
    app.delete("/api/v1/rules/:id", (c) => {
        const info = db.prepare("DELETE FROM rules WHERE id=?").run(Number(c.req.param("id")));
        if (info.changes)
            ingestor.reapplyAllRules();
        return info.changes ? c.json({ ok: true }) : c.json({ error: "rule not found" }, 404);
    });
    app.get("/api/v1/pricing", (c) => c.json(db.prepare("SELECT * FROM pricing ORDER BY model").all()));
    app.patch("/api/v1/pricing", async (c) => {
        const b = await c.req.json();
        if (!b?.model || typeof b.model !== "string")
            return c.json({ error: "model required" }, 400);
        db.prepare(`INSERT INTO pricing (model, input_per_mtok, output_per_mtok, cache_read_per_mtok,
        cache_w5m_per_mtok, cache_w1h_per_mtok, cached_input_per_mtok, estimated)
       VALUES (@model,@input,@output,@cache_read,@cache_w5m,@cache_w1h,@cached_input,@estimated)
       ON CONFLICT(model) DO UPDATE SET input_per_mtok=@input, output_per_mtok=@output,
         cache_read_per_mtok=@cache_read, cache_w5m_per_mtok=@cache_w5m, cache_w1h_per_mtok=@cache_w1h,
         cached_input_per_mtok=@cached_input, estimated=@estimated`).run({
            model: b.model,
            input: Number(b.input_per_mtok ?? 0),
            output: Number(b.output_per_mtok ?? 0),
            cache_read: b.cache_read_per_mtok == null ? null : Number(b.cache_read_per_mtok),
            cache_w5m: b.cache_w5m_per_mtok == null ? null : Number(b.cache_w5m_per_mtok),
            cache_w1h: b.cache_w1h_per_mtok == null ? null : Number(b.cache_w1h_per_mtok),
            cached_input: b.cached_input_per_mtok == null ? null : Number(b.cached_input_per_mtok),
            estimated: b.estimated ? 1 : 0,
        });
        const repriced = ingestor.reprice();
        return c.json({ ok: true, repriced });
    });
    app.get("/api/v1/pricing/unmatched", (c) => {
        const rows = db
            .prepare(`SELECT model, COUNT(*) n, SUM(output_tokens) output_tokens FROM events
         WHERE cost_usd = 0 AND cost_src = 'imputed' GROUP BY model ORDER BY n DESC`)
            .all();
        return c.json(rows);
    });
    app.get("/api/v1/machines", (c) => {
        const rows = db
            .prepare(`SELECT m.id, m.name, m.info_json, m.agent_version, m.created_at, m.last_seen, (m.token_hash IS NOT NULL) has_token,
          (SELECT COUNT(*) FROM sessions s WHERE s.machine_id = m.id) sessions,
          (SELECT COALESCE(SUM(cost_usd),0) FROM events e WHERE e.machine_id = m.id) cost_total
         FROM machines m ORDER BY m.last_seen DESC`)
            .all();
        return c.json(rows);
    });
    app.post("/api/v1/machines", async (c) => {
        const b = await c.req.json();
        if (typeof b?.name === "string" && canonicalMachine(db, b.name) !== b.name.toLowerCase())
            return c.json({ error: "That name is an existing device alias. Use its canonical identity." }, 409);
        if (!b?.name || typeof b.name !== "string")
            return c.json({ error: "name required" }, 400);
        const token = randomBytes(24).toString("hex");
        db.prepare(`INSERT INTO machines (name, token_hash) VALUES (?,?)
       ON CONFLICT(name) DO UPDATE SET token_hash=excluded.token_hash`).run(b.name, sha256(token));
        return c.json({ name: b.name, token, note: "Shown once — store it in the agent's config." });
    });
    app.get("/api/v1/status", (c) => {
        const g = (sql: string) => (db.prepare(sql).get() as Record<string, number>) ?? {};
        const harnessState = (db.prepare("SELECT k, v FROM meta WHERE k LIKE 'harness_state:%'").all() as Array<{
            k: string;
            v: string;
        }>)
            .map((r) => {
            const machineId = Number(r.k.split(":")[1]);
            const m = db.prepare("SELECT name FROM machines WHERE id=?").get(machineId) as {
                name: string;
            } | undefined;
            return { machine: m?.name ?? String(machineId), ...JSON.parse(r.v) };
        })
            .filter((h) => currentHarnessWindow(h, Date.now()));
        return c.json({
            events: g("SELECT COUNT(*) n FROM events").n,
            sessions: g("SELECT COUNT(*) n FROM sessions").n,
            projects: g("SELECT COUNT(*) n FROM projects").n,
            unassigned: g("SELECT COUNT(*) n FROM sessions s LEFT JOIN assignments a ON a.session_id = s.id WHERE a.session_id IS NULL").n,
            lastEvent: (db.prepare("SELECT MAX(ts) t FROM events").get() as {
                t: string | null;
            }).t,
            classifier: { enabled: may("classifier", cfg), model: cfg.classifier.model },
            harnessState,
            version: VERSION,
            machineName: cfg.machineName,
        });
    });
    app.get("/api/v1/ignored-folders", (c) => c.json(ignoredFolders(db)));
    app.post("/api/v1/ignored-folders", async (c) => {
        const b = await c.req.json();
        try {
            return c.json(addIgnoredFolder(db, String(b.machine || ""), b.path, cfg.machineName));
        }
        catch (e) {
            return c.json({ error: (e as Error).message }, 400);
        }
    });
    app.delete("/api/v1/ignored-folders/:id", (c) => {
        const row = db.prepare("SELECT machine,path FROM ignored_folders WHERE id=?").get(Number(c.req.param("id"))) as {
            machine: string;
            path: string;
        } | undefined;
        if (row && incognitoPath(row.path) && db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? LIMIT 1").get(row.machine))
            return c.json({ error: "This exclusion protects incognito chats and cannot be removed." }, 409);
        db.prepare("DELETE FROM ignored_folders WHERE id=?").run(Number(c.req.param("id")));
        return c.json({ ok: true });
    });
    app.get("/api/v1/config", (c) => {
        c.header("Cache-Control", "no-store");
        return c.json({
            machineName: cfg.machineName,
            classifier: {
                enabled: cfg.classifier.enabled,
                provider: cfg.classifier.provider,
                model: cfg.classifier.model,
                minConfidence: cfg.classifier.minConfidence,
                allowLlm: cfg.classifier.allowLlm,
                apiKeySet: cfg.classifier.provider === "anthropic"
                    ? !!(inlineClassifierKey(cfg, "anthropic") || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
                    : cfg.classifier.provider === "openrouter" && !!(inlineClassifierKey(cfg, "openrouter") || process.env.OPENROUTER_API_KEY),
            },
            sources: cfg.sources,
            launch: { claudeModel: cfg.launch?.claudeModel ?? null, codexModel: cfg.launch?.codexModel ?? null },
            hub: { port: cfg.hub.port, tailscale: cfg.hub.tailscale, passwordSet: !!cfg.hub.password, publicOrigin: publicBrowserOrigin(cfg.hub.publicOrigin), extraOrigins: allowedBrowserOrigins(cfg.hub).slice(1), trustLoopbackProxy: cfg.hub.trustLoopbackProxy === true },
            browserCsrfToken: ownerBrowserSession(c, db) && verifiedBrowserOrigin(c, browserOriginPolicy()) ? browserCsrf(ownerBrowserSession(c, db)!) : null,
        });
    });
    app.patch("/api/v1/config", async (c) => {
        const b = await c.req.json();
        const originPatch = b?.hub && typeof b.hub === "object" && ["publicOrigin", "extraOrigins", "trustLoopbackProxy"].some(k => Object.hasOwn(b.hub, k));
        let nextOrigin = cfg.hub.publicOrigin ?? null, nextExtras = cfg.hub.extraOrigins ?? [], nextProxy = cfg.hub.trustLoopbackProxy === true;
        if (originPatch) {
            const principal = ownerBrowserSession(c, db), origin = verifiedBrowserOrigin(c, browserOriginPolicy());
            if (!principal || !origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
                return c.json({ error: "Origin settings require the signed-in same-origin dashboard and CSRF token." }, 403);
            if (Object.hasOwn(b.hub, "publicOrigin")) {
                if (b.hub.publicOrigin !== null && !publicBrowserOrigin(b.hub.publicOrigin))
                    return c.json({ error: "publicOrigin must be an exact HTTPS origin without credentials, path, query or fragment, or null." }, 400);
                nextOrigin = b.hub.publicOrigin;
            }
            if (Object.hasOwn(b.hub, "extraOrigins")) {
                const extras = b.hub.extraOrigins === null ? [] : extraBrowserOrigins(b.hub.extraOrigins);
                if (!extras)
                    return c.json({ error: `extraOrigins must be a list of at most ${MAX_EXTRA_ORIGINS} distinct exact HTTPS origins, or null.` }, 400);
                nextExtras = extras;
            }
            if (Object.hasOwn(b.hub, "trustLoopbackProxy")) {
                if (typeof b.hub.trustLoopbackProxy !== "boolean")
                    return c.json({ error: "trustLoopbackProxy must be boolean." }, 400);
                nextProxy = b.hub.trustLoopbackProxy;
            }
            if (nextProxy && !publicBrowserOrigin(nextOrigin))
                return c.json({ error: "Configure publicOrigin before trusting the loopback proxy." }, 400);
            if (nextExtras.length && !publicBrowserOrigin(nextOrigin))
                return c.json({ error: "Configure publicOrigin before adding extraOrigins." }, 400);
            if (nextExtras.includes(nextOrigin!))
                return c.json({ error: "extraOrigins must not repeat publicOrigin." }, 400);
        }
        const ln = b?.launch;
        const nextLaunch: {
            claudeModel?: string | null;
            codexModel?: string | null;
        } = {};
        if (ln && typeof ln === "object") {
            for (const k of ["claudeModel", "codexModel"] as const) {
                if (k in ln) {
                    const v = typeof ln[k] === "string" && ln[k].trim() ? ln[k].trim() : null;
                    if (v && !MODEL_SLUG.test(v))
                        return c.json({ error: `invalid ${k}` }, 400);
                    nextLaunch[k] = v;
                }
            }
        }
        let notice: string | null = null;
        const cl = b?.classifier;
        if (cl && typeof cl === "object") {
            const provider = cl.provider === "anthropic" || cl.provider === "openrouter" ? cl.provider : cfg.classifier.provider;
            const replacement = typeof cl.apiKey === "string" && cl.apiKey.trim() ? cl.apiKey.trim() : null;
            if (provider !== cfg.classifier.provider && !replacement) {
                if (cfg.classifier.apiKey)
                    notice = "The previous provider's inline key was removed from use. Save a key for the selected provider before making model requests.";
                cfg.classifier.apiKey = null;
            }
            if (typeof cl.enabled === "boolean")
                cfg.classifier.enabled = cl.enabled;
            if (typeof cl.allowLlm === "boolean")
                cfg.classifier.allowLlm = cl.allowLlm;
            if (cl.provider === "anthropic" || cl.provider === "openrouter")
                cfg.classifier.provider = cl.provider;
            if (typeof cl.model === "string" && cl.model.trim())
                cfg.classifier.model = cl.model.trim();
            if (typeof cl.minConfidence === "number" && cl.minConfidence >= 0 && cl.minConfidence <= 1)
                cfg.classifier.minConfidence = cl.minConfidence;
            if (typeof cl.apiKey === "string" && cl.apiKey.trim())
                cfg.classifier.apiKey = cl.apiKey.trim();
        }
        const hb = b?.hub;
        if (hb && typeof hb === "object" && "password" in hb) {
            cfg.hub.password = typeof hb.password === "string" && hb.password ? hb.password : null;
        }
        if (ln && typeof ln === "object") {
            cfg.launch ??= {};
            Object.assign(cfg.launch, nextLaunch);
        }
        const src = b?.sources;
        if (src && typeof src === "object") {
            for (const k of ["claudeCode", "codex", "opencode", "openclaw"] as const) {
                if (typeof src[k] === "boolean")
                    cfg.sources[k] = src[k];
            }
        }
        if (originPatch) {
            cfg.hub.publicOrigin = nextOrigin;
            cfg.hub.extraOrigins = nextExtras;
            cfg.hub.trustLoopbackProxy = nextProxy;
        }
        (options.saveConfig ?? saveConfig)(cfg);
        return c.json({ ok: true, ...(notice ? { notice } : {}) });
    });
    const credentialVault = options.providerVault ?? providerVault(db, { store: shared() });
    const callRecorder = new CallRecorder(db, { dir: path.join(EARMARK_DIR, "call-recordings"),
        config: () => callRecordingConfig(cfg.calls?.recording), log: m => console.log(m) });
    options.sttLocal?.useRecorder((lease, e) => callRecorder.hubEvent(lease, e));
    useClassifierVault(credentialVault);
    mountSettings(app, db, { originPolicy: browserOriginPolicy, machine: () => cfg.machineName, guidanceDevices: ownDevices,
        legacyInlineKey: () => !!inlineClassifierKey(cfg, "openrouter"),
        providerVault: credentialVault, doctorConfig: () => residentDoctorConfig(cfg.residentDoctor),
        ...(options.credentialRoot === undefined ? {} : { credentialRoot: options.credentialRoot }) });
    mountWikiAutoformat(app, db, { originPolicy: browserOriginPolicy,
        allowed: () => may("wiki-format", cfg),
        key: () => resolveOpenRouterKey(cfg, { vault: openRouterKeySource(credentialVault), ...(options.credentialRoot === undefined ? {} : { root: options.credentialRoot }) }),
        keyAvailable: () => {
            const vault = openRouterKeySource(credentialVault);
            return credentialStatus("openrouter", { legacyInlineKey: !!inlineClassifierKey(cfg, "openrouter"), ...(options.credentialRoot === undefined ? {} : { root: options.credentialRoot }),
                vault: { saved: vault.saved, usable: vault.usable } }).effective_available;
        },
        classifier: () => ({ provider: cfg.classifier?.provider, model: cfg.classifier?.model }),
        config: () => (cfg as {
            wikiAutoformat?: AutoformatConfig;
        }).wikiAutoformat,
        ...(options.wikiAutoformat ?? {}) });
    app.post("/api/v1/backup", async (c) => {
        const dest = await backupNow(db);
        return c.json({ ok: true, dest });
    });
    mountAttachedDevices(app, db, { originPolicy: browserOriginPolicy });
    mountAccountRegistry(app, db, { originPolicy: browserOriginPolicy });
    const forYouWiki = new KnowledgeStore(options.knowledgePath ?? KNOWLEDGE_PATH);
    mountForYou(app, db, { originPolicy: browserOriginPolicy, sha256, ownDevices, systemSenders, features: () => cfg.forYou ?? {}, knowledge: () => forYouWiki,
        notify: residentOwnerNotifier(db, cfg.machineName), storagePath: path.join(EARMARK_DIR, "resident"),
        secrets: () => forYouSecrets });
    mountAgentPins(app, db, { originPolicy: browserOriginPolicy });
    mountOwnerChatReads(app, db, { originPolicy: browserOriginPolicy });
    mountShortcuts(app, db, { originPolicy: browserOriginPolicy, sha256, ownDevices });
    mountShortcutPreviews(app, db, { sha256, ownDevices, allowed: () => may("web-preview", cfg) });
    mountAgentNudge(app, db, { originPolicy: browserOriginPolicy });
    mountOwnerWakes(app, db);
    const launchRouting: (() => RoutingDeps | null) | null = Object.hasOwn(options, "launchRouting") ? options.launchRouting ?? null
        : () => {
            if (!subscriptionRegistry)
                return null;
            let statuses: ReturnType<typeof deviceStatuses> | undefined;
            const current = () => statuses ??= deviceStatuses(db, Date.now(), DEFAULT_POLICY, subscriptionRegistry);
            return { availability: lane => sharedAvailabilityForTarget(current(), lane), binding: lane => routingBinding(current(), lane),
                name: () => suggestAgentName(takenAgentNames(db)) };
        };
    configureOwnerDictation(db, { config: () => (cfg as {
            dictationCleanup?: unknown;
        }).dictationCleanup }, (db, id, explicit) => { queueAutomaticMessageWakes(db, id, explicit ? true : undefined); });
    mountLedger(app, db, {
    ...(options.performance ? { perf: (line: string) => console.error(line) } : {}),
    directoryMemoMs: DIRECTORY_MEMO_MS,
    inventoryConfig: () => cfg,
    postingReminders: () => cfg.deviceJobs?.postingReminders,
    subscriptionRegistry,
    subscriptionAlerts: cfg.subscriptionAlerts,
    swarmWorkers: () => swarmWorkerMachines(cfg.swarm),
    guideCore: () => (cfg as {
        guideCore?: unknown;
    }).guideCore === true,
    contextCompact: () => contextCompactConfig((cfg as {
        contextCompact?: unknown;
    }).contextCompact),
    stuckPromptAlertText: () => cfg.stuckPrompts?.alertText,
    secondPass: () => cfg.secondPass,
    guidanceDevices: ownDevices,
    systemSenders,
    guestOwnerContacts: () => cfg.hub.guestOwnerContacts ?? [],
    guestPinnedContacts: () => cfg.hub.guestPinnedContacts ?? [],
    originPolicy: browserOriginPolicy,
    ...(launchRouting ? { routing: { originPolicy: browserOriginPolicy, deps: launchRouting } } : {}),
    resident: { machine: cfg.machineName, storagePath: path.join(EARMARK_DIR, "resident"), browserOriginPolicy,
        guestPinnedContacts: () => cfg.hub.guestPinnedContacts ?? [],
        dictationCleanup: () => (cfg as {
            dictationCleanup?: unknown;
        }).dictationCleanup,
        internalSystemSenders: () => [fleetCheckinConfig(cfg.fleetCheckin).sender].filter((sender): sender is string => !!sender),
        callAudio: { fallbackAllowed: () => may("speech-fallback", cfg), provider: elevenCallAudioProvider({ fetch: outboundFetch("speech", cfg) }),
            config: () => callAudioConfigFromSettings(cfg.audio),
            keySource: () => callAudioKeySource(credentialVault),
            local: { provider: wholeTrimmedProvider(localCallAudioProvider(() => localVoiceConfig(cfg.audio?.local), outboundFetch("speech-local", cfg))), config: () => localVoiceConfig(cfg.audio?.local) },
            log: m => console.log(m), recorder: callRecorder },
        speechFallbackAllowed: () => may("speech-fallback", cfg), transcriptionFallbackAllowed: () => may("transcription-fallback", cfg),
        speechCatalogAllowed: () => may("voice-catalog", cfg), speechCatalogFetch: outboundFetch("voice-catalog", cfg), speechFetch: outboundFetch("speech", cfg), dictationFetch: outboundFetch("transcription", cfg),
        callRecorder,
        meetings: { config: () => meetingsConfig(cfg.meetings), dir: path.join(EARMARK_DIR, "meetings"),
            wiki: new KnowledgeStore(options.knowledgePath ?? KNOWLEDGE_PATH), log: m => console.log(m) },
        dictate: { config: () => dictateConfig(cfg.dictate), log: m => console.log(m),
            cleaner: clipCleaner(currentDictationCleaner, () => dictationCleanupConfig((cfg as {
                dictationCleanup?: unknown;
            }).dictationCleanup)) },
        sttLocal: options.sttLocal,
        callResponder: createCallResponder(db, { config: () => cfg.calls?.responder, storagePath: path.join(EARMARK_DIR, "resident"),
            wiki: new KnowledgeStore(options.knowledgePath ?? KNOWLEDGE_PATH), event: (call, e) => callRecorder.hubEvent(call, e), machine: cfg.machineName,
            client: async () => {
                if (!may("call-responder", cfg))
                    return null;
                const { key, source } = await resolveOpenRouterKey(cfg, { vault: openRouterKeySource(credentialVault) });
                return key ? openRouterClient(key, outboundFetch("call-responder", cfg, globalThis.fetch, { service: "openrouter", source: source! })) : null;
            },
            log: m => console.log(m),
            alert: (title, body) => {
                try {
                    postUpdate(db, { handle: "call-responder", machine: cfg.machineName, session_uuid: null }, { title, body, category: "ops", urgent: false, source: "Fast call responder", source_url: null });
                }
                catch (e) {
                    console.log("call responder: cap alert not posted");
                }
            } }) },
    knowledgePath: options.knowledgePath ?? KNOWLEDGE_PATH, checkKnowledgeOnStart: options.checkKnowledgeOnStart,
    password: () => cfg.hub.password,
    isUser: (c: any) => !!(cookieUser(c, db) || basicUser(c, db)) || (!usersExist(db) && !cfg.hub.password),
    launchDefaults: () => cfg.launch ?? {}
});
    mountStats(app, db, {
        ownDevices,
        internalReader: c => {
            const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s*/i, "");
            const machine = resolveBearer(db, token).kind === "machine"
                ? db.prepare("SELECT name FROM machines WHERE token_hash=?").get(sha256(token)) as {
                    name: string;
                } | undefined : undefined;
            return resolveTrustedInternalActor(db, { ok: !!machine, machine: machine?.name ?? null }, ownDevices(), { from: c.req.query("from"), session: c.req.query("session") }, systemSenders());
        },
    });
    const vitalsStream = sharedSse(() => {
        const unassigned = (db.prepare("SELECT COUNT(*) n FROM sessions s LEFT JOIN assignments a ON a.session_id = s.id WHERE a.session_id IS NULL").get() as {
            n: number;
        }).n;
        const fleet = db.prepare("SELECT name, last_seen, agent_version FROM machines WHERE token_hash IS NOT NULL").all() as {
            name: string;
            last_seen: string | null;
            agent_version: string | null;
        }[];
        let attention = unassigned > 0 ? 1 : 0;
        for (const m of fleet) {
            if (!m.last_seen || Date.now() - new Date(m.last_seen).getTime() > 3600000)
                attention++;
            else if (!sameBuild(m.agent_version, VERSION))
                attention++;
        }
        return {
            lastEvent: (db.prepare("SELECT MAX(ts) t FROM events").get() as {
                t: string | null;
            }).t,
            active: (db.prepare("SELECT COUNT(*) n FROM sessions WHERE last_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')").get() as {
                n: number;
            }).n,
            burnHour: (db.prepare("SELECT COALESCE(SUM(cost_usd),0) c FROM events WHERE ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')").get() as {
                c: number;
            }).c,
            spendToday: (db.prepare("SELECT COALESCE(SUM(cost_usd),0) c FROM events WHERE ts >= date('now')||'T00:00:00'").get() as {
                c: number;
            }).c,
            unassigned,
            attention,
            capacity: liveCapacity(db, ownDevices(), fleet),
            lastMessageId: (db.prepare("SELECT COALESCE(MAX(id),0) i FROM ledger_messages").get() as {
                i: number;
            }).i,
            deviceRevision: (db.prepare("SELECT COALESCE(MAX(id),0) + COALESCE(SUM(revision),0) + COUNT(*) k FROM attached_devices").get() as {
                k: number;
            }).k,
            runtimeRevision: runtimeRevision(db),
            updatesRevision: updatesRevision(db),
        };
    });
    app.get("/api/v1/stream", (c) => {
        return c.body(vitalsStream(), 200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
        });
    });
    const distDir = options.webDist ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "web", "dist");
    const MIME: Record<string, string> = {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
        ".woff2": "font/woff2",
        ".jpg": "image/jpeg",
        ".webmanifest": "application/manifest+json",
    };
    app.use("/assets/*", compress());
    app.get("*", (c) => {
        if (c.req.path.startsWith("/api/"))
            return c.json({ error: "API route not found" }, 404);
        const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
        const file = path.join(distDir, path.normalize(reqPath).replace(/^(\.\.[/\\])+/, ""));
        if (!file.startsWith(distDir))
            return c.text("bad path", 400);
        const exists = fs.existsSync(file) && fs.statSync(file).isFile();
        if (!exists && c.req.path.startsWith("/assets/"))
            return c.text("Asset not found", 404, { "cache-control": "no-store" });
        const target = exists ? file : path.join(distDir, "index.html");
        if (!fs.existsSync(target))
            return c.text("UI not built — run: pnpm --dir web build", 404);
        const ext = path.extname(target);
        const immutable = c.req.path.startsWith("/assets/") && /-[\w-]{8,}\.(js|css|woff2|svg|png)$/.test(path.basename(target));
        return c.body(fs.readFileSync(target), 200, {
            "content-type": MIME[ext] ?? "application/octet-stream",
            "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        });
    });
    return app;
}
