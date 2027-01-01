import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolateHome, activateTestLicense, fakeQuery, until } from "./helpers.js";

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

const bridges: Array<InstanceType<typeof ClaudeBridge>> = [];
// A test that fails halfway leaves a reply running, which would keep Node from exiting
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.abortAll();
});

function setup(workingDir = home, options?: Parameters<typeof fakeQuery>[0]) {
  const sdk = fakeQuery(options);
  const bridge = new ClaudeBridge(1, workingDir, "test", sdk.query);
  bridges.push(bridge);
  return { sdk, bridge };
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

  it("explains in group chats how to tell people apart", async () => {
    const { sdk, bridge } = setup();
    const GROUP = -200; // Telegram group IDs are negative
    const done = bridge.sendMessage(GROUP, "[from @kim]: hi", callbacks());
    (await sdk.started(1)).finish();
    await done;
    const prompt = sdk.calls[0].options.systemPrompt as { preset: string; append?: string };
    assert.equal(prompt.preset, "claude_code");
    assert.match(prompt.append ?? "", /\[from @username\]/);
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
    assert.equal(run.session.closed, true);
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
  type Ask = (tool: string, input: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{ behavior: string; updatedPermissions?: unknown[] }>;

  /** A chat where the user presses Always Allow on everything. */
  async function withApprovals(
    use: (ask: Ask, asked: string[], offered: Array<string | null>) => Promise<void>,
    { chatId = CHAT, mode = "default" as "default" | "auto" } = {}
  ) {
    const { sdk, bridge } = setup();
    await bridge.setMode(chatId, mode);
    const asked: string[] = [];
    const offered: Array<string | null> = [];
    const done = bridge.sendMessage(chatId, "go", callbacks({
      onToolApproval: async (tool: string, input: Record<string, unknown>, alwaysAllows: string | null) => {
        asked.push(String(input.command ?? tool));
        offered.push(alwaysAllows);
        return "always";
      },
    }));
    const call = await sdk.started(1);
    const signal = new AbortController().signal;
    await use((tool, input, options) => call.options.canUseTool(tool, input, { signal, ...options }), asked, offered);
    call.finish();
    await done;
    bridge.abortAll();
  }

  const rule = (ruleContent: string) => ({ type: "addRules", rules: [{ toolName: "Bash", ruleContent }], behavior: "allow", destination: "localSettings" });

  it("covers only the exact Bash command when Claude Code suggests no rule", async () => {
    await withApprovals(async (ask, asked, offered) => {
      await ask("Bash", { command: "npm test" });
      await ask("Bash", { command: "npm test" });
      await ask("Bash", { command: "npm test && rm -rf build" });
      assert.deepEqual(asked, ["npm test", "npm test && rm -rf build"]);
      assert.match(offered[0]!, /this exact command/);
    });
  });

  it("still covers the whole tool for other tools", async () => {
    await withApprovals(async (ask, asked, offered) => {
      await ask("Edit", { file_path: "a.ts" });
      await ask("Edit", { file_path: "b.ts" });
      assert.deepEqual(asked, ["Edit"]);
      assert.match(offered[0]!, /Edit/);
    });
  });

  it("saves the rule the CLI would save, and says which", async () => {
    await withApprovals(async (ask, _asked, offered) => {
      const suggestions = [rule("npm test *")];
      const answer = await ask("Bash", { command: "npm test" }, { suggestions });
      assert.deepEqual(answer.updatedPermissions, suggestions);
      assert.match(offered[0]!, /Bash\(npm test \*\).*this project/);
    });
  });

  it("switches to accepting edits, as the CLI does", async () => {
    await withApprovals(async (ask, _asked, offered) => {
      const suggestions = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
      const answer = await ask("Write", { file_path: "a.ts" }, { suggestions });
      assert.deepEqual(answer.updatedPermissions, suggestions);
      assert.match(offered[0]!, /file edits/);
    });
  });

  it("is not saved to the project in group chats, where anyone can press the button", async () => {
    await withApprovals(async (ask, _asked, offered) => {
      const answer = await ask("Bash", { command: "npm test" }, { suggestions: [rule("npm test *")] });
      assert.deepEqual(answer.updatedPermissions, [{ ...rule("npm test *"), destination: "session" }]);
      assert.match(offered[0]!, /this conversation/);
    }, { chatId: -200 });
  });

  it("never applies a suggestion that it can't describe", async () => {
    await withApprovals(async (ask, _asked, offered) => {
      for (const suggestion of [
        { type: "setMode", mode: "bypassPermissions", destination: "session" },
        { type: "removeRules", rules: [{ toolName: "Bash" }], behavior: "deny", destination: "userSettings" },
        { type: "somethingNew" },
      ]) {
        const command = `echo ${suggestion.type}`;
        const answer = await ask("Bash", { command }, { suggestions: [rule("echo *"), suggestion] });
        assert.equal(answer.updatedPermissions, undefined);
        assert.match(offered.at(-1)!, /this exact command/);
      }
    });
  });

  it("is not offered when Claude Code says it would cover too much", async () => {
    await withApprovals(async (ask, asked, offered) => {
      const options = { suggestions: [rule("npm test *")], suppressAlwaysAllowRule: true };
      for (let i = 0; i < 2; i++) {
        const answer = await ask("Bash", { command: "npm test" }, options);
        assert.deepEqual([answer.behavior, answer.updatedPermissions], ["allow", undefined]);
      }
      assert.deepEqual(offered, [null, null]);
      assert.equal(asked.length, 2, "one approval covers one call");
    });
  });

  it("doesn't override the user's own ask rules", async () => {
    await withApprovals(async (ask, asked, offered) => {
      const matchedAskRule = { source: "userSettings", toolName: "Bash" };
      await ask("Bash", { command: "git push" }); // allowed for the session
      await ask("Bash", { command: "git push" }, { matchedAskRule });
      await ask("WebFetch", { url: "https://example.com" }, { matchedAskRule });
      assert.deepEqual(asked, ["git push", "git push", "WebFetch"]);
      assert.deepEqual(offered.slice(1), [null, null]);
    });
  });

  it("is not offered in auto mode, where only calls that need a person reach the user", async () => {
    await withApprovals(async (ask, asked, offered) => {
      await ask("Bash", { command: "git push" });
      await ask("Bash", { command: "git push" });
      await ask("WebFetch", { url: "https://example.com" });
      assert.deepEqual(asked, ["git push", "git push", "WebFetch"]);
      assert.deepEqual(offered, [null, null, null]);
    }, { mode: "auto" });
  });
});

describe("ClaudeBridge - permission mode", () => {
  const GROUP = -200;

  async function chat({ chatId = CHAT, model = "", ...options }: Parameters<typeof fakeQuery>[0] & { chatId?: number; model?: string } = {}) {
    const env = setup(home, options);
    if (model) env.bridge.setModel(chatId, model);
    const say = async (text: string) => {
      const n = env.sdk.calls.length + 1;
      const done = env.bridge.sendMessage(chatId, text, callbacks());
      (await env.sdk.started(n)).finish();
      await done;
    };
    await say("hi");
    return { ...env, say, session: env.sdk.sessions[0] };
  }

  it("is the one the CLI would start in", async () => {
    const { bridge, session } = await chat();
    assert.equal(session.options.permissionMode, "auto");
    assert.equal(session.options.askWhenAutoModeCannotCheck, true);
    assert.equal(await bridge.getMode(CHAT), "auto");
    bridge.abortAll();
  });

  it("asks every time in group chats, where others can write too", async () => {
    const { bridge, session } = await chat({ chatId: GROUP });
    assert.equal(session.options.permissionMode, "default");
    assert.equal(await bridge.getMode(GROUP), "default");
    bridge.abortAll();
  });

  it("can be changed while Claude is working, and is remembered", async () => {
    const { bridge, sdk } = setup();
    const done = bridge.sendMessage(CHAT, "go", callbacks());
    const call = await sdk.started(1);
    assert.equal(await bridge.setMode(CHAT, "acceptEdits"), "acceptEdits");
    assert.equal(call.session.mode, "acceptEdits");
    call.finish();
    await done;
    bridge.clearSession(CHAT);
    bridge.abortAll();
    assert.equal(await setup().bridge.getMode(CHAT), "acceptEdits");
  });

  it("asks when the model has no auto mode, and returns to auto with one that has", async () => {
    const { bridge, session, say } = await chat({ modelsWithoutAuto: ["old"] });
    bridge.setModel(CHAT, "old");
    await say("with the old model");
    assert.equal(await bridge.getMode(CHAT), "default");
    assert.equal(await bridge.setMode(CHAT, "auto"), "default", "says what is really in effect");
    bridge.setModel(CHAT, "opus");
    await say("with a new model");
    assert.equal(session.mode, "auto");
    assert.equal(await bridge.getMode(CHAT), "auto");
    bridge.abortAll();
  });

  it("asks when the session starts with a model that has no auto mode", async () => {
    const { bridge, session, say } = await chat({ modelsWithoutAuto: ["old"], model: "old" });
    assert.equal(await bridge.getMode(CHAT), "default");
    bridge.setModel(CHAT, "opus");
    await say("with a new model");
    assert.equal(session.mode, "auto");
    bridge.abortAll();
  });

  it("doesn't take Claude out of plan mode when the model changes", async () => {
    const { bridge, session, say } = await chat();
    session.mode = "plan";
    session.emit({ type: "system", subtype: "status", status: null, permissionMode: "plan" });
    bridge.setModel(CHAT, "opus");
    await say("go on planning");
    assert.equal(session.mode, "plan");
    bridge.abortAll();
  });

  it("makes room for /yolo, and comes back after it", async () => {
    const { bridge, session } = await chat();
    await bridge.setYolo(CHAT, true);
    assert.equal(session.mode, "default", "auto mode could still block something");
    await bridge.setYolo(CHAT, false);
    assert.equal(session.mode, "auto");
    bridge.abortAll();
  });

  it("choosing one turns /yolo off", async () => {
    const { bridge, session } = await chat();
    await bridge.setYolo(CHAT, true);
    await bridge.setMode(CHAT, "acceptEdits");
    assert.equal(bridge.isYolo(CHAT), false);
    assert.equal(session.mode, "acceptEdits");
    bridge.abortAll();
  });
});

describe("ClaudeBridge - effort", () => {
  async function say(env: ReturnType<typeof setup>, text = "hi") {
    const n = env.sdk.calls.length + 1;
    const done = env.bridge.sendMessage(CHAT, text, callbacks());
    (await env.sdk.started(n)).finish();
    await done;
  }

  it("is up to Claude Code until one is chosen", async () => {
    const env = setup();
    await say(env);
    assert.equal("effort" in env.sdk.sessions[0].options, false);
    assert.equal(env.bridge.getEffort(CHAT), undefined);
  });

  it("changes right away, and is remembered for later sessions", async () => {
    const env = setup();
    await say(env);
    await env.bridge.setEffort(CHAT, "max");
    assert.equal(env.sdk.sessions[0].effort, "max");
    env.bridge.clearSession(CHAT);

    const restarted = setup();
    await say(restarted);
    assert.equal(restarted.sdk.sessions[0].options.effort, "max");
    await restarted.bridge.setEffort(CHAT, undefined);
    assert.equal(restarted.sdk.sessions[0].effort, null);
    assert.equal(setup().bridge.getEffort(CHAT), undefined);
  });

  it("offers the levels of the chosen model, also of an older one", async () => {
    const { bridge } = setup();
    assert.deepEqual(await bridge.listEfforts(CHAT), ["low", "high", "max"]);
    bridge.setModel(CHAT, "claude-opus-4-6");
    assert.deepEqual(await bridge.listEfforts(CHAT), ["low", "high"]);
    bridge.setModel(CHAT, "claude-haiku-4-5");
    assert.deepEqual(await bridge.listEfforts(CHAT), []);
    bridge.setModel(CHAT, "something-unknown");
    assert.deepEqual(await bridge.listEfforts(CHAT), ["low", "medium", "high", "xhigh", "max"]);
  });
});

describe("ClaudeBridge - Claude's commands", () => {
  const deploy = { name: "deploy-it", description: "Deploy (project)" };
  const other = { name: "other", description: "Other (project)", argumentHint: "" };

  it("are read without running the project's hooks or servers", async () => {
    const { sdk, bridge } = setup(home, { commands: [deploy] });
    assert.equal((await bridge.listCommands()).realName("deploy_it"), "deploy-it");
    await bridge.listCommands();
    assert.equal(sdk.sessions.length, 1, "asked once");
    const { options } = sdk.sessions[0];
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(options.settings, { disableAllHooks: true });
    assert.deepEqual(options.settingSources, ["user", "project", "local"]);
    assert.equal(sdk.sessions[0].closed, true);
  });

  it("are announced when a conversation brings new ones, and only then", async () => {
    const { sdk, bridge } = setup(home, { commands: [deploy] });
    const menus: string[][] = [];
    bridge.onCommandsChanged = (commands) => menus.push(commands.from("project").map((c) => c.command));
    await bridge.listCommands();
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    const call = await sdk.started(1);
    call.session.emit({ type: "system", subtype: "commands_changed", commands: [{ argumentHint: "", ...deploy }, other] });
    call.finish();
    await done;
    assert.deepEqual(menus, [["deploy_it"], ["deploy_it", "other"]]);
    assert.equal((await bridge.listCommands()).realName("other"), "other");
  });
});

describe("ClaudeBridge - plan limits", () => {
  // The shape Claude Code sends, as seen with a real account
  const limit = (info: Record<string, unknown>) => ({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed_warning", resetsAt: 1798622400, rateLimitType: "five_hour", utilization: 0.91, surpassedThreshold: 0.9, ...info },
  });

  async function notices(...events: Array<Record<string, unknown>>) {
    const { sdk, bridge } = setup();
    const seen: string[] = [];
    bridge.setBackgroundCallbacks({
      onResult: noop, onNotice: (chatId: number, text: string) => seen.push(`${chatId}: ${text}`),
      onToolApproval: async () => "deny" as const, onAskUser: async () => null, onPlanApproval: async () => false,
    });
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    const call = await sdk.started(1);
    for (const event of events) call.session.emit(event);
    call.finish();
    await done;
    return seen;
  }

  it("are announced once when they come close", async () => {
    const seen = await notices(limit({}), limit({ utilization: 0.92 }), limit({ utilization: 0.96, surpassedThreshold: 0.95 }));
    assert.equal(seen.length, 2);
    assert.match(seen[0], /^100: .*91% of your session limit.*resets/);
    assert.match(seen[1], /96%/);
  });

  it("name the weekly limits", async () => {
    const seen = await notices(limit({ rateLimitType: "seven_day" }), limit({ rateLimitType: "seven_day_opus" }));
    assert.match(seen[0], /weekly limit/);
    assert.match(seen[1], /weekly Opus limit/);
  });

  it("stay quiet while there is plenty left, or when Claude's reply says it already", async () => {
    assert.deepEqual(await notices(limit({ status: "allowed", utilization: 0.13, surpassedThreshold: undefined }), limit({ status: "rejected", utilization: 1 })), []);
  });
});

describe("ClaudeBridge - compacting", () => {
  it("is shown, and /compact gets an answer", async () => {
    const { sdk, bridge } = setup();
    const statuses: string[] = [];
    let text = "";
    const done = bridge.sendMessage(CHAT, "/compact", callbacks({
      onStatusUpdate: (s: string) => statuses.push(s),
      onResult: (r: { text: string }) => (text = r.text),
    }));
    const call = await sdk.started(1);
    call.session.emit({ type: "system", subtype: "status", status: "compacting" });
    call.session.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1000 } });
    call.finish("");
    await done;
    assert.ok(statuses.some((s) => /Compacting/.test(s)));
    assert.match(text, /compacted/i);
  });
});

describe("ClaudeBridge - showing what Claude does", () => {
  it("includes commands that ran without asking, and blocked ones", async () => {
    const { sdk, bridge } = setup();
    const statuses: string[] = [];
    const done = bridge.sendMessage(CHAT, "go", callbacks({ onStatusUpdate: (s: string) => statuses.push(s) }));
    const call = await sdk.started(1);
    call.session.emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } });
    call.session.emit({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "t2", message: "no" });
    call.finish();
    await done;
    assert.deepEqual(statuses.filter((s) => /npm|Blocked/.test(s)), ["Running: npm test", "Blocked: Bash"]);
    bridge.abortAll();
  });
});

describe("ClaudeBridge - live session", () => {
  it("keeps one Claude process for the whole conversation", async () => {
    const { sdk, bridge } = setup();
    for (const n of [1, 2, 3]) {
      const done = bridge.sendMessage(CHAT, `message ${n}`, callbacks());
      (await sdk.started(n)).finish();
      await done;
    }
    assert.equal(sdk.sessions.length, 1);
    assert.equal(sdk.sessions[0].closed, false);
    bridge.abortAll();
  });

  it("switches model without losing the conversation", async () => {
    const { sdk, bridge } = setup();
    let done = bridge.sendMessage(CHAT, "one", callbacks());
    (await sdk.started(1)).finish();
    await done;
    bridge.setModel(CHAT, "haiku");
    assert.equal(bridge.getSessionId(CHAT), "session-1");

    done = bridge.sendMessage(CHAT, "two", callbacks());
    (await sdk.started(2)).finish();
    await done;
    assert.equal(sdk.sessions.length, 1);
    assert.equal(sdk.sessions[0].model, "haiku");

    bridge.setModel(CHAT, "default");
    done = bridge.sendMessage(CHAT, "three", callbacks());
    (await sdk.started(3)).finish();
    await done;
    assert.equal(sdk.sessions[0].model, undefined);
    bridge.abortAll();
  });

  it("cancelling interrupts the reply but keeps the process", async () => {
    const { sdk, bridge } = setup();
    let result: unknown = null;
    const done = bridge.sendMessage(CHAT, "long", callbacks({ onResult: (r: unknown) => (result = r), onError: (e: unknown) => (result = e) }));
    await sdk.started(1);
    bridge.cancelQuery(CHAT);
    await done;
    assert.equal(result, null);
    assert.equal(sdk.sessions[0].interrupts, 1);
    assert.equal(sdk.sessions[0].closed, false);
    bridge.abortAll();
  });

  it("ends the process if it ignores the interrupt", async () => {
    const { sdk, bridge } = setup(home, { interruptDelayMs: 60_000 });
    bridge.interruptTimeoutMs = 20;
    const done = bridge.sendMessage(CHAT, "stuck", callbacks());
    await sdk.started(1);
    bridge.cancelQuery(CHAT);
    await done;
    assert.equal(sdk.sessions[0].closed, true);
  });

  it("starting a new session ends the process", async () => {
    const { sdk, bridge } = setup();
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    (await sdk.started(1)).finish();
    await done;
    bridge.clearSession(CHAT);
    assert.equal(sdk.sessions[0].closed, true);
  });

  it("resumes the conversation in a new process after a crash", async () => {
    const { sdk, bridge } = setup();
    const errors: string[] = [];
    const first = bridge.sendMessage(CHAT, "one", callbacks({ onError: (e: Error) => errors.push(e.message) }));
    await sdk.started(1);
    sdk.sessions[0].crash("process exited with code 1");
    await first;
    assert.deepEqual(errors, ["process exited with code 1"]);

    const second = bridge.sendMessage(CHAT, "two", callbacks());
    (await sdk.started(2)).finish();
    await second;
    assert.equal(sdk.sessions.length, 2);
    assert.equal(sdk.sessions[1].options.resume, "session-1");
    bridge.abortAll();
  });

  it("starts fresh, and says so, when the saved session no longer exists", async () => {
    const { sdk, bridge } = setup(home, { unknownSessions: ["gone"] });
    bridge.setSessionId(CHAT, "gone");
    let reset = 0;
    let text = "";
    const errors: unknown[] = [];
    const done = bridge.sendMessage(CHAT, "hi", callbacks({
      onSessionReset: () => reset++,
      onError: (e: unknown) => errors.push(e),
      onResult: (r: { text: string }) => (text = r.text),
    }));
    (await sdk.started(1)).finish("hello");
    await done;
    assert.equal(reset, 1);
    assert.deepEqual(errors, []);
    assert.equal(text, "hello");
    assert.equal(sdk.calls[0].prompt, "hi");
    assert.equal(sdk.sessions[1].options.resume, undefined);
    bridge.abortAll();
  });
});

describe("ClaudeBridge - conversation continued in the CLI", () => {
  const SESSION = "33333333-2222-4333-8444-555555555555";

  /** One finished message, after which the session file ends with `lastMessageId`. */
  async function afterFirstMessage(lastMessageId: (ours: string) => string) {
    const env = setup();
    const notices: string[] = [];
    env.bridge.setBackgroundCallbacks({
      onResult: (_chatId: number, text: string) => notices.push(text),
      onToolApproval: async () => "deny" as const,
      onAskUser: async () => ({}),
      onPlanApproval: async () => false,
    });
    env.bridge.setSessionId(CHAT, SESSION);
    const done = env.bridge.sendMessage(CHAT, "one", callbacks());
    const call = await env.sdk.started(1);
    call.session.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "a" }] });
    call.finish();
    await done;

    const dir = path.join(home, ".claude", "projects", home.replace(/[^a-zA-Z0-9]/g, "-"));
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      type: "user", uuid: lastMessageId(call.uuid), parentUuid: null, sessionId: SESSION, cwd: home,
      timestamp: new Date().toISOString(), message: { role: "user", content: "typed in the CLI" },
    }) + "\n");
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file, later, later);

    const second = env.bridge.sendMessage(CHAT, "two", callbacks());
    (await env.sdk.started(2)).finish();
    await second;
    env.bridge.abortAll();
    fs.rmSync(file);
    return { ...env, notices };
  }

  it("is reloaded, and says what that stopped", async () => {
    const { sdk, notices } = await afterFirstMessage(() => "bbbbbbbb-2222-4333-8444-555555555555");
    assert.equal(sdk.sessions.length, 2);
    assert.equal(sdk.sessions[1].options.resume, SESSION);
    assert.match(notices[0], /1 background task/);
  });

  it("is not reloaded when the last message is our own", async () => {
    const { sdk, notices } = await afterFirstMessage((ours) => ours);
    assert.equal(sdk.sessions.length, 1);
    assert.deepEqual(notices, []);
  });
});

describe("ClaudeBridge - idle sessions", () => {
  it("are not closed while a message is on its way", async () => {
    const { sdk, bridge } = setup(home, { setModelDelayMs: 60 });
    bridge.idleTimeoutMs = 20;
    const first = bridge.sendMessage(CHAT, "one", callbacks());
    (await sdk.started(1)).finish();
    await first;
    bridge.setModel(CHAT, "haiku");
    let reply = "";
    const second = bridge.sendMessage(CHAT, "two", callbacks({ onResult: (r: { text: string }) => (reply = r.text) }));
    (await sdk.started(2)).finish("still here");
    await second;
    assert.equal(reply, "still here");
    bridge.abortAll();
  });

  async function idleSession(before?: (session: ReturnType<typeof fakeQuery>["sessions"][0]) => void) {
    const env = setup();
    env.bridge.idleTimeoutMs = 30;
    const done = env.bridge.sendMessage(CHAT, "hi", callbacks());
    const call = await env.sdk.started(1);
    before?.(call.session);
    call.finish();
    await done;
    return { ...env, session: call.session };
  }
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("are closed, and resumed by the next message", async () => {
    const { sdk, bridge, session } = await idleSession();
    await until(() => session.closed, "the idle session to close");
    const done = bridge.sendMessage(CHAT, "again", callbacks());
    (await sdk.started(2)).finish();
    await done;
    assert.equal(sdk.sessions[1].options.resume, "session-1");
    bridge.abortAll();
  });

  it("stay open while something runs in the background", async () => {
    const { bridge, session } = await idleSession((s) =>
      s.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "a" }] })
    );
    await wait(80);
    assert.equal(session.closed, false);
    assert.equal(bridge.backgroundTaskCount(CHAT), 1);
    session.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await until(() => session.closed, "the session to close once the task ended");
  });

  it("stay open while a cron job is scheduled", async () => {
    const { session } = await idleSession((s) => {
      s.emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "CronCreate", input: {} }] } });
      s.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] }, tool_use_result: { id: "job1", maxAgeMs: 60_000 } });
    });
    await wait(80);
    assert.equal(session.closed, false);
    session.emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "CronDelete", input: { id: "job1" } }] } });
    session.emit({ type: "result", subtype: "success", result: "", num_turns: 0 });
    await until(() => session.closed, "the session to close once the job is deleted");
  });
});

describe("ClaudeBridge - turns nobody asked for", () => {
  function withBackground() {
    const env = setup();
    const background: string[] = [];
    const approvals: string[] = [];
    env.bridge.setBackgroundCallbacks({
      onResult: (chatId: number, text: string) => background.push(`${chatId}: ${text}`),
      onToolApproval: async (_chatId: number, tool: string) => (approvals.push(tool), "deny" as const),
      onAskUser: async () => ({}),
      onPlanApproval: async () => true,
    });
    return { ...env, background, approvals };
  }
  async function idleChat() {
    const env = withBackground();
    const done = env.bridge.sendMessage(CHAT, "hi", callbacks());
    (await env.sdk.started(1)).finish();
    await done;
    return env;
  }

  it("are passed on when Claude is idle", async () => {
    const { sdk, bridge, background } = await idleChat();
    sdk.sessions[0].backgroundTurn("CRON FIRED");
    await until(() => background.length === 1, "the background result");
    assert.deepEqual(background, ["100: CRON FIRED"]);
    assert.equal(bridge.isProcessing(CHAT), false);
    bridge.abortAll();
  });

  it("don't get mixed into the reply to a message sent at the same time", async () => {
    const { sdk, bridge, background } = await idleChat();
    let streamed = "";
    let reply = "";
    const done = bridge.sendMessage(CHAT, "question", callbacks({
      onStreamChunk: (t: string) => (streamed += t),
      onStreamReset: () => (streamed = ""),
      onResult: (r: { text: string }) => (reply = r.text),
    }));
    const call = await sdk.started(2);
    sdk.sessions[0].backgroundTurn("CRON FIRED");
    await until(() => background.length === 1, "the background result");
    call.stream("the answer");
    call.finish("the answer");
    await done;
    assert.equal(reply, "the answer");
    assert.equal(streamed, "the answer");
    bridge.abortAll();
  });

  it("ask for approval through the background callbacks", async () => {
    const { sdk, bridge, approvals } = await idleChat();
    const answer = await sdk.sessions[0].options.canUseTool("Bash", { command: "rm x" }, { signal: new AbortController().signal });
    assert.equal(answer.behavior, "deny");
    assert.deepEqual(approvals, ["Bash"]);
    bridge.abortAll();
  });

  it("with nothing to say stay quiet", async () => {
    const { sdk, bridge, background } = await idleChat();
    sdk.sessions[0].emit({ type: "result", subtype: "success", result: "", num_turns: 0 });
    sdk.sessions[0].backgroundTurn("real news");
    await until(() => background.length > 0, "the background result");
    assert.deepEqual(background, ["100: real news"]);
    bridge.abortAll();
  });
});

describe("ClaudeBridge - yolo mode", () => {
  it("approves tools without asking, and can be turned off mid-reply", async () => {
    const { sdk, bridge } = setup();
    const asked: string[] = [];
    bridge.setYolo(CHAT, true);
    const done = bridge.sendMessage(CHAT, "go", callbacks({ onToolApproval: async (tool: string) => (asked.push(tool), "deny") }));
    const call = await sdk.started(1);
    const signal = new AbortController().signal;
    assert.equal((await call.options.canUseTool("Bash", { command: "a" }, { signal })).behavior, "allow");
    bridge.setYolo(CHAT, false);
    assert.equal((await call.options.canUseTool("Bash", { command: "a" }, { signal })).behavior, "deny");
    assert.deepEqual(asked, ["Bash"]);
    call.finish();
    await done;
    bridge.abortAll();
  });

  // Claude Code refuses bypass mode for root, which is how many servers run
  it("never uses bypass mode, not even for scheduled runs", async () => {
    const { sdk, bridge } = setup();
    bridge.setYolo(CHAT, true);
    const chat = bridge.sendMessage(CHAT, "go", callbacks());
    const run = bridge.sendMessage(CHAT, "nightly", callbacks(), { isolated: true });
    (await sdk.started(2)).finish();
    sdk.calls[0].finish();
    await Promise.all([chat, run]);
    for (const { options } of sdk.sessions) {
      assert.equal(options.permissionMode, "default");
      assert.equal(options.allowDangerouslySkipPermissions, undefined);
    }
    bridge.abortAll();
  });
});

describe("ClaudeBridge - tools and errors", () => {
  it("keeps the Grep and Glob tools, so searches don't need approval", async () => {
    const { sdk, bridge } = setup();
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    (await sdk.started(1)).finish();
    await done;
    assert.deepEqual(sdk.sessions[0].options.allowedTools, ["Grep", "Glob"]);
    bridge.abortAll();
  });

  it("shows the plan Claude passes to ExitPlanMode", async () => {
    const { sdk, bridge } = setup();
    let shown: string | undefined;
    const done = bridge.sendMessage(CHAT, "plan it", callbacks({ onPlanApproval: async (plan?: string) => ((shown = plan), true) }));
    const call = await sdk.started(1);
    await call.options.canUseTool("ExitPlanMode", { plan: "# The plan" }, { signal: new AbortController().signal });
    call.finish();
    await done;
    assert.equal(shown, "# The plan");
    bridge.abortAll();
  });

  it("explains how to sign in when authentication fails", async () => {
    const { sdk, bridge } = setup();
    let text = "";
    const done = bridge.sendMessage(CHAT, "hi", callbacks({ onResult: (r: { text: string }) => (text = r.text) }));
    const call = await sdk.started(1);
    call.session.emit({ type: "assistant", error: "authentication_failed", message: { content: [] } });
    call.finish("Invalid API key", { is_error: true });
    await done;
    assert.match(text, /Invalid API key/);
    assert.match(text, /claude auth login/);
    bridge.abortAll();
  });
});

describe("ClaudeBridge - models", () => {
  it("offers the current models from the SDK", async () => {
    const { bridge, sdk } = setup();
    assert.deepEqual(await bridge.listModels(), [
      { id: "default", label: "Default (recommended)" },
      { id: "opus", label: "Opus 9" },
    ]);
    assert.equal(sdk.sessions[0].closed, true);
  });

  it("uses Claude Code's default until one is chosen", async () => {
    const { sdk, bridge } = setup();
    assert.equal(bridge.getModel(CHAT), "default");
    const done = bridge.sendMessage(CHAT, "hi", callbacks());
    (await sdk.started(1)).finish();
    await done;
    assert.equal(sdk.sessions[0].options.model, undefined);
    bridge.abortAll();
  });

  it("moves choices saved by 2.x to the current model of the same family", () => {
    const state = { sessions: {}, sessionTokens: {}, selectedModels: { 1: "claude-opus-4-6", 2: "claude-sonnet-4-6", 3: "claude-haiku-4-5-20251001", 4: "claude-opus-4-8" } };
    fs.writeFileSync(path.join(home, ".clautel", "state-1.json"), JSON.stringify(state));
    const { bridge } = setup();
    assert.deepEqual([1, 2, 3, 4].map((chat) => bridge.getModel(chat)), ["opus", "sonnet", "haiku", "claude-opus-4-8"]);
  });
});

describe("ClaudeBridge - finding CLI sessions", () => {
  const SESSION = "11111111-2222-4333-8444-555555555555";

  function writeSession(configDir: string, dirOf: string, projectKey = keyOf(dirOf)) {
    const dir = path.join(configDir, "projects", projectKey);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${SESSION}.jsonl`),
      JSON.stringify({
        type: "user",
        uuid: "aaaaaaaa-2222-4333-8444-555555555555",
        parentUuid: null,
        sessionId: SESSION,
        cwd: dirOf,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "fix the login bug" },
      }) + "\n"
    );
  }

  function project(name: string): string {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  const keyOf = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");

  it("finds them when the path has dots, underscores or spaces", async () => {
    const dir = project("my.app_v2 beta");
    writeSession(path.join(home, ".claude"), dir);
    const { bridge } = setup(dir);
    const [session] = await bridge.listRecentSessions();
    assert.equal(session?.sessionId, SESSION);
    assert.equal(session.promptPreview, "fix the login bug");
    assert.equal(await bridge.hasSession(SESSION), true);
    assert.equal(await bridge.hasSession("99999999-2222-4333-8444-555555555555"), false);
    assert.deepEqual((await bridge.getSessionHistory(SESSION)).map((m) => [m.role, m.text]), [["user", "fix the login bug"]]);
  });

  it("finds them when the project folder is a symlink", async () => {
    const dir = project("real-project");
    const link = path.join(home, "linked-project");
    fs.symlinkSync(dir, link);
    writeSession(path.join(home, ".claude"), dir);
    assert.equal((await setup(link).bridge.listRecentSessions()).length, 1);
  });

  it("finds them when the path is so long that Claude Code shortens it", async () => {
    const dir = project(path.join("a".repeat(120), "b".repeat(120)));
    writeSession(path.join(home, ".claude"), dir, `${keyOf(dir).slice(0, 200)}-1x2y3z`);
    assert.equal((await setup(dir).bridge.listRecentSessions()).length, 1);
  });

  it("honours CLAUDE_CONFIG_DIR", async () => {
    const configDir = path.join(home, "custom-claude");
    const dir = project("configured");
    writeSession(configDir, dir);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      assert.equal((await setup(dir).bridge.listRecentSessions()).length, 1);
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


describe("ClaudeBridge - project folder", () => {
  it("says so when the folder was moved or deleted", async () => {
    const { sdk, bridge } = setup("/tmp/clautel-no-such-folder");
    let error = "";
    await bridge.sendMessage(CHAT, "hi", callbacks({ onError: (e: Error) => (error = e.message) }));
    assert.match(error, /\/tmp\/clautel-no-such-folder/);
    assert.match(error, /\/remove/);
    assert.equal(sdk.sessions.length, 0);
  });
});
