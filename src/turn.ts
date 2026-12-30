import path from "node:path";
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SendCallbacks, TokenUsage } from "./claude.js";
import { logStatus, logTool } from "./log.js";

const THINKING_ROTATE_MS = 2000;

// Claude Code-style spinner words shown during thinking
const THINKING_WORDS = [
  "Thinking...",
  "Reasoning...",
  "Analyzing...",
  "Contemplating...",
  "Processing...",
  "Investigating...",
  "Considering...",
  "Evaluating...",
  "Synthesizing...",
  "Formulating...",
  "Pondering...",
  "Deliberating...",
  "Examining...",
  "Deciphering...",
];

export function formatToolStatus(toolName: string, detail?: string): string {
  const toolVerbs: Record<string, string> = {
    Read: "Reading",
    Bash: "Running",
    Edit: "Editing",
    Write: "Writing",
    Glob: "Searching files",
    Grep: "Searching code",
    WebSearch: "Searching",
    WebFetch: "Fetching",
    Agent: "Running agent",
    Task: "Running agent",
    TaskCreate: "Updating tasks",
    TaskUpdate: "Updating tasks",
    Skill: "Using skill",
    Monitor: "Watching",
    CronCreate: "Scheduling",
    NotebookEdit: "Editing notebook",
    EnterPlanMode: "Planning",
    ExitPlanMode: "Finalizing plan",
  };
  const verb = toolVerbs[toolName] || `Using ${toolName}`;
  return detail ? `${verb}: ${detail}` : `${verb}...`;
}

// Full path/detail for terminal logs
export function toolDetail(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
      return String(input.file_path || "");
    case "Bash":
      return String(input.command || "").slice(0, 80);
    case "Glob":
      return String(input.pattern || "");
    case "Grep":
      return String(input.pattern || "");
    default:
      return "";
  }
}

// Short detail for Telegram status (filename only, truncated commands)
export function toolStatusDetail(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
      return path.basename(String(input.file_path || ""));
    case "NotebookEdit":
      return path.basename(String(input.notebook_path || ""));
    case "Bash":
      return String(input.command || "").slice(0, 60);
    case "Glob":
      return String(input.pattern || "");
    case "Grep":
      return `"${String(input.pattern || "").slice(0, 40)}"`;
    case "WebSearch":
      return `"${String(input.query || "").slice(0, 40)}"`;
    case "WebFetch":
      return String(input.url || "").slice(0, 50);
    case "Skill":
      return String(input.skill || "");
    default:
      return "";
  }
}

/** Turns the messages Claude sends during one turn into callbacks for the chat. */
export class TurnReporter {
  private readonly spinner: NodeJS.Timeout;
  private authFailed = false;
  private compacted = false;

  constructor(private readonly callbacks: SendCallbacks, private readonly tag: string) {
    let word = Math.floor(Math.random() * THINKING_WORDS.length);
    this.spinner = setInterval(() => {
      word = (word + 1) % THINKING_WORDS.length;
      this.status(THINKING_WORDS[word]);
    }, THINKING_ROTATE_MS);
  }

  stopSpinner(): void {
    clearInterval(this.spinner);
  }

  private status(text: string): void {
    this.callbacks.onStatusUpdate(text);
    logStatus(text, this.tag);
  }

  handle(message: SDKMessage): void {
    if (message.type === "assistant") {
      if (message.error === "authentication_failed") this.authFailed = true;
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        const input = block.input as Record<string, unknown>;
        this.stopSpinner(); // tool status is more informative
        logTool(block.name, toolDetail(block.name, input), this.tag);
        this.callbacks.onStatusUpdate(formatToolStatus(block.name, toolStatusDetail(block.name, input)));
      }
    }
    if (message.type === "system" && message.subtype === "status" && message.status === "compacting") {
      this.status("Compacting the conversation...");
    }
    if (message.type === "system" && message.subtype === "compact_boundary") this.compacted = true;
    // A rule or auto mode's safety check said no. Claude is told why.
    if (message.type === "system" && message.subtype === "permission_denied") this.status(`Blocked: ${message.tool_name}`);
    if (message.type !== "stream_event") return;

    const { event } = message;
    if (event.type === "content_block_start") {
      if (event.content_block.type === "tool_use") this.status(formatToolStatus(event.content_block.name));
      else if (event.content_block.type === "thinking") this.status("Thinking deeply...");
    } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      this.stopSpinner();
      this.callbacks.onStreamChunk(event.delta.text);
    }
  }

  /** Report the outcome. Returns the tokens used, or null if it failed. */
  finish(result: SDKResultMessage): TokenUsage | null {
    this.stopSpinner();
    if (result.subtype !== "success") {
      this.callbacks.onError(new Error(result.errors?.join(", ") || "Claude query failed"));
      return null;
    }

    let text = result.result || (this.compacted ? "The conversation is compacted." : ""); // /compact itself says nothing
    if (this.authFailed) {
      text = `Claude Code could not sign in: ${text}\n\nTo fix it, run these commands on the machine Clautel runs on:\n1. claude auth login\n2. clautel stop && clautel start`;
    }
    const usage: TokenUsage = {
      inputTokens: result.usage?.input_tokens || 0,
      outputTokens: result.usage?.output_tokens || 0,
      cacheCreationTokens: result.usage?.cache_creation_input_tokens || 0,
      cacheReadTokens: result.usage?.cache_read_input_tokens || 0,
    };
    this.callbacks.onResult({ text, usage, turns: result.num_turns || 0, durationMs: result.duration_ms || 0 });
    return usage;
  }
}
