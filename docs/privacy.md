# Privacy and data

The [one-computer setup](setup.md) runs the hub on your computer. The hub stores messages, notes, job status and usage records. It also runs a worker that can start coding tools and carry out jobs.

**Pair only computers and agents you fully trust.** A paired computer can read messages and start agents on every other paired computer. Treat its machine credential as access to the whole installation. An agent name or session ID helps route work. It does not prove who typed a message.

Guest access is a separate, limited grant. The guest setup instructions omit the key. Share the key separately and remember that copying it can leave it on the clipboard.

**Starting the hub begins collection.** Choose an account whose coding sessions you want included before starting setup. Fresh settings leave paid model requests by Earmark off. Your coding tools still use their own sign-ins, permissions and billing arrangements.

## What Earmark saves

| Where | What can be there |
| --- | --- |
| On the computer running Earmark | Local settings, machine credentials, device observations and records of work. The main data directory is `~/.earmark`. |
| On the hub | Usage records, prompts and recent conversation text, project and working-folder information, account observations, messages, attachments, job results and wiki history. The hub uses SQLite and keeps the wiki in a separate Git repository. |
| In your browser | Drafts and cached attachments can remain on the device where you used the dashboard. |
| In diagnostics | Runtime diagnostics can retain local terminal text and conversation copies. Automatic failure reports that omit text do not erase existing records. |

By default, Earmark reads discovered Claude Code, Codex, OpenCode and Antigravity session records, including older records and supported alternate profiles. OpenClaw is collected only when `sources.openclaw` is explicitly `true`. The other source switches live under `sources`; Settings shows the hub’s source choices, while workers use their own local configuration. A worker sends discovered session history and device reports to the hub you chose. Reports can include profile paths, sign-in state, account labels, plan and quota information. Pairing permits this reporting. The one-computer setup uses its own loopback hub, reachable on that computer.

If you use a remote dashboard, your messages and attachments go to that hub. Submitted messages can also carry composition metadata, such as typing and paste counts and timing. Keep the data directory, browser profile, logs and backups private.

Daily wiki updates can copy excerpts from shared messages. Earmark masks recognised key formats in those excerpts. Other secrets may remain, and masking a copy leaves the original message and earlier revisions unchanged.

When a terminal is waiting for an answer, ordinary alerts show the kind of question and where to find the terminal. By default they omit the captured question and choices. Setting `stuckPrompts.alertText` to `"full"` on the hub lets those alerts include limited excerpts.

Quick alerts are on by default and ignore that hub setting. For risky questions other than usage-limit warnings, frozen screens and long compactions, they can send captured text and question choices to the central assistant and the agent that started the session. For a dangerous command, they can include the full command from the transcript. Earmark masks or withholds text it recognises as a key or an email address; other private text can remain. Set `stuckPrompts.fastWatch` to `false` on a device to turn off these quick alerts.

A note about a dangerous command that Earmark answered itself also includes the command and goes to the agent that asked and the central assistant. The device can send details to the hub and keep local diagnostics.

### Exclude a project folder

After creating your account, open **Settings → Privacy → Ignored folders**. Choose **Ignore folder**, select the device and enter the absolute folder path without wildcards. Check the device and path before selecting **Ignore and delete history**.

This removes matching collected session history from Earmark and excludes the folder and its subfolders. It leaves the coding tool’s own files and old backups alone. Removing the exclusion later does not restore the removed history.

## What can leave the computer

Installing dependencies can download packages and run native build scripts. A coding agent, a job or a command you start can contact services in its own right. The coding tool’s privacy terms and charges apply even when all of Earmark’s optional model features are off.

For Earmark’s optional external services, check the service, its credential source and the specific use you enable. Model classification requires the classifier’s explicit feature permission plus a matching service, use and credential-source choice. An old classifier setting or audio key-file path alone does not grant that choice. Other saved, explicit choices can carry over from an existing installation. Turning off one feature does not turn off every feature that uses the same provider. See [outbound service choices](outbound-services.md).

| If you enable… | What can be sent and who pays |
| --- | --- |
| Model classification | Working folders, session titles, prompts and prompt history, project descriptions and corrections go to the selected Anthropic or OpenRouter provider. Requests are billed to its API account. Local assignment rules can work without model requests. |
| Session summaries | An uncached or regenerated summary sends session prompts, title, project and folder context to the selected Anthropic or OpenRouter provider, billed to its API account. Summaries need separate permission. Earmark can return a current saved summary without a new request. |
| Wiki Autoformat | The whole submitted draft, including unsaved text, goes to OpenRouter and the selected model provider. This needs its own permission and uses your OpenRouter account. |
| Model-assisted calls, handovers or diagnostics | Depending on the feature, call turns and selected context, a conversation excerpt, or diagnostic facts and tool results can go to OpenRouter and the model provider. The configured account pays. Diagnostic model calls use a separate credential and budget. |
| Notifications and previews | Notification content can go to a push service or Telegram. A configured page preview can fetch a pinned URL and its assets. Remote service checks can contact the registered addresses. Network and hosting charges can apply. |

### Speech, transcription and calls

Speech and transcription are separate choices. Speech can send reply text and voice settings to a speech server. Transcription can send microphone or meeting audio. A server configured as local can be on another computer. Its operator controls further processing and costs. Dictation cleanup can send dictated passages and glossary terms to its configured server.

Cloud speech, cloud transcription and their respective fallback permissions are separate. Check the server address as well as the selected voice and cloud permissions. A permitted fallback can apply when a configured local service fails. If a selected local call or read-aloud voice has no configured address, playback stops instead of silently switching to a cloud voice. Restore the address or explicitly select a cloud voice. Unreadable saved voice choices also stop playback. ElevenLabs charges apply when its permitted service is used.

Calls send audio to the selected transcriber. Live transcript previews reach the hub, and paid call answers can send previews and recent call history to OpenRouter before the final voice decision. Discarding a preview does not recall it or remove any charge. **Not added to chat** describes whether a message was created; it does not mean the words stayed on the computer.

Opening Voice settings can request voice and model lists from ElevenLabs when the separate catalogue permission is on. The request uses the saved key and ordinary connection metadata. An explicit `earmark call-audio voices` command can also contact ElevenLabs. Listing voices does not synthesise speech. The provider account covers any charges.

Browser-managed speech recognition and playback use the browser’s own speech features. Earmark does not require that processing to stay on the device.

Generated speech can remain in a local cache. Earmark prunes that cache by size, without a time-based expiry.

**Call recording is off by default.** The browser waits for the hub to confirm that recording is on before it buffers or sends call events or microphone audio for the recording. It checks again when it renews the call. If the hub omits that permission or reports recording is off, the browser clears pending recording data. It cannot recall data already sent. Live speech and transcription can still process audio while recording is off.

Reload an older dashboard after an update. An older page can send initial call events and temporarily buffer microphone audio before it learns whether recording is on. When recording is off, the hub discards those events and its response tells the page to clear the buffer.

### Meeting recordings

**Keep a separate copy of recordings you need.** Meeting recording requires a Mac with meeting support enabled and a separate companion app. The companion installer is unavailable in this source preview.

If the hub refuses a recording, the recording computer may hold the only copy. Sometimes only the ending remains there. The computer reports the time, duration and file location to the hub. In **Meetings**, the signed-in owner can see these details and which computer holds the files.

With compatible hub and recording-worker versions, eligible refused recordings retry upload automatically when meeting capture is enabled again. An ending-only copy remains an ending-only recovery. **Keep** prevents local deletion and still permits retry; **Delete** stops it. Removing the recovered meeting from the hub stops automatic retry for that copy. If uploaded audio later becomes unavailable, the computer can again hold the only copy; read the new notice and deadline. Updating only one side can leave the earlier retry behavior in place. The separate companion installer remains unavailable here.

Choose **Keep** to prevent automatic deletion of that local audio or **Delete** to ask the computer to remove it. These choices cover the files left on the computer. Audio already uploaded to the hub is separate.

- If the notice stays unseen, the local files become eligible for deletion 30 days after the hub records the refusal.
- If the hub receives confirmation that the Meetings page displayed the notice before expiry, you get seven full days from that first confirmation. This can shorten or extend the original deadline. The page can report the display even if you never scroll down to the notice. Opening it again does not restart the clock.

Check the date in **Meetings** and choose **Keep** before the deadline. Hub downtime or an offline recording computer can delay removal. Older workers can still delete refused recordings when the folder is more than seven days old, even if the refusal was recent.

These deadlines concern refused local copies. Normally accepted audio chunks are removed locally after upload. By default, completed meeting audio on the hub is pruned after a day; failed, expired or declined audio has a separate seven-day rule. Retention settings and delayed cleanup can change when files disappear. Keep an independent copy rather than treating either side as an archive.

## Coding tools and account checks

Setup can run `codex login status` and `claude auth status`. Those programs can use saved sign-ins and contact their providers. Explicit agent launches and tool updates can also run the tool or check its version.

Background sign-in and version inspection needs a separate choice for each tool on each device. The settings are `subscriptionUsage.claudeStatus` and `subscriptionUsage.codexStatus`. Both default to off. Passive reads of local usage and account/profile metadata can continue. The optional Claude status-line integration independently runs `claude auth status`; those two background flags do not disable it. Optional Google usage inspection has a separate setting, `subscriptionUsage.antigravity`, and can use account quota.

If you explicitly enable `launch.codexSignInRestart`, Earmark can restart an eligible stalled Codex conversation using the device’s current Codex sign-in after a person changes accounts. Existing conversation context can then continue under that account and use its quota. Earmark does not choose or sign in to another account itself. This setting defaults to off.

Automatic tool discovery checks standard folders and the running process’s `PATH`. If you enable `toolDiscovery.loginShell`, lookup can also run your login-shell startup files. Those files can run their own commands and contact services. Explicit launches and tool updates can still start a shell.

Google account checks are off by default and separate from usage inspection. Only the boolean value `true` for `deviceChecks.googleAccounts.enabled` on the device enables them. A full or scheduled dashboard **Check** can then run `gog auth list --check` with that device’s saved sign-ins and contact Google. Older workers may still run this check without that setting. The preview’s command-line `doctor` and `status` commands only check for build files.

## Credentials and the vault

The commands below are shown using the name `earmark`. From the checkout, you can use `node bin/earmark.js` in its place.

| Command | Where it looks and what it returns |
| --- | --- |
| `earmark secret list` | Can try several sources, including the hub vault, 1Password item titles and Google Secret Manager names. Even names and titles can be sensitive. |
| `earmark secret get` | Reads a value only from the hub vault and prints it. Terminal history or a transcript can retain the output. |
| `earmark secret exec` | Reads a hub-vault value, or a Google Secret Manager value when you explicitly select `--gcp`. It passes the value to the requested command through an environment variable or standard input. That command can make its own network requests. |

For 1Password listing, the installed `op` tool uses a service-account token from the configured hub-vault item, `secrets.onePasswordItem`. For Google Secret Manager, `gcloud` uses the configured project and optional account with its existing sign-in. These tools contact their respective services. Keep credentials out of prompts, source files and command arguments.

Programs running under your local computer account can call the vault helper through its supported private output channel. The native helper is supplied as source. Updating the server does not replace an already installed helper binary.

`earmark vault bootstrap` is attended local enrollment, not an unattended repair step. Review the native keychain prompt yourself. Keep a recoverable private backup before changing key storage. A legacy file-keychain item can be included in whole-disk or Time Machine backups, protected by the login password; it is not excluded merely because the value is a keychain item. The snapshot’s command-line build check does not verify enrollment or recovery.

Replacing or removing a saved password can preserve a revealable previous password in its history. Deleting a login does not purge old database backups. Treat those backups and earlier versions as sensitive even after an entry disappears from the current list.

New central-assistant bindings and handover records live in private resident-state storage under the Earmark data directory, outside the project workspace. Reading a path does not print its credential. A legacy workspace-record transition requires the explicit local `residentState.allowWorkspaceMigration` choice and verification against the current hub binding; conflicting or unverifiable records stop the transition. Legacy files are not silently deleted. Earlier saved prompts and transcripts can still contain temporary credentials and are not rewritten by an update.

## When the central assistant moves

If you configure automatic moves after a usage limit, Earmark looks for a current warning tied to the running session. An old launch error alone cannot trigger the move. The previous computer can save the terminal screen and readable draft locally. By default, uncertainty about the draft or a failed save can leave the previous window open. Check that window before assuming the work stopped.

The explicit `visible-screen` retirement choice permits closing the old window on an automatic quota move even if saving fails. Hidden or pasted input may be lost. This setting is separate from your coding tool’s account and permissions.

[Set up Earmark](setup.md) · [Code map](code-map.md) · [Back to the README](../README.md)
