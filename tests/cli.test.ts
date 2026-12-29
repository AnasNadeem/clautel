import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(__dirname, "..", "dist", "cli.js");
const pkgPath = path.join(__dirname, "..", "package.json");
const pkgVersion: string = JSON.parse(fs.readFileSync(pkgPath, "utf-8")).version;

function runCli(args: string[]): string {
  return execFileSync(process.execPath, [cliPath, ...args], {
    encoding: "utf-8",
    timeout: 5000,
    env: {
      ...process.env,
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_OWNER_ID: "999",
    },
  }).trim();
}

describe("CLI - version command", () => {
  it("clautel version outputs version string", () => {
    const output = runCli(["version"]);
    assert.match(output, /^Clautel v\d+\.\d+\.\d+$/);
  });

  it("clautel --version outputs version string", () => {
    const output = runCli(["--version"]);
    assert.match(output, /^Clautel v\d+\.\d+\.\d+$/);
  });

  it("clautel -v outputs version string", () => {
    const output = runCli(["-v"]);
    assert.match(output, /^Clautel v\d+\.\d+\.\d+$/);
  });

  it("version matches package.json", () => {
    const output = runCli(["version"]);
    assert.equal(output, `Clautel v${pkgVersion}`);
  });
});
