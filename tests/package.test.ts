import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"));

describe("package.json", () => {
  // npm ignores our lockfile for `npm install -g clautel`, so a range here means
  // users run an SDK we never tested. From 0.2.141 at the latest, background
  // processes die when a reply ends, which breaks /preview.
  it("pins an exact Agent SDK version", () => {
    assert.match(pkg.dependencies["@anthropic-ai/claude-agent-sdk"], /^\d+\.\d+\.\d+$/);
  });

  // node-cron 4.7 needs Node 20
  it("requires Node 20 or newer", () => {
    assert.equal(pkg.engines.node, ">=20");
  });
});
