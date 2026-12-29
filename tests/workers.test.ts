import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { isolateHome, until } from "./helpers.js";

const { restore } = isolateHome("clautel-workers-test-");
const { WorkerPool, keepPolling } = await import("../src/workers.js");
after(restore);

/** Telegram's side of long polling: one poller per bot, a second one throws out the first. */
function fakeTelegram() {
  const telegram = { online: true, polls: 0, conflicts: 0, kick: undefined as (() => void) | undefined };
  const connect = (id = 7) => {
    const bot = new Bot(`${id}:TEST`);
    bot.api.config.use(async (_prev, method, _payload, signal) => {
      if (!telegram.online) return { ok: false, error_code: 500, description: "offline" } as never;
      if (method === "getMe") return { ok: true, result: { id, is_bot: true, first_name: "t", username: "test_bot" } } as never;
      if (method !== "getUpdates") return { ok: true, result: true } as never;
      if (!signal) return { ok: true, result: [] } as never; // stop() confirming the last update
      telegram.polls++;
      telegram.kick?.();
      return new Promise((resolve) => {
        telegram.kick = () => {
          telegram.conflicts++;
          resolve({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" } as never);
        };
        signal.addEventListener("abort", () => {
          telegram.kick = undefined;
          resolve({ ok: true, result: [] } as never);
        });
      });
    });
    return bot;
  };
  return { telegram, connect };
}

const config = { id: 7, token: "7:TEST", username: "test_bot", workingDir: "/tmp" };

function pool(connect: () => Bot) {
  const created: Bot[] = [];
  const aborted: number[] = [];
  const workers = new WorkerPool(
    (botConfig) => {
      const bot = connect();
      created.push(bot);
      return {
        config: botConfig,
        bot,
        bridge: { abortAll: () => aborted.push(botConfig.id) } as never,
        tunnelManager: { closeAll: async () => {} } as never,
      };
    },
    { retryMs: [20] }
  );
  return { workers, created, aborted };
}

describe("WorkerPool", () => {
  it("reconnects the same bot after a conflict, without stopping Claude", async () => {
    const { telegram, connect } = fakeTelegram();
    const { workers, created, aborted } = pool(connect);
    workers.start(config);
    await until(() => telegram.polls === 1, "the first poll");
    telegram.kick!();
    await until(() => telegram.polls === 2, "the bot to reconnect");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(telegram.polls, 2, "only one copy is polling");
    assert.equal(created.length, 1);
    assert.deepEqual(aborted, []);
    await workers.stopAll();
  });

  it("connects a bot that was added while Telegram was unreachable", async () => {
    const { telegram, connect } = fakeTelegram();
    telegram.online = false;
    const { workers } = pool(connect);
    workers.start(config);
    assert.equal(workers.has(7), true, "it can be listed and removed meanwhile");
    await new Promise((resolve) => setTimeout(resolve, 60));
    telegram.online = true;
    await until(() => telegram.polls === 1, "the bot to connect");
    await workers.stopAll();
  });

  it("never runs a bot twice", async () => {
    const { telegram, connect } = fakeTelegram();
    const { workers } = pool(connect);
    workers.start(config);
    await until(() => telegram.polls === 1, "the first poll");
    assert.throws(() => workers.start(config), /already running/);
    await workers.stopAll();
  });

  it("stays stopped, even when stopped while waiting to reconnect", async () => {
    const { telegram, connect } = fakeTelegram();
    const { workers, aborted } = pool(connect);
    workers.start(config);
    await until(() => telegram.polls === 1, "the first poll");
    telegram.kick!();
    await workers.stop(7);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(telegram.polls, 1);
    assert.equal(workers.has(7), false);
    assert.deepEqual(aborted, [7]);
  });
});

describe("keepPolling", () => {
  it("gives up after repeated conflicts when asked to", async () => {
    const { telegram, connect } = fakeTelegram();
    const running = keepPolling(connect(), { signal: new AbortController().signal, retryMs: [5], maxConflicts: 3 });
    const kicker = setInterval(() => telegram.kick?.(), 5);
    await assert.rejects(running, /409/);
    clearInterval(kicker);
    assert.equal(telegram.polls, 3);
  });
});
