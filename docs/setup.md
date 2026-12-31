# Set up Earmark on one computer

Start here to get a **hello in Chats** and a reply to your first message. The same computer will host the dashboard and run the agent. You can do this with one signed-in coding tool.

## 1. Choose where to run it

Use macOS or Linux. Install the following before you start.

| You need | What it does |
| --- | --- |
| Node.js 22, pnpm 12 and Git | Build Earmark and manage its local files and wiki history. |
| A native compiler toolchain | On macOS, install the Xcode Command Line Tools. On Linux, install Python 3, make and a C++ compiler. Some dependencies compile code during installation. |
| tmux and zsh | Run coding tools in terminal sessions you can leave and return to. |
| Codex or Claude Code | Install the command-line tool and sign in under the computer account you will use for Earmark. |

**Pick the account before you start the hub.** Earmark reads local coding sessions on startup. Claude Code, Codex, OpenCode and Antigravity collection are enabled by default; OpenClaw requires an explicit opt-in. You can exclude folders in Settings after creating your account. Read [what gets collected](privacy.md#what-earmark-saves) first if your computer holds sensitive projects.

Use a fresh checkout and keep it in place. Earmark records that folder so agents can find the commands they need. Settings and collected data live under `~/.earmark`. Two checkouts under the same home directory share that data. For an independent installation, use a separate computer account.

Changing `HOME` also changes where coding tools look for their sign-in. If you intentionally use an isolated home, `CODEX_HOME` can point to an existing signed-in Codex profile. That shares access to the profile and can make its session history available to Earmark. Use the same environment for setup and launch.

## 2. Build and check the files

From the root of your checkout, run these commands in order. Installation can download packages and run native build scripts.

```sh
pnpm install --frozen-lockfile
pnpm run build
node --test tests/*.test.mjs
node dist/cli.js doctor
```

The build writes the server to `dist/` and the dashboard to `web/dist/`. The included tests should finish without failures. Look for **CLI and dashboard entry files present.** In this source preview, both `doctor` and `status` check for those build files only. They cannot tell you whether a hub is running or a device is connected.

## 3. Start the hub and create your account

In the same terminal, still at the repository root, run:

```sh
earmark_checkout="$PWD"
node "$earmark_checkout/bin/earmark.js" setup --port 4848
```

Keep this terminal open. The first line saves the checkout path in this shell so you can use the commands below from another folder. In a new shell, return to the checkout and set that variable again.

1. Setup checks the tools and sign-in it can find. If something is missing, follow the printed instructions and rerun the command. When both coding tools qualify, setup selects Codex.
2. Open the local address printed in the terminal **on this computer**. Wait for the setup code. Enter it on **Secure this hub**, choose a username and password, and select **Create account**. The username takes 2–32 characters from `a–z`, `0–9`, dot, underscore and hyphen. The password needs at least eight characters. Keep the setup code private. It expires after 30 minutes.
3. **Leave the command running and the page open.** Setup connects the computer after the account exists. Do not restart the hub during this step. Setup saves the machine credential locally without printing it.
4. Wait for **This computer is connected.** That means the part of Earmark that checks for new agent launches has contacted the hub. The hub stays running in the background when setup finishes.

The local address is available only on this computer. Access from another computer or a phone needs a separately configured network connection to the hub.

## 4. Decide whether to integrate the coding tools

Setup asks separately before installing hooks and guidance for Claude Code and Codex. A hook lets Earmark check the agent’s inbox when you submit a prompt.

- **Yes** (`y` or `yes`) installs the hooks and adds managed instructions to the coding tools’ settings. In Codex, use `/hooks` to review and trust the new hook.
- **No** (`n` or `no`) skips automatic inbox checks on prompts and persistent guidance. You can also decline by adding `--no-integration` to the setup command.
- **Decide later** by pressing Enter. An unrecognised answer or a run without an interactive terminal also leaves the choice open unless you explicitly decline. Setup installs no hooks or guidance while the choice is open.

Review the affected tool settings before choosing Yes. Codex hook installation targets `~/.codex`, including when an alternate `CODEX_HOME` is used. It can add a global instruction setting that reads repository `CLAUDE.md` files, affecting other projects opened by that tool. Decline integration if that is not the scope you want.

You can use the printed opening prompt to start and register an agent with any of these choices. To answer an open question later, rerun the setup command from step 3 in a terminal. Setup keeps your account, enrolment and any saved yes or no. To remove an installed integration, use [the undo command](#stop-resume-or-undo).

This choice is separate from native tool permissions. Native approval bypass and automatic answers to destructive questions each require an explicit `true` in the device’s private settings. Launch history and an existing folder do not grant either permission. Check the startup notice and review each native prompt before answering it.

## 5. Start an agent in your project

Open the project folder you want the agent to work in. Copy the **whole launch command printed by setup**, including its opening prompt, and run it there. The prompt asks the agent to register, pin itself in **Chats** and send you a hello.

Watch the terminal for trust and permission questions. Review each request before approving it. If the tool stops at its startup screen, use the printed attach command if needed, make your choice, then paste the opening prompt into **that same agent** if it has not received it.

For a script or an agent tool, append `--detach` to the printed launch command. This opens a separate window without taking over your terminal. To handle approvals later, run the exact `tmux attach-session` command it prints. With the default tmux keys, press **Ctrl+B**, release both keys, then press **D** to detach and leave the session running.

If you have lost the attach command and have only one Earmark session on this computer, you can return to it with:

```sh
node "$earmark_checkout/bin/earmark.js" attach
```

Expect repeated prompts. Starting the agent, reading your message and sending its reply can each need approval. The number of prompts varies with the coding tool, the actions and your choices.

## 6. Confirm the conversation

1. Open **Chats**. A pinned name means the agent is listed. Wait for the hello itself to appear.
2. Send a short request such as “What folder are you working in?” Check the terminal again. Reading your message and sending the answer can require separate approvals.
3. Look for the reply in the same conversation. A terminal saying it sent something is insufficient. For tools that inspect the message response, a positive message ID confirms storage. A response marked `held` still needs review. A saved message alone cannot tell you whether anyone has read it.

## If you get stuck

| What you see | What to do |
| --- | --- |
| A tool is missing or signed out | Check that it runs in the same account and environment as setup. Put custom tool directories on `PATH` before starting Earmark. Sign in with the coding tool, then rerun setup. |
| The port is in use | Choose a free port from 1024 to 65535 and rerun setup with that `--port`. Open the new address it prints. |
| The code expired or setup was interrupted | Rerun the same setup command in the original checkout. If the first account is still missing, use the current code. If it already exists, sign in and let setup check the connection. |
| Another setup is running | Finish it in the original terminal. You can interrupt the waiting command with **Ctrl+C** and resume later. The background hub may still be running. |
| The account exists but the computer has not connected | Review `~/.earmark/setup-hub.log` privately and rerun setup. The log can contain the first-account code. |
| Setup reports a different recorded folder or an existing enrolment | Use the recorded checkout and its original home. For a separate installation, choose another account. Leave the existing configuration intact. |
| A launch stays queued or Chats is quiet | Check launch history before starting another agent. The first launch may still open. Attach to its terminal and look for a pending approval or a prompt that was typed but never submitted. |
| Integration was interrupted | Rerun setup to resume, or use the undo command below. If setup reports changed files, keep a backup of your edits before attempting recovery. |

## Stop, resume or undo

To stop only the local hub created by setup:

```sh
node "$earmark_checkout/bin/earmark.js" setup --stop
```

The account, settings and collected data stay in place. Rerun the setup command from step 3 to start the hub again. Stopping the hub is separate from ending a coding-tool session.

To undo the optional hooks and guidance:

```sh
node "$earmark_checkout/bin/earmark.js" setup --undo-integration
```

This uses the integration backup and records a decline for future setup runs. It removes only integration edits that still match what setup installed. Manual repairs and other changes are retained; review a reported conflict before retrying. It leaves the hub, your account and the collected history in place. It does not uninstall the coding tools.

## Recover an existing installation

These setup steps are for a separate fresh installation. Do not use them to convert an existing worker into a hub or overwrite working settings. Keep the original computer account, data directory and recorded checkout together. Ordinary snapshot commands do not rewrite `~/.earmark/repo-path`.

If the checkout record or configuration is missing or wrong, restore the original private file from a trusted backup and verify the folder before restarting. Keep a copy of the current files first. Do not substitute an example configuration for an existing installation’s credentials, source choices or permissions.

A fresh hub initializes its wiki before creating its first database. If that first initialization was interrupted, `node bin/earmark.js wiki init` retries it on the hub. It refuses to replace a wiki that was previously used or appears in a backup. Restore that wiki instead. During a wiki outage the hub can continue taking database backups while retaining earlier wiki-containing backup sets; those copies do not establish that the latest wiki is saved.

Automatic deployment watching is unavailable in this source snapshot. A hub with `deployWatch.enabled` explicitly set to `true` refuses startup before opening the hub. Use a separate installation with that feature disabled; do not alter a working installation to try this preview. See [manual upgrades](zero-downtime-deploys.md) and [pending upload files](device-spool.md).

[Privacy and data](privacy.md) · [Code map](code-map.md) · [Back to the README](../README.md)
