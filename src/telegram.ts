import { Bot } from "grammy";
import type { Transformer } from "grammy";

// grammY waits 500 seconds by default. After a laptop wakes up, requests on the
// dead connection would block the bot for that long. Has to exceed the 30 seconds
// that Telegram may take to answer getUpdates.
const REQUEST_TIMEOUT_SECONDS = 60;
const RESEND_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

/** Send a message again after a network failure or rate limit, so no reply is lost. */
export function resendMessages(delaysMs = RESEND_MS): Transformer {
  return async (prev, method, payload, signal) => {
    for (const delay of method === "sendMessage" ? delaysMs : []) {
      let wait = delay;
      try {
        const response = await prev(method, payload, signal);
        if (response.ok || response.error_code !== 429) return response;
        wait = (response.parameters?.retry_after ?? 1) * 1000;
      } catch {
        // Telegram could not be reached
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return prev(method, payload, signal);
  };
}

export function createBot(token: string): Bot {
  const bot = new Bot(token, { client: { timeoutSeconds: REQUEST_TIMEOUT_SECONDS } });
  bot.api.config.use(resendMessages());
  return bot;
}
