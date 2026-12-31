#!/usr/bin/env node
import { existsSync } from "node:fs";

// Avoid even importing the installed runtime for help or unsupported commands.
const [cmd = "help", ...args] = process.argv.slice(2);
const supported = new Set(["ask", "setup", "home-share", "restart-guard", "launch-drain", "new", "attach", "start", "digest", "proxy", "wiki", "backup", "export", "backfill", "classify", "reprice", "ledger", "usage-capture", "call-audio", "init", "meeting", "dictate", "rule", "capability", "composer", "wake", "token", "install-daemon", "hub-sockets", "accounts", "secret", "vault"]);
const help = "earmark — attribute AI usage (Claude Code, Codex, OpenCode) to projects\n\nusage:\n  earmark setup              connect this computer to a local hub\n  earmark ask \"question\"   find dated wiki passages and messages before asking Owner\n  earmark new [codex|claude] open an agent in this tmux pane or a shared window (--help for options)\n  earmark attach [session]   return to an Earmark tmux session on this device\n  earmark start              run hub: collector + API/dashboard + classifier\n  earmark start --agent      collect sessions and execute assigned launches and jobs on this worker\n  earmark doctor    check snapshot build files only\n  earmark token list         list paired machine names and last seen\n  earmark token revoke <name> remove a machine (run on the hub)\n  earmark composer <pane>    read-only: is that pane's composer empty, a grey suggestion, a draft or a dialog\n  earmark vault bootstrap    attended: enrol this host's vault key (run locally)\n  earmark vault status       recorded vault key state (makes no keychain call)\n  earmark vault import <file> [--dry-run] [--duplicates skip|replace|keep]\n                             import a 1Password (.1pux/.csv) or Bitwarden (.json/.csv) export (hub host)\n  earmark secret …           use a vault login as this agent: list | get | totp | exec | save\n                             (every access is recorded; see docs/privacy.md#credentials-and-the-vault)\n  earmark backfill           import all history once, then exit\n  earmark classify           run the semantic classifier once (--limit N)\n  earmark reprice            recompute imputed costs from the pricing table\n  earmark init [name]        write a .earmark marker in the cwd — pins this directory (and\n                             subdirs, clones, other machines) to a project (--desc, --force)\n  earmark rule …             list/add/remove attribution rules (add: prefix|remote)\n  earmark proxy              meter direct API calls (--target anthropic|openai, --port, --label)\n  earmark ledger install [--config-dir <dir>]...  set up the agent fleet ledger on this machine (hook in every Claude config dir + docs)\n  earmark usage-capture install [--quiet] [--config-dir <dir>]  report Claude usage via the status line (silent; chains the existing one)\n  earmark digest [--post]    compose the daily digest (spend, attention items); --post sends it\n                             to the ledger now (the hub posts one daily ~09:00 automatically)\n  earmark wiki init          create a new wiki on the hub only if no prior wiki needs restoring\n  earmark backup             snapshot DB + ontology JSON to ~/.earmark/backups (hub also runs this daily)\n  earmark export ontology    print projects/rules/assignments/tags as JSON\n  earmark call-audio check   Call Resident speech: what is configured locally (no request)\n  earmark call-audio voices  list the provider account's voices and models, then pick audio.voiceId\n  earmark status    check snapshot build files only\n  earmark token new <name> [--replace] [--hub <https-origin>]  mint a machine token; --replace invalidates the previous token\n  earmark install-daemon     install launchd (macOS) / systemd (Linux) service\n  earmark hub-sockets install  Linux hub: systemd holds the port across restarts (--no-switch)";
const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
const wantsHelp = flags.includes("-h") || flags.includes("--help");
if (["update", "menubar", "meeting", "dictate"].includes(cmd)) {
    console.error(`earmark: ${cmd} is unavailable in this source snapshot.`);
    process.exitCode = 1;
} else if (["version", "-v", "--version"].includes(cmd) || flags.includes("--version")) {
    console.log("0.2.0");
} else if (["help", "--help", "-h"].includes(cmd) || wantsHelp) {
    const topic = cmd === "help" ? args[0] : cmd;
    if (topic === "new") console.log("usage: earmark new [codex|claude] [options]\n\nOpen a new agent here if you are in a tmux shell, or in an Earmark window.\nNew windows share earmark-01; full groups overflow after 16 total panes.\nThe resident assistant uses its own reserved terminal session.\n\n  --cwd <folder>    Working folder (default: current directory)\n  --name <name>     Agent name (default: a random available friendly name)\n  --model <model>   Override this harness's configured model\n  --effort <level>  Codex reasoning or Claude effort (Claude: medium, high, xhigh, max)\n  --prompt <text>  Send an opening prompt\n  --no-prompt      Open quietly (the default); also disables its heartbeat\n  --detach         Create a separate window without attaching or reusing this pane\n\nCodex is the default. Use 'earmark new claude' for Claude Code. Native tool approvals follow your private launch policy. Fresh installations keep approval prompts enabled.\nWithout --model or --effort the hub's configured defaults apply; Claude's fallback\nis claude-opus-5-5 at medium effort.\nWithout --prompt, no input is sent; finish any startup screen yourself.\nUse 'earmark attach [session]' to return later.");
    else if (topic === "attach") console.log("usage: earmark attach [session]\nAttach to an existing Earmark tmux session on this device.");
    else console.log(help);
} else if (cmd === "doctor" || cmd === "status") {
    const missing = ["./cli-runtime.js", "../web/dist/index.html"]
        .filter(file => !existsSync(new URL(file, import.meta.url)));
    console.log("Snapshot build files only. Installed services and databases were not checked.");
    if (missing.length) {
        console.error("Missing " + missing.join(", ") + ". Run pnpm run build.");
        process.exitCode = 1;
    } else console.log("CLI and dashboard entry files present.");
} else if (supported.has(cmd)) {
    const { runCommand } = await import("./cli-runtime.js");
    await runCommand();
} else {
    console.error("earmark: unknown command. Run earmark help.");
    process.exitCode = 1;
}
