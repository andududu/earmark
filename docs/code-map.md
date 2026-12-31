# Find your way around Earmark

Earmark coordinates interactive coding sessions on computers you control. A **hub** serves the dashboard and stores messages, shared notes, job status and usage records. A **worker** reads local session logs and carries out work assigned to its computer. In the [one-computer setup](setup.md), the hub and worker run on the same machine.

The coding tools run in tmux, which keeps terminal sessions open when you leave them. You can follow an agent in the dashboard, return to its terminal to handle a permission prompt, then read the reply on the same page.

## Trace the first conversation

If you want to know why an agent appears in Chats but has not said hello, follow these steps in order.

| Step | Start here | What to look for |
| --- | --- | --- |
| Open the command | [bin/earmark.js](../bin/earmark.js) → [src/cli.ts](../src/cli.ts) → [src/cli-runtime.ts](../src/cli-runtime.ts) | The entry point handles help and build checks. Commands such as setup and start load the runtime. |
| Set up the hub | [src/setup.ts](../src/setup.ts), [src/first-account.ts](../src/first-account.ts) and [src/local-enrollment.ts](../src/local-enrollment.ts) | Account creation comes before enrolment. Setup waits for a fresh report from the launch loop. |
| Add optional guidance | [src/setup-integration.ts](../src/setup-integration.ts) and [src/ledger-install.ts](../src/ledger-install.ts) | The consent choice, backup, hooks, managed instructions and undo are separate from signing in to a coding tool. |
| Start an agent | [src/terminal-cli.ts](../src/terminal-cli.ts) → [src/ledger.ts](../src/ledger.ts) → [src/launch.ts](../src/launch.ts) → [src/tmux-runtime.ts](../src/tmux-runtime.ts) | The command queues a launch. The target computer claims it, opens the native tool and reports the result. An open terminal can still be waiting for approval. |
| Register and pin | [scripts/hub-get.mjs](../scripts/hub-get.mjs), [src/ledger-mail.ts](../src/ledger-mail.ts) and [src/agent-pins.ts](../src/agent-pins.ts) | The opening prompt directs the agent to its guide. Registration gives it an identity and a pin puts it in Chats. |
| Save a message | [src/ledger-mail.ts](../src/ledger-mail.ts) and [src/presend-check.ts](../src/presend-check.ts) | The ledger is the hub’s message store. Check whether the send was held or saved. Replies refer to the original message to stay in its thread. |
| Show the conversation | [web/src/pages/ChatWorkspace.tsx](../web/src/pages/ChatWorkspace.tsx) and [web/src/pages/AgentChat.tsx](../web/src/pages/AgentChat.tsx) | Follow a saved message through the dashboard. Seeing a pin, receiving a message and reading it are different events. |

If the agent stays quiet, [src/heartbeat-input.ts](../src/heartbeat-input.ts) shows when Earmark can stop after typing a prompt but before pressing Enter. [src/stuck-prompts.ts](../src/stuck-prompts.ts) handles reports about waiting terminals and controls how much of a question appears in ordinary alerts.

## Follow a session into the usage report

1. [src/sources/](../src/sources/) reads the formats written by the coding tools. [src/collector.ts](../src/collector.ts) collects the resulting session and usage records.
2. A worker sends records to its configured hub. The hub can also ingest its own local records. [src/ingest.ts](../src/ingest.ts) and [src/db.ts](../src/db.ts) handle the SQLite side.
3. [src/ignore.ts](../src/ignore.ts) covers folder exclusions. [src/classify/engine.ts](../src/classify/engine.ts) covers model-assisted project assignment. See [Privacy and data](privacy.md) before changing either path.
4. [src/subscription-observer.ts](../src/subscription-observer.ts) and [src/subscription-usage.ts](../src/subscription-usage.ts) handle account and quota observations. These are separate from the usage calculated from session logs. The preview does not automatically switch subscriptions.

## Find a feature

| Feature | Files |
| --- | --- |
| Dashboard navigation and API calls | [web/src/main.tsx](../web/src/main.tsx), [web/src/App.tsx](../web/src/App.tsx) and [web/src/api.ts](../web/src/api.ts). The hub mounts routes in [src/server.ts](../src/server.ts). |
| Questions that need your decision | [src/for-you.ts](../src/for-you.ts) and [ForYouPage.tsx](../web/src/pages/ForYouPage.tsx). |
| Shared wiki | [src/knowledge.ts](../src/knowledge.ts) manages Git-backed pages and revisions. [src/knowledge-api.ts](../src/knowledge-api.ts) exposes them to the dashboard and agents. Fresh hub initialization and `wiki init` dispatch are in [src/cli-runtime.ts](../src/cli-runtime.ts); [src/backup.ts](../src/backup.ts) retains database backups during a wiki outage. |
| Scheduled jobs | [src/device-jobs.ts](../src/device-jobs.ts) decides when work is due. [src/device-runner.ts](../src/device-runner.ts) requires jobs to be enabled on the target computer before it runs them. The dashboard view is [OpsJobs.tsx](../web/src/components/OpsJobs.tsx). |
| Native approvals and outside services | [src/launch-policy.ts](../src/launch-policy.ts) handles coding-tool approvals. [src/outbound.ts](../src/outbound.ts) controls Earmark’s optional service requests. |
| Device checks | [src/doctor.ts](../src/doctor.ts) collects the report for a dashboard Check. Google account checks in [src/gog-accounts.ts](../src/gog-accounts.ts) require a separate opt-in on the device. The preview’s command-line build check lives in [src/cli.ts](../src/cli.ts). |
| Vault and external secret stores | [src/vault-cli.ts](../src/vault-cli.ts) dispatches secret commands. [src/secret-routes.ts](../src/secret-routes.ts) handles external lookups. |
| Resident binding records | [scripts/resident-state.mjs](../scripts/resident-state.mjs) keeps binding and handover records outside the project workspace. [src/resident-agent.ts](../src/resident-agent.ts) uses its guarded read and transition helpers. |
| Pairing and worker transport | [src/hub-transport.ts](../src/hub-transport.ts) and [scripts/enrolled-hub.mjs](../scripts/enrolled-hub.mjs) validate the selected hub. Older saved hooks and independent helpers need their own review. |
| Call recording | [src/resident-voice-api.ts](../src/resident-voice-api.ts) tells the browser whether recording is enabled. [web/src/call-record.ts](../web/src/call-record.ts) handles the browser’s recording data and [src/call-recorder.ts](../src/call-recorder.ts) stores it on the hub. |
| Meeting recordings | [src/meeting-device.ts](../src/meeting-device.ts) handles files on the recording computer. [src/meeting-retry.ts](../src/meeting-retry.ts) coordinates eligible retry uploads. For audio the hub refused, follow the deadline in [src/meeting-refusals.ts](../src/meeting-refusals.ts) and the owner’s choices in [Meetings.tsx](../web/src/pages/Meetings.tsx). |

## What this preview includes

The build produces server files in `dist/` and the dashboard in `web/dist/`. The [included tests](../tests/) cover selected build, command-line and onboarding behavior. See [setup](setup.md#2-build-and-check-the-files) for the commands. A successful check does not establish that every integration works on your computer. **Fleet capacity has not been benchmarked for this preview.**

Automatic Earmark updates, deployment watching, the desktop menu bar app, and the meeting and dictation companion installers are unavailable. Some other modules need separate deployment configuration. A source file or dashboard control alone does not install the associated service. [Manual upgrades and hub sockets](zero-downtime-deploys.md) explains the retained socket installer and its limits.

Earmark uses the [MIT licence](../LICENSE). The bundled text-recognition components retain their own licences. See the [OCR notices](../web/public/ocr/tesseract-6.0.1/NOTICE.md) under `web/public/ocr/`.

[Setup](setup.md) · [Privacy and data](privacy.md) · [Back to the README](../README.md)
