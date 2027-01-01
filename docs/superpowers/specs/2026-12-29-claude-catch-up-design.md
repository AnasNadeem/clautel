# Catching up with Claude: design

Date: 2026-12-29. Status: phases 1 and 2 are merged, phase 3 has started.

Clautel was last updated in April 2026 and runs on Claude Agent SDK `0.2.52`. The
current SDK is `0.3.358`. This document covers what that gap broke, what is out of
date, and the three releases that close it.

## Phase 1: 2.5.0, fixes

No new features and no SDK upgrade.

| Problem | Fix |
|---|---|
| `^0.2.52` let npm install SDK `0.2.141`, which we never tested. There, processes started in the background die when Claude's reply ends, taking the dev server that `/preview` starts with them. | Pin the exact SDK version. A test guards the pin. |
| Claude ran on the SDK's minimal system prompt, not Claude Code's. | Request the `claude_code` preset. |
| `/resume` found nothing when the project path had a dot, underscore or space, was a symlink, or was very long. It also ignored `CLAUDE_CONFIG_DIR`. | Name the session folder the way Claude Code does. |
| A scheduled task wiped the chat's session, and messages sent while it ran could get stuck in the queue. | Run scheduled tasks in a session of their own. `/cancel` still stops them. |
| Files sent while Claude was busy were deleted before their turn, and Retry lost its file. Two files with the same name overwrote each other. | Each message owns its files. They are deleted when that message is done, or kept for Retry if it failed. |
| "Always Allow" on one Bash command allowed every Bash command. | For Bash, remember the exact command. The button now says what it covers. |
| We claimed Node 18, but `node-cron` 4.7 needs Node 20. | Require Node 20. CI runs 20, 22 and 24. |

### Changes in behaviour

- A scheduled result no longer becomes the chat's current session. To continue from
  one, pick it in `/resume`.
- "Always Allow" on Bash asks again for a different command.

## Phase 2: 3.0.0, SDK upgrade

Move to the current SDK and keep one live session per chat, using streaming input,
instead of starting a process for every message.

This has to be one step. On newer SDKs a background process lives only as long as its
session, so raising the version alone would break `/preview` again. In trials with
`0.3.358`, a live session:

- kept a background process running after the reply,
- switched models without losing the conversation,
- was interrupted and carried on in the same session,
- delivered the results of Claude's own cron jobs (issue #31).

Sessions created with `0.2.52` resumed on `0.3.358`.

Work items:

- **Sessions.** Own the live session per chat: start, idle shutdown, crash recovery,
  resume after a daemon restart.
- **Models.** Fill `/model` from the SDK's `supportedModels()`. Map saved choices that
  are no longer offered to a current model.
- **Session list.** Use the SDK's `listSessions()` and `getSessionMessages()` in place
  of our own file parsing.
- **Search tools.** Name `Grep` and `Glob` in `allowedTools`. Without that, newer SDKs
  search through Bash, which causes more approval prompts.
- **Tool names.** Handle `Agent` and the `Task*` tools that replaced `TodoWrite`.
- **Permissions.** Stop using bypass mode, which Claude Code refuses when running as
  root. For `/yolo` and scheduled tasks, Clautel approves each request itself, so
  `/yolo` can also be switched while Claude is working.
- **Compile errors.** Two are known: the stream event cast in `claude.ts`, and the
  `cron` type namespace in `scheduler.ts`.
- **Install size.** The new SDK ships a native binary per platform. A trial install
  took about 400 MB, against 165 MB for this repo's `node_modules` today.

Decided while building it:

- **Whose turn is it?** Claude now also takes turns of its own. Every result names the
  messages it answers. A result that names none goes to the chat as a "Background
  update" and never into the reply to another message.
- **Idle sessions.** An idle process holds about 170 MB, so it ends after 30 minutes and
  the next message resumes the session. It stays while a background task or cron job
  exists.
- **CLI handoff.** A live process doesn't notice when the same session continues in the
  CLI. Before each message we check whether the session file ends with a message we never
  saw, and reload the session if so.
- **Default model.** Until the user picks one, Claude Code decides, which includes the
  model in the user's own Claude Code settings.

### Reliability, found while testing on a real install

- **Bots stopped working after the laptop slept.** The health check restarted a bot
  whenever one request failed. Without a network, checks overlapped and each started its
  own copy of every bot. Telegram allows one connection per bot, so the copies threw each
  other out forever. Now each bot has one connection, which reconnects by itself, and
  the health check is gone. An outage no longer stops what Claude is doing either.
- **The service broke when Clautel or Node moved.** The service file holds absolute
  paths. `clautel start` now rewrites it, `clautel status` names the missing file, and
  launchd and systemd stop trying when the script is gone.
- **The log grew without limit** when running as a service. It is now rotated at 5 MB.
- **Replies were lost** when Telegram couldn't be reached at that moment. They are sent
  again.
- **Without a valid license** the daemon exited, and the service manager restarted it
  every few seconds. It now stays up and checks again every 5 minutes.
- **`/preview` without a port** asked Claude to install ngrok and to read its token from
  Clautel's config file, which also holds the bot token. Claude now only starts the
  server and names the port. Clautel opens the tunnel, and closes it after 30 minutes
  without activity or on `/new`.
- **Unanswered questions** picked the first option after two hours. Claude is now told
  that nobody answered.
- **Long commands** were denied because Telegram refused the message. They are now
  shown in several messages.

## Phase 3: 3.1.0, features

Done:

- **Permission modes.** Clautel always asked before each command, while the CLI has
  started in auto mode since 2.1.283. Private chats now start in the mode the CLI would
  use, and `/mode` changes it. What follows from that:
  - Auto mode doesn't look at who is asking, so group chats still ask. Only the owner
    can change this.
  - A repository's own settings can ask for more approvals, never for fewer.
  - In auto mode Claude Code settles most calls itself. Whatever still reaches Clautel
    needs a person, so Clautel approves none of it by itself.
  - Claude Code leaves auto mode for a model that doesn't have it, and doesn't return.
    Clautel asks for it again after a model switch.
  - "Always Allow" applies the rule that Claude Code suggests, and says what it covers.
    It isn't offered when Claude Code advises against it.
  - `/yolo` runs in manual mode, where Clautel approves every request, because auto mode
    could still block one.

- **Claude's own commands.** `/compact`, `/context` and `/usage` already worked when
  typed, but nothing said so. They are now in the menu and in `/help`. In groups the
  sender's tag and the bot's name kept Claude from recognizing them.
- **Effort.** `/effort` is remembered per chat. Claude Code's own command lasts only as
  long as its process, which ends after 30 idle minutes.
- **Questions with several answers.** Options can be ticked, and a typed answer is added
  to the ticked ones.
- **Plan limits.** The chat gets a message when a limit comes close, once per threshold.
- **Tables.** Telegram has none, so each row becomes a list item.
- **Project commands and skills in the bot menu** (idea and first version: PR #30).
  Claude Code itself is asked for the list, so names, skills and subfolders match the
  terminal. Telegram's names can't contain `-` or `:`, and Claude doesn't know
  `/build_fix`, so the bot translates it back to `/build-fix`. Asking for the list skips
  the project's hooks and MCP servers, which would otherwise run each time the bot starts.
- **A Stop button.** In private chats it is Telegram's own button for streamed drafts. In
  groups, which have no drafts, it is a button on the message being written. It stops only
  the current reply; `/cancel` also drops the waiting messages.

Planned:

- Telegram's richer message formatting

## Testing

Unit tests drive the real bridge and the real worker bot. Only the SDK's `query()` and
Telegram's network calls are replaced. Each phase also gets a live check against the
real SDK, because the `/preview` problem would not have shown up in unit tests.
