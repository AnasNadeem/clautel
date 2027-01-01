import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ClaudeCommands, WORKER_COMMANDS } from "../src/commands.js";

const command = (name: string, description = `${name} (project)`, extra = {}) => ({ name, description, argumentHint: "", ...extra });
const menu = (...list: Array<ReturnType<typeof command>>) => new ClaudeCommands(list).from("project").map((c) => c.command);

describe("ClaudeCommands", () => {
  it("gives commands names that Telegram accepts, and finds the real ones again", () => {
    const list = [command("build-fix"), command("sub:inner"), command("UpperCase"), command("a".repeat(40))];
    assert.deepEqual(menu(...list), ["build_fix", "sub_inner", "uppercase", "a".repeat(32)]);
    const commands = new ClaudeCommands(list);
    assert.equal(commands.realName("build_fix"), "build-fix");
    assert.equal(commands.realName("sub_inner"), "sub:inner");
    assert.equal(commands.realName("uppercase"), "UpperCase");
  });

  it("finds Claude's built-in commands and short names too, and leaves real names alone", () => {
    const commands = new ClaudeCommands([
      command("code-review", "Review the diff", { builtin: true }),
      command("superpowers:test-driven-development", "(superpowers) Tests first", { aliases: ["test-driven-development"] }),
      command("my_tool"),
    ]);
    assert.equal(commands.realName("code_review"), "code-review");
    assert.equal(commands.realName("test_driven_development"), "superpowers:test-driven-development");
    for (const name of ["code-review", "test-driven-development", "my_tool"]) assert.equal(commands.realName(name), name);
    assert.equal(commands.realName("nothing"), undefined);
  });

  it("keeps commands apart that would get the same name, or the name of one of ours", () => {
    const list = [command("build-fix"), command("build:fix"), command("preview"), command("yolo")];
    assert.deepEqual(menu(...list), ["build_fix", "build_fix_2", "preview_2", "yolo_2"]);
    const commands = new ClaudeCommands(list);
    assert.equal(commands.realName("build_fix_2"), "build:fix");
    assert.equal(commands.realName("preview_2"), "preview");
    assert.deepEqual(menu(command("a".repeat(40)), command("a".repeat(41))).map((n) => n.length), [32, 32]);
  });

  it("leaves out names with nothing that Telegram accepts", () => {
    assert.deepEqual(menu(command("部署"), command("deploy")), ["deploy"]);
  });

  it("tells project commands from personal ones, and drops the label", () => {
    const commands = new ClaudeCommands([
      command("deploy", "Deploy it (project)", { argumentHint: "[env]" }),
      command("brag", "Make a video (user)"),
      command("compact", "Free up context", { builtin: true }),
    ]);
    assert.deepEqual(commands.from("project"), [{ command: "deploy", description: "Deploy it", argumentHint: "[env]" }]);
    assert.deepEqual(commands.from("user"), [{ command: "brag", description: "Make a video", argumentHint: "" }]);
  });

  it("makes a menu within Telegram's limits", () => {
    const list = Array.from({ length: 120 }, (_, i) => command(`cmd-${i}`, `${"long ".repeat(100)}(project)`));
    const items = new ClaudeCommands([...list, command("empty", " (project)")]).menu();
    assert.equal(items.length, 100);
    assert.deepEqual(items.slice(0, WORKER_COMMANDS.length), WORKER_COMMANDS);
    assert.ok(items.every((c) => /^[a-z0-9_]{1,32}$/.test(c.command) && c.description.length >= 1 && c.description.length <= 256));
    assert.equal(new ClaudeCommands([command("empty", " (project)")]).menu().at(-1)!.description, "empty");
  });
});
