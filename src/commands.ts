import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";

/** What each project bot shows in its menu, before the project's own commands. */
export const WORKER_COMMANDS = [
  { command: "new",        description: "Start a fresh session" },
  { command: "model",      description: "Switch Claude model" },
  { command: "mode",       description: "Choose when Claude asks for approval" },
  { command: "effort",     description: "Choose how thoroughly Claude thinks" },
  { command: "commands",   description: "List your project's commands and skills" },
  { command: "compact",    description: "Summarize the conversation to free up context" },
  { command: "context",    description: "Show what fills the context" },
  { command: "usage",      description: "Show how much of your plan you've used" },
  { command: "cost",       description: "Show token usage for this session" },
  { command: "session",    description: "Get session ID to resume in CLI" },
  { command: "resume",     description: "Resume a CLI session in Telegram" },
  { command: "cancel",     description: "Abort the current operation" },
  { command: "feedback",   description: "Send feedback or report an issue" },
  { command: "help",       description: "Show help" },
  { command: "preview",    description: "Open live preview tunnel to your dev server" },
  { command: "close",      description: "Close active preview tunnel" },
  { command: "schedule",   description: "Add a scheduled task" },
  { command: "schedules",  description: "List scheduled tasks" },
  { command: "unschedule", description: "Remove a scheduled task" },
];

const NOT_IN_MENU = ["start", "yolo"];

// Telegram's limits
const MAX_NAME = 32;
const MAX_MENU = 100;

const MAX_DESCRIPTION = 100; // Telegram allows 256, but shows less

/** A command the user wrote, under a name that works in Telegram. */
export interface OwnCommand {
  command: string;
  description: string;
  argumentHint: string;
}

/** Telegram allows only a-z, 0-9 and _ in commands, so /build-fix becomes /build_fix. */
function telegramName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, MAX_NAME);
}

/** The commands Claude Code offers in a project, and what they are called in Telegram. */
export class ClaudeCommands {
  private readonly own: Array<OwnCommand & { name: string; origin: string }> = [];

  constructor(private readonly all: SlashCommand[]) {
    const taken = new Set([...NOT_IN_MENU, ...WORKER_COMMANDS.map((c) => c.command)]);
    for (const { name, description, argumentHint } of all) {
      // Claude Code labels commands from .claude in the project or the home folder
      const label = description.match(/\s*\((project|user)\)$/);
      const wanted = telegramName(name);
      if (!label || !/[a-z0-9]/.test(wanted)) continue;
      let command = wanted;
      for (let n = 2; taken.has(command); n++) command = `${wanted.slice(0, MAX_NAME - `_${n}`.length)}_${n}`;
      taken.add(command);
      const text = description.slice(0, label.index).replace(/\s+/g, " ").trim();
      this.own.push({
        name,
        origin: label[1],
        command,
        description: text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text,
        argumentHint,
      });
    }
  }

  from(origin: "project" | "user"): OwnCommand[] {
    return this.own
      .filter((c) => c.origin === origin)
      .map(({ command, description, argumentHint }) => ({ command, description, argumentHint }));
  }

  /** What Claude calls a command that was typed in Telegram. Undefined if it has no such command. */
  realName(typed: string): string | undefined {
    const names = (c: SlashCommand) => [c.name, ...(c.aliases ?? [])];
    if (this.all.some((c) => names(c).includes(typed))) return typed;
    const own = this.own.find((c) => c.command === typed);
    return (own ?? this.all.find((c) => names(c).some((name) => telegramName(name) === typed)))?.name;
  }

  menu(): Array<{ command: string; description: string }> {
    const project = this.own.filter((c) => c.origin === "project");
    return [
      ...WORKER_COMMANDS,
      ...project.map((c) => ({ command: c.command, description: c.description || c.name })),
    ].slice(0, MAX_MENU);
  }
}
