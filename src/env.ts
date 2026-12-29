import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.js";

/** The environment Claude's process runs in. */
export function claudeEnv(): Record<string, string | undefined> {
  // Strip CLAUDECODE so Claude doesn't refuse to start when the daemon was
  // launched from within a Claude Code session, and ANTHROPIC_API_KEY so a stale
  // key from .env or the shell doesn't override the user's Claude Code login.
  // If a key is explicitly configured in our config, re-add it.
  const { CLAUDECODE: _, ANTHROPIC_API_KEY: __, ...env } = process.env;
  if (config.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = config.ANTHROPIC_API_KEY;

  // Forward env vars from Claude Code's settings.json (e.g. ANTHROPIC_BASE_URL
  // for users behind proxies). Only set if not already in process.env.
  try {
    const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    if (settings.env && typeof settings.env === "object") {
      for (const [key, value] of Object.entries(settings.env)) {
        if (typeof value === "string" && !env[key]) env[key] = value;
      }
    }
  } catch {}
  return env;
}
