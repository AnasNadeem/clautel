import { randomUUID } from "node:crypto";
import type {
  EffortLevel,
  Options,
  PermissionMode,
  Query,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKUserMessage,
  SlashCommand,
  query,
} from "@anthropic-ai/claude-agent-sdk";

/** Our side of a live session: a stream of messages that stays open. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly messages: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;

  push(message: SDKUserMessage): void {
    this.messages.push(message);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      const next = this.messages.shift();
      if (next) yield next;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

export interface TurnHandlers {
  signal: AbortSignal;
  /** Everything Claude sends while answering, except the final result. */
  onMessage: (message: SDKMessage) => void;
  /** What was streamed so far belonged to a background turn, not to this one. */
  onRestart: () => void;
}

interface Turn extends TurnHandlers {
  id: string;
  resolve: (result: SDKResultMessage | null) => void;
  reject: (error: Error) => void;
}

export interface SessionEvents {
  onSessionId: (sessionId: string) => void;
  /** Claude finished a turn nobody asked for: a cron job or a background task. */
  onBackgroundResult: (result: SDKResultMessage) => void;
  onRateLimit: (info: SDKRateLimitInfo) => void;
  /** Claude's commands, at the start and when they change. */
  onCommands: (commands: SlashCommand[]) => void;
  onEnd: (info: { crashed: boolean; hadBackgroundWork: boolean }) => void;
}

/**
 * One Claude process that stays open across messages, so that background
 * processes, cron jobs and the conversation outlive a single reply.
 *
 * Claude also takes turns of its own here. Every result names the messages it
 * answers, which is how those turns are told apart from replies to the user.
 */
export class LiveSession {
  private readonly inbox = new Inbox();
  private readonly query: Query;
  private pending: Turn[] = []; // sent and not answered yet, oldest first
  private running = false;
  private current: Turn | null = null; // null while a background turn runs
  private closed = false;
  private ended = false;
  private interrupted = false;
  private idleTimer?: NodeJS.Timeout;
  private model: string | undefined;
  private wantedMode: PermissionMode;
  private currentMode: PermissionMode;
  private lastTurnEnd: number | null = null;
  private readonly recentIds = new Set<string>();

  private taskCount = 0;
  private readonly cronCalls = new Set<string>(); // CronCreate calls without a result yet
  private readonly wakeups = new Map<string, number>(); // cron job id → when it expires

  constructor(
    runQuery: typeof query,
    options: Options,
    private readonly events: SessionEvents,
    private readonly timeouts: { idleMs: number; interruptMs: number }
  ) {
    this.model = options.model;
    this.wantedMode = this.currentMode = options.permissionMode ?? "default";
    this.query = runQuery({ prompt: this.inbox, options });
    void this.read();
    this.query.supportedCommands().then(events.onCommands, () => {}); // fails if the process does
  }

  get backgroundTaskCount(): number {
    return this.taskCount;
  }

  /** When Claude last finished a turn, or null while it is busy or hasn't yet. */
  get idleSince(): number | null {
    return this.running ? null : this.lastTurnEnd;
  }

  /** The permission mode Claude is really in, which isn't always the one asked for. */
  get mode(): PermissionMode {
    return this.currentMode;
  }

  /** Whether a message in the session file came from the latest turn here. */
  hasSeen(messageId: string): boolean {
    return this.recentIds.has(messageId);
  }

  async setModel(model: string | undefined): Promise<void> {
    if (model === this.model) return;
    clearTimeout(this.idleTimer); // a message is about to follow
    try {
      await this.query.setModel(model);
      this.model = model;
      // Claude leaves auto mode for a model that doesn't have it, and never returns by itself
      if (this.wantedMode === "auto" && this.currentMode === "default") await this.setMode("auto");
    } catch (error) {
      this.startIdleTimer();
      throw error;
    }
  }

  /** Change the permission mode, also in the middle of a reply. Returns the mode now in effect. */
  async setMode(mode: PermissionMode): Promise<PermissionMode> {
    const enter = async (next: PermissionMode) => {
      this.currentMode = (await this.query.setPermissionMode(next))?.mode ?? next;
    };
    this.wantedMode = mode;
    try {
      await enter(mode);
    } catch (error) {
      if (mode === "default") throw error;
      await enter("default"); // refused, like auto mode with some models
    }
    return this.currentMode;
  }

  /** Change the effort level, also in the middle of a reply. Undefined is the model's default. */
  setEffort(effort: EffortLevel | undefined): Promise<void> {
    return this.query.applyFlagSettings({ effortLevel: effort ?? null });
  }

  /** Send a message. Resolves with Claude's result, or null if it was cancelled. */
  send(prompt: string, handlers: TurnHandlers): Promise<SDKResultMessage | null> {
    if (handlers.signal.aborted) return Promise.resolve(null);
    if (this.closed) return Promise.reject(new Error("Claude's process ended unexpectedly"));
    clearTimeout(this.idleTimer);
    return new Promise((resolve, reject) => {
      const turn: Turn = { ...handlers, id: randomUUID(), resolve, reject };
      this.pending.push(turn);
      if (!this.running) {
        this.running = true;
        this.current = turn;
      }
      handlers.signal.addEventListener("abort", () => this.cancel(turn), { once: true });
      this.inbox.push({
        type: "user",
        uuid: turn.id as SDKUserMessage["uuid"],
        message: { role: "user", content: prompt },
        parent_tool_use_id: null,
      });
    });
  }

  /** Stop a turn that Claude started by itself. False if there is none. */
  interruptBackgroundTurn(): boolean {
    if (this.closed || !this.running || this.current) return false;
    this.interrupt();
    return true;
  }

  /** End the process, and with it everything it runs in the background. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.inbox.close();
    this.query.close();
    this.end();
  }

  private cancel(turn: Turn): void {
    if (!this.pending.includes(turn)) return;
    this.interrupt();
    setTimeout(() => {
      if (this.pending.includes(turn)) this.close();
    }, this.timeouts.interruptMs).unref();
  }

  private interrupt(): void {
    this.interrupted = true;
    this.query.interrupt().catch(() => this.close());
  }

  private async read(): Promise<void> {
    let error = new Error("Claude's process ended unexpectedly");
    try {
      for await (const message of this.query) this.handle(message);
    } catch (err) {
      error = err instanceof Error ? err : new Error(String(err));
    }
    this.end(error);
  }

  private end(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    const crashed = !this.closed;
    this.closed = true;
    this.inbox.close();
    clearTimeout(this.idleTimer);
    for (const turn of this.pending.splice(0)) {
      if (crashed && error && !turn.signal.aborted) turn.reject(error);
      else turn.resolve(null);
    }
    this.events.onEnd({ crashed, hadBackgroundWork: this.hasBackgroundWork() });
  }

  private handle(message: SDKMessage): void {
    if (this.closed) return;
    this.trackBackgroundWork(message);
    if (message.type === "system" && "permissionMode" in message && message.permissionMode) {
      this.currentMode = message.permissionMode;
    }
    if (message.type === "rate_limit_event") this.events.onRateLimit(message.rate_limit_info);
    if (message.type === "system" && message.subtype === "commands_changed") this.events.onCommands(message.commands);
    if (message.type === "system" && message.subtype === "init") {
      this.recentIds.clear();
      for (const turn of this.pending) this.recentIds.add(turn.id);
    }
    if ("uuid" in message && message.uuid) this.recentIds.add(message.uuid);

    if (message.type === "result") {
      this.finishTurn(message);
      return;
    }
    if (message.type === "system" && message.subtype === "init") {
      this.running = true; // if it wasn't, this turn is Claude's own and current is null
      this.events.onSessionId(message.session_id);
      if (this.current?.signal.aborted) this.interrupt(); // cancelled while it waited
    }
    this.current?.onMessage(message);
  }

  private finishTurn(result: SDKResultMessage): void {
    const ids = result.user_message_uuids ?? [];
    const answered = this.pending.filter((turn) => ids.includes(turn.id));
    // When Claude fails before reading the message, the result names none
    if (answered.length === 0 && result.subtype !== "success" && this.current) answered.push(this.current);

    this.pending = this.pending.filter((turn) => !answered.includes(turn));
    for (const turn of answered) turn.resolve(turn.signal.aborted ? null : result);

    if (answered.length === 0) {
      if (!this.interrupted) this.events.onBackgroundResult(result);
      this.current?.onRestart();
    }

    this.interrupted = false;
    this.lastTurnEnd = Date.now();
    this.current = this.pending[0] ?? null;
    this.running = this.current !== null;
    this.startIdleTimer();
  }

  private startIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.running || this.hasBackgroundWork()) this.startIdleTimer();
      else this.close();
    }, this.timeouts.idleMs).unref();
  }

  private hasBackgroundWork(): boolean {
    return this.taskCount > 0 || [...this.wakeups.values()].some((expires) => expires > Date.now());
  }

  /** Note what would be lost if the process ended now. */
  private trackBackgroundWork(message: SDKMessage): void {
    if (message.type === "system" && message.subtype === "background_tasks_changed") {
      this.taskCount = message.tasks.length;
    } else if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        const input = block.input as { id?: string; delaySeconds?: number };
        if (block.name === "CronCreate") this.cronCalls.add(block.id);
        else if (block.name === "CronDelete" && input.id) this.wakeups.delete(input.id);
        else if (block.name === "ScheduleWakeup") {
          this.wakeups.set("wakeup", Date.now() + (input.delaySeconds ?? 0) * 1000);
        }
      }
    } else if (message.type === "user" && Array.isArray(message.message.content)) {
      const job = message.tool_use_result as { id?: string; maxAgeMs?: number } | undefined;
      for (const block of message.message.content) {
        if (block.type !== "tool_result" || !this.cronCalls.delete(block.tool_use_id)) continue;
        if (job?.id) this.wakeups.set(job.id, Date.now() + (job.maxAgeMs ?? 0));
      }
    }
  }
}
