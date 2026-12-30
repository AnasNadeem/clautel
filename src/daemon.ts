import fs from "node:fs";
import path from "node:path";
import { ClaudeBridge } from "./claude.js";
import { createManager } from "./manager.js";
import { createWorker } from "./worker.js";
import { loadBots, addBot, removeBot } from "./store.js";
import type { BotConfig } from "./store.js";
import { DATA_DIR, config } from "./config.js";
import { TunnelManager } from "./tunnel.js";
import { ScheduleManager, loadSchedules } from "./scheduler.js";
import { claudeToTelegram, splitMessage } from "./formatter.js";
import { WorkerPool, keepPolling } from "./workers.js";
import { rotateLog } from "./log.js";

import { waitForLicense, startPeriodicValidation, flushLicenseSync, getPaymentUrl, detectClaudePlan, getPlanLabel } from "./license.js";

const PID_FILE = path.join(DATA_DIR, "daemon.pid");
const LOG_FILE = path.join(DATA_DIR, "app.log");
const LOG_CHECK_INTERVAL_MS = 60 * 60_000;

let scheduleManager: ScheduleManager;
let licenseTimer: NodeJS.Timeout | null = null;

const WORKER_COMMANDS = [
  { command: "new",        description: "Start a fresh session" },
  { command: "model",      description: "Switch Claude model" },
  { command: "mode",       description: "Choose when Claude asks for approval" },
  { command: "effort",     description: "Choose how thoroughly Claude thinks" },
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

const MANAGER_COMMANDS = [
  { command: "bots",         description: "List active worker bots" },
  { command: "add",          description: "Add a new worker bot" },
  { command: "remove",       description: "Remove a worker bot (or 'all')" },
  { command: "subscribe",    description: "Get a license or upgrade" },
  { command: "subscription", description: "View license, billing & cancel" },
  { command: "schedules",    description: "View all scheduled tasks across bots" },
  { command: "feedback",     description: "Send feedback or report an issue" },
  { command: "cancel",       description: "Cancel current operation" },
  { command: "help",         description: "Show help" },
];

const workers = new WorkerPool(
  (botConfig) => {
    const bridge = new ClaudeBridge(botConfig.id, botConfig.workingDir, botConfig.username);
    const tunnelManager = new TunnelManager(config.NGROK_AUTH_TOKEN);
    const bot = createWorker(botConfig, bridge, tunnelManager, scheduleManager);
    return { config: botConfig, bot, bridge, tunnelManager };
  },
  {
    onStart: ({ config: { username, workingDir }, bot }) => {
      console.log(`Worker started: @${username} → ${workingDir}`);
      if (!fs.existsSync(workingDir)) console.warn(`[${username}] Project folder not found: ${workingDir}`);
      bot.api.setMyCommands(WORKER_COMMANDS).catch((err) => console.error(`[${username}] Could not set the command menu:`, err.message));
    },
  }
);

async function startWorker(botConfig: BotConfig): Promise<void> {
  workers.start(botConfig);
  addBot(botConfig);
}

async function stopWorker(botId: number): Promise<void> {
  const worker = workers.get(botId);
  if (!worker) return;
  scheduleManager.removeAllForBot(botId);
  removeBot(botId);
  await workers.stop(botId);
  console.log(`Worker stopped: @${worker.config.username}`);
}

async function main() {
  // Write our own PID so the CLI can detect us even if launched via npm start
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(PID_FILE, String(process.pid));

  rotateLog(LOG_FILE);
  setInterval(() => rotateLog(LOG_FILE), LOG_CHECK_INTERVAL_MS);

  // Initialize schedule manager
  scheduleManager = new ScheduleManager(async (botId, chatId, prompt, scheduleId) => {
    const worker = workers.get(botId);
    if (!worker) {
      console.error(`[scheduler] Worker ${botId} not found for schedule ${scheduleId}`);
      return;
    }
    await worker.bridge.sendMessage(chatId, prompt, {
      onResult: async (result) => {
        const text = result.text || "Task completed.";
        const html = claudeToTelegram(text);
        const parts = splitMessage(html);
        for (const part of parts) {
          try {
            await worker.bot.api.sendMessage(chatId, `<b>Scheduled task done</b>\n\n${part}`, { parse_mode: "HTML" });
          } catch {
            await worker.bot.api.sendMessage(chatId, part).catch(() => {});
          }
        }
      },
      onError: async (err) => {
        await worker.bot.api.sendMessage(chatId, `Scheduled task failed: ${err.message}`).catch(() => {});
      },
      onStreamChunk: () => {},
      onStatusUpdate: () => {},
      onToolApproval: async () => "allow",
      onAskUser: async () => ({}),
      onPlanApproval: async () => true,
      onSessionReset: () => {},
    }, { maxTurns: 25, isolated: true });
  });

  // Detect Claude plan
  const { tier } = detectClaudePlan();
  console.log(`Detected Claude plan: ${getPlanLabel(tier)}`);

  // License gate — no bots without a valid license
  const license = await waitForLicense((reason) => {
    console.error(`License: ${reason}`);
    console.error(`Purchase: ${getPaymentUrl(tier)}`);
    console.error(`Activate: clautel activate <key>`);
  });
  if (license.warning) {
    console.warn(`License warning: ${license.warning}`);
  }
  licenseTimer = startPeriodicValidation();

  const managerBot = createManager({ startWorker, stopWorker, getActiveWorkers: () => workers.all() });
  managerBot.catch((err) => console.error("[manager] Error:", err.message));

  // Restore saved workers from previous session
  for (const botConfig of loadBots()) {
    try {
      workers.start(botConfig);
    } catch (err) {
      console.error(`Failed to restore worker @${botConfig.username}:`, err);
    }
  }

  // Restore scheduled tasks
  scheduleManager.start(loadSchedules());

  // A few conflicts are normal: Telegram may take 30 seconds to notice that the
  // previous daemon is gone. More than that means another one is running.
  await keepPolling(managerBot, {
    signal: new AbortController().signal,
    maxConflicts: 3,
    onStart: () => {
      const { username } = managerBot.botInfo;
      console.log(`Manager bot: @${username}`);
      console.log(`Active workers: ${workers.all().size}`);
      console.log(`\nReady! DM @${username} to manage bots`);
      managerBot.api.setMyCommands(MANAGER_COMMANDS).catch((err) => console.error("[manager] Could not set the command menu:", err.message));
    },
  });
}

const shutdown = async (exitCode = 0) => {
  console.log("\nShutting down...");
  if (licenseTimer) clearInterval(licenseTimer);
  scheduleManager?.stop();
  await workers.stopAll();
  flushLicenseSync();
  fs.rmSync(PID_FILE, { force: true });
  process.exit(exitCode);
};

process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());

main().catch(async (err) => {
  if (err instanceof Error && err.message.includes("409")) {
    console.error("Another daemon is already running. Stop it first: clautel stop");
  } else {
    console.error("Fatal error:", err);
  }
  await shutdown(1);
});
