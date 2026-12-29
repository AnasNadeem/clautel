import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Point HOME at an empty temp folder. Must run before importing anything from
 * src/, because config.ts resolves its paths at import time.
 */
export function isolateHome(prefix: string): { home: string; restore: () => void } {
  // realpath: on macOS os.tmpdir() is a symlink, and session folders use real paths
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.TELEGRAM_BOT_TOKEN = "123456:ABC-DEF";
  process.env.TELEGRAM_OWNER_ID = "999";
  return {
    home,
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function activateTestLicense(): Promise<void> {
  const { saveLicense, defaultLicenseState, invalidateCache } = await import("../src/license.js");
  saveLicense({ ...defaultLicenseState(), status: "active" });
  invalidateCache();
}

type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: { signal: AbortSignal }
) => Promise<{ behavior: "allow" | "deny" }>;

export interface FakeCall {
  prompt: string;
  options: Record<string, unknown> & { canUseTool: CanUseTool };
  sessionId: string;
  /** Finish this query with a successful result. */
  finish: (text?: string) => void;
  /** Finish this query with an error result. */
  fail: (message: string) => void;
}

/**
 * Stand-in for the SDK's query(): records each call and ends it on demand.
 * `abortDelayMs` makes aborted queries linger, as a real subprocess does.
 */
export function fakeQuery({ abortDelayMs = 0 } = {}) {
  const calls: FakeCall[] = [];

  const query = ({ prompt, options }: { prompt: string; options: FakeCall["options"] }) => {
    let end!: (result: Record<string, unknown>) => void;
    const ended = new Promise<Record<string, unknown>>((resolve) => (end = resolve));
    const sessionId = (options.resume as string) ?? `session-${calls.length + 1}`;
    const abortController = options.abortController as AbortController;
    abortController.signal.addEventListener("abort", () => {
      setTimeout(() => end({ type: "aborted" }), abortDelayMs);
    });

    calls.push({
      prompt,
      options,
      sessionId,
      finish: (text = "ok") =>
        end({ type: "result", subtype: "success", result: text, num_turns: 1, duration_ms: 1, usage: { input_tokens: 10, output_tokens: 5 } }),
      fail: (message) => end({ type: "result", subtype: "error_during_execution", errors: [message] }),
    });

    return (async function* () {
      yield { type: "system", subtype: "init", session_id: sessionId };
      yield await ended;
    })();
  };

  /** Resolves once at least `count` queries have started. */
  const started = async (count: number): Promise<FakeCall> => {
    await until(() => calls.length >= count, `query #${count} to start`);
    return calls[count - 1];
  };

  // The bridge only uses the async-iterable part of the SDK's Query object.
  return { query: query as never, calls, started };
}

export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
