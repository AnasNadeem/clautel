import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolateHome, activateTestLicense, fakeQuery } from "./helpers.js";

const { home, restore } = isolateHome("clautel-bridge-test-");
const { ClaudeBridge } = await import("../src/claude.js");
await activateTestLicense();

after(restore);

const CHAT = 100;
const noop = () => {};

function callbacks(overrides: Record<string, unknown> = {}) {
  return {
    onStreamChunk: noop,
    onStatusUpdate: noop,
    onToolApproval: async () => "allow" as const,
    onAskUser: async () => ({}),
    onPlanApproval: async () => true,
    onResult: noop,
    onError: noop,
    ...overrides,
  };
}

function setup(workingDir = home) {
  const sdk = fakeQuery();
  return { sdk, bridge: new ClaudeBridge(1, workingDir, "test", sdk.query) };
}

beforeEach(() => {
  fs.rmSync(path.join(home, ".clautel", "state-1.json"), { force: true });
});

describe("ClaudeBridge - system prompt", () => {
  it("asks for Claude Code's own system prompt", async () => {
    const { sdk, bridge } = setup();
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    (await sdk.started(1)).finish();
    await done;
    assert.deepEqual(sdk.calls[0].options.systemPrompt, { type: "preset", preset: "claude_code" });
  });
});

describe("ClaudeBridge - scheduled (isolated) runs", () => {
  async function chatWithSession() {
    const env = setup();
    const done = env.bridge.sendMessage(CHAT, "hi", callbacks());
    (await env.sdk.started(1)).finish();
    await done;
    assert.equal(env.bridge.getSessionId(CHAT), "session-1");
    return env;
  }

  it("starts a new session instead of resuming the chat's", async () => {
    const { sdk, bridge } = await chatWithSession();
    const done = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    (await sdk.started(2)).finish();
    await done;
    assert.equal(sdk.calls[1].options.resume, undefined);
  });

  it("leaves the chat's session, token count and yolo mode alone", async () => {
    const { sdk, bridge } = await chatWithSession();
    bridge.setYolo(CHAT, true);
    const tokensBefore = bridge.getSessionTokens(CHAT);

    const done = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    (await sdk.started(2)).finish();
    await done;

    assert.equal(bridge.getSessionId(CHAT), "session-1");
    assert.deepEqual(bridge.getSessionTokens(CHAT), tokensBefore);
    assert.equal(bridge.isYolo(CHAT), true);
  });

  it("does not make the chat busy", async () => {
    const { sdk, bridge } = setup();
    const done = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    const run = await sdk.started(1);
    assert.equal(bridge.isProcessing(CHAT), false);
    run.finish();
    await done;
  });

  it("does not take over a message that is already running", async () => {
    const { sdk, bridge } = setup();
    const chat = bridge.sendMessage(CHAT, "long task", callbacks());
    await sdk.started(1);
    const scheduled = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    (await sdk.started(2)).finish();
    await scheduled;

    assert.equal(bridge.isProcessing(CHAT), true);
    assert.equal(bridge.cancelQuery(CHAT), true);
    await chat;
  });

  it("can be stopped with cancelScheduledRuns", async () => {
    const { sdk, bridge } = setup();
    const done = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    const run = await sdk.started(1);
    assert.equal(bridge.cancelScheduledRuns(CHAT), 1);
    await done;
    assert.equal((run.options.abortController as AbortController).signal.aborted, true);
    assert.equal(bridge.cancelScheduledRuns(CHAT), 0);
  });

  it("is stopped by abortAll", async () => {
    const { sdk, bridge } = setup();
    const done = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    await sdk.started(1);
    bridge.abortAll();
    await done;
    assert.equal(bridge.cancelScheduledRuns(CHAT), 0);
  });
});

describe("ClaudeBridge - cancelling", () => {
  it("a cancelled query finishing late does not free up the next one", async () => {
    const { sdk, bridge } = setup();
    const first = bridge.sendMessage(CHAT, "one", callbacks());
    await sdk.started(1);
    bridge.cancelQuery(CHAT);
    const second = bridge.sendMessage(CHAT, "two", callbacks());
    await first;
    assert.equal(bridge.isProcessing(CHAT), true);
    (await sdk.started(2)).finish();
    await second;
    assert.equal(bridge.isProcessing(CHAT), false);
  });
});

describe("ClaudeBridge - Always Allow", () => {
  async function withApprovals(use: (ask: (tool: string, input: Record<string, unknown>) => Promise<string>, asked: string[]) => Promise<void>) {
    const { sdk, bridge } = setup();
    const asked: string[] = [];
    const done = bridge.sendMessage(CHAT, "go", callbacks({
      onToolApproval: async (tool: string, input: Record<string, unknown>) => {
        asked.push(String(input.command ?? tool));
        return "always";
      },
    }));
    const call = await sdk.started(1);
    const signal = new AbortController().signal;
    await use(async (tool, input) => (await call.options.canUseTool(tool, input, { signal })).behavior, asked);
    call.finish();
    await done;
  }

  it("covers only the exact Bash command that was approved", async () => {
    await withApprovals(async (ask, asked) => {
      await ask("Bash", { command: "npm test" });
      await ask("Bash", { command: "npm test" });
      await ask("Bash", { command: "npm test && rm -rf build" });
      assert.deepEqual(asked, ["npm test", "npm test && rm -rf build"]);
    });
  });

  it("still covers the whole tool for other tools", async () => {
    await withApprovals(async (ask, asked) => {
      await ask("Edit", { file_path: "a.ts" });
      await ask("Edit", { file_path: "b.ts" });
      assert.deepEqual(asked, ["Edit"]);
    });
  });
});

describe("ClaudeBridge - finding CLI sessions", () => {
  const SESSION = "11111111-2222-4333-8444-555555555555";

  function writeSession(configDir: string, projectKey: string) {
    const dir = path.join(configDir, "projects", projectKey);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ type: "user", sessionId: SESSION, message: { content: "fix the login bug" } }) + "\n"
    );
  }

  function project(name: string): string {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  const keyOf = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");

  it("finds them when the path has dots, underscores or spaces", () => {
    const dir = project("my.app_v2 beta");
    writeSession(path.join(home, ".claude"), keyOf(dir));
    const [session] = setup(dir).bridge.listRecentSessions();
    assert.equal(session?.sessionId, SESSION);
    assert.equal(session.promptPreview, "fix the login bug");
  });

  it("finds them when the project folder is a symlink", () => {
    const dir = project("real-project");
    const link = path.join(home, "linked-project");
    fs.symlinkSync(dir, link);
    writeSession(path.join(home, ".claude"), keyOf(dir));
    assert.equal(setup(link).bridge.listRecentSessions().length, 1);
  });

  it("finds them when the path is so long that Claude Code shortens it", () => {
    const dir = project(path.join("a".repeat(120), "b".repeat(120)));
    writeSession(path.join(home, ".claude"), `${keyOf(dir).slice(0, 200)}-1x2y3z`);
    assert.equal(setup(dir).bridge.listRecentSessions().length, 1);
  });

  it("honours CLAUDE_CONFIG_DIR", () => {
    const configDir = path.join(home, "custom-claude");
    const dir = project("configured");
    writeSession(configDir, keyOf(dir));
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      assert.equal(setup(dir).bridge.listRecentSessions().length, 1);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });
});

describe("ClaudeBridge - temp files", () => {
  it("keeps files with the same name apart", () => {
    const { bridge } = setup();
    const a = bridge.saveTempFile("report.pdf", Buffer.from("a"));
    const b = bridge.saveTempFile("report.pdf", Buffer.from("b"));
    assert.equal(path.basename(a), "report.pdf");
    assert.equal(fs.readFileSync(a, "utf-8"), "a");
    assert.equal(fs.readFileSync(b, "utf-8"), "b");
    bridge.cleanupTempFiles();
  });

  it("finishing a query leaves other messages' files in place", async () => {
    const { sdk, bridge } = setup();
    const file = bridge.saveTempFile("later.txt", Buffer.from("x"));
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    (await sdk.started(1)).finish();
    await done;
    assert.equal(fs.existsSync(file), true);
    bridge.cleanupTempFiles();
  });

  it("discardTempFiles removes only the files it is given", () => {
    const { bridge } = setup();
    const a = bridge.saveTempFile("a.txt", Buffer.from("a"));
    const b = bridge.saveTempFile("b.txt", Buffer.from("b"));
    bridge.discardTempFiles([a]);
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.existsSync(b), true);
    bridge.cleanupTempFiles();
    assert.equal(fs.existsSync(bridge.getTempDir()), false);
  });
});

