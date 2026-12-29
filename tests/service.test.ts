import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchdPlist, systemdUnit, missingProgram } from "../src/service.js";
import { rotateLog } from "../src/log.js";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clautel-service-test-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const spec = { program: ["/opt/my node/node", "/Users/a&b/clautel/dist/daemon.js"], logFile: "/tmp/app.log", home: "/Users/a&b", path: "/usr/bin" };

describe("service files", () => {
  it("launchd restarts the daemon only while its script exists", () => {
    const plist = launchdPlist(spec);
    assert.match(plist, /<key>PathState<\/key>\s*<dict>\s*<key>\/Users\/a&amp;b\/clautel\/dist\/daemon\.js<\/key>\s*<true\/>/);
    assert.doesNotMatch(plist, /a&b/, "special characters are escaped");
  });

  it("systemd skips the daemon when its script is gone, and accepts spaces in paths", () => {
    const unit = systemdUnit(spec);
    assert.match(unit, /^ConditionPathExists=\/Users\/a&b\/clautel\/dist\/daemon\.js$/m);
    assert.match(unit, /^ExecStart="\/opt\/my node\/node" "\/Users\/a&b\/clautel\/dist\/daemon\.js"$/m);
  });

  it("tells which file an installed service can no longer find", () => {
    const script = path.join(tmp, "a & b.js");
    fs.writeFileSync(script, "");
    for (const [name, render] of [["x.plist", launchdPlist], ["x.service", systemdUnit]] as const) {
      const file = path.join(tmp, name);
      fs.writeFileSync(file, render({ ...spec, program: [process.execPath, script] }));
      assert.equal(missingProgram(file), undefined);
      fs.writeFileSync(file, render({ ...spec, program: [process.execPath, `${script}.old`] }));
      assert.equal(missingProgram(file), `${script}.old`);
    }
  });
});

describe("log rotation", () => {
  it("keeps the end of a large log and empties it in place", () => {
    const log = path.join(tmp, "app.log");
    const running = fs.openSync(log, "a"); // the service manager keeps the log open
    fs.writeSync(running, "old line\n".repeat(1000) + "last line\n");
    rotateLog(log, 1000);
    fs.writeSync(running, "new line\n");
    fs.closeSync(running);
    assert.equal(fs.readFileSync(log, "utf8"), "new line\n");
    const kept = fs.readFileSync(`${log}.1`, "utf8");
    assert.ok(kept.length <= 1000 && kept.endsWith("last line\n") && kept.startsWith("old line\n"));
  });

  it("leaves a small log alone and keeps three old ones", () => {
    const log = path.join(tmp, "small.log");
    for (const n of [1, 2, 3, 4, 5]) {
      fs.writeFileSync(log, `${n}`.repeat(20));
      rotateLog(log, 10);
    }
    fs.writeFileSync(log, "tiny");
    rotateLog(log, 10);
    assert.equal(fs.readFileSync(log, "utf8"), "tiny");
    assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.startsWith("small")).sort(), ["small.log", "small.log.1", "small.log.2", "small.log.3"]);
    assert.match(fs.readFileSync(`${log}.1`, "utf8"), /^5+$/);
  });
});

// The real service manager, with a daemon that does nothing. Uses its own service
// name, so it can't disturb an installed Clautel. Linux needs the real HOME, so CI only.
const canRun = process.platform === "darwin" || (process.platform === "linux" && !!process.env.CI);

describe("installed service", { skip: !canRun }, () => {
  const name = `clautel-test-${process.pid}`;
  const home = process.platform === "darwin" ? path.join(tmp, "home") : os.homedir();
  const data = path.join(home, `.${name}`);

  /** A copy of the built CLI in `dir`, with a stand-in daemon. */
  function install(dir: string) {
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    fs.cpSync(path.join(root, "dist"), path.join(dir, "dist"), { recursive: true });
    fs.copyFileSync(path.join(root, "package.json"), path.join(dir, "package.json"));
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
    for (const file of ["cli.js", "service.js", "config.js"]) {
      const target = path.join(dir, "dist", file);
      fs.writeFileSync(target, fs.readFileSync(target, "utf8").replaceAll("com.clautel.daemon", name).replaceAll('"clautel"', `"${name}"`).replaceAll('".clautel"', `".${name}"`));
    }
    fs.writeFileSync(path.join(dir, "dist", "daemon.js"), `
      import fs from "node:fs";
      console.log("started");
      fs.writeFileSync(${JSON.stringify(path.join(data, "daemon.pid"))}, String(process.pid));
      setInterval(() => {}, 1000);`);
  }
  const cli = (dir: string, command: string) =>
    execFileSync(process.execPath, [path.join(dir, "dist", "cli.js"), command], { encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 30_000 });
  const pid = () => Number(fs.readFileSync(path.join(data, "daemon.pid"), "utf8"));
  const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };

  it("recovers with `clautel start` after Clautel was moved", async () => {
    const [before, moved] = [path.join(tmp, "before"), path.join(tmp, "moved")];
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, "config.json"), JSON.stringify({ TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_OWNER_ID: 1 }));
    install(before);
    try {
      cli(before, "start");
      const first = pid();
      assert.ok(alive(first));
      assert.match(cli(before, "status"), /running/);

      fs.renameSync(before, moved);
      process.kill(first, "SIGKILL");
      while (alive(first)) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.match(cli(moved, "status"), /can't find.*before.*clautel start/s);

      cli(moved, "start");
      assert.notEqual(pid(), first);
      assert.ok(alive(pid()));

      const second = pid();
      cli(moved, "stop");
      assert.equal(alive(second), false);
      assert.match(cli(moved, "status"), /stopped/);
    } finally {
      cli(fs.existsSync(moved) ? moved : before, "uninstall-service");
      if (process.platform === "linux") fs.rmSync(data, { recursive: true, force: true });
    }
  });
});
