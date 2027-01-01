import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isolateHome, activateTestLicense, until } from "./helpers.js";

// Runs the Claude binary that ships with the SDK, without an account, so it costs
// nothing. Shows that it starts on this platform and that its messages reach us.
const { home, restore } = isolateHome("clautel-sdk-test-");
delete process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_CONFIG_DIR = `${home}/.claude`; // on macOS, also leaves the keychain alone
const { ClaudeBridge } = await import("../src/claude.js");
await activateTestLicense();

// Claude takes a moment to exit, and may add files while we delete its folder
after(() =>
  until(() => {
    try {
      restore();
      return true;
    } catch {
      return false;
    }
  }, "Claude to exit")
);

describe("the bundled Claude", () => {
  it("labels the project's own commands the way we expect", async () => {
    const project = `${home}/project`;
    fs.mkdirSync(`${project}/.claude/commands/db`, { recursive: true });
    fs.mkdirSync(`${project}/.claude/skills/review-it`, { recursive: true });
    fs.writeFileSync(`${project}/.claude/commands/build-fix.md`, '---\ndescription: Fix the build\nargument-hint: "[target]"\n---\nFix it');
    fs.writeFileSync(`${project}/.claude/commands/db/reset.md`, "Reset the database");
    fs.writeFileSync(`${project}/.claude/skills/review-it/SKILL.md`, "---\nname: review-it\ndescription: Reviews it\n---\nReview");
    const commands = await new ClaudeBridge(2, project, "test").listCommands();
    assert.deepEqual(
      commands.from("project").sort((a, b) => a.command.localeCompare(b.command)),
      [
        { command: "build_fix", description: "Fix the build", argumentHint: "[target]" },
        { command: "db_reset", description: "Reset the database", argumentHint: "" },
        { command: "review_it", description: "Reviews it", argumentHint: "" },
      ]
    );
    assert.equal(commands.realName("db_reset"), "db:reset");
    assert.equal(commands.realName("code_review"), "code-review");
  });

  it("starts, and tells the user to log in", async () => {
    const bridge = new ClaudeBridge(1, home, "test");
    bridge.setYolo(1, true); // Claude Code itself refuses to skip approvals as root
    const answer = await new Promise<string>((resolve) => {
      void bridge.sendMessage(1, "hi", {
        onStreamChunk: () => {},
        onStatusUpdate: () => {},
        onToolApproval: async () => "deny",
        onAskUser: async () => null,
        onPlanApproval: async () => false,
        onResult: (result) => resolve(result.text),
        onError: (error) => resolve(error.message),
      });
    });
    bridge.abortAll();
    assert.match(answer, /not logged in/i);
  });
});
