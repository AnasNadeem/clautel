import { setTimeout as sleep } from "node:timers/promises";
import { GrammyError } from "grammy";
import type { Bot } from "grammy";
import type { ClaudeBridge } from "./claude.js";
import type { BotConfig } from "./store.js";
import type { TunnelManager } from "./tunnel.js";

const RETRY_MS = [15_000, 30_000, 60_000, 300_000];
const STABLE_MS = 60_000; // connected this long: the next failure is a new problem
const STOP_TIMEOUT_MS = 3000; // bot.stop() talks to Telegram, which may be unreachable

interface PollingOptions {
  signal: AbortSignal;
  onStart?: () => void;
  /** Reject after this many conflicts in a row with another program using the same bot. */
  maxConflicts?: number;
  retryMs?: number[];
}

/**
 * Keep a bot connected to Telegram until `signal` aborts. grammY handles most
 * network errors itself, but gives up on others.
 *
 * Always reconnects the same Bot. Telegram allows one connection per bot, so a
 * second Bot for the same token would throw out the first one, and vice versa,
 * forever.
 */
export async function keepPolling(
  bot: Bot,
  { signal, onStart, maxConflicts = Infinity, retryMs = RETRY_MS }: PollingOptions
): Promise<void> {
  let failures = 0;
  let conflicts = 0;
  while (!signal.aborted) {
    const startedAt = Date.now();
    try {
      // Fails at once without a connection. bot.start() would retry by itself, but
      // wait minutes, then hours, between attempts.
      bot.botInfo = await bot.api.getMe();
      await bot.start({ onStart });
      return; // stopped
    } catch (err) {
      if (signal.aborted) return;
      if (Date.now() - startedAt > STABLE_MS) failures = conflicts = 0;
      if (err instanceof GrammyError && err.error_code === 409 && ++conflicts >= maxConflicts) throw err;
      const wait = retryMs[Math.min(failures++, retryMs.length - 1)];
      const name = bot.isInited() ? bot.botInfo.username : "bot";
      console.error(`[${name}] Disconnected from Telegram, retrying in ${wait / 1000}s: ${(err as Error).message}`);
      await sleep(wait, undefined, { signal }).catch(() => {});
    }
  }
}

export interface Worker {
  config: BotConfig;
  bot: Bot;
  bridge: ClaudeBridge;
  tunnelManager: TunnelManager;
}

interface PoolOptions {
  onStart?: (worker: Worker) => void;
  retryMs?: number[];
}

/** The project bots. Each one runs exactly once, from start() to stop(). */
export class WorkerPool {
  private readonly workers = new Map<number, Worker & { abort: AbortController }>();

  constructor(
    private readonly create: (config: BotConfig) => Worker,
    private readonly options: PoolOptions = {}
  ) {}

  get(botId: number): Worker | undefined {
    return this.workers.get(botId);
  }

  has(botId: number): boolean {
    return this.workers.has(botId);
  }

  /** Every bot, including those that are reconnecting. */
  all(): ReadonlyMap<number, Worker> {
    return this.workers;
  }

  start(config: BotConfig): void {
    if (this.workers.has(config.id)) throw new Error(`@${config.username} is already running`);
    const worker = { ...this.create(config), abort: new AbortController() };
    this.workers.set(config.id, worker);
    void keepPolling(worker.bot, {
      signal: worker.abort.signal,
      onStart: () => this.options.onStart?.(worker),
      retryMs: this.options.retryMs,
    });
  }

  async stop(botId: number): Promise<void> {
    const worker = this.workers.get(botId);
    if (!worker) return;
    this.workers.delete(botId);
    worker.abort.abort();
    worker.bridge.abortAll();
    await Promise.race([
      Promise.allSettled([worker.tunnelManager.closeAll(), worker.bot.stop()]),
      sleep(STOP_TIMEOUT_MS, undefined, { ref: false }),
    ]);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.workers.keys()].map((id) => this.stop(id)));
  }
}
