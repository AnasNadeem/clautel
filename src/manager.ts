import fs from "node:fs";
import { Bot } from "grammy";
import { createBot } from "./telegram.js";
import { config } from "./config.js";
import type { BotConfig } from "./store.js";
import { getLicenseInfo, getPaymentUrl, getCustomerPortalUrl, detectClaudePlan, getPlanLabel, getLicensePlan, getBotLimit } from "./license.js";
import { escapeHtml } from "./formatter.js";
import { loadSchedules } from "./scheduler.js";

export interface ManagerCallbacks {
  startWorker: (botConfig: BotConfig) => Promise<void>;
  stopWorker: (botId: number) => Promise<void>;
  getActiveWorkers: () => ReadonlyMap<number, { config: BotConfig }>;
}

interface ConversationState {
  step: "token" | "path";
  token?: string;
  timer: NodeJS.Timeout;
}

const CONVERSATION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const FEEDBACK_FORM_URL = "https://forms.gle/5r3j1uqK4YP7KWSA9";

export function createManager(callbacks: ManagerCallbacks): Bot {
  const bot = createBot(config.TELEGRAM_BOT_TOKEN);
  const conversations = new Map<number, ConversationState>();

  bot.catch((err) => {
    console.error("[manager] Bot error:", err.message);
  });

  // Owner-only guard
  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== config.TELEGRAM_OWNER_ID) {
      await ctx.reply("Unauthorized.");
      return;
    }
    await next();
  });

  function setConversation(chatId: number, state: Omit<ConversationState, "timer">): void {
    const existing = conversations.get(chatId);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      conversations.delete(chatId);
      bot.api
        .sendMessage(chatId, "Setup timed out. Send /add to try again.")
        .catch(() => {});
    }, CONVERSATION_TIMEOUT_MS);

    conversations.set(chatId, { ...state, timer });
  }

  function clearConversation(chatId: number): void {
    const existing = conversations.get(chatId);
    if (existing) clearTimeout(existing.timer);
    conversations.delete(chatId);
  }

  function formatBotList(): string {
    const workers = callbacks.getActiveWorkers();
    if (workers.size === 0) return "No worker bots active.";

    const lines: string[] = [];
    for (const [, w] of workers) {
      lines.push(`• @${escapeHtml(w.config.username)} — <code>${escapeHtml(w.config.workingDir)}</code>`);
    }
    return lines.join("\n");
  }

  const helpText =
    "<b>Claude Multi-Bot Manager</b>\n\n" +
    "<b>Commands:</b>\n" +
    "/bots — List all active worker bots\n" +
    "/add — Add a new worker bot (interactive)\n" +
    "/add TOKEN /path/to/repo — Add a worker bot (inline)\n" +
    "/remove @username — Remove a worker bot\n" +
    "/remove all — Remove all worker bots\n" +
    "/subscribe — Get a license or upgrade your plan\n" +
    "/subscription — View license status, billing &amp; cancellation\n" +
    "/feedback — Send feedback or report an issue\n" +
    "/cancel — Cancel current operation\n" +
    "/help — Show this help message\n\n" +
    "<b>How to add a bot:</b>\n" +
    "1. Go to @BotFather, create a new bot, copy the token\n" +
    "2. Send: <code>/add TOKEN /path/to/repo</code>\n" +
    "3. DM the new bot and start working!";

  bot.command("start", async (ctx) => {
    const botList = formatBotList();
    await ctx.reply(helpText + "\n\n<b>Active bots:</b>\n" + botList, {
      parse_mode: "HTML",
    });
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(helpText, { parse_mode: "HTML" });
  });

  bot.command("bots", async (ctx) => {
    const botList = formatBotList();
    const plan = getLicensePlan();
    const limit = getBotLimit(plan);
    const count = callbacks.getActiveWorkers().size;
    const header = limit === Infinity
      ? `<b>Active bots (${count}):</b>`
      : `<b>Active bots (${count}/${limit}):</b>`;
    await ctx.reply(header + "\n" + botList, {
      parse_mode: "HTML",
    });
  });

  bot.command("subscribe", async (ctx) => {
    await ctx.reply(
      "<b>Get clautel</b>\n\n" +
        "<b>Pro</b> — $4/mo\n" +
        "• Up to 5 project bots\n\n" +
        "<b>Max</b> — $9/mo\n" +
        "• Unlimited project bots\n" +
        "• Group chat support\n\n" +
        `<a href="${getPaymentUrl("pro")}">Get Pro</a>  |  <a href="${getPaymentUrl("max")}">Get Max</a>\n\n` +
        "After purchase you'll receive a license key via email.\n" +
        "Activate it with:\n" +
        "<code>clautel activate &lt;key&gt;</code>",
      { parse_mode: "HTML" }
    );
  });

  bot.command("subscription", async (ctx) => {
    const info = getLicenseInfo();
    await ctx.reply(
      "<b>Subscription</b>\n\n" +
        `<pre>${info}</pre>\n\n` +
        "<b>Manage billing</b>\n" +
        `<a href="${getCustomerPortalUrl()}">Payment history, invoices &amp; cancellation</a>`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("schedules", async (ctx) => {
    const allSchedules = loadSchedules();
    const workers = callbacks.getActiveWorkers();

    if (allSchedules.length === 0) {
      await ctx.reply("No scheduled tasks across any bots.");
      return;
    }

    const lines: string[] = [];
    for (const [, w] of workers) {
      const botSchedules = allSchedules.filter((s) => s.botId === w.config.id);
      if (botSchedules.length === 0) continue;
      lines.push(`<b>@${escapeHtml(w.config.username)}</b> (${botSchedules.length})`);
      for (const s of botSchedules) {
        lines.push(`  • ${escapeHtml(s.humanLabel)} — ${escapeHtml(s.prompt)}`);
      }
    }

    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  });

  bot.command("cancel", async (ctx) => {
    if (conversations.has(ctx.chat.id)) {
      clearConversation(ctx.chat.id);
      await ctx.reply("Cancelled.");
    } else {
      await ctx.reply("Nothing to cancel.");
    }
  });

  bot.command("feedback", async (ctx) => {
    await ctx.reply(
      "We'd love to hear from you!\n\n" +
        `<a href="${FEEDBACK_FORM_URL}">Open feedback form</a>`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("add", async (ctx) => {
    const args = ctx.match?.trim();

    if (!args) {
      setConversation(ctx.chat.id, { step: "token" });
      await ctx.reply(
        "Send me the bot token from @BotFather.\n\n" +
          "It looks like: <code>123456:ABC-DEF...</code>\n\n" +
          "Send /cancel to abort.",
        { parse_mode: "HTML" }
      );
      return;
    }

    // Inline: /add TOKEN /path/to/repo
    const spaceIdx = args.indexOf(" ");
    if (spaceIdx === -1) {
      await ctx.reply(
        "Usage: <code>/add TOKEN /path/to/repo</code>\n\n" +
          "Or just send <code>/add</code> for interactive setup.",
        { parse_mode: "HTML" }
      );
      return;
    }

    const token = args.slice(0, spaceIdx).trim();
    const dir = args.slice(spaceIdx + 1).trim();

    await addWorkerBot(ctx, token, dir);
  });

  bot.command("remove", async (ctx) => {
    const arg = ctx.match?.trim().replace(/^@/, "");
    if (!arg) {
      await ctx.reply("Usage: <code>/remove @bot_username</code> or <code>/remove all</code>", {
        parse_mode: "HTML",
      });
      return;
    }

    // Remove all workers at once
    if (arg === "all") {
      const workers = callbacks.getActiveWorkers();
      if (workers.size === 0) {
        await ctx.reply("No active workers to remove.");
        return;
      }
      const ids = [...workers.keys()];
      const usernames = [...workers.values()].map((w) => `@${w.config.username}`);
      const errors: string[] = [];
      for (const id of ids) {
        try {
          await callbacks.stopWorker(id);
        } catch (err) {
          errors.push(String(err));
        }
      }
      if (errors.length === 0) {
        await ctx.reply(`Removed all workers: ${usernames.join(", ")}`);
      } else {
        await ctx.reply(`Removed workers with errors:\n${errors.join("\n")}`);
      }
      return;
    }

    const workers = callbacks.getActiveWorkers();
    let foundId: number | null = null;
    for (const [id, w] of workers) {
      if (w.config.username === arg) {
        foundId = id;
        break;
      }
    }

    if (foundId === null) {
      await ctx.reply(`Bot @${arg} not found in active workers.`);
      return;
    }

    try {
      await callbacks.stopWorker(foundId);
      await ctx.reply(`Removed @${arg}. Bot stopped.`);
    } catch (err) {
      console.error(`[manager] Remove @${arg} failed:`, (err as Error).message);
      await ctx.reply(`Error removing @${arg}. Check logs for details.`);
    }
  });

  async function addWorkerBot(
    ctx: { reply: (text: string, opts?: Record<string, unknown>) => Promise<unknown>; chat: { id: number } },
    token: string,
    dir: string
  ): Promise<void> {
    if (!fs.existsSync(dir)) {
      await ctx.reply(`Path does not exist: <code>${escapeHtml(dir)}</code>`, {
        parse_mode: "HTML",
      });
      return;
    }

    if (!fs.statSync(dir).isDirectory()) {
      await ctx.reply(`Path is not a directory: <code>${escapeHtml(dir)}</code>`, {
        parse_mode: "HTML",
      });
      return;
    }

    // Enforce per-plan bot limit
    const plan = getLicensePlan();
    const limit = getBotLimit(plan);
    const currentCount = callbacks.getActiveWorkers().size;
    if (currentCount >= limit) {
      await ctx.reply(
        `You've reached the bot limit for your plan (<b>${limit} bots</b>).\n\n` +
          `Upgrade to <b>Max</b> for unlimited bots.\n\n` +
          `<a href="${getPaymentUrl("max")}">Upgrade to Max ($9/mo)</a>`,
        { parse_mode: "HTML" }
      );
      clearConversation(ctx.chat.id);
      return;
    }

    await ctx.reply("Validating token...");

    let botInfo: { id: number; username: string };
    try {
      const tempBot = new Bot(token);
      const me = await tempBot.api.getMe();
      botInfo = { id: me.id, username: me.username || `bot_${me.id}` };
    } catch (err) {
      console.error("[manager] Token validation failed:", (err as Error).message);
      await ctx.reply("Invalid bot token. Check it and try again.");
      return;
    }

    const workers = callbacks.getActiveWorkers();
    if (workers.has(botInfo.id)) {
      await ctx.reply(
        `Bot @${botInfo.username} is already active. Remove it first with /remove @${botInfo.username}`
      );
      return;
    }

    const botConfig: BotConfig = {
      id: botInfo.id,
      token,
      username: botInfo.username,
      workingDir: dir,
    };

    try {
      await callbacks.startWorker(botConfig);
      await ctx.reply(
        `Added @${escapeHtml(botInfo.username)}\n` +
          `Repo: <code>${escapeHtml(dir)}</code>\n\n` +
          `DM @${escapeHtml(botInfo.username)} to start working!`,
        { parse_mode: "HTML" }
      );
    } catch (err) {
      console.error("[manager] Worker start failed:", (err as Error).message);
      await ctx.reply("Failed to start worker. Check logs for details.");
    }
  }

  // Handle conversational flow for /add
  bot.on("message:text", async (ctx) => {
    const conv = conversations.get(ctx.chat.id);
    if (!conv) return;

    const text = ctx.message.text.trim();

    if (conv.step === "token") {
      if (!/^\d+:[A-Za-z0-9_-]+$/.test(text)) {
        await ctx.reply(
          "That doesn't look like a valid bot token.\n" +
            "It should look like: <code>123456:ABC-DEF...</code>\n\n" +
            "Try again or send /cancel to abort.",
          { parse_mode: "HTML" }
        );
        return;
      }

      setConversation(ctx.chat.id, { step: "path", token: text });
      await ctx.reply(
        "Now send the full path to the repository.\n\nExample: <code>/Users/me/projects/my-app</code>",
        { parse_mode: "HTML" }
      );
      return;
    }

    if (conv.step === "path") {
      clearConversation(ctx.chat.id);
      await addWorkerBot(ctx, conv.token!, text);
      return;
    }
  });

  return bot;
}
