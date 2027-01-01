import fs from "node:fs";
import path from "node:path";
import { InlineKeyboard, type Bot, type Context, type Filter } from "grammy";
import { createBot } from "./telegram.js";
import { config, DATA_DIR } from "./config.js";
import { ClaudeBridge, EFFORT_LEVELS } from "./claude.js";
import type { OwnCommand } from "./commands.js";
import type { BotConfig } from "./store.js";
import { TunnelManager, parsePort } from "./tunnel.js";
import {
  claudeToTelegram,
  splitMessage,
  formatToolCall,
  escapeHtml,
} from "./formatter.js";
import type { AskUserQuestion, Approval } from "./claude.js";
import { MODE_CHOICES, MODE_LABELS } from "./permissions.js";
import { logUser, logStream, logResult, logError } from "./log.js";
import { checkLicenseForQuery, getPaymentUrl, detectClaudePlan, getLicensePlan } from "./license.js";
import { ScheduleManager, parseScheduleWithClaude, generateScheduleId } from "./scheduler.js";
import type { Schedule } from "./scheduler.js";

const CONFIG_FILE = path.join(DATA_DIR, "config.json");

const TYPING_INTERVAL_MS = 4000;
const EDIT_DEBOUNCE_MS = 1500;
const DRAFT_REFRESH_MS = 20_000; // Telegram removes a draft 30 seconds after its last update
const DRAFT_DEBOUNCE_MS = 300; // Faster updates for sendMessageDraft (no flicker)
const APPROVAL_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours — users interact async on mobile
const FETCH_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB

async function downloadTelegramFile(token: string, filePath: string): Promise<Buffer> {
  const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Telegram file download failed: HTTP ${res.status}`);

  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > MAX_DOWNLOAD_BYTES) {
    throw new Error(`File too large (${(contentLength / 1024 / 1024).toFixed(1)} MB). Max is ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB.`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_DOWNLOAD_BYTES) {
    throw new Error(`File too large (${(buffer.length / 1024 / 1024).toFixed(1)} MB). Max is ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB.`);
  }
  return buffer;
}
const REPLY_PREVIEW_MAX = 500;
const STREAM_MAX_LEN = 4000;
const FEEDBACK_FORM_URL = "https://forms.gle/5r3j1uqK4YP7KWSA9";
const NGROK_SETUP_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes to paste ngrok token
const STOP_KEYBOARD = new InlineKeyboard().text("Stop", "stop");

type ReplyFn = (text: string, other?: { reply_markup?: InlineKeyboard }) => Promise<{ message_id: number }>;

export function createWorker(botConfig: BotConfig, bridge: ClaudeBridge, tunnelManager: TunnelManager, scheduleManager: ScheduleManager): Bot {
  const bot = createBot(botConfig.token);
  const tag = botConfig.username;

  const pendingApprovals = new Map<
    string,
    { resolve: (result: Approval) => void; timer: NodeJS.Timeout; description: string }
  >();
  const pendingPlanActions = new Map<
    string,
    { resolve: (approved: boolean) => void; timer: NodeJS.Timeout }
  >();
  const pendingAnswers = new Map<
    string,
    {
      resolve: (answer: string) => void;
      timer: NodeJS.Timeout;
      options: Array<{ label: string }>;
      question: string;
      chosen?: Set<number>; // for questions with several answers
    }
  >();
  const pendingFreeText = new Map<
    number,
    { resolve: (answer: string) => void; timer: NodeJS.Timeout; question: string; msgId: number }
  >();
  const pendingNgrokSetup = new Map<number, { port: number | null; timer: NodeJS.Timeout }>();
  const pendingScheduleConfirm = new Map<number, { schedule: Omit<Schedule, "id" | "createdAt" | "lastRunAt">; timer: NodeJS.Timeout }>();
  /** The reply being written in each chat, for the Stop button. */
  const activeReplies = new Map<number, { draftId: () => number | null; messageId: () => number | null; stop: () => void }>();
  let draftCounter = 0;
  let approvalCounter = 0;
  let retryCounter = 0;

  // Message queue for handling concurrent requests
  interface QueuedMessage {
    prompt: string;
    replyFn: ReplyFn;
    senderTag?: string;
    files: string[]; // temp files the prompt refers to
  }

  const messageQueues = new Map<number, QueuedMessage[]>();
  const retryFiles = new Map<number, string[]>(); // kept so Retry can use them
  bridge.cleanupTempFiles(); // leftovers from a previous run
  const MAX_QUEUE_SIZE = 20;

  function enqueueMessage(chatId: number, item: QueuedMessage): number {
    let queue = messageQueues.get(chatId);
    if (!queue) {
      queue = [];
      messageQueues.set(chatId, queue);
    }
    queue.push(item);
    return queue.length;
  }

  function dequeueMessage(chatId: number): QueuedMessage | undefined {
    const queue = messageQueues.get(chatId);
    if (!queue || queue.length === 0) return undefined;
    const item = queue.shift()!;
    if (queue.length === 0) messageQueues.delete(chatId);
    return item;
  }

  function clearQueue(chatId: number): number {
    const queue = messageQueues.get(chatId);
    if (!queue) return 0;
    const count = queue.length;
    for (const item of queue) bridge.discardTempFiles(item.files);
    messageQueues.delete(chatId);
    return count;
  }

  /** Remember the files a Retry would need, and delete the ones it no longer does. */
  function setRetryFiles(chatId: number, files: string[]): void {
    const outdated = (retryFiles.get(chatId) ?? []).filter((file) => !files.includes(file));
    bridge.discardTempFiles(outdated);
    if (files.length > 0) retryFiles.set(chatId, files);
    else retryFiles.delete(chatId);
  }

  function saveNgrokToken(token: string): void {
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`[${tag}] Failed to parse config file, not saving ngrok token:`, error);
        return;
      }
    }
    existing.NGROK_AUTH_TOKEN = token;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  bot.catch((err) => {
    console.error(`[${tag}] Bot error:`, err.message);
  });

  // Cache owner-in-group check to avoid hitting Telegram API on every message
  const ownerInGroupCache = new Map<number, { result: boolean; checkedAt: number }>();
  const OWNER_CHECK_TTL_MS = 5 * 60 * 1000; // 5 minutes for positive results
  const OWNER_CHECK_NEG_TTL_MS = 30 * 1000; // 30 seconds for negative results (owner may rejoin)

  async function isOwnerInGroup(chatId: number): Promise<boolean> {
    const cached = ownerInGroupCache.get(chatId);
    const ttl = cached?.result ? OWNER_CHECK_TTL_MS : OWNER_CHECK_NEG_TTL_MS;
    if (cached && Date.now() - cached.checkedAt < ttl) return cached.result;
    try {
      const member = await bot.api.getChatMember(chatId, config.TELEGRAM_OWNER_ID);
      const result = ["creator", "administrator", "member"].includes(member.status);
      ownerInGroupCache.set(chatId, { result, checkedAt: Date.now() });
      return result;
    } catch {
      ownerInGroupCache.set(chatId, { result: false, checkedAt: Date.now() });
      return false;
    }
  }

  // Telegram's own Stop button. Names no user, but only the owner's private chat has drafts.
  bot.on("stopped_message_generation", (ctx) => {
    const { chat, draft_id } = ctx.update.stopped_message_generation;
    const reply = activeReplies.get(chat.id);
    if (reply?.draftId() === draft_id) reply.stop();
  });

  // Auth guard — private: owner-only; group: Max plan + owner must be in group
  bot.use(async (ctx, next) => {
    const chatType = ctx.chat?.type;
    if (chatType === "private") {
      if (ctx.from?.id !== config.TELEGRAM_OWNER_ID) {
        await ctx.reply("Unauthorized.");
        return;
      }
    } else if (chatType === "group" || chatType === "supergroup") {
      if (getLicensePlan() !== "max") {
        return; // Only Max plan supports group chats — silently ignore
      }
      if (!await isOwnerInGroup(ctx.chat!.id)) {
        return; // Owner not in this group — silently ignore
      }
    } else {
      return; // channels, unknown — silently ignore
    }
    await next();
  });

  // Telegram ends a command at the first "-" or ":", so /new-feature would run our /new
  bot.on("message:text", (ctx, next) => (/^\/\w+[:.-]\w/.test(ctx.message.text) ? onText(ctx) : next()));

  function getSenderTag(ctx: Context): string | undefined {
    if (ctx.chat?.type === "private") return undefined;
    const from = ctx.from;
    if (!from) return undefined;
    return from.username ? `@${from.username}` : (from.first_name || `user:${from.id}`);
  }

  const repoName = path.basename(botConfig.workingDir);

  const helpText =
    `<b>${escapeHtml(repoName)}</b>\n` +
    `<code>${escapeHtml(botConfig.workingDir)}</code>\n\n` +
    "Send any text or photo to interact with Claude Code.\n\n" +
    "<b>Commands:</b>\n" +
    "/new — Start a fresh session (clears context)\n" +
    "/model — Switch Claude model\n" +
    "/mode — Choose when Claude asks for approval\n" +
    "/effort — Choose how thoroughly Claude thinks\n" +
    "/cost — Show token usage for the current session\n" +
    "/session — Get session ID to continue in CLI\n" +
    "/resume — Resume a CLI session in Telegram\n" +
    "/cancel — Abort the current operation\n" +
    "/feedback — Send feedback or report an issue\n" +
    "/help — Show this help message\n\n" +
    "<b>Claude's own commands:</b>\n" +
    "/compact — Summarize the conversation to free up context\n" +
    "/context — Show what fills the context\n" +
    "/usage — Show how much of your plan you've used\n" +
    "/commands — List your project's commands and skills\n\n" +
    "<b>Live Preview:</b>\n" +
    "/preview [port] — Start dev server and open live preview\n" +
    "/close — Close active preview tunnel\n\n" +
    "<b>Features:</b>\n" +
    "• Send documents (PDF, code files, etc.) for analysis\n" +
    "• Reply to any Claude message to include it as context\n" +
    "• Tap Retry on errors to re-run the last prompt\n\n" +
    "<b>Group Chat (Max plan):</b>\n" +
    "• Add this bot to a group where you're a member\n" +
    "• Everyone in the group can send prompts to Claude\n" +
    "• Messages are tagged with the sender's name for context\n\n" +
    "<b>Advanced:</b>\n" +
    "/yolo — Toggle skip-permissions mode (no approval prompts)\n\n" +
    "<b>Tips:</b>\n" +
    "• Send a photo with a caption to ask about images\n" +
    "• Claude can read, edit, and create files in your project\n" +
    "• When Claude needs your approval, you get Approve/Deny buttons\n" +
    "• Use /cancel if a response is taking too long";

  bot.command("start", async (ctx) => {
    await ctx.reply(helpText, { parse_mode: "HTML" });
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(helpText, { parse_mode: "HTML" });
  });

  bot.command("new", async (ctx) => {
    const chatId = ctx.chat.id;
    if (bridge.isProcessing(chatId)) {
      bridge.cancelQuery(chatId);
    }
    const queueCleared = clearQueue(chatId);
    setRetryFiles(chatId, []);
    const tasks = bridge.backgroundTaskCount(chatId);
    bridge.clearSession(chatId);
    let extra = queueCleared > 0 ? ` ${queueCleared} queued message(s) discarded.` : "";
    if (tasks > 0) extra += ` ${tasks} background task(s) stopped.`;
    if (claudePreviews.delete(chatId) && (await tunnelManager.closeTunnel(chatId))) extra += " Preview closed.";
    await ctx.reply(`Session cleared.${extra} Send a message to start fresh.`);
  });

  bot.command("cost", async (ctx) => {
    const t = bridge.getSessionTokens(ctx.chat.id);
    const total = t.inputTokens + t.outputTokens;
    await ctx.reply(
      `<b>Session tokens</b>\n` +
        `Input: ${t.inputTokens.toLocaleString()}\n` +
        `Output: ${t.outputTokens.toLocaleString()}\n` +
        `Cache write: ${t.cacheCreationTokens.toLocaleString()}\n` +
        `Cache read: ${t.cacheReadTokens.toLocaleString()}\n` +
        `Total: ${total.toLocaleString()}`,
      { parse_mode: "HTML" }
    );
  });

  function modelLabel(modelId: string, models: Array<{ id: string; label: string }>): string {
    return models.find((m) => m.id === modelId)?.label ?? modelId;
  }

  bot.command("model", async (ctx) => {
    const chatId = ctx.chat.id;
    const typed = ctx.match?.trim();
    if (typed) {
      bridge.setModel(chatId, typed);
      await ctx.reply(`Model set to <code>${escapeHtml(typed)}</code>. Your next message uses it.`, { parse_mode: "HTML" });
      return;
    }

    const models = await bridge.listModels();
    const current = bridge.getModel(chatId);
    const keyboard = new InlineKeyboard();
    for (const m of models) {
      keyboard.text(m.id === current ? `${m.label} (current)` : m.label, `model:${m.id}`).row();
    }

    await ctx.reply(
      `Current model: <b>${escapeHtml(modelLabel(current, models))}</b>\n\n` +
        "Select a model, or send <code>/model name</code> for another one:",
      { parse_mode: "HTML", reply_markup: keyboard }
    );
  });

  const effortLabel = (level?: string) => (!level ? "Default" : level === "xhigh" ? "Extra high" : level[0].toUpperCase() + level.slice(1));

  bot.command("effort", async (ctx) => {
    const chatId = ctx.chat.id;
    const levels = await bridge.listEfforts(chatId);
    if (levels.length === 0) {
      await ctx.reply("This model has no effort levels. Choose another one with /model.");
      return;
    }
    const typed = ctx.match?.trim().toLowerCase();
    if (typed) {
      const level = levels.find((l) => l === typed);
      if (!level && typed !== "auto" && typed !== "default") {
        await ctx.reply(`Choose one of these: ${levels.join(", ")}, or auto for the default.`);
        return;
      }
      await bridge.setEffort(chatId, level);
      await ctx.reply(`Effort: <b>${effortLabel(level)}</b>`, { parse_mode: "HTML" });
      return;
    }

    const current = bridge.getEffort(chatId);
    const keyboard = new InlineKeyboard();
    for (const level of [undefined, ...levels]) {
      keyboard.text(level === current ? `${effortLabel(level)} (current)` : effortLabel(level), `effort:${level ?? "auto"}`).row();
    }
    await ctx.reply("How thoroughly should Claude think? Higher levels take longer and use more of your plan.", { reply_markup: keyboard });
  });

  bot.command("mode", async (ctx) => {
    // Like /yolo, for the owner only: it decides what runs without asking
    if (ctx.from?.id !== config.TELEGRAM_OWNER_ID) return;
    const chatId = ctx.chat.id;
    const yolo = bridge.isYolo(chatId);
    const current = await bridge.getMode(chatId);
    const keyboard = new InlineKeyboard();
    for (const mode of MODE_CHOICES) {
      const isCurrent = mode === current && !yolo;
      keyboard.text(isCurrent ? `${MODE_LABELS[mode]} (current)` : MODE_LABELS[mode], `mode:${mode}`).row();
    }
    await ctx.reply(
      `<b>Permission mode: ${yolo ? "YOLO" : MODE_LABELS[current]}</b>\n\n` +
        "<b>Auto</b>: Claude works without asking. A safety check blocks risky actions.\n" +
        "<b>Accept edits</b>: Claude edits files without asking, but asks before most commands.\n" +
        "<b>Manual</b>: Claude asks before editing files and before most commands." +
        (yolo ? "\n\nChoosing a mode turns YOLO off." : ""),
      { parse_mode: "HTML", reply_markup: keyboard }
    );
  });

  bot.command("commands", async (ctx) => {
    const commands = await bridge.listCommands({ refresh: true });
    const list = (title: string, entries: OwnCommand[]) =>
      `<b>${title}</b>\n` +
      entries
        .map((c) => [`/${c.command} ${escapeHtml(c.argumentHint)}`.trim(), escapeHtml(c.description)].filter(Boolean).join(" — "))
        .join("\n");
    const project = commands.from("project");
    const personal = ctx.chat.type === "private" ? commands.from("user") : [];
    const text = [
      project.length > 0
        ? list("This project", project)
        : "This project has no commands of its own. To add one, create <code>.claude/commands/name.md</code> in it.",
      ...(personal.length > 0 ? [list("Yours, in every project", personal)] : []),
      "Claude's built-in commands work too, such as /code_review.",
    ].join("\n\n");
    for (const part of splitMessage(text)) await ctx.reply(part, { parse_mode: "HTML" });
  });

  bot.command("cancel", async (ctx) => {
    const chatId = ctx.chat.id;
    const wasProcessing = bridge.cancelQuery(chatId);
    const scheduledCancelled = bridge.cancelScheduledRuns(chatId);
    const queueCleared = clearQueue(chatId);
    if (wasProcessing || scheduledCancelled > 0 || queueCleared > 0) {
      const parts: string[] = [];
      if (wasProcessing) parts.push("Operation cancelled");
      if (scheduledCancelled > 0) parts.push(`${scheduledCancelled} running scheduled task(s) stopped`);
      if (queueCleared > 0) parts.push(`${queueCleared} queued message(s) discarded`);
      await ctx.reply(parts.join(". ") + ".");
    } else {
      await ctx.reply("Nothing running to cancel.");
    }
  });

  bot.command("yolo", async (ctx) => {
    // Only the owner can toggle yolo mode (especially important in group chats)
    if (ctx.from?.id !== config.TELEGRAM_OWNER_ID) return;
    const chatId = ctx.chat.id;
    const enabling = !bridge.isYolo(chatId);
    await bridge.setYolo(chatId, enabling);
    if (enabling) {
      await ctx.reply(
        "\u26a0\ufe0f <b>YOLO mode ON</b>\n\n" +
          "All tools will run <b>without approval</b>. " +
          "Claude can execute any command, edit any file, and access the network without asking.\n\n" +
          "Use /yolo again to disable.",
        { parse_mode: "HTML" }
      );
    } else {
      await ctx.reply(
        `\u2705 <b>YOLO mode OFF</b>\n\nClaude is back in <b>${MODE_LABELS[await bridge.getMode(chatId)]}</b> mode. Use /mode to change it.`,
        { parse_mode: "HTML" }
      );
    }
  });

  bot.command("session", async (ctx) => {
    const sessionId = bridge.getSessionId(ctx.chat.id);
    if (!sessionId) {
      await ctx.reply("No active session. Send a message first to start one.");
      return;
    }
    const cmd = `claude --resume ${sessionId}`;
    await ctx.reply(
      `<b>Session ID</b>\n<code>${sessionId}</code>\n\n` +
        `<b>Continue in CLI</b>\n` +
        `Run this from <code>${botConfig.workingDir}</code>:\n\n` +
        `<code>${cmd}</code>\n\n` +
        `Tap the command above to copy it.`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("resume", async (ctx) => {
    const chatId = ctx.chat.id;
    const args = ctx.match?.toString().trim();

    if (args) {
      // Direct resume: /resume <session_id>
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(args)) {
        await ctx.reply("Invalid session ID format. Expected a UUID like: abc12345-1234-1234-1234-123456789abc");
        return;
      }

      if (!(await bridge.hasSession(args))) {
        await ctx.reply("Session not found. Make sure this session was created in the current project directory.");
        return;
      }

      if (bridge.isProcessing(chatId)) {
        bridge.cancelQuery(chatId);
      }

      bridge.setSessionId(chatId, args);
      await sendSessionHistory(chatId, args);
      await ctx.reply(`Session resumed: <code>${args}</code>\n\nSend a message to continue.`, { parse_mode: "HTML" });
    } else {
      // List recent sessions
      const sessions = await bridge.listRecentSessions(8);
      if (sessions.length === 0) {
        await ctx.reply("No CLI sessions found for this project directory.");
        return;
      }

      const keyboard = new InlineKeyboard();
      for (const s of sessions) {
        const dateStr = s.modifiedAt.toLocaleDateString("en-US", { month: "short", day: "numeric" }) +
          ", " + s.modifiedAt.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
        const label = `${dateStr} — ${s.promptPreview}`;
        const truncatedLabel = label.length > 60 ? label.slice(0, 57) + "..." : label;
        keyboard.text(truncatedLabel, `resume:${s.sessionId}`).row();
      }

      await ctx.reply("Select a session to resume:", { reply_markup: keyboard });
    }
  });

  bot.command("feedback", async (ctx) => {
    await ctx.reply(
      "We'd love to hear from you!\n\n" +
        `<a href="${FEEDBACK_FORM_URL}">Open feedback form</a>`,
      { parse_mode: "HTML" }
    );
  });

  // --- Schedule commands ---

  const SCHEDULE_CONFIRM_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes to confirm

  bot.command("schedule", async (ctx) => {
    const chatId = ctx.chat.id;
    const input = ctx.match?.trim();

    if (!input) {
      await ctx.reply(
        "<b>Schedule a recurring task</b>\n\n" +
          "Send a natural language description, for example:\n" +
          "<code>/schedule daily 9am run tests and fix any failures</code>\n" +
          "<code>/schedule every monday write changelog from last week's commits</code>\n" +
          "<code>/schedule every 6 hours check for new dependency vulnerabilities</code>",
        { parse_mode: "HTML" }
      );
      return;
    }

    await ctx.reply("Parsing schedule...");

    const parsed = await parseScheduleWithClaude(input);
    if (!parsed) {
      await ctx.reply("Could not parse schedule. Try being more specific, e.g. <code>/schedule daily 9am run tests</code>", { parse_mode: "HTML" });
      return;
    }

    const timer = setTimeout(() => {
      pendingScheduleConfirm.delete(chatId);
      bot.api.sendMessage(chatId, "Schedule confirmation timed out. Send /schedule to try again.").catch(() => {});
    }, SCHEDULE_CONFIRM_TIMEOUT_MS);

    pendingScheduleConfirm.set(chatId, {
      schedule: {
        botId: botConfig.id,
        chatId,
        prompt: parsed.prompt,
        cronExpr: parsed.cronExpr,
        humanLabel: parsed.humanLabel,
      },
      timer,
    });

    const keyboard = new InlineKeyboard()
      .text("Confirm", `schedule:confirm:${chatId}`)
      .text("Cancel", `schedule:cancel:${chatId}`);

    await ctx.reply(
      "<b>Confirm schedule</b>\n\n" +
        `<b>When:</b> ${escapeHtml(parsed.humanLabel)}\n` +
        `<b>Task:</b> ${escapeHtml(parsed.prompt)}\n\n` +
        "<i>Scheduled tasks run automatically without approval prompts.</i>",
      { parse_mode: "HTML", reply_markup: keyboard }
    );
  });

  bot.command("schedules", async (ctx) => {
    const schedules = scheduleManager.getForBot(botConfig.id);
    if (schedules.length === 0) {
      await ctx.reply("No scheduled tasks. Use /schedule to add one.");
      return;
    }

    const lines = schedules.map((s, i) => {
      const lastRun = s.lastRunAt
        ? `Last run: ${new Date(s.lastRunAt).toLocaleString()}`
        : "Never run";
      return `<b>[${i + 1}]</b> ${escapeHtml(s.humanLabel)}\n${escapeHtml(s.prompt)}\n<i>${lastRun}</i>`;
    });

    await ctx.reply(
      `<b>Scheduled tasks for ${escapeHtml(repoName)}</b>\n\n` +
        lines.join("\n\n") +
        "\n\nUse /unschedule &lt;number&gt; to remove.",
      { parse_mode: "HTML" }
    );
  });

  bot.command("unschedule", async (ctx) => {
    const arg = ctx.match?.trim();
    if (!arg) {
      await ctx.reply("Usage: <code>/unschedule &lt;number&gt;</code>\n\nUse /schedules to see the list.", { parse_mode: "HTML" });
      return;
    }

    const schedules = scheduleManager.getForBot(botConfig.id);
    const idx = parseInt(arg, 10) - 1;

    if (isNaN(idx) || idx < 0 || idx >= schedules.length) {
      await ctx.reply(`Invalid number. Use /schedules to see the list.`);
      return;
    }

    const schedule = schedules[idx];
    scheduleManager.remove(schedule.id);
    await ctx.reply(`Removed: <b>${escapeHtml(schedule.humanLabel)}</b>`, { parse_mode: "HTML" });
  });

  // --- Tunnel commands ---

  tunnelManager.setAutoCloseCallback(async (chatId, port) => {
    await bot.api.sendMessage(chatId, `Preview tunnel for port ${port} closed (30 min inactivity). Use /preview to reopen.`).catch(() => {});
  });

  async function openTunnelAndNotify(chatId: number, port: number): Promise<void> {
    try {
      tunnelManager.setAuthToken(config.NGROK_AUTH_TOKEN); // may have been entered in another bot
      const url = await tunnelManager.openTunnel(chatId, port);
      const keyboard = new InlineKeyboard().text("Close Preview", `tunnel:close:${chatId}`);
      await bot.api.sendMessage(
        chatId,
        `Live preview: ${url}\n\nPort ${port}. Open on your phone!`,
        { reply_markup: keyboard }
      );
    } catch (err) {
      await bot.api.sendMessage(chatId, `Tunnel error: ${(err as Error).message}`);
    }
  }

  const PREVIEW_PROMPT =
    "Start the dev server for this project. Install any missing dependencies if needed. " +
    "If you encounter errors, fix them and retry.\n\n" +
    // A process started with "&" would escape the session, and survive /new
    "Start it with the Bash tool's run_in_background option, never with & or nohup, " +
    "and check that it answers requests.\n\n" +
    "Don't expose it publicly yourself. Clautel opens a public link to it and sends me that. " +
    "For this, once the server is running, end your reply with this line, with the port it listens on:\n" +
    "PREVIEW_PORT=3000";

  /** Chats whose tunnel leads to a server that Claude started, and that /new stops. */
  const claudePreviews = new Set<number>();

  function startPreview(chatId: number): void {
    logUser("[preview] start dev server", tag);
    handlePrompt(chatId, PREVIEW_PROMPT, (text, other) => bot.api.sendMessage(chatId, text, other));
  }

  bot.command("preview", async (ctx) => {
    const chatId = ctx.chat.id;
    const arg = ctx.match?.trim();
    const port = arg ? parsePort(arg) : null;
    if (arg && !port) {
      await ctx.reply("Invalid port. Examples:\n/preview 3000\n/preview localhost:3000");
      return;
    }

    if (!config.NGROK_AUTH_TOKEN) {
      const timer = setTimeout(() => {
        pendingNgrokSetup.delete(chatId);
      }, NGROK_SETUP_TIMEOUT_MS);
      pendingNgrokSetup.set(chatId, { port, timer });
      await ctx.reply(
        "To use live preview, you need an ngrok auth token.\n\n" +
        "1. Sign up at https://ngrok.com (free)\n" +
        "2. Copy your token from: https://dashboard.ngrok.com/get-started/your-authtoken\n\n" +
        "Paste your token here:"
      );
      return;
    }

    if (port) {
      claudePreviews.delete(chatId);
      await openTunnelAndNotify(chatId, port);
    } else {
      startPreview(chatId);
    }
  });

  bot.command("close", async (ctx) => {
    const chatId = ctx.chat.id;
    const closed = await tunnelManager.closeTunnel(chatId);
    if (closed) {
      await ctx.reply("Preview tunnel closed.");
    } else {
      await ctx.reply("No active preview.");
    }
  });

  /** Send Claude's Markdown as one or more Telegram messages. */
  async function sendMarkdown(chatId: number, markdown: string): Promise<void> {
    for (const part of splitMessage(claudeToTelegram(markdown))) {
      try {
        await bot.api.sendMessage(chatId, part || "Done.", { parse_mode: "HTML" });
      } catch {
        await bot.api.sendMessage(chatId, part || "Done.").catch(() => {});
      }
    }
  }

  async function askPlanApproval(chatId: number, plan?: string): Promise<boolean> {
    if (plan) await sendMarkdown(chatId, plan);

    const requestId = String(++approvalCounter);
    const keyboard = new InlineKeyboard()
      .text("Approve Plan", `plan:approve:${requestId}`)
      .row()
      .text("Reject Plan", `plan:reject:${requestId}`);

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        pendingPlanActions.delete(requestId);
        resolve(false);
      }, APPROVAL_TIMEOUT_MS);

      pendingPlanActions.set(requestId, { resolve, timer });

      bot.api
        .sendMessage(chatId, "<b>Approve this plan?</b>", { parse_mode: "HTML", reply_markup: keyboard })
        .catch(() => {
          clearTimeout(timer);
          pendingPlanActions.delete(requestId);
          resolve(false);
        });
    });
  }

  function answerKeyboard(requestId: string, options: Array<{ label: string }>, chosen?: Set<number>): InlineKeyboard {
    const keyboard = new InlineKeyboard();
    options.forEach((opt, i) => {
      keyboard.text(chosen ? `${chosen.has(i) ? "☑" : "☐"} ${opt.label}` : opt.label, `answer:${requestId}:${i}`).row();
    });
    keyboard.text("Other…", `answer:${requestId}:other`);
    if (chosen) keyboard.text("Done", `answer:${requestId}:done`);
    return keyboard;
  }

  /** Resolves to null when a question stays unanswered. Claude should not act on a guess. */
  async function askQuestions(chatId: number, questions: AskUserQuestion[]): Promise<Record<string, string> | null> {
    const answers: Record<string, string> = {};

    for (const q of questions) {
      const requestId = String(++approvalCounter);

      const chosen = q.multiSelect ? new Set<number>() : undefined;
      const keyboard = answerKeyboard(requestId, q.options, chosen);

      const answer = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => {
          pendingAnswers.delete(requestId);
          resolve("");
        }, APPROVAL_TIMEOUT_MS);

        pendingAnswers.set(requestId, { resolve, timer, options: q.options, question: q.question, chosen });

        const desc = q.options.map((o) => `• <b>${escapeHtml(o.label)}</b> — ${escapeHtml(o.description)}`).join("\n");
        bot.api
          .sendMessage(
            chatId,
            `<b>${escapeHtml(q.header)}</b>\n${escapeHtml(q.question)}\n\n${desc}` +
              (chosen ? "\n\nChoose one or more, then tap Done." : ""),
            { parse_mode: "HTML", reply_markup: keyboard }
          )
          .catch(() => {
            clearTimeout(timer);
            pendingAnswers.delete(requestId);
            resolve("");
          });
      });
      if (!answer) return null;
      answers[q.question] = answer;
    }
    return answers;
  }

  async function askToolApproval(
    chatId: number,
    toolName: string,
    input: Record<string, unknown>,
    alwaysAllows: string | null
  ): Promise<Approval> {
    // Long commands take several messages. The buttons go on the last one, which
    // needs room for the "[APPROVED]" added later.
    const note = alwaysAllows ? `\n\n<i>Always Allow covers ${escapeHtml(alwaysAllows)}.</i>` : "";
    const parts = splitMessage(formatToolCall(toolName, input) + note, 4000);
    const description = parts.pop()!;
    const requestId = String(++approvalCounter);
    const keyboard = new InlineKeyboard().text("Approve", `approve:${requestId}`);
    if (alwaysAllows) keyboard.text("Always Allow", `alwaysallow:${requestId}`);
    keyboard.row().text("Deny", `deny:${requestId}`);

    try {
      for (const part of parts) await bot.api.sendMessage(chatId, part, { parse_mode: "HTML" });
    } catch {
      return "deny"; // never ask about a command that isn't shown in full
    }

    return new Promise<Approval>((resolve) => {
      const timer = setTimeout(() => {
        pendingApprovals.delete(requestId);
        resolve("deny");
      }, APPROVAL_TIMEOUT_MS);

      pendingApprovals.set(requestId, { resolve, timer, description });

      bot.api
        .sendMessage(chatId, description, { parse_mode: "HTML", reply_markup: keyboard })
        .catch(() => {
          clearTimeout(timer);
          pendingApprovals.delete(requestId);
          resolve("deny");
        });
    });
  }

  // For turns Claude starts by itself: a cron job fired or a background task ended
  bridge.setBackgroundCallbacks({
    onResult: (chatId, text) => {
      logStream(text, tag);
      void sendMarkdown(chatId, `**Background update**\n\n${text}`);
    },
    onNotice: (chatId, text) => void bot.api.sendMessage(chatId, text).catch(() => {}),
    onToolApproval: askToolApproval,
    onAskUser: askQuestions,
    onPlanApproval: askPlanApproval,
  });

  function handlePrompt(chatId: number, prompt: string, replyFn: ReplyFn, senderTag?: string, files: string[] = []) {
    (async () => {
      // License check — gate every query
      const licenseCheck = checkLicenseForQuery();
      if (!licenseCheck.allowed) {
        const reason = licenseCheck.reason || `License required.\n\nGet a license: ${getPaymentUrl(detectClaudePlan().tier)}`;
        bridge.discardTempFiles(files);
        await bot.api.sendMessage(chatId, reason);
        return;
      }
      if (licenseCheck.warning) {
        await bot.api.sendMessage(chatId, licenseCheck.warning);
      }

      if (bridge.isProcessing(chatId)) {
        const queue = messageQueues.get(chatId);
        if (queue && queue.length >= MAX_QUEUE_SIZE) {
          bridge.discardTempFiles(files);
          await bot.api.sendMessage(chatId, "Queue full — please wait for current tasks to finish.");
          return;
        }
        const position = enqueueMessage(chatId, { prompt, replyFn, senderTag, files });
        await bot.api.sendMessage(chatId, `Queued (position #${position}). Will process when current task finishes.`);
        return;
      }

      // Apply sender attribution for group chats
      // Claude only recognizes a command at the very start of a message
      const isCommand = /^\/\w/.test(prompt);
      const effectivePrompt = senderTag && !isCommand ? `[from ${senderTag}]: ${prompt}` : prompt;

      bridge.setLastPrompt(chatId, prompt);
      setRetryFiles(chatId, files);

      await bot.api.sendChatAction(chatId, "typing");

      // Draft streaming state
      let draftId = ++draftCounter;
      const draftOptions = { can_stop: true, keep_on_stop: true };
      let draftSupported = true;
      let draftActive = false;
      let thinkingMsgId: number | null = null;

      // Try sendMessageDraft first (smooth animated streaming, DM-only)
      try {
        await bot.api.sendMessageDraft(chatId, draftId, "Thinking...", draftOptions);
        draftActive = true;
      } catch {
        // Draft not supported (group chat, old client) — fall back to editMessageText
        draftSupported = false;
        const thinking = await replyFn("Thinking...", { reply_markup: STOP_KEYBOARD });
        thinkingMsgId = thinking.message_id;
      }

      let stopped = false;
      const reply = {
        draftId: () => (draftActive ? draftId : null),
        messageId: () => thinkingMsgId,
        stop: () => {
          stopped = true;
          bridge.cancelQuery(chatId);
        },
      };
      activeReplies.set(chatId, reply);

      const typingInterval = setInterval(() => {
        bot.api.sendChatAction(chatId, "typing").catch(() => {});
        if (draftActive && paused === 0 && Date.now() - lastEditTime >= DRAFT_REFRESH_MS) {
          lastEditedText = "";
          void doEdit();
        }
      }, TYPING_INTERVAL_MS);

      let buffer = "";
      let currentActivity = "Thinking...";
      let lastEditTime = 0;
      let editTimer: NodeJS.Timeout | null = null;
      let lastEditedText = "";

      const doEdit = async () => {
        if (editTimer) {
          clearTimeout(editTimer);
          editTimer = null;
        }
        if (stopped) return;
        lastEditTime = Date.now();

        // Build plain text content (used for drafts and as fallback)
        const plainFooter = currentActivity ? `\n\n${currentActivity}` : "";
        let plainContent: string;
        if (buffer.trim()) {
          const maxLen = STREAM_MAX_LEN - plainFooter.length;
          const text = buffer.length > maxLen ? buffer.slice(0, maxLen) + "\n\n... streaming ..." : buffer;
          plainContent = text + plainFooter;
        } else {
          plainContent = (plainFooter.trim() || "Thinking...").trim();
        }

        if (!plainContent.trim() || plainContent === lastEditedText) return;
        lastEditedText = plainContent;

        // Draft path: smooth animated streaming via sendMessageDraft
        if (draftSupported && draftActive) {
          try {
            await bot.api.sendMessageDraft(chatId, draftId, plainContent, draftOptions);
            return;
          } catch {
            // Draft failed mid-stream — fall back permanently for this request
            draftSupported = false;
            draftActive = false;
            const msg = await replyFn(plainContent, { reply_markup: STOP_KEYBOARD });
            thinkingMsgId = msg.message_id;
            return;
          }
        }

        // Fallback path: editMessageText with HTML
        if (!thinkingMsgId) return;
        const htmlFooter = currentActivity ? `\n\n<i>${escapeHtml(currentActivity)}</i>` : "";
        let htmlContent: string;
        if (buffer.trim()) {
          let html = claudeToTelegram(buffer);
          const maxLen = STREAM_MAX_LEN - htmlFooter.length;
          if (html.length > maxLen) {
            html = html.slice(0, maxLen) + "\n\n<i>... streaming ...</i>";
          }
          htmlContent = html + htmlFooter;
        } else {
          htmlContent = htmlFooter.trim() || "<i>Thinking...</i>";
        }

        try {
          await bot.api.editMessageText(chatId, thinkingMsgId, htmlContent, {
            parse_mode: "HTML",
            reply_markup: STOP_KEYBOARD,
          });
        } catch {
          try {
            await bot.api.editMessageText(chatId, thinkingMsgId, plainContent, { reply_markup: STOP_KEYBOARD });
          } catch {}
        }
      };

      let paused = 0; // questions the user is deciding on
      const scheduleEdit = () => {
        const debounce = (draftSupported && draftActive) ? DRAFT_DEBOUNCE_MS : EDIT_DEBOUNCE_MS;
        const now = Date.now();
        if (now - lastEditTime >= debounce) {
          doEdit();
        } else if (!editTimer) {
          editTimer = setTimeout(doEdit, debounce - (now - lastEditTime));
        }
      };

      const onStatusUpdate = (status: string) => {
        currentActivity = status;
        if (paused === 0) scheduleEdit(); // a draft would cover the buttons
      };

      const onStreamChunk = (chunk: string) => {
        buffer += chunk;
        currentActivity = "";
        scheduleEdit();
      };

      // Pause streaming while the user decides: cancel pending edits and clear the
      // draft ghost bubble, so it doesn't cover the buttons
      const whilePaused = async <T>(ask: () => Promise<T>): Promise<T> => {
        paused++;
        if (editTimer) { clearTimeout(editTimer); editTimer = null; }
        if (draftActive) {
          await bot.api.sendMessageDraft(chatId, draftId, " ").catch(() => {});
        }
        const answer = await ask();
        paused--;
        if (draftActive) draftId = ++draftCounter; // fresh draft for what is streamed next
        return answer;
      };

      const onPlanApproval = async (plan?: string): Promise<boolean> => {
        // Without a plan, show what Claude wrote so far
        const shown = plan?.trim() || buffer.trim();
        buffer = "";
        currentActivity = "";
        if (!draftActive) await doEdit();
        currentActivity = "Waiting for plan approval...";
        return whilePaused(() => askPlanApproval(chatId, shown));
      };

      const onAskUser = (questions: AskUserQuestion[]) => whilePaused(() => askQuestions(chatId, questions));
      const onToolApproval = (toolName: string, input: Record<string, unknown>, alwaysAllows: string | null) =>
        whilePaused(() => askToolApproval(chatId, toolName, input, alwaysAllows));

      let responseHandled = false;
      let failed = false;

      const onResult = async (result: {
        text: string;
        usage: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number };
        turns: number;
        durationMs: number;
      }) => {
        responseHandled = true;
        clearInterval(typingInterval);
        if (editTimer) clearTimeout(editTimer);

        let finalText = buffer || result.text || "Done.";
        const portLine = /^\W*PREVIEW_PORT=(\d+)\W*$/m;
        const previewPort = prompt === PREVIEW_PROMPT ? parsePort(finalText.match(portLine)?.[1] ?? "") : null;
        if (previewPort) finalText = finalText.replace(portLine, "").trim() || "The dev server is running.";

        logStream(finalText, tag);

        if (draftActive) {
          // Clear the draft ghost bubble before sending real messages
          await bot.api.sendMessageDraft(chatId, draftId, " ").catch(() => {});
          draftActive = false;
        } else if (thinkingMsgId) {
          try {
            await bot.api.deleteMessage(chatId, thinkingMsgId);
          } catch {
            await bot.api
              .editMessageText(chatId, thinkingMsgId, "⏤")
              .catch(() => {});
          }
        }

        await sendMarkdown(chatId, finalText);
        if (previewPort) {
          claudePreviews.add(chatId);
          await openTunnelAndNotify(chatId, previewPort);
        }

        const seconds = (result.durationMs / 1000).toFixed(1);
        const tokens = result.usage.inputTokens + result.usage.outputTokens;
        logResult(tokens, result.turns, seconds, tag);
        await bot.api
          .sendMessage(
            chatId,
            `${tokens.toLocaleString()} tokens | ${result.turns} turns | ${seconds}s`
          )
          .catch(() => {});

      };

      const onError = async (error: Error) => {
        responseHandled = true;
        failed = true;
        clearInterval(typingInterval);
        if (editTimer) clearTimeout(editTimer);
        logError(error.message, tag);

        const retryId = String(++retryCounter);
        const keyboard = new InlineKeyboard().text("Retry", `retry:${retryId}`);

        if (draftActive) {
          // Clear draft ghost, then send error as a new message (drafts can't have keyboards)
          await bot.api.sendMessageDraft(chatId, draftId, " ").catch(() => {});
          draftActive = false;
          await bot.api.sendMessage(chatId, `Error: ${error.message}`, {
            reply_markup: keyboard,
          }).catch(() => {});
        } else if (thinkingMsgId) {
          try {
            await bot.api.editMessageText(
              chatId,
              thinkingMsgId,
              `Error: ${error.message}`,
              { reply_markup: keyboard }
            );
          } catch {
            await bot.api.sendMessage(chatId, `Error: ${error.message}`, {
              reply_markup: keyboard,
            }).catch(() => {});
          }
        } else {
          await bot.api.sendMessage(chatId, `Error: ${error.message}`, {
            reply_markup: keyboard,
          }).catch(() => {});
        }
      };

      await bridge.sendMessage(chatId, effectivePrompt, {
        onStreamChunk,
        onStreamReset: () => { buffer = ""; },
        onStatusUpdate,
        onToolApproval,
        onAskUser,
        onPlanApproval,
        onResult,
        onError,
        onSessionReset: () => {
          bot.api.sendMessage(chatId, "Previous session not found. Starting a fresh session.").catch(() => {});
        },
      });

      if (activeReplies.get(chatId) === reply) activeReplies.delete(chatId);

      // Done with the files, unless a newer message has already replaced them
      if (!failed && retryFiles.get(chatId) === files) setRetryFiles(chatId, []);

      // Runs if cancelled (onResult/onError were never called)
      if (!responseHandled) {
        clearInterval(typingInterval);
        if (editTimer) clearTimeout(editTimer);
        if (draftActive) {
          // Clear draft ghost, then send "Cancelled." as a real message
          await bot.api.sendMessageDraft(chatId, draftId, " ").catch(() => {});
          if (!stopped) await bot.api.sendMessage(chatId, "Cancelled.").catch(() => {});
        } else if (thinkingMsgId) {
          try {
            await bot.api.deleteMessage(chatId, thinkingMsgId);
          } catch {
            await bot.api.editMessageText(chatId, thinkingMsgId, "Cancelled.").catch(() => {});
          }
        }
        if (stopped) {
          if (buffer.trim()) await sendMarkdown(chatId, buffer); // keep what Claude wrote, like the CLI
          await bot.api.sendMessage(chatId, "Stopped.").catch(() => {});
        }
      }

      // Drain queue — process next message if any
      const nextItem = dequeueMessage(chatId);
      if (nextItem) {
        handlePrompt(chatId, nextItem.prompt, nextItem.replyFn, nextItem.senderTag, nextItem.files);
      }
    })().catch((err) => {
      console.error(`[${tag}] handlePrompt error:`, err);
    });
  }

  function extractReplyContext(ctx: { message?: { reply_to_message?: { text?: string } } }): string {
    const quoted = ctx.message?.reply_to_message?.text;
    if (!quoted) return "";
    const preview = quoted.length > REPLY_PREVIEW_MAX ? quoted.slice(0, REPLY_PREVIEW_MAX) + "..." : quoted;
    return `[Replying to message: "${preview}"]\n\n`;
  }

  async function sendSessionHistory(chatId: number, sessionId: string): Promise<void> {
    try {
      const history = await bridge.getSessionHistory(sessionId, 10);
      if (history.length === 0) return;

      let html = "<b>Conversation history:</b>\n\n";
      for (const entry of history) {
        if (entry.role === "user") {
          html += `<b>You:</b>\n${escapeHtml(entry.text)}\n\n`;
        } else {
          html += `<b>Claude:</b>\n${claudeToTelegram(entry.text)}\n\n`;
        }
      }

      const parts = splitMessage(html.trimEnd());
      for (const part of parts) {
        try {
          await bot.api.sendMessage(chatId, part, { parse_mode: "HTML" });
        } catch {
          await bot.api.sendMessage(chatId, part).catch(() => {});
        }
      }
    } catch {}
  }

  /** A typed command as Claude knows it: /build_fix@my_bot becomes /build-fix. */
  async function toClaudeCommand(text: string): Promise<string> {
    // In groups, Telegram's menu adds the bot's name
    const [typed, name, addressee] = text.match(/^\/([\w:.-]+)(?:@(\w+))?(?=\s|$)/) ?? [];
    if (!typed || (addressee && addressee !== bot.botInfo.username)) return text;
    const real = (await bridge.listCommands()).realName(name) ?? (await bridge.listCommands({ refresh: true })).realName(name);
    return `/${real ?? name}${text.slice(typed.length)}`;
  }

  bot.on("message:text", onText);

  async function onText(ctx: Filter<Context, "message:text">): Promise<void> {
    const chatId = ctx.chat.id;

    // Reset tunnel inactivity timer on any bot activity
    tunnelManager.resetTimer(chatId);

    // Check if waiting for ngrok auth token
    const ngrokSetup = pendingNgrokSetup.get(chatId);
    if (ngrokSetup) {
      clearTimeout(ngrokSetup.timer);
      pendingNgrokSetup.delete(chatId);
      const token = ctx.message.text.trim();
      if (/^[\w-]{20,}$/.test(token)) {
        tunnelManager.setAuthToken(token);
        saveNgrokToken(token);
        config.NGROK_AUTH_TOKEN = token;
        (async () => {
          await bot.api.sendMessage(chatId, "Token saved!");
          if (ngrokSetup.port) await openTunnelAndNotify(chatId, ngrokSetup.port);
          else startPreview(chatId);
        })().catch(() => {});
        return;
      }
      // Not a token: the user moved on, so treat it as a normal message
    }

    // Check if waiting for a free-text answer to an AskUserQuestion
    const freeText = pendingFreeText.get(chatId);
    if (freeText) {
      clearTimeout(freeText.timer);
      pendingFreeText.delete(chatId);
      bot.api.editMessageText(chatId, freeText.msgId,
        `<b>${escapeHtml(freeText.question)}</b>\n\nAnswer: <b>${escapeHtml(ctx.message.text)}</b>`,
        { parse_mode: "HTML" }
      ).catch(() => {});
      freeText.resolve(ctx.message.text);
      return;
    }

    const replyCtx = extractReplyContext(ctx);
    const typed = ctx.message.text;
    const prompt = replyCtx + (typed.startsWith("/") ? await toClaudeCommand(typed) : typed);
    logUser(typed, tag);
    handlePrompt(chatId, prompt, (text, other) => ctx.reply(text, other), getSenderTag(ctx));
  }

  bot.on("message:document", async (ctx) => {
    const chatId = ctx.chat.id;

    const doc = ctx.message.document;
    if (doc.file_size && doc.file_size > MAX_DOWNLOAD_BYTES) {
      await ctx.reply(`File too large (${(doc.file_size / 1024 / 1024).toFixed(1)} MB). Max is ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB.`);
      return;
    }

    const file = await ctx.api.getFile(doc.file_id);
    if (!file.file_path) {
      await ctx.reply("Error: Could not get file path from Telegram.");
      return;
    }

    const rawName = doc.file_name || `file-${Date.now()}`;
    const fileName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_");

    let arrayBuf: Buffer;
    try {
      arrayBuf = await downloadTelegramFile(botConfig.token, file.file_path);
    } catch (err) {
      await ctx.reply((err as Error).message);
      return;
    }
    const tmpFile = bridge.saveTempFile(fileName, arrayBuf);

    const caption = ctx.message.caption || `Analyze this file: ${fileName}`;
    logUser(`[document: ${fileName}] ${caption}`, tag);
    const replyCtx = extractReplyContext(ctx);
    const prompt = replyCtx + `I've sent you a file saved at ${tmpFile}\n\nPlease read that file, then respond to this: ${caption}`;

    handlePrompt(chatId, prompt, (text, other) => ctx.reply(text, other), getSenderTag(ctx), [tmpFile]);
  });

  bot.on("message:photo", async (ctx) => {
    const chatId = ctx.chat.id;

    const photos = ctx.message.photo;
    const photo = photos[photos.length - 1];
    if (photo.file_size && photo.file_size > MAX_DOWNLOAD_BYTES) {
      await ctx.reply(`Photo too large (${(photo.file_size / 1024 / 1024).toFixed(1)} MB). Max is ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB.`);
      return;
    }

    const file = await ctx.api.getFile(photo.file_id);
    if (!file.file_path) {
      await ctx.reply("Error: Could not get file path from Telegram.");
      return;
    }

    const ext = path.extname(file.file_path || ".jpg") || ".jpg";

    let arrayBuf: Buffer;
    try {
      arrayBuf = await downloadTelegramFile(botConfig.token, file.file_path);
    } catch (err) {
      await ctx.reply((err as Error).message);
      return;
    }
    const tmpFile = bridge.saveTempFile(`photo${ext}`, arrayBuf);

    const caption = ctx.message.caption || "Describe this image.";
    logUser(`[photo] ${caption}`, tag);
    const replyCtx = extractReplyContext(ctx);
    const prompt = replyCtx + `I've sent you an image saved at ${tmpFile}\n\nPlease read/view that image file, then respond to this: ${caption}`;

    handlePrompt(chatId, prompt, (text, other) => ctx.reply(text, other), getSenderTag(ctx), [tmpFile]);
  });

  // Callback query handler for Approve/Deny, model selection, retry, browser
  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;

    // Schedule confirm/cancel
    if (data.startsWith("schedule:confirm:") || data.startsWith("schedule:cancel:")) {
      const parts = data.split(":");
      const action = parts[1];
      const chatId = Number(parts[2]);
      const pending = pendingScheduleConfirm.get(chatId);

      if (!pending) {
        await ctx.answerCallbackQuery("Confirmation expired").catch(() => {});
        return;
      }

      clearTimeout(pending.timer);
      pendingScheduleConfirm.delete(chatId);

      if (action === "cancel") {
        await ctx.editMessageText("Schedule cancelled.").catch(() => {});
        await ctx.answerCallbackQuery("Cancelled").catch(() => {});
        return;
      }

      const schedule: Schedule = {
        ...pending.schedule,
        id: generateScheduleId(),
        createdAt: new Date().toISOString(),
        lastRunAt: null,
      };

      scheduleManager.add(schedule);

      await ctx.editMessageText(
        `<b>Schedule saved</b>\n\n` +
          `<b>When:</b> ${escapeHtml(schedule.humanLabel)}\n` +
          `<b>Task:</b> ${escapeHtml(schedule.prompt)}\n\n` +
          `Use /schedules to view or /unschedule to remove.`,
        { parse_mode: "HTML" }
      ).catch(() => {});
      await ctx.answerCallbackQuery("Schedule saved").catch(() => {});
      return;
    }

    // Tunnel close
    if (data.startsWith("tunnel:close:")) {
      const chatId = Number(data.split(":")[2]);
      await ctx.answerCallbackQuery().catch(() => {});
      const closed = await tunnelManager.closeTunnel(chatId);
      const text = closed ? "Preview tunnel closed." : "No active preview.";
      await ctx.editMessageText(text).catch(() => {});
      return;
    }

    // Model selection
    const modelMatch = data.match(/^model:(.+)$/);
    if (modelMatch) {
      const modelId = modelMatch[1];
      const chatId = ctx.chat!.id;
      const label = modelLabel(modelId, await bridge.listModels());

      bridge.setModel(chatId, modelId);

      await ctx.editMessageText(
        `Model switched to <b>${escapeHtml(label)}</b>\nThe conversation continues. Your next message uses the new model.`,
        { parse_mode: "HTML" }
      ).catch(() => {});
      await ctx.answerCallbackQuery(`Switched to ${label}`).catch(() => {});
      return;
    }

    // The Stop button in groups. Telegram's own one in private chats is an update of its own.
    if (data === "stop") {
      const reply = activeReplies.get(ctx.chat!.id);
      const current = reply?.messageId() === ctx.callbackQuery.message?.message_id;
      if (current) reply?.stop();
      await ctx.answerCallbackQuery(current ? "Stopping..." : "This reply has already ended.").catch(() => {});
      return;
    }

    // Effort selection
    if (data.startsWith("effort:")) {
      const level = EFFORT_LEVELS.find((l) => data === `effort:${l}`);
      await bridge.setEffort(ctx.chat!.id, level);
      await ctx.editMessageText(`Effort: <b>${effortLabel(level)}</b>`, { parse_mode: "HTML" }).catch(() => {});
      await ctx.answerCallbackQuery(`Effort: ${effortLabel(level)}`).catch(() => {});
      return;
    }

    // Permission mode selection
    if (data.startsWith("mode:")) {
      if (ctx.from.id !== config.TELEGRAM_OWNER_ID) {
        await ctx.answerCallbackQuery("Only the bot's owner can change this").catch(() => {});
        return;
      }
      const mode = MODE_CHOICES.find((choice) => data === `mode:${choice}`);
      if (!mode) {
        await ctx.answerCallbackQuery("Invalid mode").catch(() => {});
        return;
      }
      const actual = await bridge.setMode(ctx.chat!.id, mode);
      const text =
        actual === mode
          ? `Permission mode: <b>${MODE_LABELS[mode]}</b>`
          : `<b>${MODE_LABELS[mode]}</b> mode isn't available with this model, so Claude is in <b>${MODE_LABELS[actual]}</b> mode. ` +
            "It switches by itself when you choose a model that has it.";
      await ctx.editMessageText(text, { parse_mode: "HTML" }).catch(() => {});
      await ctx.answerCallbackQuery(`${MODE_LABELS[actual]} mode`).catch(() => {});
      return;
    }

    // Resume session selection
    const resumeMatch = data.match(/^resume:(.+)$/);
    if (resumeMatch) {
      const sessionId = resumeMatch[1];
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(sessionId)) {
        await ctx.answerCallbackQuery("Invalid session ID").catch(() => {});
        return;
      }
      const chatId = ctx.chat!.id;

      if (bridge.isProcessing(chatId)) {
        bridge.cancelQuery(chatId);
      }

      bridge.setSessionId(chatId, sessionId);

      await ctx.editMessageText(
        `Session resumed: <code>${sessionId}</code>\n\nSend a message to continue.`,
        { parse_mode: "HTML" }
      ).catch(() => {});
      await sendSessionHistory(chatId, sessionId);
      await ctx.answerCallbackQuery("Session resumed").catch(() => {});
      return;
    }

    // Plan approval
    if (data.startsWith("plan:")) {
      const parts = data.split(":");
      const action = parts[1];
      const requestId = parts[2];
      const pending = pendingPlanActions.get(requestId);
      if (!pending) {
        await ctx.answerCallbackQuery("Request expired").catch(() => {});
        return;
      }
      clearTimeout(pending.timer);
      pendingPlanActions.delete(requestId);

      const approved = action === "approve";
      pending.resolve(approved);

      await ctx.editMessageText(approved ? "Plan approved." : "Plan rejected.").catch(() => {});
      await ctx.answerCallbackQuery(approved ? "Plan approved" : "Plan rejected").catch(() => {});
      return;
    }

    // Question answer
    if (data.startsWith("answer:")) {
      const parts = data.split(":");
      const requestId = parts[1];
      const optPart = parts[2];
      const pending = pendingAnswers.get(requestId);
      if (!pending) {
        await ctx.answerCallbackQuery("Request expired").catch(() => {});
        return;
      }

      const { chosen } = pending;
      const chosenLabels = [...(chosen ?? [])].sort().map((i) => pending.options[i].label);

      if (chosen && optPart !== "other") {
        const optIdx = Number(optPart);
        if (pending.options[optIdx]) {
          if (!chosen.delete(optIdx)) chosen.add(optIdx);
          await ctx.editMessageReplyMarkup({ reply_markup: answerKeyboard(requestId, pending.options, chosen) }).catch(() => {});
          await ctx.answerCallbackQuery().catch(() => {});
          return;
        }
        if (chosen.size === 0) {
          await ctx.answerCallbackQuery("Choose at least one").catch(() => {});
          return;
        }
      }

      if (optPart === "other") {
        // Move to free-text mode: clear options timer, wait for next message
        clearTimeout(pending.timer);
        pendingAnswers.delete(requestId);
        await ctx.answerCallbackQuery("Type your answer").catch(() => {});
        await ctx.editMessageText(
          `<b>${escapeHtml(pending.question)}</b>\n\nType your answer:`,
          { parse_mode: "HTML" }
        ).catch(() => {});
        const chatId = ctx.chat!.id;
        const sentMsg = await bot.api.sendMessage(chatId, "Send your reply now…");
        const timer = setTimeout(() => {
          pendingFreeText.delete(chatId);
          bot.api.editMessageText(chatId, sentMsg.message_id, "Timed out waiting for answer.").catch(() => {});
          pending.resolve("");
        }, APPROVAL_TIMEOUT_MS);
        const resolve = (typed: string) => pending.resolve([...chosenLabels, typed].join(", "));
        pendingFreeText.set(chatId, { resolve, timer, question: pending.question, msgId: sentMsg.message_id });
        return;
      }

      const optIdx = Number(optPart);
      clearTimeout(pending.timer);
      pendingAnswers.delete(requestId);

      const selectedLabel = chosen ? chosenLabels.join(", ") : pending.options[optIdx]?.label || "";
      pending.resolve(selectedLabel);

      await ctx
        .editMessageText(`<b>${escapeHtml(pending.question)}</b>\n\nSelected: <b>${escapeHtml(selectedLabel)}</b>`, {
          parse_mode: "HTML",
        })
        .catch(() => {});
      await ctx.answerCallbackQuery(`Selected: ${selectedLabel}`.slice(0, 200)).catch(() => {}); // Telegram's limit
      return;
    }

    if (data.startsWith("retry:")) {
      const chatId = ctx.chat!.id;
      const lastPrompt = bridge.getLastPrompt(chatId);
      if (!lastPrompt) {
        await ctx.answerCallbackQuery("No previous prompt to retry.").catch(() => {});
        return;
      }
      await ctx.editMessageText(`Retrying...`).catch(() => {});
      await ctx.answerCallbackQuery("Retrying").catch(() => {});
      handlePrompt(
        chatId,
        lastPrompt,
        (text, other) => bot.api.sendMessage(chatId, text, other),
        undefined,
        retryFiles.get(chatId)
      );
      return;
    }

    const match = data.match(/^(approve|alwaysallow|deny):(\d+)$/);
    if (!match) {
      await ctx.answerCallbackQuery("Invalid action").catch(() => {});
      return;
    }

    const [, action, requestId] = match;
    const pending = pendingApprovals.get(requestId);

    if (!pending) {
      await ctx.answerCallbackQuery("Request expired").catch(() => {});
      return;
    }

    clearTimeout(pending.timer);
    pendingApprovals.delete(requestId);

    const result: Approval =
      action === "approve"     ? "allow"  :
      action === "alwaysallow" ? "always" :
                                 "deny";

    pending.resolve(result);

    const statusLabel =
      result === "allow"  ? "APPROVED" :
      result === "always" ? "ALWAYS ALLOWED" :
                            "DENIED";

    try {
      await ctx.editMessageText(`[${statusLabel}]\n${pending.description}`, {
        parse_mode: "HTML",
      });
    } catch {}

    const answerText =
      result === "allow"  ? "Approved" :
      result === "always" ? "Always allowed" :
                            "Denied";

    await ctx.answerCallbackQuery(answerText).catch(() => {});
  });

  return bot;
}
