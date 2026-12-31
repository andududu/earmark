#!/usr/bin/env node
import { secureHubOrigin } from "./hub-transport.js";
import { expireOwnerRuns } from "./owner-runs.js";
import { runSelfWakePass } from "./self-wakes.js";
import { recordSetupCheckout } from "./snapshot-setup-checkout.js";
import { deliverExpiredHolds } from "./presend-check.js";
import { runLooseEndsPass } from "./loose-ends.js";
import { configuredHubPerformance } from "./hub-performance.js";
import { agentApprovalPolicy, approvalPolicyLines } from "./launch-policy.js";
import { startStatsPrewarm } from "./stats.js";
import { scheduleMessageSearchBackfill } from "./message-search-index.js";
import { residentTickWork } from "./resident-performance.js";
import { LocalSttProxy, localSttConfig } from "./call-stt-local.js";
import { setDictationCleaner } from "./owner-dictation.js";
import { createDictationCleaner, createHttpCleaner, registeredNames } from "./dictation-runner.js";
import { watchAgentAsks } from "./call-ask-agent.js";
import { CallRecorder, callRecordingConfig, startCallRecordingMaintenance } from "./call-recorder.js";
import { meetingsConfig } from "./meetings.js";
import { meetingAppPath, runMeetingPass } from "./meeting-device.js";
import { MeetingLiveStreams } from "./meeting-live-stream.js";
import { dictateConfig } from "./dictate.js";
import { DICTATE_BUILD_LABEL, DICTATE_LABEL, dictateAppPath, dictateBuildAgent, dictateBuildExitPath, dictateBuildLogPath, dictateBuildPlistPath, dictateLaunchAgent, dictateLogPath, dictatePlistPath, dictateSignMode } from "./dictate-device.js";
import { TerminalHub } from "./terminal-hub.js";
import { startTerminalDevice } from "./terminal-device.js";
import { createAdaptorServer } from "@hono/node-server";
import { drainHub, GUEST_SOCKET, HUB_SOCKET, installHubSockets, listenHub, takeSystemdSockets, trackIntervals, trackServer } from "./hub-listen.js";
import { installationArgumentError } from "./install-arguments.js";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { outlastProxyIdle } from "./http-keepalive.js";
import { backupNow, exportOntology, scheduleBackups } from "./backup.js";
import { auditRuleAssigned, classifyUnassigned } from "./classify/engine.js";
import { composeDigest, postDigest } from "./digest.js";
import { CONFIG_PATH, DB_PATH, EARMARK_DIR, KNOWLEDGE_PATH, loadConfig, savePendingOutboundChoices } from "./config.js";
import { createPrivateFile, tightenPrivateData } from "./private-data.js";
import { KnowledgeError, KnowledgeStore } from "./knowledge.js";
import { knowledgeUpkeepStore, previousDay, runDailyUpkeep } from "./wiki-upkeep.js";
import { Collector, runCollection } from "./collector.js";
import { openDb } from "./db.js";
import { initializeAuth, usersExist } from "./auth.js";
import { accountExistsOnDisk } from "./account-presence.js";
import { firstAccountHub } from "./first-account.js";
import { Ingestor } from "./ingest.js";
import { runStrayPass, strayLocks } from "./stray-panes.js";
import { FAST_SCAN_MS, fastWatchOptions, runFastWatchPass, runStuckPromptPass, STUCK_PASS_MS } from "./stuck-prompts.js";
import { sweepIncognito } from "./incognito.js";
import { runKillPass, runLaunchPass } from "./launch.js";
import { runSessionExportPass } from "./session-copy.js";
import { runFileTransferPass } from "./file-transfer.js";
import { runRuntimePass, runRequestedWakePass } from "./runtime.js";
import { runContextCompactPass } from "./context-compact.js";
import { staleDraftMinutes } from "./stale-drafts.js";
import { configureTranscriptRoots } from "./tmux-runtime.js";
import { checkLaunchOutcomes, runAutonomyTick, standingAccessJobs } from "./autonomy-runtime.js";
import { deliverStandingAccess } from "./autonomy-standing.js";
import { fleetCheckinConfig, runFleetCheckinPassAsync } from "./fleet-checkin.js";
import { secondPassConfig, secondPassLogger, secondPassPass } from "./second-pass.js";
import { ownerMapReader } from "./owner-map.js";
import { runIdleLeadPass } from "./idle-leads.js";
import { hubPushVault, recoverPushDeliveries, runPushFanout, runPushSendPass } from "./push.js";
import { noteUnregisteredLaunches, observeLaunchChildren } from "./launch-parents.js";
import { applyLaunchPins } from "./agent-pins.js";
import { carryJobHandles } from "./job-handle-carry.js";
import { forwardJobRunMail } from "./job-run-mail.js";
import { residentOwnerNotifier } from "./resident-notifications.js";
import { defaultEnv as observerEnvFor } from "./subscription-observer.js";
import { defaultLoginFiles } from "./login-facts.js";
import { subscriptionWatchdogConfig, openRouterDiagnose, scheduleSubscriptionWatchdog } from "./subscription-watchdog.js";
import { doctorKeySource } from "./provider-credential-vault.js";
import { residentDoctorConfig, scheduleResidentDoctor } from "./resident-doctor.js";
import { runServicePass } from "./services.js";
import { runShortcutPreviewPass } from "./shortcut-preview-device.js";
import { runDeviceTaskPass } from "./device-runner.js";
import { capacityReporter } from "./device-capacity.js";
import { runDeviceCoordinatorTick } from "./device-api.js";
import { runSubscriptionPass, type LaneEpochs } from "./subscription-observer.js";
import { laneEpochsFor } from "./subscription-usage-api.js";
import { accountRegistry } from "./account-registry.js";
import { runDelegationReminderPass } from "./delegation-reminders.js";
import { handoverSummarizer } from "./model-handover.js";
import { runModelSwitchPass } from "./model-switch.js";
import { forYouReminderConfig, runForYouReminderPass } from "./for-you-reminders.js";

import { deliverInBackground, makeHttpSink } from "./net.js";
import { configureToolDiscovery } from "./bin.js";
import { startProxy } from "./proxy.js";
import { may, outboundFetch, credentialEnvironment, credentialChoice } from "./outbound.js";
import { createApp, sha256 } from "./server.js";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { scheduleDeployWatch } from "./deploy-watch.js";
import { runOwnerMailWatchPass } from "./owner-mail-watch.js";
import { VERSION } from "./version.js";
import { COPY_TIMEOUT } from "./copy-archive.js";
import { TelegramClient, telegramTransport } from "./resident-telegram.js";
import { ResidentBridge } from "./resident-bridge.js";
import { VaultStore } from "./vault.js";
import { hostVaultKeyProvider, VaultKeyError } from "./vault-key-provider.js";
import { Logins, loginVault } from "./vault-logins.js";
import { cliActor, runImport, VaultImporter, FORMATS, type DuplicateChoice, type ImportFormat } from "./vault-import.js";
import { runResidentRuntimePass } from "./resident-runtime.js";
import { driveResidentMove, residentFallbackConfig } from "./resident-move.js";
import { residentWatchdogTick } from "./watchdog-tick.js";
import { startSpawnRelay } from "./spawn-relay.js";
import { archiveStaleUpdates, expireRoutineUpdates } from "./for-you-updates.js";
import { observedLoop, observeNativeReceipts } from "./resident-reliability.js";
import { closeEndedCallTurns } from "./resident-speech-relay.js";
import { controllerSentinel } from "./resident-guard-sentinel.js";
import { independentGuardNotification } from "./resident-alert-sender.js";
import { daemonKeepAlive } from "./resident-daemon-policy.js";
import { retryingTailnetListener } from "./tailnet-listener.js";
import { swarmWorkerMachines } from "./launch-parents.js";
import { vaultAgentMachines } from "./vault-logins.js";
import { createPublicGuestApp, publicGuestListener } from "./public-guest.js";
import { attachGuestAccessLog } from "./guest-access-log.js";
import { findBin } from "./bin.js";
import { HEARTBEAT_MS, startSelfHeartbeat } from "./machine-liveness.js";
import { reconcilePlacedChildren } from "./managed-rooms.js";
import { runCoordinatorPass } from "./autonomy-coordinator.js";
import { AutonomyStore } from "./autonomy-store.js";
import { recordSetupStart, recordSetupPoll } from "./setup-runtime.js";
const [, , cmd = "help", ...rest] = process.argv;
let recordedCheckout: string | null = null;
async function main() {
    const installationError = installationArgumentError(cmd, rest);
    if (installationError)
        fail(installationError);
    if (cmd === "start")
        tightenPrivateData(EARMARK_DIR);
    const cfg = loadConfig();
    if (cfg.role === "hub" && cfg.deployWatch?.enabled === true)
        fail("Deployment watching is unavailable in this source snapshot; disable deployWatch in this separate installation.");
    if (cfg.role === "agent" && cmd !== "doctor") {
        try {
            cfg.hub.url = secureHubOrigin(cfg.hub.url);
        }
        catch (error) {
            fail((error as Error).message);
        }
    }
    if (cmd === "ask") {
        const q = rest.join(" ").trim();
        if (!q || q.length > 300)
            fail('usage: earmark ask "your question" (up to 300 characters)');
        if (!cfg.hub.token)
            fail("ask needs this machine's Earmark token");
        const base = cfg.role === "agent" ? cfg.hub.url : `http://127.0.0.1:${cfg.hub.port}`;
        try {
            const url = new URL("/api/v1/ledger/knowledge/ask", base);
            url.search = new URLSearchParams({ q, format: "text" }).toString();
            const response = await fetch(url, { headers: { authorization: "Bearer " + cfg.hub.token },
                redirect: "error", signal: AbortSignal.timeout(130000) });
            if (!response.ok)
                fail(response.status === 400 ? "include a topic without credentials" : "ask failed (HTTP " + response.status + ")");
            console.log(await response.text());
        }
        catch {
            fail("could not reach the Earmark hub for this lookup");
        }
        return;
    }
    configureToolDiscovery(cfg);
    configureTranscriptRoots(cfg.transcriptRoots);
    const marker = path.join(EARMARK_DIR, "repo-path");
    try {
        recordedCheckout = fs.readFileSync(marker, "utf8").trim() || null;
    }
    catch { }
    const setupRecorded = recordSetupCheckout(EARMARK_DIR, path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), cfg.hub.port, process.env.EARMARK_SETUP_RUN, cmd);
    
    if (cmd === "token" && ["list", "revoke"].includes(rest[0])) {
        if (rest[0] === "list" && rest.length === 1) {
            if (cfg.role !== "hub")
                fail("Run token list on the hub.");
            const { listMachineAccess } = await import("./machine-access.js");
            const db = openDb();
            try {
                console.log(JSON.stringify(listMachineAccess(db), null, 2));
            }
            finally {
                db.close();
            }
            return;
        }
        if (rest[0] === "revoke" && rest[1] && rest.length === 2) {
            if (cfg.role !== "hub" || !cfg.hub.token)
                fail("Run token revoke on the enrolled hub.");
            try {
                const response = await fetch(`http://127.0.0.1:${cfg.hub.port}/api/v1/ledger/machine-access/revoke`, {
                    method: "POST", headers: { authorization: `Bearer ${cfg.hub.token}`, "content-type": "application/json" },
                    body: JSON.stringify({ name: rest[1] }), redirect: "error", signal: AbortSignal.timeout(10000),
                });
                const result = await response.json() as {
                    revoked?: boolean;
                    error?: string;
                };
                if (!response.ok)
                    fail(result.error ?? "Revocation was refused.");
                console.log(result.revoked ? "Machine access revoked. Its connections were ended and queued work refused." : "That machine has no active credential.");
            }
            catch {
                fail("Could not reach the local hub. Start the hub, then run token revoke again.");
            }
            return;
        }
        fail("usage: earmark token list | revoke <machine-name>");
    }
    switch (cmd) {
        case "setup": {
            const { setup } = await import("./setup.js");
            try {
                await setup(rest, cfg);
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "home-share": {
            if (rest.length !== 1 || rest[0] !== "refresh")
                fail("usage: earmark home-share refresh");
            const { refreshHomeShare } = await import("./home-share.js");
            try {
                console.log(JSON.stringify(await refreshHomeShare(cfg)));
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "restart-guard": {
            const { restartGuard, OVERRIDE_ENV } = await import("./restart-guard.js");
            const i = rest.indexOf("--override-reason");
            const r = restartGuard(i >= 0 ? rest[i + 1] : process.env[OVERRIDE_ENV]);
            for (const line of r.lines)
                (r.code ? console.error : console.log)(line);
            process.exit(r.code);
        }
        case "launch-drain": {
            const seconds = rest[0] === "--timeout" && /^\d+$/.test(rest[1] ?? "") ? Number(rest[1]) : 120;
            const { drainLaunches } = await import("./device-runner.js");
            const { DeviceTaskJournal } = await import("./device-task-journal.js");
            const still = await drainLaunches(undefined, { waitMs: seconds * 1000 });
            console.log(still.length ? `launches still starting after ${seconds}s: ${still.join(", ")}; restarting anyway (recovery reports them)` : "no launch is starting");
            const jobMinutes = Math.min(180, Math.max(0, Number(cfg.updateQuiet?.maxWaitMinutes ?? 10) || 10));
            const journal = new DeviceTaskJournal();
            const started = journal.inFlight();
            if (started.length)
                console.log(`[update] deferred: device job running (task ${started.join(", ")}), waiting up to ${jobMinutes} min`);
            const runs = await drainLaunches(() => journal.inFlight(), { waitMs: jobMinutes * 60000, pollMs: 5000 });
            if (started.length)
                console.log(runs.length ? `device job runs still going after ${jobMinutes} min: ${runs.join(", ")}; restarting anyway (the next daemon reports them as interrupted)` : "no device job run is going");
            break;
        }
        case "new": {
            const { newTerminal } = await import("./terminal-cli.js");
            try {
                await newTerminal(rest, cfg);
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "attach": {
            const { attachTerminal } = await import("./terminal-cli.js");
            try {
                attachTerminal(rest);
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "start": {
            const approval = agentApprovalPolicy(CONFIG_PATH, { initialize: true });
            for (const line of approvalPolicyLines(approval))
                console.log("earmark: " + line);
            cfg.stuckPrompts = { ...cfg.stuckPrompts, destructiveNo: approval.destructiveNo };
            const agent = rest.includes("--agent") || cfg.role === "agent";
            if (agent) {
                try {
                    cfg.hub.url = secureHubOrigin(cfg.hub.url);
                }
                catch (error) {
                    fail((error as Error).message);
                }
                cfg.role = "agent";
                savePendingOutboundChoices(cfg);
                if (!cfg.hub.token)
                    fail(`agent mode needs hub.token in ${CONFIG_PATH} (mint one on the hub: earmark token new <name> --hub https://<hub-host>)`);
                const db = openDb();
                try {
                    const { recordWorkerStart } = await import("./worker-build.js");
                    recordWorkerStart(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), path.join(EARMARK_DIR, "updates"), VERSION);
                }
                catch {
                    console.warn("earmark: could not record the running worker build; updates cannot skip installation");
                }
                const sink = makeHttpSink(cfg.hub.url, cfg.hub.token);
                console.log(`earmark agent → ${cfg.hub.url} (machine: ${cfg.machineName})`);
                setInterval(() => void sink.flush(), 30000);
                const heartbeat = () => void deliverInBackground(sink, { machineName: cfg.machineName, agentVersion: VERSION, events: [], sessions: [] }, "heartbeat");
                heartbeat();
                startTerminalDevice(cfg.hub.url, cfg.hub.token);
                setInterval(heartbeat, HEARTBEAT_MS);
                setInterval(() => void runLaunchPass(cfg.hub.url, cfg.hub.token!), 10000);
                setInterval(() => void runSessionExportPass(cfg.hub.url, cfg.hub.token!), 10000);
                setInterval(() => void runFileTransferPass(cfg.hub.url, cfg.hub.token!), 10000);
                setInterval(() => void runKillPass(cfg.hub.url, cfg.hub.token!), 10000);
                setInterval(() => void runStuckPromptPass(cfg.hub.url, cfg.hub.token!, { autoDismiss: cfg.stuckPrompts?.autoDismiss === true }), STUCK_PASS_MS);
                const fast = fastWatchOptions(cfg.stuckPrompts, strayLocks(cfg));
                if (fast)
                    setInterval(() => void runFastWatchPass(cfg.hub.url, cfg.hub.token!, fast), FAST_SCAN_MS);
                if (process.platform === "darwin" && meetingsConfig(cfg.meetings).enabled) {
                    const live = new MeetingLiveStreams({ hubUrl: cfg.hub.url, token: cfg.hub.token!, log: m => console.log(m) });
                    setInterval(() => void runMeetingPass(cfg.hub.url, cfg.hub.token!, { log: m => console.log(m), live }), 10000);
                }
                setInterval(() => void runStrayPass(cfg.hub.url, cfg.hub.token!, { locks: strayLocks(cfg) }), 120000);
                if (process.platform === "darwin") {
                    const { watchNotifications } = await import("./mac-notification.js");
                    watchNotifications(cfg.hub.url, cfg.hub.token!);
                    
                    
                    
                }
                setInterval(() => void runRuntimePass(cfg.hub.url, cfg.hub.token!, { allowUnregisteredWakes: cfg.wakes?.allowUnregistered === true, staleDraftMinutes: staleDraftMinutes(cfg.staleDrafts) }), 60000);
                setInterval(() => void runRequestedWakePass(cfg.hub.url, cfg.hub.token!, { allowUnregisteredWakes: cfg.wakes?.allowUnregistered === true, staleDraftMinutes: staleDraftMinutes(cfg.staleDrafts), locks: strayLocks(cfg) }), 10000);
                setInterval(() => void runContextCompactPass(cfg.hub.url, cfg.hub.token!, { locks: strayLocks(cfg) }), 120000);
                void runRuntimePass(cfg.hub.url, cfg.hub.token!, { allowUnregisteredWakes: cfg.wakes?.allowUnregistered === true, staleDraftMinutes: staleDraftMinutes(cfg.staleDrafts) });
                setInterval(() => void runServicePass(cfg.hub.url, cfg.hub.token!, () => may("service-probe", cfg)), 30000);
                if (process.platform === "darwin")
                    setInterval(() => void runShortcutPreviewPass(cfg.hub.url, cfg.hub.token!, () => may("web-preview", cfg)), 60000);
                const capacity = capacityReporter();
                setInterval(() => void runDeviceTaskPass(cfg, cfg.hub.url, cfg.hub.token!, { capacity }), 10000);
                void runDeviceTaskPass(cfg, cfg.hub.url, cfg.hub.token!, { capacity });
                
                const observerEnv = observerEnvFor({
    antigravityUsage: cfg.subscriptionUsage?.antigravity === true,
    claudeStatus: cfg.subscriptionUsage?.claudeStatus === true, codexStatus: cfg.subscriptionUsage?.codexStatus === true,
    loginFiles: cfg.subscriptionLoginFacts === true ? defaultLoginFiles() : null
}, { skipCodexTails: cfg.sources.files !== undefined });
                setInterval(() => void runSubscriptionPass(cfg.hub.url, cfg.hub.token!, observerEnv), 600000);
                void runSubscriptionPass(cfg.hub.url, cfg.hub.token!, observerEnv);
                const { runAccountSlotPass } = await import("./account-slots.js");
                const slotPass = () => void runAccountSlotPass(cfg.hub.url, cfg.hub.token!, { codexIdentity: cfg.subscriptionLoginFacts === true });
                setInterval(slotPass, 600000);
                slotPass();
                
                await runCollection(() => new Collector(db, cfg, sink), 15000);
                break;
            }
            const inherited = takeSystemdSockets();
            if (!cfg.hub.token)
                await new KnowledgeStore(KNOWLEDGE_PATH).initializeForNewHub(DB_PATH);
            const db = openDb();
            let telegramEnabled = false;
            try {
                telegramEnabled = !!db.prepare("SELECT 1 FROM resident_profile WHERE enabled=1 AND telegram_enabled=1 LIMIT 1").get();
            }
            catch { }
            savePendingOutboundChoices(cfg, { telegramEnabled });
            initializeAuth(db);
            const hasAccount = usersExist(db);
            let effectiveHub: typeof cfg.hub;
            try {
                effectiveHub = firstAccountHub(cfg.hub, hasAccount, inherited);
            }
            catch (error) {
                db.close();
                throw error;
            }
            if (!hasAccount)
                console.log("earmark first account setup: loopback only. Create the account locally, then restart to use your configured listeners.");
            const intervals = trackIntervals();
            const hubPerformance = configuredHubPerformance(cfg.hubPerformance);
            if (process.platform === "linux" && (cfg as {
                spawnRelay?: unknown;
            }).spawnRelay !== false)
                startSpawnRelay();
            const ingestor = new Ingestor(db);
            const repriced = ingestor.repriceForRevision();
            if (repriced !== null)
                console.log(`pricing revision: repriced ${repriced} events`);
            startSelfHeartbeat(ingestor, cfg.machineName, VERSION);
            scheduleDeployWatch(db, { enabled: cfg.deployWatch?.enabled,
                cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") });
            const collector = new Collector(db, cfg, async (b) => {
                ingestor.ingest(b);
            });
            const terminals = new TerminalHub(db);
            const sttLocal = new LocalSttProxy(db, () => may("transcription-local", cfg) ? localSttConfig(cfg.audio?.stt?.local) : null, { fetch: outboundFetch("transcription-local", cfg), log: m => console.log(m) });
            setDictationCleaner(createDictationCleaner({
                client: config => createHttpCleaner(config, { fetch: outboundFetch("dictation-cleanup", cfg) }),
                cleanerConfig: () => (cfg as {
                    dictationCleanup?: {
                        cleaner?: unknown;
                    };
                }).dictationCleanup?.cleaner,
                protectedNames: registeredNames(db),
                log: m => console.log(m),
            }));
            const app = createApp(db, cfg, ingestor, { terminals, sttLocal, performance: hubPerformance, checkKnowledgeOnStart: true, localSetupOnly: !hasAccount, setupManaged: !!process.env.EARMARK_SETUP_RUN });
            const stopStatsPrewarm = startStatsPrewarm(db);
            const server = createAdaptorServer({ fetch: app.fetch }) as import("node:http").Server;
            const tracked = [trackServer(server)];
            const hubListen = listenHub(server, { name: HUB_SOCKET, host: effectiveHub.host, port: effectiveHub.port, fds: inherited }, () => {
                recordSetupStart(process.env.EARMARK_SETUP_RUN, effectiveHub.port);
                console.log(`earmark hub: http://${effectiveHub.host}:${effectiveHub.port}  (db: ${DB_PATH}${hubListen === "systemd" ? ", socket held by systemd" : ""})`);
            });
            terminals.attach(server as import("node:http").Server);
            sttLocal.attach(server as import("node:http").Server);
            if ("requestTimeout" in server)
                server.requestTimeout = COPY_TIMEOUT;
            outlastProxyIdle(server as import("node:http").Server);
            if (may("tailnet-listener", { hub: effectiveHub }) && effectiveHub.host !== "0.0.0.0") {
                const ensureTailnet = retryingTailnetListener({
                    boundHost: effectiveHub.host,
                    discoverIp: tailscaleIp,
                    bind: tsIp => {
                        const tailnetServer = createAdaptorServer({ fetch: app.fetch }) as import("node:http").Server;
                        tailnetServer.listen(cfg.hub.port, tsIp, () => {
                            console.log(`earmark hub (tailnet): http://${tsIp}:${cfg.hub.port}`);
                        });
                        tracked.push(trackServer(tailnetServer));
                        terminals.attach(tailnetServer as import("node:http").Server);
                        sttLocal.attach(tailnetServer as import("node:http").Server);
                        if ("requestTimeout" in tailnetServer)
                            tailnetServer.requestTimeout = COPY_TIMEOUT;
                        outlastProxyIdle(tailnetServer as import("node:http").Server);
                        return tailnetServer as import("node:http").Server;
                    },
                    onError: (ip, error) => console.error(`earmark: tailscale listener retry (${ip ?? "discovery"}):`, error instanceof Error ? error.message : error),
                });
                void ensureTailnet();
                setInterval(() => void ensureTailnet(), 10000).unref();
            }
            const publicGuest = publicGuestListener(effectiveHub.publicGuest, effectiveHub.port);
            if (effectiveHub.publicGuest && !publicGuest)
                console.error("earmark: hub.publicGuest ignored (needs an integer port 1024-65535 other than the hub port)");
            if (publicGuest) {
                const guestServer = createAdaptorServer({ fetch: createPublicGuestApp(db, publicGuest.url, () => cfg.hub.guestPinnedContacts ?? [], () => [...new Set([cfg.machineName, ...swarmWorkerMachines(cfg.swarm), ...vaultAgentMachines(cfg.vaultLogins)])], () => cfg.hub.guestOwnerContacts ?? []).fetch }) as import("node:http").Server;
                attachGuestAccessLog(guestServer);
                tracked.push(trackServer(guestServer));
                listenHub(guestServer, { name: GUEST_SOCKET, host: "127.0.0.1", port: publicGuest.port, fds: inherited }, () => {
                    console.log(`earmark public guest listener: http://127.0.0.1:${publicGuest.port} (guest tokens only${publicGuest.url ? `, public URL ${publicGuest.url}` : ""})`);
                });
                (guestServer as import("node:http").Server).on("error", (error) => console.error("earmark: public guest listener failed:", error instanceof Error ? error.message : error));
                if ("requestTimeout" in guestServer)
                    guestServer.requestTimeout = 30000;
                outlastProxyIdle(guestServer as import("node:http").Server);
            }
            const classifierTick = async () => {
                try {
                    const r = await classifyUnassigned(db, cfg);
                    if (r.considered > 0)
                        console.log(`earmark classify: ${r.assigned}/${r.considered} assigned, ${r.created} projects created`);
                }
                catch (e) {
                    console.error("earmark classify error:", e instanceof Error ? e.message : e);
                }
            };
            setTimeout(classifierTick, 60000);
            setInterval(classifierTick, 600000);
            const updatesTick = observedLoop(db, "updates", async () => { expireRoutineUpdates(db); archiveStaleUpdates(db); });
            setInterval(updatesTick, 60000);
            void updatesTick();
            const secondPassLog = secondPassLogger(), ownerMap = ownerMapReader(new KnowledgeStore(KNOWLEDGE_PATH));
            const secondPassTick = observedLoop(db, "second_pass", async () => {
                const config = secondPassConfig(cfg.secondPass);
                secondPassLog(secondPassPass(db, config, Date.now(), config.enabled ? await ownerMap() : []));
                deliverExpiredHolds(db);
            });
            setInterval(secondPassTick, 30000);
            scheduleMessageSearchBackfill(db, { performance: hubPerformance });
            const startLocalDevice = async () => {
                const selfUrl = `http://127.0.0.1:${cfg.hub.port}`;
                new ResidentBridge(db, { clientFactory: token => new TelegramClient({ token, fetchImpl: outboundFetch("telegram", cfg, telegramTransport()) }), machine: cfg.machineName, storagePath: path.join(EARMARK_DIR, "resident"),
                    controllerCheck: controllerSentinel({ directory: path.join(EARMARK_DIR, "resident-health-guard"), hub: selfUrl, token: cfg.hub.token!,
                        independent: payload => independentGuardNotification(db, cfg.machineName, cfg.hub.token!, payload, undefined, cfg),
                        channel: () => (db.prepare("SELECT telegram_enabled FROM resident_profile WHERE id='resident'").get() as {
                            telegram_enabled: number;
                        })?.telegram_enabled ? "telegram" : "earmark" }) }).start();
                const residentOptions = { machine: cfg.machineName, hubUrl: selfUrl, token: cfg.hub.token!,
                    agentScript: path.join(path.dirname(fileURLToPath(import.meta.url)), "resident-agent.js") };
                const residentTick = observedLoop(db, "native", () => residentTickWork(() => observeNativeReceipts(db), () => runResidentRuntimePass(db, residentOptions), hubPerformance));
                setInterval(residentTick, 2000);
                residentTick();
                const residentFallback = residentFallbackConfig((cfg as {
                    residentFallback?: unknown;
                }).residentFallback);
                const moveTick = observedLoop(db, "move", async () => { driveResidentMove(db, { machine: cfg.machineName, agentScript: residentOptions.agentScript, fallback: residentFallback }); });
                setInterval(moveTick, 5000);
                const watchdogTick = observedLoop(db, "watchdog", () => residentWatchdogTick(db, { ...residentOptions,
                    ...(hubPerformance ? { perf: (line: string) => console.error(line) } : {}) }));
                setInterval(watchdogTick, 5000);
                watchdogTick();
                startTerminalDevice(selfUrl, cfg.hub.token!);
                const launchTick = () => runLaunchPass(selfUrl, cfg.hub.token!, {
                    onPoll: () => recordSetupPoll(process.env.EARMARK_SETUP_RUN, cfg.hub.port),
                });
                setInterval(() => void launchTick(), 10000);
                void launchTick();
                setInterval(() => void runSessionExportPass(selfUrl, cfg.hub.token!), 10000);
                setInterval(() => void runKillPass(selfUrl, cfg.hub.token!), 10000);
                setInterval(() => void runStuckPromptPass(selfUrl, cfg.hub.token!, { autoDismiss: cfg.stuckPrompts?.autoDismiss === true }), STUCK_PASS_MS);
                const fast = fastWatchOptions(cfg.stuckPrompts, strayLocks(cfg));
                if (fast)
                    setInterval(() => void runFastWatchPass(selfUrl, cfg.hub.token!, fast), FAST_SCAN_MS);
                setInterval(() => void runStrayPass(selfUrl, cfg.hub.token!, { locks: strayLocks(cfg) }), 120000);
                setInterval(() => void runRuntimePass(selfUrl, cfg.hub.token!, { allowUnregisteredWakes: cfg.wakes?.allowUnregistered === true, staleDraftMinutes: staleDraftMinutes(cfg.staleDrafts) }), 60000);
                setInterval(() => void runRequestedWakePass(selfUrl, cfg.hub.token!, { allowUnregisteredWakes: cfg.wakes?.allowUnregistered === true, staleDraftMinutes: staleDraftMinutes(cfg.staleDrafts), locks: strayLocks(cfg) }), 10000);
                setInterval(() => void runContextCompactPass(selfUrl, cfg.hub.token!, { locks: strayLocks(cfg) }), 120000);
                void runRuntimePass(selfUrl, cfg.hub.token!, { allowUnregisteredWakes: cfg.wakes?.allowUnregistered === true, staleDraftMinutes: staleDraftMinutes(cfg.staleDrafts) });
                setInterval(() => void runServicePass(selfUrl, cfg.hub.token!, () => may("service-probe", cfg)), 30000);
                const capacity = capacityReporter();
                setInterval(() => void runDeviceTaskPass(cfg, selfUrl, cfg.hub.token!, { capacity }), 10000);
                const stallNotifier = residentOwnerNotifier(db, cfg.machineName);
                const residentDoctor = residentDoctorConfig(cfg.residentDoctor);
                const subscriptionWatchdog = subscriptionWatchdogConfig(cfg.subscriptionWatchdog);
                if (subscriptionWatchdog.enabled) {
                    const notify = residentOwnerNotifier(db, cfg.machineName);
                    const diagnose = openRouterDiagnose({ keySource: () => credentialChoice("openrouter-doctor", cfg) === "environment" ? null : doctorKeySource(db), db, monthlyUsd: residentDoctor.monthlyUsd, fetchImpl: outboundFetch("watchdog", cfg), env: credentialEnvironment("openrouter-doctor", cfg) });
                    scheduleSubscriptionWatchdog(db, { config: subscriptionWatchdog, notify, diagnose });
                }
                if (residentDoctor.enabled)
                    scheduleResidentDoctor(db, { config: residentDoctor, notify: residentOwnerNotifier(db, cfg.machineName), keySource: () => credentialChoice("openrouter-doctor", cfg) === "environment" ? null : doctorKeySource(db), fetchImpl: outboundFetch("doctor", cfg), env: credentialEnvironment("openrouter-doctor", cfg) });
                const autonomyTick = observedLoop(db, "autonomy", async () => {
                    try {
                        const wiki = new KnowledgeStore(KNOWLEDGE_PATH);
                        await checkLaunchOutcomes(db, { pageExists: page => wiki.read(page).then(() => true, error => {
                                if (error instanceof KnowledgeError && error.status === 404)
                                    return false;
                                throw error;
                            }) });
                    }
                    catch (error) {
                        console.error(`autonomy: launch outcome check failed: ${(error as Error).message}`);
                    }
                    try {
                        await deliverStandingAccess(db, new AutonomyStore(db), { now: Date.now(), localMachine: cfg.machineName, jobs: standingAccessJobs(db) });
                    }
                    catch (error) {
                        console.error(`autonomy: standing delivery failed: ${(error as Error).message}`);
                    }
                    runAutonomyTick(db, { executor: cfg.machineName, standingRoot: EARMARK_DIR, ownerNotification: stallNotifier });
                });
                setInterval(autonomyTick, 10000);
                const fleetCheckin = fleetCheckinConfig(cfg.fleetCheckin);
                if (fleetCheckin.enabled) {
                    const notify = residentOwnerNotifier(db, cfg.machineName);
                    setInterval(observedLoop(db, "checkin", async () => {
                        await runFleetCheckinPassAsync(db, { config: fleetCheckin, hubMachine: cfg.machineName, notify,
                            ...(hubPerformance ? { perf: (line: string) => console.error(line) } : {}) });
                        if (fleetCheckin.idleLeads.enabled)
                            try {
                                const wiki = new KnowledgeStore(KNOWLEDGE_PATH);
                                await runIdleLeadPass(db, { config: fleetCheckin.idleLeads, sender: fleetCheckin.sender,
                                    backlogPage: handle => wiki.agentBacklog(handle) });
                            }
                            catch (error) {
                                console.error(`idle-leads: pass failed: ${(error as Error).message.slice(0, 200)}`);
                            }
                    }), 60000);
                }
                const reminderTick = observedLoop(db, "delegation", async () => { runDelegationReminderPass(db); });
                setInterval(reminderTick, 60000);
                const switchDevices = () => [...new Set([cfg.machineName, ...swarmWorkerMachines(cfg.swarm), ...vaultAgentMachines(cfg.vaultLogins)])];
                setInterval(observedLoop(db, "model-switch", async () => { runModelSwitchPass(db, { ownDevices: switchDevices, summarize: handoverSummarizer(db, cfg) }); }), 10000);
                const forYouReminders = forYouReminderConfig(cfg.forYouReminders);
                if (forYouReminders.mode !== "off")
                    setInterval(observedLoop(db, "for-you-reminders", async () => {
                        const pass = runForYouReminderPass(db, { config: forYouReminders });
                        if (pass.reminded.length)
                            console.error(`for-you-reminders: ${pass.mode} ${pass.reminded.length} card(s): ${pass.reminded.map(r => `#${r.questionId}/${r.turn}`).join(" ")}`);
                    }), 60000);
                
                
                const pushSubject = cfg.push?.subject ?? cfg.hub.publicOrigin ?? null;
                if (cfg.push?.enabled && pushSubject) {
                    recoverPushDeliveries(db);
                    const digestSenders = [fleetCheckin.sender].filter((s): s is string => typeof s === "string" && !!s);
                    setInterval(observedLoop(db, "push", async () => {
                        runPushFanout(db, { config: cfg.push, digestSenders });
                        const vault = hubPushVault();
                        if (vault)
                            await runPushSendPass(db, { vault, subject: pushSubject, fetch: outboundFetch("push", cfg) });
                    }), 3000);
                }
                else if (cfg.push?.enabled)
                    console.error("push: enabled but no push.subject or hub.publicOrigin; not sending");
                const ownRegistry = accountRegistry(db);
                const ownEpochs = () => {
                    const out: LaneEpochs = {};
                    for (const lane of laneEpochsFor(ownRegistry, cfg.machineName))
                        if (lane.epoch !== null && lane.epoch >= 1)
                            out[lane.provider] = lane.epoch;
                    return out;
                };
                
                const observerEnv = observerEnvFor({
    antigravityUsage: cfg.subscriptionUsage?.antigravity === true,
    claudeStatus: cfg.subscriptionUsage?.claudeStatus === true, codexStatus: cfg.subscriptionUsage?.codexStatus === true,
    loginFiles: cfg.subscriptionLoginFacts === true ? defaultLoginFiles() : null
}, { skipCodexTails: cfg.sources.files !== undefined });
                setInterval(() => void runSubscriptionPass(selfUrl, cfg.hub.token!, observerEnv, ownEpochs), 600000);
                void runSubscriptionPass(selfUrl, cfg.hub.token!, observerEnv, ownEpochs);
                const { runAccountSlotPass } = await import("./account-slots.js");
                const slotPass = () => void runAccountSlotPass(selfUrl, cfg.hub.token!, { codexIdentity: cfg.subscriptionLoginFacts === true });
                setInterval(slotPass, 600000);
                slotPass();
                
            };
            if (cfg.hub.token)
                await startLocalDevice();
            else if (process.env.EARMARK_SETUP_RUN) {
                const enrollmentWatch = setInterval(() => {
                    const enrolled = loadConfig();
                    if (!enrolled.hub.token)
                        return;
                    clearInterval(enrollmentWatch);
                    cfg.hub.token = enrolled.hub.token;
                    void startLocalDevice().catch(error => console.error("earmark: local device startup failed:", error.message));
                }, 1000);
            }
            const handle = (v: string | null | undefined, fallback: string | null) => v === undefined ? fallback : v && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) ? v : null;
            const backupAlertTo = handle(cfg.backupAlertTo, "maintenance");
            scheduleBackups(db, { alertTo: backupAlertTo });
            if (cfg.hubHealth?.enabled !== false) {
                const { scheduleHubHealth } = await import("./hub-health.js");
                const { hubSupportedBuild } = await import("./device-api.js");
                const { revisionAncestor } = await import("./client-version.js");
                scheduleHubHealth(db, () => ({ alertTo: handle(cfg.hubHealth?.alertTo, backupAlertTo), audio: may("health-probe", cfg) ? cfg.audio ?? null : null, fetcher: outboundFetch("health-probe", cfg),
                    devices: { supported: hubSupportedBuild().version, hubMachine: cfg.machineName, ancestor: revisionAncestor } }));
            }
            setInterval(observedLoop(db, "rooms", async () => { reconcilePlacedChildren(db); observeLaunchChildren(db); applyLaunchPins(db); noteUnregisteredLaunches(db); carryJobHandles(db); forwardJobRunMail(db); }), 30000);
            if (cfg.ownerMailWatch !== false)
                setInterval(observedLoop(db, "owner-mail-watch", async () => {
                    try {
                        runOwnerMailWatchPass(db);
                    }
                    catch (e) {
                        console.error(`earmark owner-mail-watch: pass failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
                    }
                }), 60000);
            const ownerRunTick = observedLoop(db, "owner-runs", async () => { expireOwnerRuns(db); });
            setInterval(ownerRunTick, 10000);
            void ownerRunTick();
            const selfWakeTick = observedLoop(db, "self-wakes", async () => { runSelfWakePass(db); });
            setInterval(selfWakeTick, 10000);
            void selfWakeTick();
            setInterval(observedLoop(db, "coordinator", async () => {
                await runCoordinatorPass(db, new AutonomyStore(db), { now: Date.now(), localMachine: cfg.machineName });
            }), 5 * 60000);
            const digestTick = async () => {
                try {
                    const now = new Date();
                    if (now.getHours() !== 9)
                        return;
                    const today = now.toISOString().slice(0, 10);
                    const last = (db.prepare("SELECT v FROM meta WHERE k='last_digest'").get() as {
                        v: string;
                    } | undefined)?.v;
                    if (last === today)
                        return;
                    let extra = "";
                    if (now.getDay() === 1) {
                        const audit = await auditRuleAssigned(db, cfg, { limit: 15 });
                        if (audit.segmented > 0)
                            extra = `\nweekly drift audit: ${audit.segmented} pinned session(s) tagged as multi-topic`;
                    }
                    const { to } = postDigest(db, composeDigest(db) + extra);
                    db.prepare("INSERT INTO meta (k,v) VALUES ('last_digest',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(today);
                    console.log(`earmark: daily digest posted to ${to}`);
                }
                catch (e) {
                    console.error("earmark digest error:", e instanceof Error ? e.message : e);
                }
            };
            setInterval(digestTick, 20 * 60000);
            setInterval(observedLoop(db, "incognito", async () => { sweepIncognito(db); }), 60000);
            setInterval(observedLoop(db, "call-turns", async () => { closeEndedCallTurns(db); }), 60000);
            const maintenanceRecorder = new CallRecorder(db, { dir: path.join(EARMARK_DIR, "call-recordings"),
                config: () => callRecordingConfig(cfg.calls?.recording), log: m => console.log(m) });
            startCallRecordingMaintenance(maintenanceRecorder);
            setInterval(observedLoop(db, "call-asks", async () => { watchAgentAsks(db, Date.now(), (call, e) => maintenanceRecorder.hubEvent(call, e)); }), 5000);
            const wikiUpkeepTick = async () => {
                if (cfg.wikiUpkeep === false)
                    return;
                const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, day = previousDay(Date.now(), timeZone);
                if ((db.prepare("SELECT v FROM meta WHERE k='wiki_upkeep_day'").get() as {
                    v: string;
                } | undefined)?.v === day)
                    return;
                try {
                    const store = knowledgeUpkeepStore(new KnowledgeStore(KNOWLEDGE_PATH), { name: "Daily wiki upkeep", handle: "wiki-upkeep", machine: cfg.machineName });
                    const outcome = await runDailyUpkeep({ db, store, day, timeZone });
                    if (outcome.reason !== "conflict")
                        db.prepare("INSERT INTO meta (k,v) VALUES ('wiki_upkeep_day',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(day);
                    if (outcome.written)
                        console.log(`earmark wiki: ${outcome.pagePath} (${outcome.sources} messages)`);
                }
                catch (e) {
                    console.error("earmark wiki upkeep error:", e instanceof Error ? e.message : e);
                }
            };
            setTimeout(wikiUpkeepTick, 120000);
            setInterval(wikiUpkeepTick, 10 * 60000);
            let looseEndsBusy = false;
            const looseEndsTick = async () => {
                if (cfg.looseEnds?.enabled !== true || looseEndsBusy)
                    return;
                looseEndsBusy = true;
                try {
                    const store = knowledgeUpkeepStore(new KnowledgeStore(KNOWLEDGE_PATH), { name: "Daily loose ends", handle: "loose-ends", machine: cfg.machineName });
                    await runLooseEndsPass({ db, store, config: cfg });
                }
                catch (e) {
                    console.error("earmark loose ends error:", e instanceof Error ? e.message : e);
                }
                finally {
                    looseEndsBusy = false;
                }
            };
            setTimeout(looseEndsTick, 120000);
            setInterval(looseEndsTick, 10 * 60000);
            const deviceTick = () => {
                try {
                    runDeviceCoordinatorTick(db, { checkIntervalMs: Math.max(0, Number(cfg.deviceChecks?.intervalMinutes) || 0) * 60000 });
                }
                catch (e) {
                    console.error("earmark device tasks error:", e instanceof Error ? e.message : e);
                }
            };
            setInterval(deviceTick, 30000);
            let draining = false;
            const drain = (signal: string) => {
                if (draining)
                    return;
                draining = true;
                stopStatsPrewarm();
                const stopped = intervals.stopAll();
                hubPerformance?.stop();
                void drainHub(tracked, { timeoutMs: 8000 }).then(report => {
                    console.log(`earmark hub: ${signal} drained in ${report.ms} ms (${report.finished} finished, ${report.ended_streams} streams and ${report.ended_upgrades} sockets ended, ${report.cut} cut, ${stopped} timers stopped)`);
                }, error => console.error("earmark hub: drain failed:", error instanceof Error ? error.message : error)).finally(() => {
                    try {
                        db.close();
                    }
                    catch { }
                    process.exit(0);
                });
            };
            process.once("SIGTERM", () => drain("SIGTERM"));
            process.once("SIGINT", () => drain("SIGINT"));
            await (hubPerformance ? hubPerformance.task("collector", () => collector.runLoop(15000)) : collector.runLoop(15000));
            break;
        }
        case "digest": {
            const db = openDb();
            const body = composeDigest(db);
            if (rest.includes("--post")) {
                const { to } = postDigest(db, body);
                console.log(`posted to ledger → ${to}\n`);
            }
            console.log(body);
            break;
        }
        case "proxy": {
            const target = (flagValue("--target") ?? "anthropic") as "anthropic" | "openai";
            if (target !== "anthropic" && target !== "openai")
                fail("--target must be anthropic or openai");
            const port = Number(flagValue("--port") ?? (target === "anthropic" ? 4848 : 4849));
            const label = flagValue("--label") ?? "api";
            const sink = cfg.hub.token && cfg.role === "agent"
                ? makeHttpSink(cfg.hub.url, cfg.hub.token)
                : (() => {
                    const db = openDb();
                    const ing = new Ingestor(db);
                    return async (b: Parameters<ReturnType<typeof makeHttpSink>>[0]) => {
                        ing.ingest(b);
                    };
                })();
            startProxy({ port, target, label, machineName: cfg.machineName, sink });
            await new Promise(() => { });
            break;
        }
        case "wiki": {
            if (cfg.role !== "hub" || rest.length !== 1 || rest[0] !== "init")
                fail("usage: earmark wiki init (hub only)");
            try {
                await new KnowledgeStore(KNOWLEDGE_PATH).initializeForNewHub(DB_PATH, "init");
            }
            catch (error) {
                fail((error as Error).message);
            }
            console.log("The new wiki is ready.");
            break;
        }
        case "backup": {
            const dest = await backupNow(openDb());
            console.log(`backup written → ${dest}`);
            break;
        }
        case "export": {
            if (rest[0] === "ontology") {
                console.log(JSON.stringify(exportOntology(openDb()), null, 1));
            }
            else {
                fail("usage: earmark export ontology   (events CSV: GET /api/v1/export/events.csv on the hub)");
            }
            break;
        }
        case "backfill": {
            const db = openDb();
            const ingestor = new Ingestor(db);
            const collector = new Collector(db, cfg, async (b) => {
                ingestor.ingest(b);
            });
            const t0 = Date.now();
            const n = await collector.backfill();
            console.log(`backfill: ${n} events in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
            if (collector.hasBacklog)
                console.error("backfill stopped with unread sources after no progress; check the collection errors above.");
            status(db);
            break;
        }
        case "classify": {
            const db = openDb();
            const r = await classifyUnassigned(db, cfg, Number(flagValue("--limit") ?? 40));
            console.log(JSON.stringify(r, null, 2));
            break;
        }
        case "reprice": {
            const db = openDb();
            const n = new Ingestor(db).reprice();
            console.log(`repriced ${n} events`);
            break;
        }
        case "ledger": {
            if (rest[0] === "docs") {
                const { refreshLedgerDocs } = await import("./ledger-install.js");
                refreshLedgerDocs(cfg);
                break;
            }
            if (rest[0] === "install") {
                const { ledgerInstall, setupIntegrationAllowed } = await import("./ledger-install.js");
                if (rest.length === 2 && rest[1] === "--if-enabled") {
                    if (setupIntegrationAllowed())
                        ledgerInstall(cfg);
                    else
                        console.log("Hooks and guidance skipped: setup did not opt in.");
                    break;
                }
                const configDirs: string[] = [];
                for (let i = 1; i < rest.length; i++) {
                    if (rest[i] !== "--config-dir" || !rest[i + 1] || rest[i + 1].startsWith("--"))
                        fail("usage: earmark ledger install [--config-dir <dir>]...");
                    configDirs.push(rest[++i]);
                }
                ledgerInstall(cfg, { configDirs });
                break;
            }
            fail("usage: earmark ledger install [--config-dir <dir>]... | docs   (install hooks, or refresh guidance without changing hook trust)");
        }
        case "usage-capture": {
            const { usageCapture } = await import("./usage-capture-install.js");
            try {
                usageCapture(rest);
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "call-audio": {
            const { callAudioReadiness, readCallAudioKey, callAudioConfigFromSettings, CALL_AUDIO_MODEL } = await import("./resident-call-audio.js");
            const audioConfig = callAudioConfigFromSettings(cfg.audio);
            const ready = callAudioReadiness(audioConfig);
            if (rest[0] === "check") {
                console.log(`key file:  ${cfg.audio?.keyFile ?? "(not configured)"}`);
                console.log(`voice:     ${ready.voice ?? "(not chosen)"}`);
                console.log(`model:     ${ready.model}`);
                console.log(`format:    ${ready.mime}`);
                console.log(`configured: ${ready.configured ? "yes" : `no — ${ready.reason}`}`);
                if (!cfg.audio?.keyFile)
                    console.log(`\nfix: write the provider key to an owner-only file (chmod 600) and set audio.keyFile\n     to its path in ${CONFIG_PATH}. The key itself never goes in the config.`);
                else if (!ready.voice)
                    console.log("\nfix: run `earmark call-audio voices` and set audio.voiceId to one of the ids it lists.");
                break;
            }
            if (rest[0] === "voices") {
                if (!cfg.audio?.keyFile)
                    fail(`no audio.keyFile is configured in ${CONFIG_PATH}`);
                let key: string;
                try {
                    key = readCallAudioKey(cfg.audio!.keyFile!);
                }
                catch (e) {
                    fail(`cannot read the key file: ${e instanceof Error ? e.message : "unavailable"}`);
                }
                const { elevenAccountCheck } = await import("./resident-call-audio-eleven.js");
                console.log("listing this account's voices and models (a listing request, not synthesis)…");
                const check = await elevenAccountCheck({ key: key!, model: cfg.audio?.model || CALL_AUDIO_MODEL,
                    voiceId: cfg.audio?.voiceId ?? null });
                key = "";
                for (const v of check.voices)
                    console.log(`  ${v.id}  ${v.name}${v.category ? `  (${v.category})` : ""}`);
                if (check.truncated)
                    console.log("  … more voices exist than this bounded listing read.");
                const tts = check.models.filter((m) => m.textToSpeech).map((m) => m.id);
                console.log(check.modelsReadable
                    ? `\ntext-to-speech models: ${tts.length ? tts.join(", ") : "(none listed)"}`
                    : `\ntext-to-speech models: cannot be listed with this key (${check.modelsReason}).` +
                        `\n  ${check.model} will be used as configured; synthesis does not need this permission.`);
                console.log(check.ok ? `ready: voice ${check.voiceId} with ${check.model}` : `not ready: ${check.reason}`);
                process.exit(check.ok ? 0 : 1);
            }
            fail("usage: earmark call-audio check | voices   (check is local only; voices lists the account)");
        }
        case "init": {
            const file = path.join(process.cwd(), ".earmark");
            const force = rest.includes("--force");
            if (fs.existsSync(file) && !force) {
                const cur = JSON.parse(fs.readFileSync(file, "utf8"));
                fail(`.earmark already exists here (project: "${cur.project}") — use --force to overwrite`);
            }
            const positional = rest.filter((a) => !a.startsWith("--") && a !== flagValue("--desc"));
            const name = (positional[0] ?? path.basename(process.cwd())).slice(0, 80);
            const desc = flagValue("--desc");
            const marker: Record<string, string> = { project: name };
            if (desc)
                marker.description = desc.slice(0, 300);
            fs.writeFileSync(file, JSON.stringify(marker, null, 2) + "\n");
            console.log(`wrote ${file} → project "${name}"${desc ? ` (${desc})` : ""}`);
            console.log("Sessions running under this directory now attribute here on every machine.\n" +
                "Commit the file to share the mapping with clones; delete it (and its rule in Settings) to undo.");
            break;
        }
        case "rule": {
            const db = openDb();
            if (rest[0] === "list") {
                const rows = db
                    .prepare(`SELECT r.id, r.kind, r.pattern, r.priority, p.name FROM rules r JOIN projects p ON p.id = r.project_id
             ORDER BY r.priority, r.kind, r.pattern`)
                    .all() as Array<{
                    id: number;
                    kind: string;
                    pattern: string;
                    priority: number;
                    name: string;
                }>;
                for (const r of rows)
                    console.log(`#${r.id} [p${r.priority}] ${r.kind}  ${r.pattern}  →  ${r.name}`);
                break;
            }
            if (rest[0] === "add" && (rest[1] === "prefix" || rest[1] === "remote") && rest[2] && rest[3]) {
                const kind = rest[1] === "prefix" ? "cwd_prefix" : "git_remote";
                const pattern = rest[1] === "remote" ? (await import("./remote.js")).normalizeRemote(rest[2]) : rest[2];
                const name = rest.slice(3).join(" ");
                let proj = db.prepare("SELECT id FROM projects WHERE name = ?").get(name) as {
                    id: number;
                } | undefined;
                if (!proj) {
                    const info = db.prepare("INSERT INTO projects (name, auto) VALUES (?,0)").run(name);
                    proj = { id: Number(info.lastInsertRowid) };
                    console.log(`created project "${name}"`);
                }
                db.prepare(`INSERT INTO rules (kind, pattern, project_id, priority) VALUES (?,?,?,5)
           ON CONFLICT(kind, pattern) DO UPDATE SET project_id=excluded.project_id, priority=5`).run(kind, pattern, proj.id);
                new Ingestor(db).reapplyAllRules();
                const n = db.prepare("SELECT COUNT(*) n FROM assignments WHERE project_id = ?").get(proj.id) as {
                    n: number;
                };
                console.log(`rule added: ${kind} ${pattern} → ${name} (${n.n} sessions now assigned)`);
                console.log(`tip: archive leftover auto-created repo projects in the dashboard, or merge them in.`);
                break;
            }
            if (rest[0] === "rm" && rest[1]) {
                const info = db.prepare("DELETE FROM rules WHERE id = ?").run(Number(rest[1]));
                console.log(info.changes ? `rule #${rest[1]} removed` : `no rule #${rest[1]}`);
                if (info.changes)
                    new Ingestor(db).reapplyAllRules();
                break;
            }
            fail(`usage: earmark rule list | rule add prefix </path/prefix> <project> | rule add remote <url> <project> | rule rm <id>
Explicit rules (priority 5) beat auto-seeded repo rules (priority 10), so e.g.
  earmark rule add prefix /home/example/Development/github.com/yourorg "Your Company"
groups every repo under that org into one project — existing and future.`);
        }
        case "capability": {
            const flag = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
            const { deliverChildCapability, verifyOwnCapability } = await import("./capability-handoff.js");
            try {
                if (rest[0] === "deliver" && flag("parent-file") && flag("child") && flag("ops")) {
                    console.log(JSON.stringify(await deliverChildCapability({ hubUrl: cfg.hub.url, parentFile: flag("parent-file")!, childAssignmentId: flag("child")!,
                        operations: flag("ops")!.split(","), ttlSeconds: Number(flag("ttl") ?? 3600), localMachine: cfg.machineName })));
                }
                else if (rest[0] === "verify" && flag("file")) {
                    console.log(JSON.stringify(await verifyOwnCapability({ hubUrl: cfg.hub.url, file: flag("file")!, sessionUuid: flag("session") })));
                }
                else
                    fail("usage: earmark capability deliver --parent-file <path> --child <assignment-id> --ops a,b [--ttl seconds]\n       earmark capability verify --file <path> [--session <uuid>]");
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "composer": {
            const target = rest[0] ?? "";
            if (rest.length !== 1 || !/^[A-Za-z0-9._:%-]{1,120}$/.test(target))
                fail("usage: earmark composer <tmux pane id or target, e.g. %61 or earmark-01:6>");
            const { TmuxRuntime } = await import("./tmux-runtime.js");
            const { readComposer, describeComposer } = await import("./composer-read.js");
            try {
                const runtime = new TmuxRuntime();
                const [id, harness] = runtime.run(["display-message", "-p", "-t", target, "#{pane_id}|#{@earmark_harness}"]).split("|");
                if (!/^%\d+$/.test(id))
                    fail(`No tmux pane ${target} on this device.`);
                const reading = readComposer(runtime, id, harness);
                console.log(JSON.stringify({ pane: id, ...reading, says: describeComposer(reading) }));
            }
            catch (error) {
                fail((error as Error).message.split("\n")[0]);
            }
            break;
        }
        case "wake": {
            const i = rest.indexOf("--request"), ids = i >= 0 ? (rest[i + 1] ?? "").split(",").map(Number) : [];
            const w = rest.indexOf("--wake"), wakeId = w >= 0 ? rest[w + 1] ?? "" : "";
            if (rest[0] !== "recover" || (i >= 0) === (w >= 0) || (w >= 0 ? !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(wakeId)
                : !ids.length || ids.length > 20 || ids.some(id => !Number.isSafeInteger(id) || id < 1)))
                fail("usage: earmark wake recover --request <id>[,<id>...]\n       earmark wake recover --wake <wake-id>   (on the hub)");
            const { recoverRequestedWake, recoverWakeRow } = await import("./runtime.js");
            try {
                let rows: Array<Record<string, any>>, policy: {
                    ignored_folders: string[];
                    resident_session_uuid?: string | null;
                };
                const hubPolicy = async (db: ReturnType<typeof openDb>) => {
                    const { ignoredFolders } = await import("./ignore.js");
                    const resident = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
                        ? db.prepare("SELECT session_uuid FROM resident_profile WHERE machine=?").get(cfg.machineName) as {
                            session_uuid: string | null;
                        } | undefined : undefined;
                    return { ignored_folders: ignoredFolders(db, cfg.machineName).map(f => f.path), resident_session_uuid: resident?.session_uuid ?? null };
                };
                if (w >= 0) {
                    if (cfg.role === "agent")
                        fail("--wake reads the hub's own wake rows: run it on the hub, for a pane on the hub.");
                    const db = openDb(), { hubWakeRows } = await import("./wake-strand-recovery.js"), found = hubWakeRows(db, cfg.machineName, wakeId);
                    if (!found.row)
                        fail(`Wake ${wakeId} is not a wake of this device.`);
                    console.log(JSON.stringify({ outcome: await recoverWakeRow(found, { policy: await hubPolicy(db) }) }));
                    break;
                }
                if (cfg.role === "agent") {
                    if (!cfg.hub.token)
                        fail(`agent mode needs hub.token in ${CONFIG_PATH}`);
                    const read = async (route: string) => {
                        const response = await fetch(`${cfg.hub.url.replace(/\/$/, "")}${route}`, { headers: { authorization: `Bearer ${cfg.hub.token}` }, signal: AbortSignal.timeout(30000) });
                        if (!response.ok)
                            throw new Error(`${route} could not be read (${response.status}).`);
                        return await response.json() as Record<string, any>;
                    };
                    rows = await Promise.all(ids.map(id => read(`/api/v1/ledger/wake-requests/${id}`)));
                    policy = await read("/api/v1/ledger/collection-policy") as typeof policy;
                    if (!Array.isArray(policy?.ignored_folders))
                        fail("The collection policy could not be read.");
                }
                else {
                    const db = openDb();
                    rows = ids.map(id => db.prepare("SELECT * FROM wake_requests WHERE id=?").get(id) as Record<string, any> | undefined)
                        .map((row, n) => { if (!row)
                        throw new Error(`Wake request ${ids[n]} does not exist.`); return row; });
                    policy = await hubPolicy(db);
                }
                if (rows.some(row => String(row.machine).toLowerCase() !== cfg.machineName.toLowerCase()))
                    fail("Those wake requests belong to another device.");
                console.log(JSON.stringify({ outcome: await recoverRequestedWake(rows, { policy }) }));
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "token": {
            const usage = "usage: earmark token new <machine-name> [--replace] [--hub <https-origin>]";
            if (rest[0] !== "new" || !rest[1] || rest[1].startsWith("--"))
                fail(usage);
            let explicitHub: string | undefined, replace = false;
            for (let i = 2; i < rest.length; i++) {
                if (rest[i] === "--replace" && !replace)
                    replace = true;
                else if (rest[i] === "--hub" && explicitHub === undefined && rest[i + 1] && !rest[i + 1].startsWith("--"))
                    explicitHub = rest[++i];
                else
                    fail(usage);
            }
            const destination = explicitHub ?? cfg.hub.publicOrigin;
            if (!destination)
                fail("Choose the pairing destination before creating a token: add --hub https://<hub-host>, or configure hub.publicOrigin. Loopback HTTP is for this computer only.");
            let pairingOrigin: string;
            try {
                pairingOrigin = secureHubOrigin(destination);
            }
            catch (error) {
                fail((error as Error).message);
            }
            const db = openDb();
            const token = randomBytes(24).toString("hex");
            let replaced = false;
            try {
                db.transaction(() => {
                    const existing = db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash IS NOT NULL").get(rest[1]);
                    if (existing && !replace)
                        throw new Error(`Machine ${rest[1]} already exists. Use --replace to invalidate its previous token; the previous token is unchanged.`);
                    replaced = Boolean(existing);
                    db.prepare("INSERT INTO machines (name, token_hash) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET token_hash=excluded.token_hash")
                        .run(rest[1], sha256(token));
                })();
            }
            catch (error) {
                fail((error as Error).message);
            }
            finally {
                db.close();
            }
            console.log(`machine: ${rest[1]}${replaced ? "\nReplaced: the previous token no longer works. Update that machine's configuration." : ""}\n\nOn that machine, put in ~/.earmark/config.json:`);
            console.log(JSON.stringify({ role: "agent", hub: { url: pairingOrigin, token } }, null, 2));
            break;
        }
        
        
        
        case "install-daemon": {
            installDaemon();
            break;
        }
        case "hub-sockets": {
            if (process.platform !== "linux" || cfg.role === "agent") {
                console.log("hub-sockets: only for a Linux hub; nothing to do");
                break;
            }
            const hasAccount = accountExistsOnDisk();
            const guest = publicGuestListener(cfg.hub.publicGuest, cfg.hub.port);
            const result = installHubSockets({
                unitDir: path.join(os.homedir(), ".config", "systemd", "user"), host: cfg.hub.host, port: cfg.hub.port,
                guestPort: guest?.port ?? null, switchOver: !rest.includes("--no-switch"), hasAccount, fs, join: path.join,
                systemctl: args => { const r = spawnSync("systemctl", args, { encoding: "utf8" }); return { ok: r.status === 0, stdout: r.stdout ?? "" }; },
            });
            console.log(`hub-sockets: ${result.status}${result.changed.length ? ` (wrote ${result.changed.join(", ")})` : ""}`);
            if (result.status === "setup_required")
                console.log("First account setup is incomplete; socket installation skipped. Create the account through the local dashboard, restart the hub, then run earmark hub-sockets install again.");
            if (result.status === "failed") {
                console.error(`hub-sockets: ${result.error}; previous units restored, hub ${result.recovered ? "running" : "NOT running — systemctl --user status earmark; journalctl --user -u earmark"}`);
                process.exitCode = 1;
            }
            break;
        }
        case "accounts": {
            if (!cfg.hub.token)
                fail(`earmark accounts needs this machine's hub.token in ${CONFIG_PATH}`);
            const { accountsCommand } = await import("./account-slots.js");
            const hubUrl = cfg.role === "hub" ? `http://127.0.0.1:${cfg.hub.port}` : cfg.hub.url;
            try {
                process.exitCode = await accountsCommand(rest, { hubUrl, token: cfg.hub.token!, machine: cfg.machineName });
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "secret": {
            if (!cfg.hub.token)
                fail(`earmark secret needs this machine's hub.token in ${CONFIG_PATH}`);
            const { secretCommand } = await import("./vault-cli.js");
            const routes = { op: findBin("op"), gcloud: findBin("gcloud"), gcp: cfg.secrets?.gcp ?? null, onePasswordItem: cfg.secrets?.onePasswordItem };
            try {
                process.exitCode = await secretCommand(rest, { hubUrl: cfg.hub.url, token: cfg.hub.token! }, undefined, undefined, routes);
            }
            catch (error) {
                fail((error as Error).message);
            }
            break;
        }
        case "vault": {
            const store = () => new VaultStore(openDb(), hostVaultKeyProvider());
            if (rest[0] === "bootstrap") {
                try {
                    const status = await store().bootstrap();
                    console.log(`vault key enrolled · provider ${status.provider} · keychain ${status.keychain ?? "unrecorded"}`);
                    console.log(status.locator);
                    if (status.keychain === "file")
                        console.log("\nnote: this is the legacy file keychain. The key lives in\n~/Library/Keychains/login.keychain-db, which whole-disk and Time Machine\nbackups do copy (encrypted under your login password). Earmark's own\ndatabase and backups never contain it either way.");
                }
                catch (e) {
                    const why = e instanceof VaultKeyError || e instanceof Error ? e.message : "vault bootstrap failed";
                    fail(`${why}\n\nIf the keychain helper is not built on this machine yet:\n  swiftc -O -o ~/.earmark/EarmarkVaultKey native/EarmarkVaultKey.swift\n  chmod 700 ~/.earmark/EarmarkVaultKey`);
                }
            }
            else if (rest[0] === "verify") {
                const report = await store().selfTest();
                console.log(`readback   ${report.ok ? "ok" : "FAILED"}`);
                if (report.keyVersion !== null)
                    console.log(`key        version ${report.keyVersion} · keychain ${report.keychain ?? "unrecorded"}`);
                if (!report.ok)
                    fail(report.reason ?? "the readback failed");
                console.log("this host can encrypt a value and read it back; no provider was contacted");
            }
            else if (rest[0] === "status") {
                const s = store().keyStatus();
                console.log(`key        ${s.state}${s.observedAt ? ` (observed ${s.observedAt})` : ""}`);
                console.log(`enrolled   ${s.enrolled ? "yes" : "no"}`);
                console.log(`custody    ${s.locator}`);
                console.log(`keychain   ${s.keychain ?? "unrecorded"}`);
                if (s.reason)
                    console.log(`reason     ${s.reason}`);
            }
            else if (rest[0] === "import") {
                const file = rest[1];
                const duplicates = flagValue("--duplicates") ?? "skip";
                const format = flagValue("--format") ?? "auto";
                if (!file || file.startsWith("--"))
                    fail("usage: earmark vault import <file> [--dry-run] [--duplicates skip|replace|keep] [--format auto|" + FORMATS.join("|") + "]");
                if (!["skip", "replace", "keep"].includes(duplicates))
                    fail("--duplicates must be skip, replace or keep");
                if (format !== "auto" && !FORMATS.includes(format as ImportFormat))
                    fail(`--format must be auto or one of ${FORMATS.join(", ")}`);
                if (cfg.role === "agent")
                    fail("vault import writes the hub's own vault: run it on the hub host.");
                let buf: Buffer;
                try {
                    buf = fs.readFileSync(file);
                }
                catch {
                    fail(`cannot read ${file}`);
                }
                const db = openDb();
                const importer = new VaultImporter(new Logins(db, loginVault(new VaultStore(db, hostVaultKeyProvider()))));
                const r = await runImport(importer, buf, { file, format: format as ImportFormat | "auto", duplicates: duplicates as DuplicateChoice, dryRun: rest.includes("--dry-run"), actor: cliActor(cfg.machineName) }, line => console.log(line));
                if (!r.ok)
                    fail(r.error);
            }
            else {
                fail("usage: earmark vault bootstrap | earmark vault verify | earmark vault status | earmark vault import <file>");
            }
            break;
        }
        default: fail("Unsupported snapshot command");
    }
}
function status(db: ReturnType<typeof openDb>) {
    const g = (sql: string) => (db.prepare(sql).get() as Record<string, any>) ?? {};
    console.log(`events:     ${g("SELECT COUNT(*) n FROM events").n}`);
    console.log(`sessions:   ${g("SELECT COUNT(*) n FROM sessions").n}`);
    console.log(`projects:   ${g("SELECT COUNT(*) n FROM projects").n}`);
    console.log(`unassigned: ${g("SELECT COUNT(*) n FROM sessions s LEFT JOIN assignments a ON a.session_id=s.id WHERE a.session_id IS NULL").n}`);
    console.log(`cost total: $${(g("SELECT COALESCE(SUM(cost_usd),0) c FROM events").c as number).toFixed(2)} (API-equivalent)`);
    console.log(`last event: ${g("SELECT MAX(ts) t FROM events").t}`);
}
async function tailscaleIp(): Promise<string | null> {
    for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const i of ifaces ?? []) {
            if (i.internal || i.family !== "IPv4")
                continue;
            const [a, b] = i.address.split(".").map(Number);
            if (a === 100 && b >= 64 && b <= 127)
                return i.address;
        }
    }
    const clis = [...new Set(["/Applications/Tailscale.app/Contents/MacOS/Tailscale", findBin("tailscale")])]
        .filter((cli): cli is string => Boolean(cli));
    for (const cli of clis) {
        try {
            const { stdout } = await promisify(execFile)(cli, ["ip", "-4"], { encoding: "utf8", timeout: 3000 });
            const out = stdout.trim();
            const ip = out.split("\n")[0]?.trim();
            if (ip && /^100\.\d+\.\d+\.\d+$/.test(ip))
                return ip;
        }
        catch {
        }
    }
    return null;
}
function flagValue(name: string): string | undefined {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
}
async function signedHelperBuild(script: string, flags: string[], what: string): Promise<void> {
    const checkout = path.resolve(path.dirname(script), "..");
    let installed = "";
    try {
        if (recordedCheckout)
            installed = fs.realpathSync(recordedCheckout);
    }
    catch { }
    if (!installed || fs.realpathSync(checkout) !== installed)
        fail("a signed build is made only from this Mac's installed checkout (~/.earmark/repo-path)");
    let dirty = "?";
    try {
        dirty = execFileSync("/usr/bin/git", ["-C", checkout, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
    }
    catch { }
    if (dirty)
        fail("a signed build needs a clean checkout: there are uncommitted changes in " + checkout);
    const job = dictateBuildPlistPath(), buildLog = dictateBuildLogPath(), exitFile = dictateBuildExitPath(), gui = `gui/${process.getuid!()}`;
    let current = "";
    try {
        current = execFileSync("/bin/launchctl", ["print", `${gui}/${DICTATE_BUILD_LABEL}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    }
    catch { }
    if (/^\s*state = running$/m.test(current))
        fail("another signed build is running on this Mac; try again when it has finished");
    const drop = () => { try {
        execFileSync("/bin/launchctl", ["bootout", `${gui}/${DICTATE_BUILD_LABEL}`], { stdio: "ignore" });
    }
    catch { } };
    drop();
    fs.rmSync(exitFile, { force: true });
    fs.writeFileSync(buildLog, "", { mode: 0o600 });
    fs.writeFileSync(job, dictateBuildAgent(script, EARMARK_DIR, flags, buildLog, exitFile), { mode: 0o600 });
    console.log(`Building and signing ${what} in the logged-in session. If macOS asks whether codesign may use the key, choose Always Allow.`);
    try {
        execFileSync("/bin/launchctl", ["bootstrap", gui, job], { stdio: "inherit" });
    }
    catch {
        fs.rmSync(job, { force: true });
        fail("launchd refused the build job (is Owner logged in on this Mac's screen?)");
    }
    let code: string | null = null;
    for (let i = 0; i < 1200 && code === null; i++) {
        await new Promise(r => setTimeout(r, 500));
        try {
            code = fs.readFileSync(exitFile, "utf8").trim();
        }
        catch { }
    }
    drop();
    fs.rmSync(job, { force: true });
    fs.rmSync(exitFile, { force: true });
    const said = fs.readFileSync(buildLog, "utf8").trim();
    if (said)
        console.log(said);
    if (code !== "0")
        fail(code === null ? `the build did not finish in ten minutes (a keychain prompt may be waiting on screen); log: ${buildLog}` : `the build failed (exit ${code}); log: ${buildLog}`);
}
function fail(msg: string): never {
    console.error(`earmark: ${msg}`);
    process.exit(1);
}
function installDaemon() {
    const node = process.execPath;
    fs.mkdirSync(EARMARK_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(EARMARK_DIR, "node-path"), node, { mode: 0o600 });
    createPrivateFile(path.join(EARMARK_DIR, "earmark.log"));
    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
    if (process.platform === "darwin") {
        const dest = path.join(os.homedir(), "Library", "LaunchAgents", "dev.earmark.daemon.plist");
        const keepAlive = daemonKeepAlive(dest, node, entry);
        const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.earmark.daemon</string>
  <key>ProgramArguments</key><array>
    <string>${node}</string><string>${entry}</string><string>start</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><${keepAlive ? "true" : "false"}/>
  <key>StandardOutPath</key><string>${os.homedir()}/.earmark/earmark.log</string>
  <key>StandardErrorPath</key><string>${os.homedir()}/.earmark/earmark.log</string>
</dict></plist>`;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (keepAlive)
            fs.writeFileSync(dest, plist);
        console.log(`wrote ${dest}\nload with:  launchctl load -w ${dest}\nunload:     launchctl unload -w ${dest}`);
    }
    else if (process.platform === "linux") {
        const unit = `[Unit]
Description=earmark AI usage attribution
After=network.target

[Service]
ExecStart=${node} ${entry} start
Restart=always

[Install]
WantedBy=default.target`;
        const dest = path.join(os.homedir(), ".config", "systemd", "user", "earmark.service");
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, unit);
        console.log(`wrote ${dest}\nenable with:  systemctl --user enable --now earmark`);
        console.log("hub: run `earmark hub-sockets install` to hold the hub's port across restarts (docs/zero-downtime-deploys.md)");
    }
    else {
        console.log("install-daemon supports macOS (launchd) and Linux (systemd) for now.");
    }
}
export function runCommand() {
    return main().catch((e) => {
    if (String(e?.message ?? e).includes("NODE_MODULE_VERSION")) {
        try {
            const nodeBin = fs.readFileSync(path.join(EARMARK_DIR, "node-path"), "utf8").trim();
            if (nodeBin && nodeBin !== process.execPath && fs.existsSync(nodeBin)) {
                const r = spawnSync(nodeBin, [fileURLToPath(new URL("./cli.js", import.meta.url)), ...process.argv.slice(2)], { stdio: "inherit" });
                process.exit(r.status ?? 1);
            }
        }
        catch {
        }
    }
    console.error("earmark fatal:", e);
    process.exit(1);
});
}
