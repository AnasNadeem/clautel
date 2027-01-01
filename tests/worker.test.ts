import { describe, it, beforeEach, afterEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isolateHome, activateTestLicense, fakeQuery, until } from "./helpers.js";

const { home, restore } = isolateHome("clautel-worker-test-");
const { ClaudeBridge } = await import("../src/claude.js");
const { createWorker } = await import("../src/worker.js");
const { TunnelManager } = await import("../src/tunnel.js");
const { ScheduleManager } = await import("../src/scheduler.js");
const { config } = await import("../src/config.js");
await activateTestLicense();

const OWNER = 999;
const GROUP = -200;
const realFetch = globalThis.fetch;

after(() => {
  globalThis.fetch = realFetch;
  restore();
});

/** A real worker bot whose Telegram calls are recorded instead of sent. */
function setup(options?: Parameters<typeof fakeQuery>[0]) {
  const sdk = fakeQuery(options);
  const bridge = new ClaudeBridge(7, home, "test_bot", sdk.query);
  const tunnels = new TunnelManager("token");
  const openPorts = new Set<number>();
  tunnels.openTunnel = async (_chatId, port) => {
    openPorts.add(port);
    return "https://demo.ngrok.example";
  };
  tunnels.closeTunnel = async () => {
    const wasOpen = openPorts.size > 0;
    openPorts.clear();
    return wasOpen;
  };
  const bot = createWorker(
    { id: 7, token: "7:TEST", username: "test_bot", workingDir: home } as never,
    bridge,
    tunnels,
    new ScheduleManager(async () => {})
  );
  bot.botInfo = { id: 7, is_bot: true, first_name: "t", username: "test_bot" } as never;

  const sent: Array<{ method: string; payload: Record<string, any> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload: payload as Record<string, any> });
    if (method === "getFile") return { ok: true, result: { file_id: "f", file_unique_id: "u", file_path: "docs/file.txt" } } as never;
    if (method === "getChatMember") return { ok: true, result: { status: "member" } } as never;
    if (method === "sendMessageDraft" && (payload as { chat_id: number }).chat_id < 0) {
      return { ok: false, error_code: 400, description: "Bad Request: TEXTDRAFT_PEER_INVALID" } as never; // private chats only
    }
    return { ok: true, result: { message_id: sent.length } } as never;
  });
  globalThis.fetch = (async () => new Response("file contents")) as typeof fetch;

  let updateId = 0;
  const from = { id: OWNER, is_bot: false, first_name: "Owner" };
  const chat = { id: OWNER, type: "private", first_name: "Owner" };
  const message = (content: Record<string, unknown>) =>
    bot.handleUpdate({ update_id: ++updateId, message: { message_id: ++updateId, date: 0, chat, from, ...content } } as never);
  const command = (text: string) =>
    message({ text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] });
  const press = (data: string, by = from, where: Record<string, unknown> = chat, messageId = 1) =>
    bot.handleUpdate({
      update_id: ++updateId,
      callback_query: { id: "1", from: by, chat_instance: "1", data, message: { message_id: messageId, date: 0, chat: where, text: "x" } },
    } as never);
  /** Telegram's own Stop button, on a reply that is being written. */
  const pressStop = (draftId: number, where: Record<string, unknown> = chat) =>
    bot.handleUpdate({ update_id: ++updateId, stopped_message_generation: { chat: where, draft_id: draftId } } as never);
  const document = (name: string) => message({ document: { file_id: "f", file_unique_id: "u", file_name: name } });
  const edits = () => sent.filter((s) => s.method === "editMessageText").map((s) => String(s.payload.text));
  const drafts = () => sent.filter((s) => s.method === "sendMessageDraft").map((s) => String(s.payload.text));
  const texts = () => sent.filter((s) => s.method === "sendMessage").map((s) => String(s.payload.text));
  const buttons = () => sent.flatMap((s) => (s.payload.reply_markup?.inline_keyboard ?? []).flat()) as Array<{ text: string; callback_data: string }>;

  return { sdk, bridge, openPorts, sent, message, command, press, pressStop, document, texts, drafts, edits, buttons, from };
}

const fileIn = (prompt: string) => prompt.match(/saved at (\S+)/)![1];

let env: ReturnType<typeof setup>;
beforeEach(() => {
  fs.rmSync(`${home}/.clautel/state-7.json`, { force: true });
  env = setup();
});
afterEach(() => {
  env.bridge.abortAll();
  env.bridge.cleanupTempFiles();
});

describe("worker - files sent while Claude is busy", () => {
  it("are still there when their turn comes, and removed afterwards", async () => {
    await env.message({ text: "long task" });
    const first = await env.sdk.started(1);
    await env.document("notes.txt");
    await until(() => env.texts().some((t) => t.startsWith("Queued")), "the document to be queued");

    first.finish();
    const second = await env.sdk.started(2);
    const file = fileIn(second.prompt);
    assert.equal(fs.readFileSync(file, "utf-8"), "file contents");

    second.finish();
    await until(() => !fs.existsSync(file), "the file to be removed after its turn");
  });

  it("are kept for Retry when the request fails", async () => {
    await env.document("notes.txt");
    const first = await env.sdk.started(1);
    const file = fileIn(first.prompt);
    first.fail("overloaded");
    await until(() => env.buttons().some((b) => b.text === "Retry"), "the Retry button");
    await until(() => !env.bridge.isProcessing(OWNER), "the failed request to end");
    assert.equal(fs.existsSync(file), true);

    await env.press(env.buttons().find((b) => b.text === "Retry")!.callback_data);
    const retry = await env.sdk.started(2);
    assert.equal(fileIn(retry.prompt), file);
    retry.finish();
    await until(() => !fs.existsSync(file), "the file to be removed after the retry");
  });

  it("survive a cancelled request that finishes late", async () => {
    const slow = setup({ interruptDelayMs: 50 });
    await slow.document("old.txt");
    const first = await slow.sdk.started(1);
    await slow.command("/cancel");
    await slow.document("new.txt");
    const second = await slow.sdk.started(2);

    await new Promise((resolve) => setTimeout(resolve, 100)); // the first one ends now
    assert.equal(fs.existsSync(fileIn(first.prompt)), false);
    assert.equal(fs.existsSync(fileIn(second.prompt)), true);
    slow.bridge.abortAll();
  });

  it("are removed when the queue is cleared", async () => {
    await env.message({ text: "long task" });
    await env.sdk.started(1);
    await env.document("notes.txt");
    await until(() => env.texts().some((t) => t.startsWith("Queued")), "the document to be queued");
    await env.command("/cancel");
    await until(() => !env.bridge.isProcessing(OWNER), "the task to stop");
    const left = fs.existsSync(env.bridge.getTempDir()) ? fs.readdirSync(env.bridge.getTempDir()) : [];
    assert.deepEqual(left, []);
  });
});

describe("worker - /cancel", () => {
  it("stops a running scheduled task", async () => {
    const run = env.bridge.sendMessage(OWNER, "nightly", {
      onStreamChunk() {}, onStatusUpdate() {}, onResult() {}, onError() {},
      onToolApproval: async () => "allow", onAskUser: async () => ({}), onPlanApproval: async () => true,
    }, { isolated: true });
    await env.sdk.started(1);
    await env.command("/cancel");
    await run;
    assert.ok(env.texts().some((t) => /scheduled task/i.test(t)));
  });
});

describe("worker - approval buttons", () => {
  async function labelsFor(tool: string, input: Record<string, unknown>, options = {}) {
    await env.bridge.setMode(OWNER, "default");
    await env.message({ text: "go" });
    const call = await env.sdk.started(1);
    const answer = call.options.canUseTool(tool, input, { signal: new AbortController().signal, ...options });
    await until(() => env.buttons().some((b) => b.text === "Deny"), "the approval buttons");
    await env.press(env.buttons().find((b) => b.text === "Deny")!.callback_data);
    await answer;
    return env.buttons().map((b) => b.text);
  }

  it("say what Always Allow covers", async () => {
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test *" }], behavior: "allow", destination: "localSettings" }];
    assert.ok((await labelsFor("Bash", { command: "npm test" }, { suggestions })).includes("Always Allow"));
    assert.ok(env.texts().some((t) => /Always Allow covers.*Bash\(npm test \*\)/.test(t)));
  });

  it("aren't covered by what Claude does meanwhile", async () => {
    await env.message({ text: "go" });
    const call = await env.sdk.started(1);
    const answer = call.options.canUseTool("Bash", { command: "git push" }, { signal: new AbortController().signal });
    await until(() => env.buttons().some((b) => b.text === "Deny"), "the approval buttons");
    const shown = env.drafts().length;
    call.session.emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }] } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(env.drafts().slice(shown), []);

    await env.press(env.buttons().find((b) => b.text === "Approve")!.callback_data);
    await answer;
    await until(() => env.drafts().some((t) => t.includes("Running: git push")), "the approved command in the status");
  });

  it("leave out Always Allow when it isn't possible", async () => {
    assert.deepEqual(await labelsFor("Bash", { command: "npm test" }, { suppressAlwaysAllowRule: true }), ["Approve", "Deny"]);
    assert.ok(!env.texts().some((t) => t.includes("Always Allow")));
  });
});

describe("worker - Claude's own commands", () => {
  const group = { id: GROUP, type: "group", title: "Team" };
  const typed = (text: string) => ({ chat: group, text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] });

  it("reach Claude unchanged from a group, also when picked from the menu", async () => {
    await activateTestLicense("max");
    try {
      await env.message(typed("/compact@test_bot keep the plan"));
      const call = await env.sdk.started(1);
      assert.equal(call.prompt, "/compact keep the plan");
      call.finish();
      await until(() => !env.bridge.isProcessing(GROUP), "the reply");
      await activateTestLicense("max"); // the first message lowered it to this account's own plan
      await env.message({ chat: group, text: "hi" });
      assert.match((await env.sdk.started(2)).prompt, /^\[from Owner\]: hi/);
    } finally {
      await activateTestLicense();
    }
  });

  it("/effort shows the levels and changes them", async () => {
    await env.command("/effort");
    assert.deepEqual(env.buttons().map((b) => b.text), ["Default (current)", "Low", "High", "Max"]);
    await env.press(env.buttons().find((b) => b.text === "Max")!.callback_data);
    assert.equal(env.bridge.getEffort(OWNER), "max");
    await env.command("/effort low");
    assert.equal(env.bridge.getEffort(OWNER), "low");
    await env.command("/effort auto");
    assert.equal(env.bridge.getEffort(OWNER), undefined);
    await env.command("/effort enormous");
    assert.equal(env.bridge.getEffort(OWNER), undefined);
    assert.match(env.texts().at(-1)!, /low, high, max/);
    assert.equal(env.sdk.calls.length, 0, "none of this is a message to Claude");
  });

  it("/effort says so when the model has no levels", async () => {
    env.bridge.setModel(OWNER, "claude-haiku-4-5");
    await env.command("/effort");
    assert.deepEqual(env.buttons(), []);
    assert.match(env.texts().at(-1)!, /no effort levels/);
  });
});

describe("worker - commands of the project", () => {
  const commands = [
    { name: "build-fix", description: "Fix the <build> (project)", argumentHint: "[target]" },
    { name: "new-feature", description: "Plan a feature (project)" },
    { name: "brag", description: "Make a video (user)" },
    { name: "code-review", description: "Review the diff" },
  ];
  const group = { id: GROUP, type: "group", title: "Team" };
  beforeEach(() => (env = setup({ commands })));

  it("reach Claude under their real names", async () => {
    await env.command("/build_fix web app");
    const first = await env.sdk.started(1);
    assert.equal(first.prompt, "/build-fix web app");
    first.finish();
    await until(() => !env.bridge.isProcessing(OWNER), "the reply");
    await env.command("/code_review");
    assert.equal((await env.sdk.started(2)).prompt, "/code-review");
  });

  it("work in a group, also when picked from the menu", async () => {
    await activateTestLicense("max");
    try {
      await env.message({ chat: group, text: "/build_fix@test_bot web", entities: [{ type: "bot_command", offset: 0, length: 19 }] });
      assert.equal((await env.sdk.started(1)).prompt, "/build-fix web");
    } finally {
      await activateTestLicense();
    }
  });

  it("aren't mistaken for ours when they start the same", async () => {
    // Telegram ends a command at the first hyphen, so it marks only "/new" here
    await env.message({ text: "/new-feature dark mode", entities: [{ type: "bot_command", offset: 0, length: 4 }] });
    assert.equal((await env.sdk.started(1)).prompt, "/new-feature dark mode");
  });

  it("stay as typed when Claude doesn't know them", async () => {
    await env.command("/no_such_thing at all");
    assert.equal((await env.sdk.started(1)).prompt, "/no_such_thing at all");
  });

  it("are listed by /commands, the personal ones only in private", async () => {
    await env.command("/commands");
    const list = env.texts().at(-1)!;
    assert.match(list, /\/build_fix \[target\] — Fix the &lt;build&gt;\n/);
    assert.match(list, /\/brag — Make a video/);
    assert.doesNotMatch(list, /code_review —/);

    await activateTestLicense("max");
    try {
      await env.message({ chat: group, text: "/commands", entities: [{ type: "bot_command", offset: 0, length: 9 }] });
      assert.match(env.texts().at(-1)!, /build_fix/);
      assert.doesNotMatch(env.texts().at(-1)!, /brag/);
    } finally {
      await activateTestLicense();
    }
    assert.equal(env.sdk.calls.length, 0, "none of this is a message to Claude");
  });

  it("/commands says how to add some when there are none", async () => {
    env = setup();
    await env.command("/commands");
    assert.match(env.texts().at(-1)!, /\.claude\/commands/);
  });
});

describe("worker - the Stop button", () => {
  const group = { id: GROUP, type: "group", title: "Team" };
  const drafts = () => env.sent.filter((s) => s.method === "sendMessageDraft" && String(s.payload.text).trim());

  it("is Telegram's own in private chats, and keeps what Claude wrote", async () => {
    await env.message({ text: "write a poem" });
    const call = await env.sdk.started(1);
    call.stream("Roses are **red**");
    await until(() => env.drafts().some((t) => /Roses/.test(t)), "the text so far");
    assert.ok(drafts().every((d) => d.payload.can_stop && d.payload.keep_on_stop));

    await env.pressStop(drafts().at(-1)!.payload.draft_id);
    await until(() => env.texts().includes("Stopped."), "the confirmation");
    assert.equal(call.session.interrupts, 1);
    assert.deepEqual(env.texts().slice(-2), ["Roses are <b>red</b>", "Stopped."]);
  });

  it("stops only this reply, so a waiting message is next", async () => {
    await env.message({ text: "one" });
    await env.sdk.started(1);
    await env.message({ text: "two" });
    await env.pressStop(drafts().at(-1)!.payload.draft_id);
    assert.equal((await env.sdk.started(2)).prompt, "two");
  });

  it("is a button on the status message in groups", async () => {
    await activateTestLicense("max");
    try {
      await env.message({ chat: group, text: "long task" });
      const call = await env.sdk.started(1);
      const status = env.sent.findIndex((s) => s.method === "sendMessage" && s.payload.text === "Thinking...") + 1;
      assert.ok(status > 0);
      assert.deepEqual(env.buttons().map((b) => b.text), ["Stop"]);
      call.stream("Working on it");
      await until(() => env.edits().some((t) => /Working/.test(t)), "the text so far");
      const edit = env.sent.filter((s) => s.method === "editMessageText").at(-1)!;
      assert.equal(edit.payload.reply_markup.inline_keyboard[0][0].text, "Stop", "an edit without buttons would remove it");

      await activateTestLicense("max"); // the first message lowered it to this account's own plan
      await env.press("stop", env.from, group, status + 500); // on the message of an older reply
      assert.equal(call.session.interrupts, 0);
      await env.press("stop", env.from, group, status);
      await until(() => env.texts().includes("Stopped."), "the confirmation");
      assert.equal(call.session.interrupts, 1);
    } finally {
      await activateTestLicense();
    }
  });

  it("ignores other people's chats", async () => {
    await env.message({ text: "one" });
    const call = await env.sdk.started(1);
    const before = env.sent.length;
    await env.pressStop(1, { id: 555, type: "private", first_name: "Stranger" });
    assert.equal(call.session.interrupts, 0);
    assert.equal(env.sent.length, before);
  });

  it("stays during a long command: Telegram removes a draft after 30 seconds", async () => {
    const shown = () => env.drafts().filter((t) => t === "Running the tests").length;
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    try {
      await env.message({ text: "test it" });
      (await env.sdk.started(1)).stream("Running the tests");
      await new Promise((resolve) => setTimeout(resolve, 400)); // drafts are sent every 300 ms
      assert.equal(shown(), 1);
      mock.timers.tick(29_000);
    } finally {
      mock.timers.reset();
    }
    await until(() => shown() > 1, "the draft to be sent again");
  });
});

describe("worker - /mode", () => {
  it("shows the mode and changes it", async () => {
    await env.command("/mode");
    assert.ok(env.texts().some((t) => t.includes("Permission mode: Auto")));
    assert.deepEqual(env.buttons().map((b) => b.text), ["Auto (current)", "Accept edits", "Manual"]);
    await env.press(env.buttons().find((b) => b.text === "Manual")!.callback_data);
    assert.equal(await env.bridge.getMode(OWNER), "default");
    assert.ok(env.edits().some((t) => t.includes("Manual")));
  });

  it("says so when auto mode isn't available", async () => {
    const old = setup({ modelsWithoutAuto: ["old"] });
    old.bridge.setModel(OWNER, "old");
    await old.message({ text: "hi" });
    (await old.sdk.started(1)).finish();
    await until(() => !old.bridge.isProcessing(OWNER), "the reply");
    await old.press("mode:auto");
    assert.ok(old.edits().some((t) => /isn't available/.test(t)));
    old.bridge.abortAll();
  });

  it("can only be used by the owner in a group", async () => {
    const group = { id: GROUP, type: "group", title: "Team" };
    const kim = { id: 5, is_bot: false, first_name: "Kim" };
    await activateTestLicense("max");
    try {
      await env.message({ chat: group, from: kim, text: "/mode", entities: [{ type: "bot_command", offset: 0, length: 5 }] });
      assert.deepEqual(env.buttons(), []);
      await env.press("mode:auto", kim, group);
      assert.equal(await env.bridge.getMode(GROUP), "default");
      await env.press("mode:auto", env.from, group);
      assert.equal(await env.bridge.getMode(GROUP), "auto");
    } finally {
      await activateTestLicense();
    }
  });

  it("refuses a mode that isn't on the buttons", async () => {
    await env.press("mode:bypassPermissions");
    assert.equal(await env.bridge.getMode(OWNER), "auto");
  });
});

describe("worker - background updates", () => {
  it("are sent to the chat", async () => {
    await env.message({ text: "check the site every minute" });
    (await env.sdk.started(1)).finish("scheduled");
    await until(() => env.texts().some((t) => / tokens \|/.test(t)), "the reply");
    env.sdk.sessions[0].backgroundTurn("The site is **down**");
    await until(() => env.texts().some((t) => t.includes("The site is <b>down</b>")), "the update");
    assert.ok(env.texts().some((t) => t.includes("Background update")));
  });

  it("don't end up in the reply to a message sent meanwhile", async () => {
    await env.message({ text: "one" });
    (await env.sdk.started(1)).finish("first");
    await until(() => !env.bridge.isProcessing(OWNER), "the first reply");
    await env.message({ text: "two" });
    const call = await env.sdk.started(2);
    call.session.backgroundTurn("CRON FIRED");
    call.stream("the answer");
    call.finish("the answer");
    await until(() => env.texts().includes("the answer"), "the clean answer");
  });
});

describe("worker - /model", () => {
  it("lists current models and keeps the conversation when switching", async () => {
    await env.message({ text: "hi" });
    (await env.sdk.started(1)).finish();
    await until(() => !env.bridge.isProcessing(OWNER), "the reply");
    await env.command("/model");
    await until(() => env.buttons().some((b) => b.text === "Opus 9"), "the model buttons");
    await env.press("model:opus");
    assert.equal(env.bridge.getModel(OWNER), "opus");
    assert.equal(env.bridge.getSessionId(OWNER), "session-1");
  });

  it("accepts a model that is not on the buttons", async () => {
    await env.command("/model claude-opus-4-8");
    assert.equal(env.bridge.getModel(OWNER), "claude-opus-4-8");
  });
});

describe("worker - /new", () => {
  it("says when it stopped something running in the background", async () => {
    await env.message({ text: "start the server" });
    const call = await env.sdk.started(1);
    call.session.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "a" }] });
    call.finish();
    await until(() => !env.bridge.isProcessing(OWNER), "the reply");
    await env.command("/new");
    await until(() => env.texts().some((t) => /1 background task/.test(t)), "the notice");
    assert.equal(call.session.closed, true);
  });
});

describe("worker - asking the user", () => {
  const signal = new AbortController().signal;

  it("shows a long command in full, with the buttons on the last part", async () => {
    await env.message({ text: "go" });
    const call = await env.sdk.started(1);
    const command = Array.from({ length: 900 }, (_, i) => `echo line-${i} && true`).join("\n");
    const decision = call.options.canUseTool("Bash", { command }, { signal });
    await until(() => env.buttons().some((b) => b.text === "Approve"), "the approval buttons");
    const shown = env.texts().join("\n");
    assert.ok(env.texts().every((t) => t.length <= 4096));
    for (const i of [0, 450, 899]) assert.ok(shown.includes(`echo line-${i} &amp;&amp; true`), `line ${i} is shown`);
    await env.press(env.buttons().find((b) => b.text === "Approve")!.callback_data);
    assert.equal((await decision).behavior, "allow");
    call.finish();
  });

  const toppings = { question: "Which toppings?", header: "Pizza", options: ["Basil", "Olives", "Onion"].map((label) => ({ label, description: "" })), multiSelect: true };
  async function ask(question: Record<string, unknown>) {
    await env.message({ text: "go" });
    const call = await env.sdk.started(1);
    const decision = call.options.canUseTool("AskUserQuestion", { questions: [question] }, { signal }) as Promise<{ behavior: string; updatedInput?: { answers: Record<string, string> } }>;
    await until(() => env.buttons().length > 0, "the options");
    const press = (label: string) => env.press(env.buttons().find((b) => b.text.endsWith(label))!.callback_data);
    return { decision, press };
  }

  it("lets the user choose several answers", async () => {
    const { decision, press } = await ask(toppings);
    assert.deepEqual(env.buttons().map((b) => b.text), ["☐ Basil", "☐ Olives", "☐ Onion", "Other…", "Done"]);
    await press("Done"); // nothing chosen yet, so this does nothing
    for (const label of ["Onion", "Basil", "Olives", "Olives"]) await press(label); // the last one takes it back
    assert.deepEqual(env.buttons().slice(-5).map((b) => b.text), ["☑ Basil", "☐ Olives", "☑ Onion", "Other…", "Done"]);
    await press("Done");
    assert.deepEqual((await decision).updatedInput?.answers, { "Which toppings?": "Basil, Onion" });
  });

  it("adds a typed answer to the chosen ones", async () => {
    const { decision, press } = await ask(toppings);
    await press("Basil");
    await press("Other…");
    await env.message({ text: "Pineapple" });
    assert.deepEqual((await decision).updatedInput?.answers, { "Which toppings?": "Basil, Pineapple" });
  });

  it("takes the first tap when only one answer is possible", async () => {
    const { decision, press } = await ask({ ...toppings, multiSelect: false });
    assert.deepEqual(env.buttons().map((b) => b.text), ["Basil", "Olives", "Onion", "Other…"]);
    await press("Olives");
    assert.deepEqual((await decision).updatedInput?.answers, { "Which toppings?": "Olives" });
  });

  it("doesn't pick an answer when the user doesn't reply in time", async () => {
    await env.message({ text: "go" });
    const call = await env.sdk.started(1);
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const question = { question: "Delete it?", header: "Confirm", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false };
      const decision = call.options.canUseTool("AskUserQuestion", { questions: [question] }, { signal });
      for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(3 * 60 * 60 * 1000);
      assert.equal((await decision).behavior, "deny");
    } finally {
      mock.timers.reset();
    }
    call.finish();
  });
});

describe("worker - /preview", () => {
  const TOKEN = "2abcDEFghiJKLmnoPQRstuVWXyz_1234567890abcdefghijk";

  afterEach(() => { config.NGROK_AUTH_TOKEN = undefined; });

  it("opens the tunnel itself once Claude has started the server", async () => {
    config.NGROK_AUTH_TOKEN = TOKEN;
    await env.command("/preview");
    const call = await env.sdk.started(1);
    assert.doesNotMatch(call.prompt, /config\.json|NGROK_AUTH_TOKEN/, "Claude has no business in Clautel's config");
    call.finish("The server is up.\n\nPREVIEW_PORT=4321");
    await until(() => env.texts().some((t) => t.includes("https://demo.ngrok.example")), "the link");
    assert.deepEqual([...env.openPorts], [4321]);
    assert.ok(env.texts().some((t) => t.includes("The server is up.")));
    assert.ok(!env.texts().some((t) => t.includes("PREVIEW_PORT")));

    await env.command("/new");
    assert.deepEqual([...env.openPorts], [], "/new stops the server, so the tunnel goes too");
  });

  it("opens nothing when the server didn't start", async () => {
    config.NGROK_AUTH_TOKEN = TOKEN;
    await env.command("/preview");
    (await env.sdk.started(1)).finish("There is no dev server in this project.");
    await until(() => env.texts().some((t) => t.includes("no dev server")), "the reply");
    assert.equal(env.openPorts.size, 0);
  });

  it("asks for a missing ngrok token first", async () => {
    await env.command("/preview");
    assert.ok(env.texts().some((t) => t.includes("ngrok auth token")));
    assert.equal(env.sdk.calls.length, 0);
    await env.message({ text: TOKEN });
    (await env.sdk.started(1)).finish("PREVIEW_PORT=4321");
    await until(() => env.openPorts.has(4321), "the tunnel");
  });

  it("keeps a tunnel to the user's own server open after /new", async () => {
    config.NGROK_AUTH_TOKEN = TOKEN;
    await env.command("/preview 3000");
    await env.command("/new");
    assert.deepEqual([...env.openPorts], [3000]);
  });
});
