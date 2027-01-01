# Clautel

Use [Claude Code](https://github.com/anthropics/claude-code) from your phone via Telegram.

Run one lightweight process on your dev machine. It connects to Telegram via long polling — no server, no public URL, no ngrok. You get a **manager bot** to add/remove project bots, and a **worker bot** per project that gives you full Claude Code access on mobile.

## Install

```bash
npm install -g clautel
```

## Setup

**1. Create a manager bot** — go to [@BotFather](https://t.me/botfather) → `/newbot` → copy the token.

**2. Get your Telegram user ID** — message [@userinfobot](https://t.me/userinfobot) → copy the number.

**3. Configure and start:**

```bash
clautel setup
clautel start
```

## Usage

DM your manager bot to manage project bots:

| Command | Description |
|---|---|
| `/add TOKEN /path/to/repo` | Attach a new worker bot to a project |
| `/bots` | List active bots |
| `/remove @botname` | Stop and remove a bot |
| `/subscribe` | Get a license or upgrade |
| `/subscription` | View license, billing & cancel |
| `/feedback` | Send feedback or report an issue |
| `/cancel` | Cancel current operation |

Then DM each worker bot directly to use Claude Code:

| Command | Description |
|---|---|
| Send any message | Talk to Claude Code |
| Send a photo/document | Include as context |
| `/model` | Switch model, keeping the conversation |
| `/mode` | Choose when Claude asks for approval |
| `/effort` | Choose how thoroughly Claude thinks |
| `/commands` | List your project's commands and skills |
| `/compact` | Summarize the conversation to free up context |
| `/context` | Show what fills the context |
| `/usage` | Show how much of your plan you've used |
| `/yolo` | Skip all approvals, until you send it again or `/new` |
| `/cost` | Show token usage for the session |
| `/session` | Get session ID to continue in CLI |
| `/resume` | Resume a CLI session in Telegram |
| `/preview` | Start dev server and open live preview |
| `/preview <port>` | Open tunnel to a running server |
| `/close` | Close active preview tunnel |
| `/new` | Start a fresh session and stop anything Claude left running |
| `/cancel` | Abort current operation and drop waiting messages |
| `/feedback` | Send feedback or report an issue |

To stop a reply while Claude is writing it, tap **Stop**. What Claude wrote so far stays in the chat.

### Your own commands

The commands and skills in your project's `.claude/commands` and `.claude/skills` appear in the bot's menu. Telegram allows only letters, digits and `_` there, so `/build-fix` is listed as `/build_fix`. Both work.

Your personal commands from `~/.claude` and Claude Code's built-in ones, such as `/code-review`, work too. Commands that need a terminal, such as `/permissions`, don't.

### Approvals

A private chat starts in the same permission mode as Claude Code in your terminal: the `defaultMode` in your Claude Code settings, or else Auto. Change it with `/mode`, even while Claude is working:

| Mode | What Claude asks for |
|---|---|
| Auto | Nothing in most cases. A safety check blocks risky actions |
| Accept edits | Most commands, but not file edits |
| Manual | File edits and most commands |

Some models don't have Auto. Claude then uses Manual until you switch to a model that has it.

**Always Allow** saves the same rule as in the terminal, to `.claude/settings.local.json` in your project. The message says what the rule covers, such as `npm test *`.

**Group chats** start in Manual, because anyone in the group can write to Claude. Only you, the bot's owner, can change that. There, Always Allow lasts for the conversation and saves nothing to your project.

Claude Code's `bypassPermissions` mode is never used. If your settings ask for it, the chat starts in Auto.

### Background Work

Claude keeps working between messages. A dev server, watcher or cron job it starts stays up after it replies, and the bot messages you when one has news. Try "check the deploy every 5 minutes and tell me when it's live".

This lasts until you send `/new` or the daemon stops. For tasks that should survive a restart, use `/schedule`.

### Live Preview

Preview your dev server on your phone with a public URL — powered by [ngrok](https://ngrok.com).

| Command | Description |
|---|---|
| `/preview` | Claude starts the dev server, and you get a link to it |
| `/preview <port>` | Open a tunnel to an already-running server |
| `/close` | Close an active preview tunnel |

When you run `/preview` without a port, Claude starts the dev server and Clautel opens the tunnel. You don't need to install ngrok. You can also pass a port directly (e.g. `/preview 3000`) to tunnel an existing server instantly.

You'll be prompted for a free ngrok auth token on first use, or you can set it up during `clautel setup`.

### Session Continuity

Switch seamlessly between CLI and Telegram:

```bash
# Start in CLI, continue on Telegram
claude                        # work on your laptop
# then in Telegram: /resume   # pick it up on your phone

# Start on Telegram, continue in CLI
# in Telegram: /session       # get the session ID
claude --resume <session-id>  # continue in your terminal
```

Conversation history is shown when resuming, so you can pick up where you left off.

## CLI

```bash
clautel setup              # configure token, user ID, and license
clautel start              # start daemon in background
clautel stop               # stop daemon
clautel status             # check if running, and what to do if not
clautel logs               # tail logs (Ctrl+C to exit)
clautel activate <key>     # activate a license key
clautel deactivate         # free this machine's activation slot
clautel license            # show current license status
clautel install-service    # install as a service (macOS launchd / Linux systemd)
clautel uninstall-service  # remove the service
```

## Updating

```bash
npm install -g clautel@latest
clautel stop && clautel start
```

## Architecture

```
┌─────────────┐      ┌──────────────┐      ┌──────────────────┐
│  Telegram    │◄────►│  Manager Bot │      │  Anthropic API   │
│  (your phone)│      │  (add/remove)│      │  (Claude)        │
└─────────────┘      └──────┬───────┘      └────────▲─────────┘
                            │                        │
                     ┌──────▼───────┐        ┌───────┴────────┐
                     │  Daemon      │───────►│  Claude Agent   │
                     │  (daemon.ts) │        │  SDK (query)    │
                     └──────┬───────┘        └────────────────┘
                            │
                ┌───────────┼───────────┐
                ▼           ▼           ▼
         ┌──────────┐┌──────────┐┌──────────┐
         │ Worker 1 ││ Worker 2 ││ Worker N │
         │ (repo A) ││ (repo B) ││ (repo N) │
         └──────────┘└──────────┘└──────────┘
```

- **Daemon** — single background process, manages bots and license
- **Manager bot** — Telegram bot to add/remove project workers
- **Worker bots** — one per project directory, full Claude Code access
- **License client** — validates against `license.clautel.com` (Ed25519 signed tokens)

## Data Flow

| Connection | Destination | What's sent |
|---|---|---|
| Telegram Bot API | `api.telegram.org` | Messages, photos, documents (long polling) |
| Anthropic API | Via Claude Agent SDK | Your prompts + project files (as needed by Claude) |
| License proxy | `license.clautel.com` | License key + hashed instance ID |
| ngrok (optional) | `ngrok.com` | Dev server tunnel (only when you use `/preview`) |

No telemetry, no analytics, no tracking. The daemon only contacts the services listed above.

## Security & Transparency

This project is source-available. You can audit every line of code that runs on your machine.

- See [SECURITY.md](SECURITY.md) for full details on network connections, local storage, and how to verify
- All local files stored in `~/.clautel/` with `0600` permissions
- Verify network connections yourself: `lsof -i -P | grep node` while the daemon runs
- License validation uses Ed25519 signed tokens — the private key lives in Cloudflare secrets, not in this repo

## Requirements

- Node.js >= 20
- [Claude Code](https://github.com/anthropics/claude-code) installed and authenticated on the machine running the daemon

## License

MIT. See [LICENSE](LICENSE) for full terms.

## Contributing

Contributions are welcome! Here's how to get started:

```bash
git clone https://github.com/AnasNadeem/clautel.git
cd clautel
npm install
npm run build
npm test          # all tests should pass
```

To run locally during development:

```bash
npm run dev       # watch mode with auto-restart
```

Then open a PR against `main`. See [CONTRIBUTING.md](CONTRIBUTING.md) for code style, project structure, and full guidelines.
