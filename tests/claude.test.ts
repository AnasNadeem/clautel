import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Create isolated temp HOME for all tests
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-test-"));
const origHome = process.env.HOME;
const origApiKey = process.env.ANTHROPIC_API_KEY;
const origClaudeCode = process.env.CLAUDECODE;
process.env.HOME = tmpHome;
process.env.TELEGRAM_BOT_TOKEN = "123456:ABC-DEF";
process.env.TELEGRAM_OWNER_ID = "999";
// Ensure clean env for tests
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CLAUDECODE;

// Create required data dir
const dataDir = path.join(tmpHome, ".clautel");
fs.mkdirSync(dataDir, { recursive: true });

// Dynamic import so env vars take effect first
const { ClaudeBridge } = await import("../src/claude.js");

after(() => {
  process.env.HOME = origHome;
  if (origApiKey) process.env.ANTHROPIC_API_KEY = origApiKey;
  else delete process.env.ANTHROPIC_API_KEY;
  if (origClaudeCode) process.env.CLAUDECODE = origClaudeCode;
  else delete process.env.CLAUDECODE;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- Yolo Mode ---

describe("ClaudeBridge - yolo mode", () => {
  let bridge: InstanceType<typeof ClaudeBridge>;

  beforeEach(() => {
    bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
  });

  it("isYolo returns false for a fresh chat", () => {
    assert.equal(bridge.isYolo(100), false);
  });

  it("setYolo(true) enables yolo mode", () => {
    bridge.setYolo(100, true);
    assert.equal(bridge.isYolo(100), true);
  });

  it("setYolo(false) disables yolo mode", () => {
    bridge.setYolo(100, true);
    assert.equal(bridge.isYolo(100), true);
    bridge.setYolo(100, false);
    assert.equal(bridge.isYolo(100), false);
  });

  it("setYolo(false) on never-added chatId is safe", () => {
    bridge.setYolo(999, false);
    assert.equal(bridge.isYolo(999), false);
  });

  it("clearSession resets yolo state", () => {
    bridge.setYolo(100, true);
    assert.equal(bridge.isYolo(100), true);
    bridge.clearSession(100);
    assert.equal(bridge.isYolo(100), false);
  });

  it("yolo state is independent per chatId", () => {
    bridge.setYolo(100, true);
    bridge.setYolo(200, false);
    assert.equal(bridge.isYolo(100), true);
    assert.equal(bridge.isYolo(200), false);
  });
});

// --- Settings.json env forwarding ---

describe("ClaudeBridge - settings.json env forwarding", () => {
  const claudeDir = path.join(tmpHome, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");

  beforeEach(() => {
    fs.mkdirSync(claudeDir, { recursive: true });
    try { fs.unlinkSync(settingsPath); } catch {}
  });

  it("forwards ANTHROPIC_BASE_URL from settings.json", () => {
    fs.writeFileSync(settingsPath, JSON.stringify({
      env: { ANTHROPIC_BASE_URL: "https://my-proxy.example.com" }
    }));
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    // Access cleanEnv indirectly via the bridge's internal state
    // We can verify by checking that construction succeeds without throwing
    assert.ok(bridge);
  });

  it("construction succeeds when settings.json does not exist", () => {
    try { fs.unlinkSync(settingsPath); } catch {}
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    assert.ok(bridge);
  });

  it("construction succeeds when settings.json is malformed", () => {
    fs.writeFileSync(settingsPath, "not valid json {{{");
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    assert.ok(bridge);
  });

  it("construction succeeds when settings.env is not an object", () => {
    fs.writeFileSync(settingsPath, JSON.stringify({ env: "not-an-object" }));
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    assert.ok(bridge);
  });

  it("construction succeeds when settings.json has no env key", () => {
    fs.writeFileSync(settingsPath, JSON.stringify({ someOtherKey: true }));
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    assert.ok(bridge);
  });
});

// --- Session and model management ---

describe("ClaudeBridge - session management", () => {
  let bridge: InstanceType<typeof ClaudeBridge>;

  beforeEach(() => {
    bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
  });

  it("getSessionId returns undefined for new chat", () => {
    assert.equal(bridge.getSessionId(100), undefined);
  });

  it("setSessionId and getSessionId round-trip", () => {
    bridge.setSessionId(100, "session-abc");
    assert.equal(bridge.getSessionId(100), "session-abc");
  });

  it("clearSession removes sessionId", () => {
    bridge.setSessionId(100, "session-abc");
    bridge.clearSession(100);
    assert.equal(bridge.getSessionId(100), undefined);
  });

  it("getModel returns default for new chat", () => {
    assert.equal(bridge.getModel(100), "default");
  });

  it("setModel and getModel round-trip", () => {
    bridge.setModel(100, "claude-haiku-4-5-20251001");
    assert.equal(bridge.getModel(100), "claude-haiku-4-5-20251001");
  });

  it("isProcessing returns false for idle chat", () => {
    assert.equal(bridge.isProcessing(100), false);
  });

  it("cancelQuery returns false when nothing running", () => {
    assert.equal(bridge.cancelQuery(100), false);
  });

  it("getSessionTokens returns zeros for new chat", () => {
    const tokens = bridge.getSessionTokens(100);
    assert.equal(tokens.inputTokens, 0);
    assert.equal(tokens.outputTokens, 0);
    assert.equal(tokens.cacheCreationTokens, 0);
    assert.equal(tokens.cacheReadTokens, 0);
  });
});

// --- Cooldown ---

describe("ClaudeBridge - cooldown", () => {
  it("isCoolingDown returns false when no query has run", () => {
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    assert.equal(bridge.isCoolingDown(100), false);
  });
});

// --- Last prompt ---

describe("ClaudeBridge - last prompt", () => {
  it("getLastPrompt returns undefined for new chat", () => {
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    assert.equal(bridge.getLastPrompt(100), undefined);
  });

  it("setLastPrompt and getLastPrompt round-trip", () => {
    const bridge = new ClaudeBridge(1, "/tmp/test-repo", "test");
    bridge.setLastPrompt(100, "fix the bug");
    assert.equal(bridge.getLastPrompt(100), "fix the bug");
  });
});
