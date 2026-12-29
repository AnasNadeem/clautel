#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { rotateLog } from "./log.js";
import { SYSTEMD_UNIT, launchdPlist, missingProgram, serviceFile, systemdUnit } from "./service.js";

const DATA_DIR = path.join(os.homedir(), ".clautel");
const PID_FILE = path.join(DATA_DIR, "daemon.pid");
const LOG_FILE = path.join(DATA_DIR, "app.log");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_VERSION: string = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8")).version; } catch { return "unknown"; } })();

// Resolve daemon path: prefer compiled dist/daemon.js, fall back to tsx for local dev
const compiledDaemon = path.join(__dirname, "daemon.js");
const srcDaemon = path.join(__dirname, "../src/daemon.ts");

// For global installs, compiledDaemon exists and we use node directly (no shell needed).
// For local dev, we use npx tsx — resolve npx to a full path to avoid shell:true on Windows.
function resolveDaemonCmd(): [string, string[]] {
  if (fs.existsSync(compiledDaemon)) {
    return [process.execPath, [compiledDaemon]];
  }
  // Local dev: use node to run npx-cli.js directly (avoids shell:true on Windows)
  if (process.platform === "win32") {
    const npmDir = path.dirname(process.execPath);
    const npxCli = path.join(npmDir, "node_modules", "npm", "bin", "npx-cli.js");
    if (fs.existsSync(npxCli)) {
      return [process.execPath, [npxCli, "tsx", srcDaemon]];
    }
  }
  return ["npx", ["tsx", srcDaemon]];
}

const DAEMON_CMD = resolveDaemonCmd();

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid(): number | null {
  try {
    if (!fs.existsSync(PID_FILE)) return null;
    const pid = parseInt(fs.readFileSync(PID_FILE, "utf-8").trim(), 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

function spawnExec(cmd: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(cmd, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
    child.on("error", (err) => resolve({ code: 1, stderr: err.message }));
  });
}

function launchctlExec(args: string[]): Promise<{ code: number; stderr: string }> {
  return spawnExec("launchctl", args);
}

function systemctlExec(args: string[]): Promise<{ code: number; stderr: string }> {
  return spawnExec("systemctl", ["--user", ...args]);
}

function hasSystemd(): boolean {
  try {
    fs.accessSync("/run/systemd/system");
    return true;
  } catch {
    return false;
  }
}

/** Poll for daemon PID file + running process. Returns PID or null on timeout. */
async function waitForDaemon(timeoutMs = 10_000, intervalMs = 200): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = readPid();
    if (pid && isRunning(pid)) return pid;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

/** Read the last N bytes of a file and return the last `lineCount` lines. */
function readTailLines(filePath: string, lineCount: number, maxBytes = 32_768): string[] {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return [];
  }
  try {
    const stat = fs.fstatSync(fd);
    const readSize = Math.min(stat.size, maxBytes);
    if (readSize === 0) return [];
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    const lines = buf.toString("utf-8").split("\n");
    // If the file was larger than maxBytes, the first "line" is likely truncated — drop it
    if (stat.size > maxBytes) lines.shift();
    // Drop trailing empty line from final newline
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-lineCount);
  } finally {
    fs.closeSync(fd);
  }
}

function startDirect(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  rotateLog(LOG_FILE);

  const logFd = fs.openSync(LOG_FILE, "a");

  const [cmd, args] = DAEMON_CMD;
  const child = spawn(cmd, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    ...(process.platform === "win32" && { windowsHide: true }),
  });

  child.on("error", (err) => {
    console.error(`Failed to start daemon: ${err.message}`);
    fs.rmSync(PID_FILE, { force: true });
  });

  if (child.pid == null) {
    fs.closeSync(logFd);
    console.error("Failed to start daemon: spawn returned no PID.");
    return;
  }

  child.unref();
  fs.closeSync(logFd);
  fs.writeFileSync(PID_FILE, String(child.pid));

  console.log(`Started (PID ${child.pid})`);
  console.log(`Logs: clautel logs`);
}

async function cmdSetup(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string): Promise<string> =>
    new Promise((resolve) => rl.question(q, resolve));

  console.log("Clautel — Setup\n");

  // Step 1/4: Bot token with live validation
  console.log("Step 1/4: Manager Bot");
  console.log("  Create a bot via @BotFather on Telegram and paste the token here.");
  console.log("  It looks like: 123456:ABC-DEF...\n");

  let token = "";
  let botUsername = "";
  while (true) {
    token = (await ask("  Bot token: ")).trim();
    if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
      console.log("  Invalid format. Token looks like: 123456:ABC-DEF...\n");
      continue;
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const data = (await res.json()) as { ok: boolean; result?: { username: string } };
      if (!data.ok) {
        console.log("  Token rejected by Telegram. Check it and try again.\n");
        continue;
      }
      botUsername = data.result!.username;
      console.log(`  Connected to @${botUsername}\n`);
      break;
    } catch {
      console.log("  Could not reach Telegram API. Check your connection.\n");
      continue;
    }
  }

  // Step 2/4: Owner Telegram ID
  console.log("Step 2/4: Your Telegram ID");
  console.log("  This ensures only you can use the bot.");
  console.log("  To find your ID:");
  console.log("    1. Open Telegram and search for @userinfobot");
  console.log("    2. Send it any message — it replies with your user ID\n");

  let ownerId = 0;
  while (true) {
    const ownerIdStr = (await ask("  Your Telegram user ID: ")).trim();
    ownerId = parseInt(ownerIdStr, 10);
    if (!ownerIdStr || isNaN(ownerId) || ownerId <= 0) {
      console.log("  Invalid ID — must be a positive number.\n");
      continue;
    }
    console.log(`  Owner set to ${ownerId}\n`);
    break;
  }

  // Step 3: Ngrok Configuration (optional, for live preview)
  console.log("Step 3/4: Ngrok Configuration (for live preview)");
  console.log("  To preview your dev server from your phone, Clautel can create ngrok tunnels.");
  console.log("  Get a free auth token at: https://dashboard.ngrok.com/get-started/your-authtoken");
  console.log("  Press Enter to skip.\n");

  const ngrokToken = (await ask("  Ngrok auth token: ")).trim();
  if (ngrokToken) {
    console.log("  Ngrok token saved.\n");
  } else {
    console.log("  Skipped — you can configure it later via NGROK_AUTH_TOKEN env var or re-run setup.\n");
  }

  // Write config
  const configData: Record<string, unknown> = { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: ownerId };
  if (ngrokToken) configData.NGROK_AUTH_TOKEN = ngrokToken;
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify(configData, null, 2),
    { mode: 0o600 }
  );

  // Step 4/4: License
  const { getPaymentUrl, activateLicense, getPlanLabel, saveClaudePlan } = await import("./license.js");

  console.log("Step 4/4: License\n");
  console.log("  Choose your plan:\n");
  console.log("    [1] Pro — $4/mo");
  console.log("        Up to 5 project bots\n");
  console.log("    [2] Max — $9/mo (Recommended)");
  console.log("        Unlimited project bots\n");

  let tier: "pro" | "max" = "max";
  while (true) {
    const choice = (await ask("  Select plan (1 or 2): ")).trim();
    if (choice === "1") { tier = "pro"; break; }
    if (choice === "2" || choice === "") { tier = "max"; break; }
    console.log("  Please enter 1 or 2.\n");
  }
  saveClaudePlan(tier);

  const planLabel = getPlanLabel(tier);
  console.log(`\n  Selected: ${planLabel}`);
  console.log(`  Get a license at: ${getPaymentUrl(tier)}`);
  console.log("  Paste your license key below.\n");

  while (true) {
    const licenseKeyInput = (await ask("  License key: ")).trim();
    if (!licenseKeyInput) {
      console.log(`  A license key is required. Get one at: ${getPaymentUrl(tier)}\n`);
      continue;
    }
    console.log("  Activating license...");
    const result = await activateLicense(licenseKeyInput, ownerId, tier);
    if (result.success) {
      console.log("  License activated successfully!\n");
      break;
    } else {
      console.log(`  Activation failed: ${result.error}`);
      console.log("  Check your key and try again.\n");
    }
  }
  rl.close();

  // Completion summary
  console.log("Setup complete!");
  console.log(`  Bot: @${botUsername}`);
  console.log(`  Owner: ${ownerId}`);
  console.log("  License: Active");

  // Auto-install service on macOS (launchd) and Linux (systemd) for startup persistence
  if (process.platform === "darwin" || (process.platform === "linux" && hasSystemd())) {
    console.log("\nInstalling auto-start service...");
    await cmdInstallService();
  } else {
    console.log("  Run: clautel start");
  }
}

async function cmdStart(): Promise<void> {
  const pid = readPid();
  if (pid && isRunning(pid)) {
    console.log(`Already running (PID ${pid})`);
    return;
  }

  if (!fs.existsSync(CONFIG_FILE)) {
    console.error("Not configured. Run: clautel setup");
    process.exit(1);
  }

  // Write the service file anew every time: Clautel or Node may have moved since
  if (process.platform === "darwin" || (process.platform === "linux" && hasSystemd())) {
    await cmdInstallService();
    return;
  }

  startDirect();
}

async function cmdStop(): Promise<void> {
  // On macOS with launchd service installed, use launchctl to unload so
  // KeepAlive doesn't immediately restart the daemon
  if (process.platform === "darwin" && fs.existsSync(serviceFile())) {
    const pid = readPid();
    const { code } = await launchctlExec(["unload", serviceFile()]);
    if (code === 0) {
      fs.rmSync(PID_FILE, { force: true });
      console.log("Stopped (launchd service unloaded).");
    } else {
      // Fall back to SIGTERM if launchctl fails
      if (pid && isRunning(pid)) {
        process.kill(pid, "SIGTERM");
        fs.rmSync(PID_FILE, { force: true });
        console.log(`Stopped (PID ${pid})`);
      } else {
        fs.rmSync(PID_FILE, { force: true });
        console.log("Not running.");
      }
    }
    return;
  }

  // On Linux with systemd service installed, use systemctl to stop so
  // Restart=always doesn't immediately restart the daemon
  if (process.platform === "linux" && fs.existsSync(serviceFile())) {
    const pid = readPid();
    const { code } = await systemctlExec(["stop", SYSTEMD_UNIT]);
    if (code === 0) {
      fs.rmSync(PID_FILE, { force: true });
      console.log("Stopped (systemd service stopped).");
    } else {
      if (pid && isRunning(pid)) {
        process.kill(pid, "SIGTERM");
        fs.rmSync(PID_FILE, { force: true });
        console.log(`Stopped (PID ${pid})`);
      } else {
        fs.rmSync(PID_FILE, { force: true });
        console.log("Not running.");
      }
    }
    return;
  }

  const pid = readPid();
  if (!pid || !isRunning(pid)) {
    console.log("Not running.");
    fs.rmSync(PID_FILE, { force: true });
    return;
  }

  process.kill(pid, "SIGTERM");
  fs.rmSync(PID_FILE, { force: true });
  console.log(`Stopped (PID ${pid})`);
}

async function cmdStatus(): Promise<void> {
  const pid = readPid();
  if (!pid || !isRunning(pid)) {
    console.log("Status: stopped");
    const missing = missingProgram();
    if (missing) {
      console.log(`The background service can't find ${missing}`);
      console.log("Clautel or Node was moved or removed. To fix it, run: clautel start");
    }
    return;
  }
  console.log(`Status: running (PID ${pid})`);
  console.log(`Logs: ${LOG_FILE}`);
  if (fs.existsSync(CONFIG_FILE)) {
    const { loadLicense } = await import("./license.js");
    if (loadLicense().status === "expired") {
      console.log("The bots are off because there is no valid license. See: clautel license");
    }
  }
}

function cmdLogs(): void {
  if (!fs.existsSync(LOG_FILE)) {
    console.log("No log file yet. Start the daemon first.");
    return;
  }

  // Print last 50 lines using tail-read (reads only last 32KB, not entire file)
  const tailLines = readTailLines(LOG_FILE, 50);
  if (tailLines.length > 0) {
    process.stdout.write(tailLines.join("\n") + "\n");
  }

  // Follow mode: watch for changes and print new content
  let position = fs.statSync(LOG_FILE).size;
  const MAX_READ_CHUNK = 1024 * 1024; // 1MB cap per read to prevent OOM

  const watcher = fs.watch(LOG_FILE, () => {
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size < position) {
        // File was truncated (log rotation) — reset
        position = 0;
      }
      if (stat.size > position) {
        const readSize = Math.min(stat.size - position, MAX_READ_CHUNK);
        const fd = fs.openSync(LOG_FILE, "r");
        const buf = Buffer.alloc(readSize);
        fs.readSync(fd, buf, 0, readSize, position);
        fs.closeSync(fd);
        process.stdout.write(buf);
        position += readSize;
      }
    } catch (err) {
      console.error(`Log watch error: ${(err as Error).message}`);
    }
  });

  process.on("SIGINT", () => {
    watcher.close();
    process.exit(0);
  });
}

async function cmdInstallService(): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    console.error("install-service is supported on macOS (launchd) and Linux (systemd).");
    process.exit(1);
  }

  if (process.platform === "linux" && !hasSystemd()) {
    console.error("systemd not detected. install-service requires systemd.");
    console.error("You can still run: clautel start (runs as a background process).");
    process.exit(1);
  }

  if (!fs.existsSync(CONFIG_FILE)) {
    console.error("Not configured. Run: clautel setup");
    process.exit(1);
  }

  // Stop any manually-started daemon first to avoid conflict
  const existingPid = readPid();
  if (existingPid && isRunning(existingPid)) {
    process.kill(existingPid, "SIGTERM");
    fs.rmSync(PID_FILE, { force: true });
  }

  if (process.platform === "darwin") {
    await installLaunchdService();
  } else {
    await installSystemdService();
  }
}

function serviceSpec() {
  const [cmd, args] = DAEMON_CMD;
  return {
    program: [cmd, ...args],
    logFile: LOG_FILE,
    home: os.homedir(),
    path: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
  };
}

async function installLaunchdService(): Promise<void> {
  const agentsDir = path.dirname(serviceFile());
  fs.mkdirSync(agentsDir, { recursive: true });

  // Unload existing service if present (properly awaited for clean reinstall)
  if (fs.existsSync(serviceFile())) {
    await launchctlExec(["unload", serviceFile()]);
  }

  fs.writeFileSync(serviceFile(), launchdPlist(serviceSpec()), { mode: 0o600 });

  const { code, stderr } = await launchctlExec(["load", serviceFile()]);
  const loadFailed = code !== 0 || stderr.includes("Load failed");

  if (loadFailed) {
    console.error(`launchd: ${stderr.trim() || `exit code ${code}`}`);
    console.log("Starting daemon directly instead...");
    startDirect();
    return;
  }

  const newPid = await waitForDaemon();
  if (newPid) {
    console.log("Service installed and started.");
    console.log(`Plist: ${serviceFile()}`);
    console.log("The daemon will auto-restart on crash and start at login.");
  } else {
    console.error("Service installed but daemon did not start.");
    if (fs.existsSync(LOG_FILE)) {
      const lines = readTailLines(LOG_FILE, 5);
      if (lines.length > 0) {
        console.error("Recent logs:\n  " + lines.join("\n  "));
      }
    } else {
      console.error("No log file — daemon crashed before writing output.");
      console.error("Run manually to see errors:");
      console.error(`  ${DAEMON_CMD[0]} ${DAEMON_CMD[1].join(" ")}`);
    }
    console.log("\nFalling back to direct start...");
    await launchctlExec(["unload", serviceFile()]);
    startDirect();
  }
}

async function installSystemdService(): Promise<void> {
  const serviceDir = path.dirname(serviceFile());
  fs.mkdirSync(serviceDir, { recursive: true });

  // Stop existing service if present (for clean reinstall)
  if (fs.existsSync(serviceFile())) {
    await systemctlExec(["stop", SYSTEMD_UNIT]);
  }

  fs.writeFileSync(serviceFile(), systemdUnit(serviceSpec()), { mode: 0o644 });

  await systemctlExec(["daemon-reload"]);
  await systemctlExec(["enable", SYSTEMD_UNIT]);
  const { code, stderr } = await systemctlExec(["start", SYSTEMD_UNIT]);

  if (code !== 0) {
    console.error(`systemd: ${stderr.trim() || `exit code ${code}`}`);
    console.log("Starting daemon directly instead...");
    startDirect();
    return;
  }

  const newPid = await waitForDaemon();
  if (newPid) {
    console.log("Service installed and started.");
    console.log(`Unit: ${serviceFile()}`);
    console.log("The daemon will auto-restart on crash and start at login.");
  } else {
    console.error("Service installed but daemon did not start.");
    if (fs.existsSync(LOG_FILE)) {
      const lines = readTailLines(LOG_FILE, 5);
      if (lines.length > 0) {
        console.error("Recent logs:\n  " + lines.join("\n  "));
      }
    } else {
      console.error("No log file — daemon crashed before writing output.");
      console.error("Run manually to see errors:");
      console.error(`  ${DAEMON_CMD[0]} ${DAEMON_CMD[1].join(" ")}`);
    }
    console.log("\nFalling back to direct start...");
    await systemctlExec(["stop", SYSTEMD_UNIT]);
    startDirect();
  }
}

async function cmdUninstallService(): Promise<void> {
  if (process.platform === "darwin") {
    if (!fs.existsSync(serviceFile())) {
      console.log("Service not installed.");
      return;
    }
    await launchctlExec(["unload", serviceFile()]);
    fs.rmSync(serviceFile(), { force: true });
    console.log("Service uninstalled.");
    return;
  }

  if (process.platform === "linux") {
    if (!fs.existsSync(serviceFile())) {
      console.log("Service not installed.");
      return;
    }
    await systemctlExec(["stop", SYSTEMD_UNIT]);
    await systemctlExec(["disable", SYSTEMD_UNIT]);
    fs.rmSync(serviceFile(), { force: true });
    await systemctlExec(["daemon-reload"]);
    console.log("Service uninstalled.");
    return;
  }

  console.error("install-service is supported on macOS (launchd) and Linux (systemd).");
  process.exit(1);
}

async function cmdActivate(): Promise<void> {
  const key = process.argv[3];
  if (!key) {
    console.error("Usage: clautel activate <license-key> [--plan pro|max]");
    process.exit(1);
  }

  // Parse optional --plan flag
  const { activateLicense, detectClaudePlan, getPlanLabel, isUnderLicensed, getPaymentUrl } = await import("./license.js");

  let planArg: "pro" | "max" | undefined;
  const planIdx = process.argv.indexOf("--plan");
  if (planIdx !== -1 && process.argv[planIdx + 1]) {
    const val = process.argv[planIdx + 1];
    if (val === "pro" || val === "max") planArg = val;
  }

  const { tier: detectedTier } = detectClaudePlan();
  const plan = planArg ?? detectedTier;

  // Enforce: can't use a plan lower than detected Claude plan
  if (isUnderLicensed(plan, detectedTier)) {
    console.error(`Your Claude plan is ${getPlanLabel(detectedTier)} — you cannot use a ${getPlanLabel(plan)} license.`);
    console.error(`Get a ${getPlanLabel(detectedTier)} license at: ${getPaymentUrl(detectedTier)}`);
    process.exit(1);
  }

  // Load owner ID from config for instance fingerprint
  let ownerId: number | undefined;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      ownerId = cfg.TELEGRAM_OWNER_ID;
    }
  } catch (err) {
    console.warn(`Warning: Could not read config file: ${(err as Error).message}`);
    console.warn("License will be activated without owner ID binding.");
  }

  console.log(`Detected plan: ${getPlanLabel(plan)}`);
  console.log("Activating license...");
  const result = await activateLicense(key, ownerId, plan);
  if (result.success) {
    console.log("License activated successfully!");
    console.log("Restart the daemon to apply: clautel stop && clautel start");
  } else {
    console.error(`Activation failed: ${result.error}`);
    process.exit(1);
  }
}

async function cmdDeactivate(): Promise<void> {
  const { loadLicense, deactivateLicense } = await import("./license.js");
  const state = loadLicense();

  if (!state.licenseKey) {
    console.log("No active license to deactivate.");
    return;
  }

  console.log("Deactivating license...");
  const result = await deactivateLicense(state);
  if (result.success) {
    console.log("License deactivated. Activation slot freed.");
  } else {
    console.error(`Deactivation failed: ${result.error}`);
    process.exit(1);
  }
}

async function cmdLicense(): Promise<void> {
  const { getLicenseInfo } = await import("./license.js");
  console.log(getLicenseInfo());
}

async function cmdRecheck(): Promise<void> {
  const { loadLicense, validateLicense, activateLicense, saveLicense } = await import("./license.js");
  const state = loadLicense();

  if (!state.licenseKey) {
    console.error("No license found. Run: clautel activate <key>");
    process.exit(1);
  }

  console.log("Checking license with server...");
  const result = await validateLicense(state);

  if (result === "valid") {
    state.status = "active";
    state.lastValidatedAt = new Date().toISOString();
    state.lastValidationResult = true;
    state.graceStartedAt = null;
    state.warningsSent = 0;
    saveLicense(state);
    console.log("License is active.");
    console.log("Restart the daemon: clautel stop && clautel start");
    return;
  }

  if (result === "invalid") {
    console.error("Server says this license is cancelled or expired.");
    console.error("If your subscription is active, activate this machine again: clautel activate <key>");
    process.exit(1);
  }

  // result === "error": server responded but rejected our stored instance.
  // Deactivate the stale instance first (frees the slot), then re-activate.
  console.log("Stored instance is stale — freeing slot and re-activating...");

  // Save key and plan before deactivation nulls them out
  const licenseKey = state.licenseKey;
  const plan = state.plan;

  const { deactivateLicense } = await import("./license.js");
  await deactivateLicense(state).catch(() => {}); // ignore errors — instance may already be gone

  let ownerId: number | undefined;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      ownerId = cfg.TELEGRAM_OWNER_ID;
    }
  } catch {}

  const reactivate = await activateLicense(licenseKey, ownerId, plan);
  if (reactivate.success) {
    console.log("License re-activated successfully.");
    console.log("Restart the daemon: clautel stop && clautel start");
  } else {
    console.error(`Re-activation failed: ${reactivate.error}`);
    console.error("Try manually: clautel deactivate && clautel activate <your-license-key>");
    process.exit(1);
  }
}

function cmdHelp(): void {
  console.log(`
Clautel — Telegram bridge for Claude Code

Usage: clautel <command>

Commands:
  setup              Configure your bot token and Telegram user ID
  start              Start the daemon in the background
  stop               Stop the daemon
  status             Show whether the daemon is running
  logs               Tail the daemon logs (Ctrl+C to exit)
  activate <key>     Activate a license key
  deactivate         Deactivate this machine's license
  license            Show current license status
  recheck            Force re-validate license with server (fixes false expired)
  install-service    Install as a system service (macOS launchd / Linux systemd)
  uninstall-service  Remove the system service
  version            Show Clautel version
  help               Show this help message

Getting started:
  1. clautel setup
  2. clautel start
  3. DM your manager bot on Telegram
  4. Use /add to attach a bot to a project directory
`);
}

const command = process.argv[2] ?? "help";

switch (command) {
  case "setup":
    cmdSetup().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "start":
    cmdStart().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "stop":
    cmdStop().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "status":
    cmdStatus().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "logs":
    cmdLogs();
    break;
  case "activate":
    cmdActivate().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "deactivate":
    cmdDeactivate().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "license":
    cmdLicense().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "recheck":
    cmdRecheck().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "install-service":
    cmdInstallService().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "uninstall-service":
    cmdUninstallService().catch((err) => { console.error(err); process.exit(1); });
    break;
  case "version":
  case "--version":
  case "-v":
    console.log(`Clautel v${PKG_VERSION}`);
    break;
  default:
    cmdHelp();
}
