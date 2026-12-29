import fs from "node:fs";

const isTTY = process.stdout.isTTY ?? false;

const RESET = isTTY ? "\x1b[0m" : "";
const DIM = isTTY ? "\x1b[2m" : "";
const CYAN = isTTY ? "\x1b[36m" : "";
const GREEN = isTTY ? "\x1b[32m" : "";
const YELLOW = isTTY ? "\x1b[33m" : "";
const RED = isTTY ? "\x1b[31m" : "";
const MAGENTA = isTTY ? "\x1b[35m" : "";
const BOLD = isTTY ? "\x1b[1m" : "";

function ts(): string {
  return DIM + new Date().toLocaleTimeString("en-GB", { hour12: false }) + RESET;
}

function prefix(tag?: string): string {
  return tag ? `${DIM}[${tag}]${RESET} ` : "";
}

function jsonLog(level: string, message: string, extra?: Record<string, unknown>) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    message,
    ...extra,
  };
  console.log(JSON.stringify(entry));
}

export function logUser(text: string, tag?: string) {
  if (!isTTY) { jsonLog("info", text, { type: "user", bot: tag }); return; }
  const preview = text.length > 200 ? text.slice(0, 200) + "..." : text;
  console.log(`${ts()} ${prefix(tag)}${BOLD}${CYAN}YOU${RESET}  ${preview}`);
}

export function logStatus(status: string, tag?: string) {
  if (!isTTY) { jsonLog("debug", status, { type: "status", bot: tag }); return; }
  console.log(`${ts()} ${prefix(tag)}${DIM}${MAGENTA}...${RESET}  ${DIM}${status}${RESET}`);
}

export function logStream(text: string, tag?: string) {
  if (!isTTY) { jsonLog("info", text, { type: "response", bot: tag }); return; }
  const preview = text.length > 300 ? text.slice(0, 300) + "..." : text;
  console.log(`${ts()} ${prefix(tag)}${GREEN}Claude${RESET}  ${preview}`);
}

export function logTool(toolName: string, detail?: string, tag?: string) {
  if (!isTTY) { jsonLog("info", toolName, { type: "tool", detail, bot: tag }); return; }
  const suffix = detail ? ` ${DIM}${detail}${RESET}` : "";
  console.log(`${ts()} ${prefix(tag)}${YELLOW}TOOL${RESET}  ${toolName}${suffix}`);
}

export function logApproval(toolName: string, result: "allow" | "always" | "deny", tag?: string) {
  if (!isTTY) { jsonLog("info", toolName, { type: "approval", result, bot: tag }); return; }
  const label =
    result === "allow"  ? `${GREEN}APPROVED${RESET}` :
    result === "always" ? `${GREEN}ALWAYS${RESET}  ` :
                          `${RED}DENIED${RESET}  `;
  console.log(`${ts()} ${prefix(tag)}${label}  ${toolName}`);
}

export function logResult(tokens: number, turns: number, seconds: string, tag?: string) {
  if (!isTTY) { jsonLog("info", "query complete", { type: "result", tokens, turns, seconds, bot: tag }); return; }
  console.log(`${ts()} ${prefix(tag)}${DIM}DONE${RESET}  ${tokens.toLocaleString()} tokens | ${turns} turns | ${seconds}s`);
}

export function logError(message: string, tag?: string) {
  if (!isTTY) { jsonLog("error", message, { type: "error", bot: tag }); return; }
  console.log(`${ts()} ${prefix(tag)}${RED}ERROR${RESET}  ${message}`);
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_KEEP_COUNT = 3; // app.log.1, app.log.2, app.log.3

/**
 * Move the end of a large log to `file.1` and empty the log. The file itself stays,
 * because launchd or systemd keeps it open and would go on writing to a renamed one.
 */
export function rotateLog(file: string, maxBytes = LOG_MAX_BYTES): void {
  try {
    const { size } = fs.statSync(file);
    if (size <= maxBytes) return;

    for (let i = LOG_KEEP_COUNT - 1; i >= 1; i--) {
      if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    }
    const end = Buffer.alloc(maxBytes);
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, end, 0, maxBytes, size - maxBytes);
    fs.closeSync(fd);
    fs.writeFileSync(`${file}.1`, end.subarray(end.indexOf("\n") + 1), { mode: 0o600 }); // from the first full line
    fs.truncateSync(file);
  } catch {}
}
