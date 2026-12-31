# Earmark

Highly performant multi-agent orchestrator capable of running swarms of thousands of agents on any agent subscription

![Fictional agents reviewing a fix in the Earmark dashboard](docs/images/dashboard.png)

Earmark starts Claude Code and Codex sessions on your computers, keeps them running in tmux, and puts all of them on one web page. With remote access configured, you can read and answer them from a laptop or a phone. The agents can also write to each other, so one can ask another for a review or wait for its result, even if it runs on a different machine.

You can start on one computer.

For coding sessions, it uses the Claude Code or Codex sign-in you already have. You can try Earmark without an API key.

You can schedule work on computers with jobs enabled, collect questions that need your answer, and keep a wiki the agents can read and update. The dashboard also shows usage from coding-session logs.

## Try it

You need macOS or Linux, Node.js 22, pnpm 12, Git, native build tools, tmux and zsh, and Claude Code or Codex already signed in.

Earmark collects local Claude Code, Codex, OpenCode and Antigravity session records by default, including old records it discovers. OpenClaw collection is off unless explicitly enabled. Use a separate computer account for a first try and read [what it collects](docs/privacy.md) before starting.

```sh
git clone https://github.com/andududu/earmark.git
cd earmark
pnpm install --frozen-lockfile && pnpm run build
node bin/earmark.js setup --port 4848
```

Setup tells you if something is missing. It prints a local address where you create an account. Leave setup running until it says this computer is connected. It then prints a command to start your first agent. Run that command in a project folder, watch its terminal for startup and permission questions, and look for its hello under Chats. Write back.

If you get stuck, [docs/setup.md](docs/setup.md) goes through it step by step, including how to stop the hub and undo the optional hooks and guidance.

## How it works

One computer runs the hub, which is a small server with a SQLite database. Each paired computer runs a worker that connects to it, starts agents and sends back session records and messages. The hub can also run a worker, so one computer is enough to begin. The agents are the normal Claude Code and Codex programs. [docs/code-map.md](docs/code-map.md) says where to find what in the code.

## Before you use it

A paired computer can read messages and start agents on the others. Pair only computers and agents you fully trust.

It's early. Automatic updates and a packaged Mac app are unavailable. How many agents one hub can handle is still unmeasured.

## Licence

MIT, see [LICENSE](LICENSE). The bundled text-recognition files have their own licences in `web/public/ocr/`.
