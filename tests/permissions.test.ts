import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolateHome } from "./helpers.js";

const { home, restore } = isolateHome("clautel-permissions-test-");
const { startingMode } = await import("../src/permissions.js");

after(restore);

describe("startingMode", () => {
  const project = path.join(home, "project");
  const files = {
    user: path.join(home, ".claude", "settings.json"),
    project: path.join(project, ".claude", "settings.json"),
    local: path.join(project, ".claude", "settings.local.json"),
  };

  function configure(settings: Partial<Record<keyof typeof files, unknown>>) {
    for (const [scope, value] of Object.entries(settings)) {
      const file = files[scope as keyof typeof files];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    }
  }
  const mode = (defaultMode: string) => ({ permissions: { defaultMode } });

  beforeEach(() => {
    fs.mkdirSync(project, { recursive: true });
    for (const file of Object.values(files)) fs.rmSync(file, { force: true });
  });

  const cases: Array<[string, Parameters<typeof configure>[0], string]> = [
    ["is auto when nothing is configured, as in the CLI", {}, "auto"],
    ["follows the user's setting", { user: mode("acceptEdits") }, "acceptEdits"],
    ["knows the CLI's other name for asking every time", { user: mode("manual") }, "default"],
    ["asks when auto mode is turned off", { user: { disableAutoMode: "disable" } }, "default"],
    ["asks when auto mode is turned off under permissions", { user: { permissions: { disableAutoMode: "disable" } } }, "default"],
    ["keeps another mode when auto mode is turned off", { user: { disableAutoMode: "disable", ...mode("acceptEdits") } }, "acceptEdits"],
    ["is auto instead of bypass, which Clautel never uses", { user: mode("bypassPermissions") }, "auto"],
    ["lets a project ask for more approvals", { user: mode("auto"), project: mode("default") }, "default"],
    ["doesn't let a project's own files ask for fewer", { user: mode("default"), project: mode("auto") }, "default"],
    ["nor accept edits", { user: mode("default"), project: mode("acceptEdits") }, "default"],
    ["ignores auto in the project's local settings", { user: mode("default"), local: mode("auto") }, "default"],
    ["follows other modes in the project's local settings", { user: mode("default"), local: mode("acceptEdits") }, "acceptEdits"],
  ];
  for (const [name, settings, expected] of cases) {
    it(name, async () => {
      configure(settings);
      assert.equal(await startingMode(project), expected);
    });
  }
});
