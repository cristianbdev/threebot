<p align="center"><img src="docs/assets/threebot.png" width="128" alt="The Threebot ball" /></p>

<h1 align="center">Threebot</h1>

<p align="center">Personal AI agents that live as T3 Code threads, on your own machine and your own subscriptions.</p>

<p align="center">
  <a href="https://threebot.dev/"><b>Website</b></a> ·
  <a href="https://threebot.dev/docs/">Docs</a> ·
  <a href="https://threebot.dev/catalog/">Catalog</a> ·
  <a href="https://threebot.dev/llms.txt">llms.txt</a> ·
  <a href="https://threebot.dev/roadmap/">Roadmap</a> ·
  <a href="https://threebot.dev/stats/">Live Stats</a> ·
  <a href="https://t3.codes">T3 Code</a>
</p>

<p align="center">
  <a href="https://github.com/swk-tools/threebot/releases/latest"><img src="https://img.shields.io/github/v/release/swk-tools/threebot?style=flat-square&color=A97EFE" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00C972?style=flat-square" alt="MIT License" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22.18-5FA04E?style=flat-square" alt="Node.js 22.18+" /></a>
  <a href="https://threebot.dev/catalog/"><img src="https://img.shields.io/badge/catalog-MCP%20%26%20Templates-3b82f6?style=flat-square" alt="Threebot Catalog" /></a>
  <a href="https://threebot.dev/stats/"><img src="https://img.shields.io/badge/open%20telemetry-live%20stats-52cdd2?style=flat-square" alt="Open telemetry: live stats" /></a>
</p>

![The ball looking over the Threebot desktop app](docs/assets/hero.webp)

Threebot is a self-hosted messaging app for personal AI agents called Bots. It runs locally on [T3 Code](https://t3.codes), an open-source coding-agent runner, using the subscriptions or local models you already pay for, with no account and no markup.

## Install

No Node.js or T3 Code is needed. On macOS or Linux:

```sh
curl -fsSL https://threebot.dev/install.sh | sh
```

This installs Node.js if yours is older than 22.18 and T3 Code if missing, starts Threebot at `http://127.0.0.1:3780`, and opens setup in your browser.

On Windows, grab `Threebot-Setup-<version>.exe` from [Releases](https://github.com/swk-tools/threebot/releases/latest) (Node bundled, no admin prompt), or run in PowerShell:

```powershell
irm https://threebot.dev/install.ps1 | iex
```

Already run T3 Desktop or `t3 serve`? Pass `threebot up --no-start-t3`. See [Self-hosting](docs/self-hosting.md) for the portable Windows zip, Docker, non-systemd Linux, and source builds.

## What a Bot can do

Message a Bot like a teammate. Each keeps plain Markdown memory and instructions, works in the background, and pings you when done or waiting on an answer.

- Schedule routines in plain English, like a weekday GitHub digest. If nothing changed, you hear nothing. A small script can check first, so an empty run costs no tokens.
- Watch a Bot's live browser beside chat and take over for sign-ins.
- Connect apps (GitHub, Linear, Notion, Gmail, Slack) via MCP and the [catalog](https://threebot.dev/catalog/), and fill Vault logins without seeing passwords.
- Run multi-Bot Rooms, render HTML charts in chat, and import existing projects, OpenClaw workspaces, or Hermes profiles.

| Desktop chat, subagents, and routines | Questions on your phone |
|---|---|
| ![Threebot desktop app with Bot chat, subagent cards, and a morning routine](web/public/welcome/img/desktop.webp) | ![Phone prompt asking whether to send an email, with Send and Not yet buttons](web/public/welcome/img/ask.webp) |

| Connect apps | Same Bot in T3 Code |
|---|---|
| ![Connect apps modal showing Gmail, Calendar, Linear, GitHub, Slack, Notion, and Stripe](web/public/welcome/img/connect.webp) | ![T3 Code sidebar showing the same Ship Bot thread and avatar](web/public/welcome/img/thread.webp) |

Screens show real runs on sample data.

## Safety

By default, Bots act on their own: they can send, post, delete, deploy, and merge without waiting for you. Auto-review is on by default, so some actions still stop and ask you first. Which ones depends on the AI provider, so don't count on it. The Always Ask list tells Bots what to check with you first, and it starts empty. There is no sandbox: Bots run as your own user on that computer.

Read [SECURITY.md](SECURITY.md), [Approvals](docs/approvals.md), and [Sandboxing](docs/SANDBOX.md) before connecting important accounts.

## How it fits with T3 Code

T3 Code runs the agents, models, subagents, browser, and scheduler. Threebot adds faces, memory, a Vault, Rooms, and a phone app.

Every Bot is a real T3 Code thread you can open and take over in T3 Code anytime. Bots use any T3 Code provider (Claude, Codex, Gemini via Antigravity, OpenCode, Grok, Pi, ACP agents, or Ollama), with per-Bot models and fallback chains.

## Phone access

Install Threebot as a web app on iPhone or Android for push alerts, approvals, and live browser control while your computer runs the agents. Enable Tailscale or a password-protected Cloudflare link in **Settings → Remote access**, or use your own domain with [Cloudflare Access](https://threebot.dev/docs/cloudflare-access/). A native Android app is in beta: [download Threebot.apk](https://github.com/swk-tools/threebot/releases/latest/download/Threebot.apk) on your phone. It has no push alerts, Google sign-in or sharing files from other apps yet ([guide](docs/mobile-android.md#6-native-android-app-beta)). A native [iPhone](docs/mobile-ios.md) app is in beta too.

## Data and privacy

Your Bots, chats, memory, and encrypted Vault live on your machine in `~/.threebot`, with no Threebot server in the path. Whatever a Bot works on goes to the AI provider you chose and any apps you connect (local models like Ollama stay on your hardware).

Threebot listens on `127.0.0.1:3780` with no sign-in until you add Tailscale, a password, or Cloudflare Access. Anonymous usage stats are off by default and previewed before sending ([PRIVACY.md](PRIVACY.md)).

## Updates

Stable installs update automatically when Bots are idle, or via **Settings → Updates** and `threebot update` (opt into Nightly in Settings). Updates verify downloads and roll back automatically if startup fails. See [Releases](https://github.com/swk-tools/threebot/releases) and [Roadmap](https://threebot.dev/roadmap/).

## Docs and comparisons

Offline Markdown guides ship with every install; browse all docs at [threebot.dev/docs](https://threebot.dev/docs/).

- Subscriptions & models: [existing Claude, Codex & Gemini subscriptions](https://threebot.dev/docs/existing-subscriptions/), [multi-provider fallback](https://threebot.dev/docs/multi-provider-fallback/)
- Phone & servers: [phone access](docs/phone-access.md), [24/7 home server routines](https://threebot.dev/docs/home-server-routines/), [Cloudflare Access](https://threebot.dev/docs/cloudflare-access/), [self-hosting](docs/self-hosting.md)
- Reference: [routines](docs/routines.md), [Vault](docs/vault.md), [MCP & apps](docs/mcp.md), [themes](docs/themes.md), [architecture](docs/architecture.md), [troubleshooting](docs/troubleshooting.md)
- Comparisons: [vs Grok Bot](https://threebot.dev/vs/grok-bot/), [vs OpenClaw](https://threebot.dev/vs/openclaw/), [Threebot for Hermes](https://threebot.dev/hermes/) ([migration](docs/migrate-from-hermes.md))

Contributions welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits and license

Threebot stands on [T3 Code](https://t3.codes) ([GitHub](https://github.com/pingdotgg/t3code)), made by T3 Tools Inc. and [its contributors](https://github.com/pingdotgg/t3code/graphs/contributors). The threads, subagents, scheduled tasks, browser, secure requests, MCP Gateway, and visualizations protocol are all theirs.

Connected apps use T3 Code's MCP servers, [`swk-tools/threebot-catalog`](https://github.com/swk-tools/threebot-catalog), and optionally [Executor](https://executor.sh). UX also draws design inspiration from [`tarunravi/t4code`](https://github.com/tarunravi/t4code). The type is [Rubik](https://fonts.google.com/specimen/Rubik). The launch film [At Home](https://threebot.dev/#film) by Jaime Nistal features ["Out of My Mind" by Ye](https://www.youtube.com/watch?v=mimgWuGJKqE). Full third-party notices are in [NOTICE](NOTICE).

Threebot is an independent project, not affiliated with or endorsed by T3 Tools Inc. or any project cited as inspiration. MIT licensed; see [LICENSE](LICENSE).
